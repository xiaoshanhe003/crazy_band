import { Mic, MicOff, Pause, Radio } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

type InputMode = "idle" | "microphone" | "demo";
type MusicianKind = "drums" | "guitar" | "bass" | "keys";
type MemberLevels = Record<MusicianKind, number>;

type BandInputState = {
  volume: number;
  smoothedVolume: number;
  peak: boolean;
  peakStrength: number;
  soundDurationMs: number;
  stability: number;
  memberLevels: MemberLevels;
  isActive: boolean;
  mode: InputMode;
  error?: string;
};

type AudioRuntime = {
  context: AudioContext;
  analyser: AnalyserNode;
  stream: MediaStream;
  data: Uint8Array;
  animationId: number;
};

const idleState: BandInputState = {
  volume: 0,
  smoothedVolume: 0,
  peak: false,
  peakStrength: 0,
  soundDurationMs: 0,
  stability: 0,
  memberLevels: {
    drums: 0,
    guitar: 0,
    bass: 0,
    keys: 0,
  },
  isActive: false,
  mode: "idle",
};

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const soundGate = 0.055;

function useBandInput() {
  const [sensitivity, setSensitivity] = useState(1.25);
  const [state, setState] = useState<BandInputState>(idleState);
  const runtimeRef = useRef<AudioRuntime | null>(null);
  const demoFrameRef = useRef(0);
  const smoothRef = useRef(0);
  const historyRef = useRef<number[]>([]);
  const audibleSinceRef = useRef<number | null>(null);
  const lastAudibleAtRef = useRef(0);
  const lastPeakAtRef = useRef(0);
  const peakUntilRef = useRef(0);
  const peakStrengthRef = useRef(0);
  const sensitivityRef = useRef(sensitivity);

  useEffect(() => {
    sensitivityRef.current = sensitivity;
  }, [sensitivity]);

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
    stopRuntime();
    stopDemo();
    smoothRef.current = 0;
    historyRef.current = [];
    audibleSinceRef.current = null;
    lastAudibleAtRef.current = 0;
    peakUntilRef.current = 0;
    peakStrengthRef.current = 0;
    setState(idleState);
  };

  useEffect(() => pause, []);

  const getMemberLevels = (volume: number, smoothedVolume: number, soundDurationMs: number, stability: number, peak: boolean): MemberLevels => {
    const singingEnergy = clamp01((smoothedVolume - soundGate) / 0.42);
    const isLoud = smoothedVolume > 0.68 || volume > 0.78;
    const hasSound = soundDurationMs > 0;
    const guitarProgress = clamp01((soundDurationMs - 350) / 280);
    const bassProgress = clamp01((soundDurationMs - 750) / 360);
    const keysProgress = clamp01((soundDurationMs - 1200) / 420);
    const bassStable = stability > 0.54 || isLoud;
    const keysStable = stability > 0.62 && smoothedVolume > 0.14;

    return {
      drums: hasSound || peak ? clamp01(0.38 + volume * 0.72 + (peak ? 0.35 : 0)) : 0,
      guitar: hasSound && guitarProgress > 0 ? clamp01((0.28 + singingEnergy * 0.72) * guitarProgress) : 0,
      bass: hasSound && bassStable && bassProgress > 0 ? clamp01((0.2 + singingEnergy * 0.8) * bassProgress) : 0,
      keys: hasSound && keysStable && keysProgress > 0 ? clamp01((0.16 + singingEnergy * 0.84) * keysProgress) : 0,
    };
  };

  const pushFrame = (rawVolume: number, mode: Exclude<InputMode, "idle">, forcedPeak = false) => {
    const sensitivityValue = sensitivityRef.current;
    const volume = clamp01(rawVolume * (0.65 + sensitivityValue * 1.55));
    const previousSmooth = smoothRef.current;
    const smoothedVolume = volume > soundGate ? previousSmooth * 0.78 + volume * 0.22 : 0;
    smoothRef.current = smoothedVolume;

    const history = historyRef.current;
    history.push(volume);
    if (history.length > 38) history.shift();

    const average = history.reduce((sum, item) => sum + item, 0) / Math.max(1, history.length);
    const variance = history.reduce((sum, item) => sum + (item - average) ** 2, 0) / Math.max(1, history.length);
    const deviation = Math.sqrt(variance);
    const stability = clamp01(1 - deviation / Math.max(average, 0.08));
    const now = performance.now();
    const threshold = 0.1 + (1.25 - sensitivityValue) * 0.13;
    const isOnset = volume > threshold && volume > average * 1.62 && now - lastPeakAtRef.current > 130;
    const detectedPeak = forcedPeak || isOnset;

    if (volume > soundGate) {
      if (audibleSinceRef.current === null || now - lastAudibleAtRef.current > 120) {
        audibleSinceRef.current = now;
      }
      lastAudibleAtRef.current = now;
    } else if (now - lastAudibleAtRef.current > 120) {
      audibleSinceRef.current = null;
      peakUntilRef.current = 0;
      peakStrengthRef.current = 0;
    }

    const audibleSince = audibleSinceRef.current;
    const hasSound = audibleSince !== null;
    const soundDurationMs = hasSound ? now - audibleSince : 0;

    if (detectedPeak && hasSound) {
      lastPeakAtRef.current = now;
      peakUntilRef.current = now + 210;
      peakStrengthRef.current = clamp01((volume - average) * 2.7 + 0.22);
    }

    const peak = now < peakUntilRef.current;
    const peakProgress = peak ? (peakUntilRef.current - now) / 210 : 0;
    const peakStrength = peak ? peakStrengthRef.current * Math.max(0.25, peakProgress) : 0;
    const memberLevels = getMemberLevels(volume, smoothedVolume, soundDurationMs, stability, peak);

    setState({
      volume,
      smoothedVolume,
      peak,
      peakStrength,
      soundDurationMs,
      stability,
      memberLevels,
      isActive: hasSound,
      mode,
    });
  };

  const startMicrophone = async () => {
    pause();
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
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      const context = new AudioContextClass();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.15;
      source.connect(analyser);

      const data = new Uint8Array(analyser.fftSize);
      const tick = () => {
        analyser.getByteTimeDomainData(data);

        let sum = 0;
        for (let index = 0; index < data.length; index += 1) {
          const centered = (data[index] - 128) / 128;
          sum += centered * centered;
        }

        const rms = Math.sqrt(sum / data.length);
        pushFrame(rms * 3.2, "microphone");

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
        animationId: requestAnimationFrame(tick),
      };
    } catch (error) {
      const isDenied = error instanceof DOMException && error.name === "NotAllowedError";
      setState({
        ...idleState,
        error: isDenied ? "麦克风未授权。可以允许权限后重试，或直接使用演示模式。" : "麦克风启动失败，可以先用演示模式。",
      });
    }
  };

  const startDemo = () => {
    pause();
    let phase = 0;
    let nextHitAt = performance.now() + 260;
    let phraseUntil = performance.now() + 2800;
    let silenceUntil = 0;
    const tick = () => {
      const now = performance.now();
      phase += 0.055;

      if (now > phraseUntil && silenceUntil === 0) {
        silenceUntil = now + 320;
      }

      const isSilent = silenceUntil > 0 && now < silenceUntil;
      if (silenceUntil > 0 && now >= silenceUntil) {
        silenceUntil = 0;
        phraseUntil = now + 2600 + Math.random() * 1800;
        nextHitAt = now + 260;
      }

      const pulse = Math.max(0, Math.sin(phase * 1.35));
      const wobble = Math.sin(phase * 0.34 + 1.2) * 0.035;
      const hit = !isSilent && now > nextHitAt;
      const hitBoost = hit ? 0.5 + Math.random() * 0.18 : 0;
      const base = isSilent ? 0 : 0.16 + pulse * 0.1 + wobble + hitBoost;

      if (hit) {
        nextHitAt = now + 420 + Math.random() * 620;
      }

      pushFrame(base, "demo", hit);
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

type Musician = {
  id: string;
  name: string;
  instrument: string;
  accent: string;
  body: string;
  kind: MusicianKind;
};

const musicians: Musician[] = [
  { id: "drummer", name: "鼓手", instrument: "破鼓", accent: "#ff5a3d", body: "#ffe0b8", kind: "drums" },
  { id: "guitarist", name: "吉他手", instrument: "歪吉他", accent: "#36a3ff", body: "#f9d2ff", kind: "guitar" },
  { id: "bassist", name: "贝斯手", instrument: "胖贝斯", accent: "#65c86b", body: "#d7e5ff", kind: "bass" },
  { id: "keyboardist", name: "键盘手", instrument: "小键盘", accent: "#ffce3d", body: "#dff8d7", kind: "keys" },
];

function App() {
  const { state, sensitivity, setSensitivity, startMicrophone, startDemo, pause } = useBandInput();
  const [beatId, setBeatId] = useState(0);

  useEffect(() => {
    if (state.peak) {
      setBeatId((value) => value + 1);
    }
  }, [state.peak]);

  const statusText = useMemo(() => {
    if (state.error) return state.error;
    if (state.mode === "microphone" && state.isActive) return "正在听声音";
    if (state.mode === "demo" && state.isActive) return "演示模式正在演奏";
    return "小乐队正在等你发出一点动静";
  }, [state.error, state.isActive, state.mode]);

  return (
    <main className="app-shell">
      <section className="stage-wrap" aria-label="声音驱动小乐队舞台">
        <div className="stage-topline">
          <div>
            <h1>潦草小乐队</h1>
            <p>{statusText}</p>
          </div>
          <div className={`mode-pill mode-${state.mode}`}>{state.mode === "demo" ? "演示" : state.mode === "microphone" ? "麦克风" : "待机"}</div>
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
          <div className="stage-floor" />
          <div className="band-line">
            {musicians.map((musician, index) => (
              <BandMember
                key={musician.id}
                musician={musician}
                index={index}
                input={state}
                beatId={beatId}
              />
            ))}
          </div>
        </div>
      </section>

      <section className="control-strip" aria-label="乐队控制台">
        <div className="button-row">
          <button className="primary-button" type="button" onClick={startMicrophone}>
            <Mic size={18} />
            开始听声音
          </button>
          <button className="ghost-button" type="button" onClick={startDemo}>
            <Radio size={18} />
            演示模式
          </button>
          <button className="ghost-button icon-only" type="button" onClick={pause} aria-label="暂停">
            {state.isActive ? <Pause size={18} /> : <MicOff size={18} />}
          </button>
        </div>

        <div className="meter-block">
          <span>输入强度</span>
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

function BandMember({
  musician,
  index,
  input,
  beatId,
}: {
  musician: Musician;
  index: number;
  input: BandInputState;
  beatId: number;
}) {
  const memberLevel = input.memberLevels[musician.kind];
  const isPlaying = memberLevel > 0.06;
  const peak = musician.kind === "drums" || isPlaying ? input.peakStrength : 0;
  const idleEnergy = input.isActive ? 0.03 : 0.018;
  const energy = Math.max(idleEnergy, memberLevel);
  const delay = index * 0.09;
  const tempo = 1.25 - energy * 0.72;
  const memberStyle = {
    "--accent": musician.accent,
    "--body": musician.body,
    "--energy-local": energy,
    "--peak-local": peak,
    "--delay": `${delay}s`,
    "--tempo": `${Math.max(0.48, tempo)}s`,
  } as React.CSSProperties;

  return (
    <article
      className={`band-member ${musician.kind} ${isPlaying ? "is-playing" : ""} ${peak > 0 ? "is-peaking" : ""}`}
      style={memberStyle}
      data-beat={beatId}
      aria-label={`${musician.name}，${musician.instrument}`}
    >
      <RoughMusician musician={musician} />
      <div className="member-caption">
        <strong>{musician.name}</strong>
        <span>{musician.instrument}</span>
      </div>
    </article>
  );
}

function RoughMusician({ musician }: { musician: Musician }) {
  const instrument = {
    drums: <Drums />,
    guitar: <Guitar />,
    bass: <Bass />,
    keys: <Keys />,
  }[musician.kind];

  return (
    <svg className="rough-person" viewBox="0 0 220 220" role="img" aria-hidden="true">
      <g className="shadow">
        <ellipse cx="112" cy="202" rx="62" ry="10" />
      </g>
      {instrument}
      <g className="person-body">
        <path className="leg left-leg" d="M92 137 C84 154 79 169 75 192" />
        <path className="leg right-leg" d="M122 137 C130 154 136 171 143 192" />
        <path className="shoe left-shoe" d="M65 193 C76 187 83 190 87 198" />
        <path className="shoe right-shoe" d="M133 197 C143 187 152 188 157 195" />
        <path className="torso" d="M87 80 C107 65 132 72 139 98 C144 118 132 144 107 145 C82 143 72 100 87 80Z" />
        <g className="head-group">
          <path className="neck" d="M105 78 C106 84 114 85 117 78" />
          <circle className="head" cx="111" cy="52" r="29" />
          <path className="hair" d="M87 42 C93 25 113 21 127 30 C139 38 142 51 135 63 C129 46 108 34 87 42Z" />
          <path className="face" d="M98 52 C102 48 106 49 108 53 M119 52 C123 48 127 49 129 53 M104 64 C112 70 120 68 126 62" />
        </g>
      </g>
      <g className="arms">
        <path className="arm left-arm" d="M88 93 C62 95 48 110 39 128" />
        <path className="arm right-arm" d="M134 95 C161 92 176 108 184 128" />
        <circle className="hand left-hand" cx="39" cy="128" r="7" />
        <circle className="hand right-hand" cx="184" cy="128" r="7" />
      </g>
      <g className="motion-lines">
        <path d="M41 48 C25 55 19 69 25 81" />
        <path d="M181 45 C197 55 201 69 194 82" />
        <path d="M105 13 C111 5 122 4 130 11" />
      </g>
    </svg>
  );
}

function Drums() {
  return (
    <g className="instrument drum-kit">
      <ellipse cx="77" cy="158" rx="31" ry="17" />
      <path d="M47 158 L50 188 M106 158 L103 188 M49 184 C64 195 91 195 104 184" />
      <ellipse cx="145" cy="156" rx="35" ry="20" />
      <path d="M111 156 L115 190 M178 156 L174 190 M116 184 C132 197 160 197 174 184" />
      <path className="cymbal" d="M35 117 C52 107 72 107 90 117 C70 123 53 124 35 117Z" />
      <path className="cymbal" d="M134 112 C155 102 180 103 198 114 C177 122 154 122 134 112Z" />
    </g>
  );
}

function Guitar() {
  return (
    <g className="instrument stringed guitar-shape">
      <path d="M66 131 C50 116 56 94 78 93 C86 74 113 76 120 98 C143 98 148 126 128 139 C108 153 82 147 66 131Z" />
      <path d="M112 102 L171 64" />
      <path d="M162 57 L184 47" />
      <path d="M77 120 C92 130 110 130 126 118" />
      <circle cx="95" cy="116" r="10" />
    </g>
  );
}

function Bass() {
  return (
    <g className="instrument stringed bass-shape">
      <path d="M70 133 C54 118 62 91 87 96 C98 73 128 81 127 108 C147 118 138 145 113 148 C94 151 81 143 70 133Z" />
      <path d="M116 105 L174 48" />
      <path d="M167 41 L190 31" />
      <path d="M86 117 C101 130 118 128 130 115" />
      <circle cx="102" cy="119" r="9" />
      <path d="M122 111 C139 91 154 76 176 50" />
    </g>
  );
}

function Keys() {
  return (
    <g className="instrument keyboard-shape">
      <path d="M54 132 L168 118 L182 153 L67 171 Z" />
      <path d="M65 141 L174 128" />
      <path d="M78 139 L83 164 M93 137 L98 162 M108 135 L113 160 M123 133 L128 158 M138 132 L143 156 M153 130 L158 154" />
      <path className="bell" d="M166 83 C183 73 198 85 193 103 C184 103 173 98 166 83Z" />
      <path className="bell-stick" d="M162 92 L133 124" />
    </g>
  );
}

export { App };
