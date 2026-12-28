export const LIVE_INPUT_SAMPLE_RATE = 16000;
export const DEFAULT_NOISE_GATE_THRESHOLD = 0.015;
export const DEFAULT_GATE_HOLD_FRAMES = 6; // ~768ms at 2048 samples / 16kHz
export const DEFAULT_SILENCE_TAIL_FRAMES = 10; // ~1.28s of digital silence for VAD end-of-speech

export interface NoiseGateState {
  holdFramesRemaining: number;
  silenceTailFramesRemaining: number;
  previousFrame: Float32Array | null;
}

export interface NoiseGateDecision {
  shouldSend: boolean;
  /** Frames to transmit in order (may include 1 pre-roll frame on speech onset). */
  framesToSend: Float32Array[];
  isSpeechActive: boolean;
  rms: number;
  nextState: NoiseGateState;
}

export function createInitialNoiseGateState(): NoiseGateState {
  return {
    holdFramesRemaining: 0,
    silenceTailFramesRemaining: 0,
    previousFrame: null,
  };
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export async function decodeAudioData(
  data: Uint8Array,
  ctx: AudioContext,
  sampleRate: number = 24000,
  numChannels: number = 1,
): Promise<AudioBuffer> {
  const dataInt16 = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 2));
  const frameCount = Math.floor(dataInt16.length / numChannels);
  const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);

  for (let channel = 0; channel < numChannels; channel++) {
    const channelData = buffer.getChannelData(channel);
    for (let i = 0; i < frameCount; i++) {
      // Convert Int16 to Float32 [-1.0, 1.0]
      channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
    }
  }
  return buffer;
}

/**
 * Resamples mono Float32 PCM audio from `fromRate` to `toRate`.
 * Uses box-averaging when downsampling to reduce aliasing and linear interpolation when upsampling.
 */
export function resampleFloat32(
  input: Float32Array,
  fromRate: number,
  toRate: number = LIVE_INPUT_SAMPLE_RATE,
): Float32Array {
  if (input.length === 0 || !Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) {
    return input;
  }
  if (Math.round(fromRate) === Math.round(toRate)) {
    return input;
  }

  const ratio = fromRate / toRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  if (ratio > 1) {
    // Downsampling: average the input window corresponding to each output sample
    for (let i = 0; i < outputLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) {
        sum += input[j];
      }
      output[i] = sum / (end - start);
    }
  } else {
    // Upsampling: linear interpolation
    for (let i = 0; i < outputLength; i++) {
      const srcIdx = i * ratio;
      const idx0 = Math.floor(srcIdx);
      const idx1 = Math.min(input.length - 1, idx0 + 1);
      const frac = srcIdx - idx0;
      output[i] = input[idx0] * (1 - frac) + input[idx1] * frac;
    }
  }

  return output;
}

/**
 * Converts normalized Float32 samples [-1.0, 1.0] to signed 16-bit PCM without overflow at +1.0.
 */
export function float32ToInt16(data: Float32Array): Int16Array {
  const int16 = new Int16Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const clamped = Math.max(-1, Math.min(1, data[i]));
    int16[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return int16;
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Pure noise gate + echo suppression state machine for streaming mic audio to Gemini Live.
 * - Suppresses microphone frames while host audio is actively playing (in auto-listen mode) to stop speaker echo.
 * - Drops quiet background hum / ambient noise below `rmsThreshold`.
 * - Prepends 1 pre-roll frame on speech onset so initial consonants are preserved.
 * - Emits pure digital silence frames after speech ends so Gemini Live's server VAD cleanly commits end-of-speech.
 */
export function processNoiseGateFrame(
  rawSamples: Float32Array,
  state: NoiseGateState,
  options: {
    rmsThreshold?: number;
    holdFrames?: number;
    silenceTailFrames?: number;
    suppressForEcho?: boolean;
    bypassGate?: boolean;
  } = {},
): NoiseGateDecision {
  const rmsThreshold = options.rmsThreshold ?? DEFAULT_NOISE_GATE_THRESHOLD;
  const holdFrames = options.holdFrames ?? DEFAULT_GATE_HOLD_FRAMES;
  const silenceTailFrames = options.silenceTailFrames ?? DEFAULT_SILENCE_TAIL_FRAMES;
  const suppressForEcho = options.suppressForEcho ?? false;
  const bypassGate = options.bypassGate ?? false;

  const rms = computeRms(rawSamples);
  const frameCopy = new Float32Array(rawSamples);

  if (suppressForEcho) {
    // If speech was just active before host started speaking, finish cleanly; otherwise drop echo completely.
    return {
      shouldSend: false,
      framesToSend: [],
      isSpeechActive: false,
      rms,
      nextState: {
        holdFramesRemaining: 0,
        silenceTailFramesRemaining: 0,
        previousFrame: null,
      },
    };
  }

  if (bypassGate) {
    return {
      shouldSend: true,
      framesToSend: [frameCopy],
      isSpeechActive: true,
      rms,
      nextState: {
        holdFramesRemaining: holdFrames,
        silenceTailFramesRemaining: silenceTailFrames,
        previousFrame: frameCopy,
      },
    };
  }

  const aboveThreshold = rms >= rmsThreshold;

  if (aboveThreshold) {
    const wasIdle = state.holdFramesRemaining === 0 && state.silenceTailFramesRemaining === 0;
    const framesToSend: Float32Array[] = [];
    if (wasIdle && state.previousFrame) {
      framesToSend.push(state.previousFrame);
    }
    framesToSend.push(frameCopy);

    return {
      shouldSend: true,
      framesToSend,
      isSpeechActive: true,
      rms,
      nextState: {
        holdFramesRemaining: holdFrames,
        silenceTailFramesRemaining: silenceTailFrames,
        previousFrame: frameCopy,
      },
    };
  }

  if (state.holdFramesRemaining > 0) {
    // Keep sending real audio during hangover so pauses between syllables aren't clipped
    return {
      shouldSend: true,
      framesToSend: [frameCopy],
      isSpeechActive: true,
      rms,
      nextState: {
        holdFramesRemaining: state.holdFramesRemaining - 1,
        silenceTailFramesRemaining: state.silenceTailFramesRemaining,
        previousFrame: frameCopy,
      },
    };
  }

  if (state.silenceTailFramesRemaining > 0) {
    // Send clean digital silence so Gemini Live's server-side VAD detects end-of-speech
    const zeroFrame = new Float32Array(rawSamples.length);
    return {
      shouldSend: true,
      framesToSend: [zeroFrame],
      isSpeechActive: false,
      rms,
      nextState: {
        holdFramesRemaining: 0,
        silenceTailFramesRemaining: state.silenceTailFramesRemaining - 1,
        previousFrame: frameCopy,
      },
    };
  }

  return {
    shouldSend: false,
    framesToSend: [],
    isSpeechActive: false,
    rms,
    nextState: {
      holdFramesRemaining: 0,
      silenceTailFramesRemaining: 0,
      previousFrame: frameCopy,
    },
  };
}

export function createPcmBlob(
  data: Float32Array,
  inputSampleRate: number = LIVE_INPUT_SAMPLE_RATE,
): { data: string; mimeType: string } {
  const resampled = resampleFloat32(data, inputSampleRate, LIVE_INPUT_SAMPLE_RATE);
  const int16 = float32ToInt16(resampled);
  return {
    data: arrayBufferToBase64(int16.buffer as ArrayBuffer),
    mimeType: `audio/pcm;rate=${LIVE_INPUT_SAMPLE_RATE}`,
  };
}
