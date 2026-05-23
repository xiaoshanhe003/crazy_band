import { Play, Radio, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

type InputMode = "idle" | "microphone" | "demo";
type VoicePart = "low" | "mid" | "high";
type VoiceLevels = Record<VoicePart, number>;
type MouthShape = "closed" | "open" | "wide" | "round";

type ChoirInputState = {
  volume: number;
  smoothedVolume: number;
  pitch: number | null;
  trustedPitch: number | null;
  peak: boolean;
  peakStrength: number;
  voiceLevels: VoiceLevels;
  mouthShape: MouthShape;
  isActive: boolean;
  isChoir: boolean;
  silenceMs: number;
  activePart: VoicePart | null;
  mode: InputMode;
  error?: string;
};

type AudioRuntime = {
  context: AudioContext;
  analyser: AnalyserNode;
  stream: MediaStream;
  data: Float32Array;
  frequencyData: Float32Array;
  animationId: number;
};

const emptyVoiceLevels: VoiceLevels = {
  low: 0,
  mid: 0,
  high: 0,
};

const idleState: ChoirInputState = {
  volume: 0,
  smoothedVolume: 0,
  pitch: null,
  trustedPitch: null,
  peak: false,
  peakStrength: 0,
  voiceLevels: emptyVoiceLevels,
  mouthShape: "closed",
  isActive: false,
  isChoir: false,
  silenceMs: 5000,
  activePart: null,
  mode: "idle",
};

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const soundGate = 0.055;
const choirVolumeGate = 0.68;
const choirInstantGate = 0.78;
const trustedPitchHoldMs = 450;
const listeningGraceMs = 5000;

function detectPitch(buffer: Float32Array, sampleRate: number, rms: number) {
  if (rms < 0.012) return null;

  const minFrequency = 80;
  const maxFrequency = 800;
  const minLag = Math.floor(sampleRate / maxFrequency);
  const maxLag = Math.floor(sampleRate / minFrequency);
  const yinThreshold = 0.13;
  const difference = new Float32Array(maxLag + 1);
  const normalized = new Float32Array(maxLag + 1);

  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    for (let index = 0; index < buffer.length - lag; index += 1) {
      const delta = buffer[index] - buffer[index + lag];
      sum += delta * delta;
    }
    difference[lag] = sum;
  }

  let runningTotal = 0;
  let bestLag = -1;
  let bestValue = Number.POSITIVE_INFINITY;

  for (let lag = minLag; lag <= maxLag; lag += 1) {
    runningTotal += difference[lag];
    normalized[lag] = runningTotal > 0 ? (difference[lag] * lag) / runningTotal : 1;

    if (normalized[lag] < bestValue) {
      bestValue = normalized[lag];
      bestLag = lag;
    }

    if (normalized[lag] < yinThreshold) {
      while (lag + 1 <= maxLag && normalized[lag + 1] < normalized[lag]) {
        lag += 1;
      }
      bestLag = lag;
      bestValue = normalized[lag];
      break;
    }
  }

  if (bestLag < 0 || bestValue > 0.28) return null;

  const previous = normalized[bestLag - 1] ?? normalized[bestLag];
  const next = normalized[bestLag + 1] ?? normalized[bestLag];
  const divisor = previous + next - 2 * normalized[bestLag];
  const refinedLag = divisor === 0 ? bestLag : bestLag + (previous - next) / (2 * divisor);
  const pitch = sampleRate / refinedLag;

  return pitch >= minFrequency && pitch <= maxFrequency ? pitch : null;
}

function getVoicePart(pitch: number | null): VoicePart | null {
  if (pitch === null) return null;
  if (pitch >= 80 && pitch < 180) return "low";
  if (pitch >= 180 && pitch < 360) return "mid";
  if (pitch >= 360 && pitch <= 800) return "high";
  return null;
}

function getMouthShape(frequencyData: Float32Array | null, sampleRate: number, rms: number, pitch: number | null): MouthShape {
  if (rms < 0.012) return "closed";
  if (!frequencyData) return "open";

  const binHz = sampleRate / (frequencyData.length * 2);
  let lowEnergy = 0;
  let midEnergy = 0;
  let highEnergy = 0;
  let totalEnergy = 0;
  let weightedFrequency = 0;

  for (let index = 0; index < frequencyData.length; index += 1) {
    const frequency = index * binHz;
    if (frequency < 80 || frequency > 5000) continue;

    const amplitude = 10 ** (frequencyData[index] / 20);
    const energy = amplitude * amplitude;
    totalEnergy += energy;
    weightedFrequency += energy * frequency;

    if (frequency < 650) {
      lowEnergy += energy;
    } else if (frequency < 1800) {
      midEnergy += energy;
    } else {
      highEnergy += energy;
    }
  }

  if (totalEnergy <= 0) return "open";

  const lowRatio = lowEnergy / totalEnergy;
  const midRatio = midEnergy / totalEnergy;
  const highRatio = highEnergy / totalEnergy;
  const centroid = weightedFrequency / totalEnergy;

  if (highRatio > 0.34 || centroid > 1900 || (pitch !== null && pitch > 430 && highRatio > 0.22)) return "wide";
  if (lowRatio > 0.48 || (pitch !== null && pitch < 220 && midRatio < 0.42)) return "round";
  if (midRatio > 0.5 && lowRatio > highRatio) return "round";
  return "open";
}

function useChoirInput() {
  const [sensitivity, setSensitivity] = useState(1.25);
  const [state, setState] = useState<ChoirInputState>(idleState);
  const runtimeRef = useRef<AudioRuntime | null>(null);
  const demoFrameRef = useRef(0);
  const smoothRef = useRef(0);
  const historyRef = useRef<number[]>([]);
  const lastAudibleAtRef = useRef(0);
  const lastPeakAtRef = useRef(0);
  const peakUntilRef = useRef(0);
  const peakStrengthRef = useRef(0);
  const trustedPitchRef = useRef<number | null>(null);
  const trustedPitchAtRef = useRef(0);
  const inputGenerationRef = useRef(0);
  const sensitivityRef = useRef(sensitivity);

  useEffect(() => {
    sensitivityRef.current = sensitivity;
  }, [sensitivity]);

  const resetTracking = () => {
    smoothRef.current = 0;
    historyRef.current = [];
    lastAudibleAtRef.current = 0;
    lastPeakAtRef.current = 0;
    peakUntilRef.current = 0;
    peakStrengthRef.current = 0;
    trustedPitchRef.current = null;
    trustedPitchAtRef.current = 0;
  };

  const stopRuntime = () => {
    const runtime = runtimeRef.current;
    if (!runtime) return;

    cancelAnimationFrame(runtime.animationId);
    runtime.stream.getTracks().forEach((track) => track.stop());
    void runtime.context.close();
    runtimeRef.current = null;
  };

  const stopDemo = () => {
    if (demoFrameRef.current) {
      cancelAnimationFrame(demoFrameRef.current);
      demoFrameRef.current = 0;
    }
  };

  const pause = () => {
    inputGenerationRef.current += 1;
    stopRuntime();
    stopDemo();
    resetTracking();
    setState(idleState);
  };

  useEffect(() => pause, []);

  const pushFrame = (rawVolume: number, mode: Exclude<InputMode, "idle">, pitch: number | null, detectedMouthShape: MouthShape, forcedPeak = false) => {
    const sensitivityValue = sensitivityRef.current;
    const volume = clamp01(rawVolume * (0.65 + sensitivityValue * 1.55));
    const previousSmooth = smoothRef.current;
    const smoothedVolume = volume > soundGate ? previousSmooth * 0.78 + volume * 0.22 : 0;
    smoothRef.current = smoothedVolume;

    const history = historyRef.current;
    history.push(volume);
    if (history.length > 38) history.shift();

    const average = history.reduce((sum, item) => sum + item, 0) / Math.max(1, history.length);
    const now = performance.now();
    const threshold = 0.1 + (1.25 - sensitivityValue) * 0.13;
    const isOnset = volume > threshold && volume > average * 1.62 && now - lastPeakAtRef.current > 130;
    const detectedPeak = forcedPeak || isOnset;
    const hasSound = volume > soundGate || smoothedVolume > soundGate;

    if (hasSound) {
      lastAudibleAtRef.current = now;
    } else if (now - lastAudibleAtRef.current > 120) {
      peakUntilRef.current = 0;
      peakStrengthRef.current = 0;
    }

    const silenceMs = hasSound ? 0 : now - lastAudibleAtRef.current;

    if (pitch !== null) {
      trustedPitchRef.current = pitch;
      trustedPitchAtRef.current = now;
    }

    const trustedPitch = now - trustedPitchAtRef.current <= trustedPitchHoldMs ? trustedPitchRef.current : null;

    if (detectedPeak && hasSound) {
      lastPeakAtRef.current = now;
      peakUntilRef.current = now + 210;
      peakStrengthRef.current = clamp01((volume - average) * 2.7 + 0.22);
    }

    const peak = now < peakUntilRef.current;
    const peakProgress = peak ? (peakUntilRef.current - now) / 210 : 0;
    const peakStrength = peak ? peakStrengthRef.current * Math.max(0.25, peakProgress) : 0;
    const isChoir = hasSound && (smoothedVolume > choirVolumeGate || volume > choirInstantGate);
    const activePart = getVoicePart(trustedPitch);
    const displayPart = activePart ?? (hasSound ? "mid" : null);
    const mouthShape = hasSound ? detectedMouthShape : "closed";
    const singingEnergy = clamp01((smoothedVolume - soundGate) / 0.44);
    const activeEnergy = clamp01(0.28 + singingEnergy * 0.72 + peakStrength * 0.18);
    const choirEnergy = clamp01(0.48 + singingEnergy * 0.52 + peakStrength * 0.22);
    const voiceLevels: VoiceLevels = { ...emptyVoiceLevels };

    if (hasSound && isChoir) {
      voiceLevels.low = choirEnergy * (displayPart === "low" ? 1 : 0.82);
      voiceLevels.mid = choirEnergy * (displayPart === "mid" ? 1 : 0.82);
      voiceLevels.high = choirEnergy * (displayPart === "high" ? 1 : 0.82);
    } else if (hasSound && displayPart) {
      voiceLevels[displayPart] = activeEnergy;
    }

    setState({
      volume,
      smoothedVolume,
      pitch,
      trustedPitch,
      peak,
      peakStrength,
      voiceLevels,
      mouthShape,
      isActive: hasSound,
      isChoir,
      silenceMs,
      activePart: displayPart,
      mode,
    });
  };

  const startMicrophone = async () => {
    pause();
    const generation = inputGenerationRef.current + 1;
    inputGenerationRef.current = generation;
    lastAudibleAtRef.current = performance.now();
    setState({ ...idleState, mode: "microphone", error: undefined });

    if (!navigator.mediaDevices?.getUserMedia) {
      setState({
        ...idleState,
        error: "这个浏览器暂时不支持麦克风输入，可以先用演示模式。",
      });
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });

      if (inputGenerationRef.current !== generation) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      const context = new AudioContextClass();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.12;
      source.connect(analyser);

      const data = new Float32Array(analyser.fftSize);
      const frequencyData = new Float32Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getFloatTimeDomainData(data);
        analyser.getFloatFrequencyData(frequencyData);

        let sum = 0;
        for (let index = 0; index < data.length; index += 1) {
          sum += data[index] * data[index];
        }

        const rms = Math.sqrt(sum / data.length);
        const pitch = detectPitch(data, context.sampleRate, rms);
        const mouthShape = getMouthShape(frequencyData, context.sampleRate, rms, pitch);
        pushFrame(rms * 3.2, "microphone", pitch, mouthShape);

        const runtime = runtimeRef.current;
        if (runtime) {
          runtime.animationId = requestAnimationFrame(tick);
        }
      };

      runtimeRef.current = {
        context,
        analyser,
        stream,
        data,
        frequencyData,
        animationId: requestAnimationFrame(tick),
      };
    } catch (error) {
      if (inputGenerationRef.current !== generation) return;

      const isDenied = error instanceof DOMException && error.name === "NotAllowedError";
      setState({
        ...idleState,
        error: isDenied ? "麦克风未授权。可以允许权限后重试，或直接使用演示模式。" : "麦克风启动失败，可以先用演示模式。",
      });
    }
  };

  const startDemo = () => {
    pause();
    const startedAt = performance.now();

    const tick = () => {
      const now = performance.now();
      const elapsed = (now - startedAt) % 8600;
      const phase = now * 0.006;
      let demoPitch: number | null = null;
      let demoMouthShape: MouthShape = "closed";
      let base = 0;
      let forcedPeak = false;

      if (elapsed < 2000) {
        demoPitch = 120;
        demoMouthShape = "round";
        base = 0.2 + Math.max(0, Math.sin(phase)) * 0.11;
      } else if (elapsed < 4000) {
        demoPitch = 260;
        demoMouthShape = "open";
        base = 0.23 + Math.max(0, Math.sin(phase + 0.7)) * 0.14;
      } else if (elapsed < 6000) {
        demoPitch = 520;
        demoMouthShape = "wide";
        base = 0.26 + Math.max(0, Math.sin(phase + 1.4)) * 0.16;
      } else if (elapsed < 7600) {
        demoPitch = 300;
        demoMouthShape = elapsed % 420 < 180 ? "round" : "open";
        base = 0.52 + Math.max(0, Math.sin(phase * 1.25)) * 0.14;
        forcedPeak = elapsed < 6120;
      }

      pushFrame(base, "demo", demoPitch, demoMouthShape, forcedPeak);
      demoFrameRef.current = requestAnimationFrame(tick);
    };

    demoFrameRef.current = requestAnimationFrame(tick);
  };

  return {
    state,
    sensitivity,
    setSensitivity,
    startMicrophone,
    startDemo,
    pause,
  };
}

declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext;
  }
}

type ChoirMember = {
  id: VoicePart;
  name: string;
  role: string;
  accent: string;
  body: string;
  hair: string;
  scale: number;
};

const choirMembers: ChoirMember[] = [
  { id: "low", name: "低声部", role: "稳稳低音", accent: "#2f7a68", body: "#a9d9c8", hair: "#26201d", scale: 1.08 },
  { id: "mid", name: "中声部", role: "领唱中音", accent: "#f06a4f", body: "#ffd2a8", hair: "#3b2a22", scale: 1 },
  { id: "high", name: "高声部", role: "亮亮高音", accent: "#4f8ee8", body: "#c9dcff", hair: "#1f2630", scale: 0.92 },
];

function App() {
  const { state, sensitivity, setSensitivity, startMicrophone, startDemo, pause } = useChoirInput();
  const [beatId, setBeatId] = useState(0);
  const isMicrophoneMode = state.mode === "microphone";
  const isDemoMode = state.mode === "demo";

  useEffect(() => {
    if (state.peak) {
      setBeatId((value) => value + 1);
    }
  }, [state.peak]);

  const statusText = useMemo(() => {
    if (state.error) return state.error;
    if (state.mode === "microphone" && state.isActive) return state.isChoir ? "三个人一起合唱" : "正在听你唱";
    if (state.mode === "microphone" && state.silenceMs < listeningGraceMs) return "正在听你唱";
    if (state.mode === "demo" && state.isActive) return state.isChoir ? "演示：全体合唱" : "演示：低中高轮流唱";
    return "小合唱团正在等你开口";
  }, [state.error, state.isActive, state.isChoir, state.mode, state.silenceMs]);

  return (
    <main className="app-shell">
      <section className="stage-wrap" aria-label="声音驱动小合唱团舞台">
        <div className="stage-topline">
          <div>
            <h1>潦草小合唱团</h1>
            <p>{statusText}</p>
          </div>
          <button
            className="ghost-button top-demo-button"
            type="button"
            onClick={isDemoMode ? pause : startDemo}
            aria-label={isDemoMode ? "退出演示模式" : "进入演示模式"}
          >
            <Radio size={18} />
            {isDemoMode ? "退出演示模式" : "演示模式"}
          </button>
        </div>

        <div
          className="stage"
          style={
            {
              "--energy": state.smoothedVolume,
              "--volume": state.volume,
              "--peak": state.peakStrength,
            } as React.CSSProperties
          }
        >
          <div className="choir-line">
            {choirMembers.map((member, index) => (
              <ChoirMemberView
                key={member.id}
                member={member}
                index={index}
                input={state}
                beatId={beatId}
              />
            ))}
          </div>
        </div>
      </section>

      <section className="control-strip" aria-label="合唱团控制台">
        <div className="button-row">
          <button
            className="primary-button"
            type="button"
            onClick={isMicrophoneMode ? pause : startMicrophone}
            aria-label={isMicrophoneMode ? "停止收音" : "开始收音"}
          >
            {isMicrophoneMode ? <Square size={18} /> : <Play size={18} />}
            {isMicrophoneMode ? "停止" : "开始"}
          </button>
        </div>

        <div className="meter-block">
          <span>声音强度</span>
          <div className="meter" aria-hidden="true">
            <div style={{ width: `${Math.round(state.volume * 100)}%` }} />
          </div>
          <strong>{Math.round(state.volume * 100)}</strong>
        </div>

        <label className="sensitivity">
          <span>灵敏度</span>
          <input
            type="range"
            min="0.25"
            max="1.4"
            step="0.01"
            value={sensitivity}
            onChange={(event) => setSensitivity(Number(event.target.value))}
          />
        </label>
      </section>
    </main>
  );
}

function ChoirMemberView({
  member,
  index,
  input,
  beatId,
}: {
  member: ChoirMember;
  index: number;
  input: ChoirInputState;
  beatId: number;
}) {
  const voiceLevel = input.voiceLevels[member.id];
  const isSinging = voiceLevel > 0.06;
  const isFeatured = input.activePart === member.id;
  const peak = isSinging ? input.peakStrength : 0;
  const idleEnergy = input.isActive ? 0.025 : 0.016;
  const energy = Math.max(idleEnergy, voiceLevel);
  const syncedMouth = clamp01(0.18 + ((input.smoothedVolume - soundGate) / 0.44) * 0.78 + input.peakStrength * 0.22);
  const mouth = isSinging ? syncedMouth : 0;
  const mouthShape = isSinging ? input.mouthShape : "closed";
  const delay = index * 0.11;
  const tempo = 1.35 - energy * 0.8;
  const memberStyle = {
    "--accent": member.accent,
    "--body": member.body,
    "--hair": member.hair,
    "--energy-local": energy,
    "--mouth": mouth,
    "--peak-local": peak,
    "--delay": `${delay}s`,
    "--tempo": `${Math.max(0.5, tempo)}s`,
    "--scale-local": member.scale,
  } as React.CSSProperties;

  return (
    <article
      className={`choir-member ${member.id} ${isSinging ? "is-singing" : ""} ${isFeatured ? "is-featured" : ""} ${peak > 0 ? "is-peaking" : ""}`}
      style={memberStyle}
      data-beat={beatId}
      aria-label={`${member.name}，${member.role}`}
    >
      <ChoirPerson member={member} mouthShape={mouthShape} mouth={mouth} />
      <div className="member-caption">
        <strong>{member.name}</strong>
        <span>{member.role}</span>
      </div>
    </article>
  );
}

function ChoirPerson({ member, mouthShape, mouth }: { member: ChoirMember; mouthShape: MouthShape; mouth: number }) {
  return (
    <svg className="choir-person" viewBox="0 0 220 220" role="img" aria-hidden="true">
      <g className="shadow">
        <ellipse cx="112" cy="202" rx="58" ry="10" />
      </g>
      <g className="person-body">
        <path className="leg left-leg" d="M92 137 C84 154 79 169 75 192" />
        <path className="leg right-leg" d="M122 137 C130 154 136 171 143 192" />
        <path className="shoe left-shoe" d="M65 193 C76 187 83 190 87 198" />
        <path className="shoe right-shoe" d="M133 197 C143 187 152 188 157 195" />
        <path className="torso" d="M83 82 C103 65 132 70 142 98 C151 126 133 148 108 146 C80 144 68 104 83 82Z" />
        <path className="collar" d="M97 86 C105 97 116 97 125 86" />
        <path className="badge" d="M129 107 C139 104 145 111 143 121 C134 125 126 119 129 107Z" />
        <g className="head-group">
          <path className="neck" d="M105 79 C106 86 115 87 118 79" />
          <circle className="head" cx="111" cy="53" r="30" />
          <HairShape part={member.id} />
          <path className="face eyes" d="M97 51 C101 47 106 48 108 53 M119 52 C123 48 128 49 130 54" />
          <Mouth shape={mouthShape} openness={mouth} />
        </g>
      </g>
      <g className="arms">
        <path className="arm left-arm" d="M88 96 C67 105 55 121 49 141" />
        <path className="arm right-arm" d="M135 96 C157 105 170 121 177 141" />
        <circle className="hand left-hand" cx="49" cy="141" r="7" />
        <circle className="hand right-hand" cx="177" cy="141" r="7" />
      </g>
      <g className="song-lines">
        <path d="M39 59 C26 66 23 80 31 89" />
        <path d="M181 57 C196 66 199 82 190 92" />
        <path d="M105 15 C114 7 126 8 134 18" />
      </g>
    </svg>
  );
}

function Mouth({ shape, openness }: { shape: MouthShape; openness: number }) {
  const mouthStyle = { "--mouth": openness } as React.CSSProperties;

  if (shape === "closed") {
    return <path className="mouth mouth-closed" style={mouthStyle} d="M103 67 C109 70 118 70 124 67" />;
  }

  if (shape === "wide") {
    return <path className="mouth mouth-wide" style={mouthStyle} d="M99 65 C106 60 121 60 128 65 C122 73 106 73 99 65Z" />;
  }

  if (shape === "round") {
    return <path className="mouth mouth-round" style={mouthStyle} d="M105 65 C105 57 121 57 122 66 C122 76 105 76 105 65Z" />;
  }

  return <path className="mouth mouth-open" style={mouthStyle} d="M102 64 C107 58 120 58 124 64 C127 75 103 76 102 64Z" />;
}

function HairShape({ part }: { part: VoicePart }) {
  if (part === "low") {
    return <path className="hair" d="M84 47 C88 29 102 19 120 22 C139 25 148 43 139 62 C130 49 110 40 84 47Z" />;
  }

  if (part === "high") {
    return <path className="hair" d="M85 44 C93 24 113 20 125 31 C133 24 143 31 139 44 C135 57 119 38 85 44Z" />;
  }

  return <path className="hair" d="M85 43 C91 25 113 19 130 30 C142 39 143 54 136 65 C129 45 108 35 85 43Z" />;
}

export { App };
