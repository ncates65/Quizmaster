import { TriviaQuestion, Personality } from '../types';
import { base64ToUint8Array, decodeAudioData } from './audioUtils';

let sharedAudioContext: AudioContext | null = null;

function getAudioContext(): AudioContext {
  if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    sharedAudioContext = new AudioCtx({ sampleRate: 24000 });
  }
  if (sharedAudioContext.state === 'suspended') {
    sharedAudioContext.resume().catch(() => {});
  }
  return sharedAudioContext;
}

// --- Standard Game Services (Server-Backed) ---

export const generateTriviaQuestion = async (
  topic: string,
  personality: Personality,
  difficulty: string = 'medium'
): Promise<TriviaQuestion & { groundingMetadata?: any }> => {
  const response = await fetch('/api/trivia/question', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      topic,
      personalityId: personality.id,
      difficulty,
    }),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.error || 'Error generating question');
  }

  return data;
};

export const generateSpeech = async (text: string, voiceName: string): Promise<AudioBuffer | null> => {
  try {
    const response = await fetch('/api/trivia/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voiceName }),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => null);
      console.error('TTS Error:', errData?.error || response.statusText);
      return null;
    }

    const data = (await response.json()) as { audio?: string; mimeType?: string };
    if (!data.audio) return null;

    const bytes = base64ToUint8Array(data.audio);
    const ctx = getAudioContext();

    // Unary Gemini 3.8 TTS returns a complete WAV file (audio/wav); fall back to PCM if audio/l16 or audio/pcm
    if (data.mimeType && (data.mimeType.includes('l16') || data.mimeType.includes('pcm'))) {
      return await decodeAudioData(bytes, ctx, 24000, 1);
    }

    const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return await ctx.decodeAudioData(arrayBuffer);
  } catch (error) {
    console.error('TTS Error:', error);
    return null;
  }
};

export const playAudioBuffer = (buffer: AudioBuffer, onEnded?: () => void) => {
  const ctx = getAudioContext();
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  if (onEnded) {
    source.onended = onEnded;
  }
  source.start(0);
  return source;
};
