import React, { useEffect, useRef, useState } from 'react';
import { Personality } from '../types';
import {
  base64ToUint8Array,
  createInitialNoiseGateState,
  createPcmBlob,
  decodeAudioData,
  processNoiseGateFrame,
  type NoiseGateState,
} from '../services/audioUtils';
import Visualizer from './Visualizer';

interface LiveGameProps {
  topic: string;
  personality: Personality;
  onEndGame: () => void;
}

type InputMode = 'auto' | 'ptt';
type VerdictType = 'correct' | 'incorrect' | 'unclear';

interface TranscriptEntry {
  id: number;
  speaker: 'host' | 'you';
  text: string;
}

interface VerdictFeedback {
  verdict: VerdictType;
  heardUserSpeech: string;
  expectedAnswer: string;
  wasOverridden?: boolean;
}

const ECHO_TAIL_MS = 350;

const LiveGame: React.FC<LiveGameProps> = ({ topic, personality, onEndGame }) => {
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [micActive, setMicActive] = useState(true);
  const [inputMode, setInputMode] = useState<InputMode>('auto');
  const [isPushToTalkHeld, setIsPushToTalkHeld] = useState(false);
  const [isHostSpeaking, setIsHostSpeaking] = useState(false);
  const [isSpeechDetected, setIsSpeechDetected] = useState(false);

  // Score & verdict state from server
  const [score, setScore] = useState(0);
  const [correctCount, setCorrectCount] = useState(0);
  const [questionCount, setQuestionCount] = useState(0);
  const [lastVerdict, setLastVerdict] = useState<VerdictFeedback | null>(null);

  // Live transcript state
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const nextTranscriptIdRef = useRef(1);

  // Refs for audio callbacks (avoid stale closures in onaudioprocess)
  const micActiveRef = useRef(true);
  const inputModeRef = useRef<InputMode>('auto');
  const isPushToTalkHeldRef = useRef(false);
  const isHostSpeakingRef = useRef(false);
  const hostSpeechEndedAtRef = useRef<number>(0);
  const noiseGateStateRef = useRef<NoiseGateState>(createInitialNoiseGateState());
  const wsRef = useRef<WebSocket | null>(null);

  // Audio Refs
  const inputContextRef = useRef<AudioContext | null>(null);
  const outputContextRef = useRef<AudioContext | null>(null);
  const inputAnalyserRef = useRef<AnalyserNode | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);

  // Playback queue cursor
  const nextStartTimeRef = useRef<number>(0);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());

  useEffect(() => {
    micActiveRef.current = micActive;
  }, [micActive]);

  useEffect(() => {
    inputModeRef.current = inputMode;
    noiseGateStateRef.current = createInitialNoiseGateState();
    setIsSpeechDetected(false);
  }, [inputMode]);

  useEffect(() => {
    isPushToTalkHeldRef.current = isPushToTalkHeld;
  }, [isPushToTalkHeld]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [transcript]);

  const signalAudioStreamEnd = () => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'audioStreamEnd' }));
    }
  };

  const appendTranscriptChunk = (speaker: 'host' | 'you', chunk: string) => {
    const cleaned = chunk;
    if (!cleaned.trim()) return;
    setTranscript((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.speaker === speaker) {
        const updated = [...prev];
        updated[updated.length - 1] = { ...last, text: `${last.text}${cleaned}` };
        return updated;
      }
      const id = nextTranscriptIdRef.current++;
      const next = [...prev, { id, speaker, text: cleaned.trimStart() }];
      return next.slice(-12);
    });
  };

  // Support Spacebar for Hold-to-Answer mode
  useEffect(() => {
    if (inputMode !== 'ptt' || !connected) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        setIsPushToTalkHeld(true);
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        e.preventDefault();
        setIsPushToTalkHeld(false);
        signalAudioStreamEnd();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [inputMode, connected]);

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let stream: MediaStream | null = null;
    let scriptProcessor: ScriptProcessorNode | null = null;
    let source: MediaStreamAudioSourceNode | null = null;

    const startSession = async () => {
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

        // Initialize Audio Contexts (16kHz target input, 24kHz output)
        inputContextRef.current = new AudioCtx({ sampleRate: 16000 });
        outputContextRef.current = new AudioCtx({ sampleRate: 24000 });

        if (inputContextRef.current.state === 'suspended') {
          inputContextRef.current.resume().catch(() => {});
        }
        if (outputContextRef.current.state === 'suspended') {
          outputContextRef.current.resume().catch(() => {});
        }

        // Setup Analysers for Visualizer
        inputAnalyserRef.current = inputContextRef.current.createAnalyser();
        outputAnalyserRef.current = outputContextRef.current.createAnalyser();

        // Get Microphone with explicit echo cancellation & noise suppression
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${wsProtocol}//${window.location.host}/api/live`);
        wsRef.current = ws;

        ws.onopen = () => {
          if (cancelled || !ws) return;
          ws.send(
            JSON.stringify({
              type: 'start',
              topic,
              personalityId: personality.id,
            }),
          );
        };

        ws.onmessage = async (event) => {
          if (cancelled) return;
          let msg: {
            type?: string;
            data?: string;
            message?: string;
            text?: string;
            verdict?: VerdictType;
            wasOverridden?: boolean;
            heardUserSpeech?: string;
            expectedAnswer?: string;
            score?: number;
            correctCount?: number;
            questionCount?: number;
          };
          try {
            msg = JSON.parse(event.data);
          } catch {
            return;
          }

          if (msg.type === 'ready') {
            setConnected(true);

            if (!inputContextRef.current || !stream || !ws) return;

            const actualInputSampleRate = inputContextRef.current.sampleRate;

            // Input Audio Pipeline (2048 samples ≈ 128ms at 16kHz for snappy VAD)
            source = inputContextRef.current.createMediaStreamSource(stream);
            scriptProcessor = inputContextRef.current.createScriptProcessor(2048, 1, 1);

            scriptProcessor.onaudioprocess = (e) => {
              if (!ws || ws.readyState !== WebSocket.OPEN) return;

              const mode = inputModeRef.current;
              const isAllowedByControl =
                mode === 'ptt' ? isPushToTalkHeldRef.current : micActiveRef.current;

              if (!isAllowedByControl) {
                setIsSpeechDetected(false);
                return;
              }

              const inputData = e.inputBuffer.getChannelData(0);
              const withinEchoTail =
                isHostSpeakingRef.current || Date.now() - hostSpeechEndedAtRef.current < ECHO_TAIL_MS;

              const decision = processNoiseGateFrame(inputData, noiseGateStateRef.current, {
                suppressForEcho: mode === 'auto' && withinEchoTail,
                bypassGate: mode === 'ptt',
              });

              noiseGateStateRef.current = decision.nextState;
              setIsSpeechDetected(decision.isSpeechActive);

              if (!decision.shouldSend) return;

              for (const frame of decision.framesToSend) {
                const pcmBlob = createPcmBlob(frame, actualInputSampleRate);
                ws.send(JSON.stringify({ type: 'audio', data: pcmBlob.data }));
              }
            };

            source.connect(inputAnalyserRef.current!);
            inputAnalyserRef.current!.connect(scriptProcessor);
            scriptProcessor.connect(inputContextRef.current.destination);
            return;
          }

          if (msg.type === 'audio' && msg.data && outputContextRef.current) {
            const ctx = outputContextRef.current;
            if (ctx.state === 'suspended') {
              ctx.resume().catch(() => {});
            }

            // Decode 24kHz raw PCM
            const audioBuffer = await decodeAudioData(base64ToUint8Array(msg.data), ctx, 24000, 1);

            if (cancelled) return;

            // Schedule Gapless Playback
            const sourceNode = ctx.createBufferSource();
            sourceNode.buffer = audioBuffer;
            sourceNode.connect(ctx.destination);

            // Connect to visualizer
            if (outputAnalyserRef.current) {
              sourceNode.connect(outputAnalyserRef.current);
            }

            const currentTime = ctx.currentTime;
            if (nextStartTimeRef.current < currentTime) {
              nextStartTimeRef.current = currentTime;
            }

            sourceNode.start(nextStartTimeRef.current);
            nextStartTimeRef.current += audioBuffer.duration;

            sourcesRef.current.add(sourceNode);
            isHostSpeakingRef.current = true;
            setIsHostSpeaking(true);

            sourceNode.onended = () => {
              sourcesRef.current.delete(sourceNode);
              if (sourcesRef.current.size === 0) {
                isHostSpeakingRef.current = false;
                hostSpeechEndedAtRef.current = Date.now();
                setIsHostSpeaking(false);
              }
            };
            return;
          }

          if (msg.type === 'inputTranscript' && msg.text) {
            appendTranscriptChunk('you', msg.text);
            return;
          }

          if (msg.type === 'outputTranscript' && msg.text) {
            appendTranscriptChunk('host', msg.text);
            return;
          }

          if (msg.type === 'verdict' && msg.verdict) {
            if (typeof msg.score === 'number') setScore(msg.score);
            if (typeof msg.correctCount === 'number') setCorrectCount(msg.correctCount);
            if (typeof msg.questionCount === 'number') setQuestionCount(msg.questionCount);
            setLastVerdict({
              verdict: msg.verdict,
              heardUserSpeech: msg.heardUserSpeech || '',
              expectedAnswer: msg.expectedAnswer || '',
              wasOverridden: msg.wasOverridden,
            });
            return;
          }

          if (msg.type === 'interrupted') {
            sourcesRef.current.forEach((s) => {
              try {
                s.stop();
              } catch {
                // Ignore stop errors
              }
            });
            sourcesRef.current.clear();
            nextStartTimeRef.current = 0;
            isHostSpeakingRef.current = false;
            setIsHostSpeaking(false);
            return;
          }

          if (msg.type === 'error') {
            setError(msg.message || 'Connection error. Please restart.');
            return;
          }

          if (msg.type === 'closed') {
            setConnected(false);
          }
        };

        ws.onclose = () => {
          if (!cancelled) {
            setConnected(false);
          }
        };

        ws.onerror = (err) => {
          console.error(err);
          if (!cancelled) {
            setError('Connection error. Please restart.');
          }
        };
      } catch (e) {
        console.error(e);
        if (!cancelled) {
          setError('Microphone access or connection failed. Please allow microphone access and retry.');
        }
      }
    };

    startSession();

    return () => {
      cancelled = true;
      wsRef.current = null;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
      stream?.getTracks().forEach((t) => t.stop());
      scriptProcessor?.disconnect();
      source?.disconnect();
      inputContextRef.current?.close();
      outputContextRef.current?.close();
      sourcesRef.current.forEach((s) => {
        try {
          s.stop();
        } catch {
          // Ignore stop errors
        }
      });
      sourcesRef.current.clear();
    };
  }, [topic, personality]);

  const toggleMic = () => {
    setMicActive((prev) => {
      const next = !prev;
      if (!next) {
        signalAudioStreamEnd();
        noiseGateStateRef.current = createInitialNoiseGateState();
        setIsSpeechDetected(false);
      }
      return next;
    });
  };

  const handlePttStart = () => {
    setIsPushToTalkHeld(true);
  };

  const handlePttEnd = () => {
    if (isPushToTalkHeldRef.current) {
      setIsPushToTalkHeld(false);
      signalAudioStreamEnd();
    }
  };

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-8 text-center">
        <div className="text-red-400 text-xl mb-4" role="alert">
          {error}
        </div>
        <button
          type="button"
          onClick={onEndGame}
          className="px-6 py-2 bg-slate-700 hover:bg-slate-600 rounded-lg transition"
        >
          Return to Menu
        </button>
      </div>
    );
  }

  const micStatusLabel =
    inputMode === 'ptt'
      ? isPushToTalkHeld
        ? 'Recording'
        : 'Hold to Talk'
      : !micActive
        ? 'Muted'
        : isHostSpeaking
          ? 'Paused (Host Speaking)'
          : isSpeechDetected
            ? 'Hearing You'
            : 'Listening';

  const micVisualizerActive =
    inputMode === 'ptt' ? isPushToTalkHeld : micActive && !isHostSpeaking;

  return (
    <div className="flex flex-col items-center justify-between py-6 px-4 max-w-2xl mx-auto space-y-6">
      {/* Header & Live Scoreboard */}
      <div className="w-full flex flex-col sm:flex-row items-center justify-between gap-4 p-4 bg-slate-800/90 rounded-2xl border border-slate-700">
        <div className="text-center sm:text-left">
          <div className="inline-flex items-center gap-2 px-2.5 py-0.5 bg-red-900/50 text-red-400 text-xs font-bold rounded-full border border-red-500/50 mb-1">
            <span className="w-2 h-2 rounded-full bg-red-400 animate-pulse" />
            LIVE VOICE
          </div>
          <h2 className="text-2xl font-bold text-transparent bg-clip-text bg-gradient-to-r from-purple-400 to-pink-400">
            {personality.name}
          </h2>
          <p className="text-sm text-slate-400">Topic: {topic}</p>
        </div>

        <div className="text-center sm:text-right">
          <div className="text-3xl font-mono font-bold text-purple-400" data-testid="live-score">
            {score} PTS
          </div>
          <div className="text-xs text-slate-400">
            {correctCount} / {questionCount} Correct
          </div>
        </div>
      </div>

      {/* Latest Verdict Banner */}
      {lastVerdict && (
        <div
          className={`w-full px-4 py-3 rounded-xl border text-sm flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 ${
            lastVerdict.verdict === 'correct'
              ? 'bg-emerald-950/60 border-emerald-500/50 text-emerald-200'
              : lastVerdict.verdict === 'incorrect'
                ? 'bg-rose-950/60 border-rose-500/50 text-rose-200'
                : 'bg-amber-950/60 border-amber-500/50 text-amber-200'
          }`}
          data-testid="live-verdict"
        >
          <div className="font-semibold">
            {lastVerdict.verdict === 'correct'
              ? 'Correct (+100 PTS)'
              : lastVerdict.verdict === 'incorrect'
                ? `Incorrect — Answer: ${lastVerdict.expectedAnswer || 'See host'}`
                : "Didn't catch a clear answer — speak your answer clearly"}
          </div>
          {lastVerdict.heardUserSpeech && (
            <div className="text-xs opacity-80">
              Heard: &ldquo;{lastVerdict.heardUserSpeech}&rdquo;
            </div>
          )}
        </div>
      )}

      {/* Audio Visualizers */}
      <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-2 p-3 rounded-xl bg-slate-800/50 border border-slate-700/70">
          <div className="flex items-center justify-between gap-2 text-xs text-slate-400 uppercase tracking-wider">
            <span className="shrink-0">Host Audio</span>
            <span className={`truncate ${isHostSpeaking ? 'text-purple-400 font-semibold' : 'text-slate-500'}`}>
              {isHostSpeaking ? 'Speaking' : 'Waiting'}
            </span>
          </div>
          <Visualizer analyser={outputAnalyserRef.current} isActive={true} color="#a855f7" />
        </div>

        <div className="space-y-2 p-3 rounded-xl bg-slate-800/50 border border-slate-700/70">
          <div className="flex items-center justify-between gap-2 text-xs text-slate-400 uppercase tracking-wider">
            <span className="shrink-0">Your Mic</span>
            <span className={`truncate ${isSpeechDetected ? 'text-emerald-400 font-semibold' : 'text-slate-400'}`}>
              {micStatusLabel}
            </span>
          </div>
          <Visualizer analyser={inputAnalyserRef.current} isActive={micVisualizerActive} color="#22c55e" />
        </div>
      </div>

      {/* Live Transcript */}
      <div className="w-full bg-slate-900/70 border border-slate-800 rounded-xl p-4 h-40 overflow-y-auto space-y-2 text-sm">
        {transcript.length === 0 ? (
          <p className="text-slate-500 text-center italic mt-10">
            Waiting for the host to ask the first question...
          </p>
        ) : (
          transcript.map((entry) => (
            <div
              key={entry.id}
              className={`flex gap-2 ${entry.speaker === 'you' ? 'text-emerald-300' : 'text-slate-200'}`}
            >
              <span className="font-semibold shrink-0">
                {entry.speaker === 'you' ? 'You (heard):' : 'Host:'}
              </span>
              <span className="break-words">{entry.text}</span>
            </div>
          ))
        )}
        <div ref={transcriptEndRef} />
      </div>

      {/* Input Mode Switcher */}
      <div className="flex items-center gap-2 p-1 bg-slate-800 rounded-xl border border-slate-700">
        <button
          type="button"
          onClick={() => setInputMode('auto')}
          aria-pressed={inputMode === 'auto'}
          className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition ${
            inputMode === 'auto'
              ? 'bg-purple-600 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Auto-Listen
        </button>
        <button
          type="button"
          onClick={() => setInputMode('ptt')}
          aria-pressed={inputMode === 'ptt'}
          className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition ${
            inputMode === 'ptt'
              ? 'bg-purple-600 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Hold to Answer
        </button>
      </div>

      {/* Controls */}
      <div className="flex items-center gap-6">
        {inputMode === 'auto' ? (
          <button
            type="button"
            onClick={toggleMic}
            aria-label={micActive ? 'Mute microphone' : 'Unmute microphone'}
            className={`px-6 py-4 rounded-full font-semibold transition-all duration-200 ${
              micActive
                ? 'bg-slate-700 hover:bg-slate-600 text-white'
                : 'bg-red-500 hover:bg-red-600 text-white'
            }`}
          >
            {micActive ? 'Mute Mic' : 'Unmute Mic'}
          </button>
        ) : (
          <button
            type="button"
            onMouseDown={handlePttStart}
            onMouseUp={handlePttEnd}
            onMouseLeave={handlePttEnd}
            onTouchStart={handlePttStart}
            onTouchEnd={handlePttEnd}
            aria-label="Hold to answer"
            className={`px-8 py-4 rounded-full font-bold transition-all duration-150 select-none ${
              isPushToTalkHeld
                ? 'bg-emerald-500 text-slate-950 scale-105 shadow-lg shadow-emerald-500/30'
                : 'bg-slate-700 hover:bg-slate-600 text-white'
            }`}
          >
            {isPushToTalkHeld ? 'Listening... Release to Send' : 'Hold to Answer (Space)'}
          </button>
        )}

        <button
          type="button"
          onClick={onEndGame}
          className="px-6 py-4 rounded-full bg-red-900/80 hover:bg-red-800 text-red-200 border border-red-700 font-semibold transition"
        >
          Hang Up
        </button>
      </div>

      {!connected && !error && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50 backdrop-blur-sm">
          <div className="text-center">
            <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-500 mx-auto mb-4"></div>
            <p className="text-white">Connecting to Host...</p>
          </div>
        </div>
      )}
    </div>
  );
};

export default LiveGame;
