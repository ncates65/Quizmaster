import test from "node:test";
import assert from "node:assert/strict";
import {
  computeRms,
  createInitialNoiseGateState,
  float32ToInt16,
  processNoiseGateFrame,
  resampleFloat32,
} from "./audioUtils";

test("float32ToInt16 clamps bounds cleanly without overflowing at +1.0", () => {
  const samples = new Float32Array([-1.5, -1.0, 0.0, 0.5, 1.0, 1.5]);
  const int16 = float32ToInt16(samples);

  assert.equal(int16[0], -32768);
  assert.equal(int16[1], -32768);
  assert.equal(int16[2], 0);
  assert.equal(int16[3], 16384);
  assert.equal(int16[4], 32767);
  assert.equal(int16[5], 32767);
});

test("resampleFloat32 preserves matching rate and accurately downsamples 48kHz to 16kHz", () => {
  const sameRate = new Float32Array([0.1, 0.2, 0.3, 0.4]);
  assert.strictEqual(resampleFloat32(sameRate, 16000, 16000), sameRate);

  // 48000 -> 16000 is 3:1 downsampling
  const input48k = new Float32Array([0.3, 0.3, 0.3, -0.6, -0.6, -0.6, 0.9, 0.9, 0.9]);
  const resampled = resampleFloat32(input48k, 48000, 16000);
  assert.equal(resampled.length, 3);
  assert.ok(Math.abs(resampled[0] - 0.3) < 1e-6);
  assert.ok(Math.abs(resampled[1] - -0.6) < 1e-6);
  assert.ok(Math.abs(resampled[2] - 0.9) < 1e-6);
});

test("processNoiseGateFrame drops quiet ambient noise and suppresses echo while host speaks", () => {
  let state = createInitialNoiseGateState();
  const quietNoise = new Float32Array(256).fill(0.002);
  const loudSpeech = new Float32Array(256).fill(0.2);

  assert.ok(computeRms(quietNoise) < 0.015);
  assert.ok(computeRms(loudSpeech) > 0.015);

  // Quiet background room noise should not be transmitted
  const quietDecision = processNoiseGateFrame(quietNoise, state);
  assert.equal(quietDecision.shouldSend, false);
  assert.equal(quietDecision.framesToSend.length, 0);
  state = quietDecision.nextState;

  // Echo suppression while host is speaking drops even loud audio
  const echoDecision = processNoiseGateFrame(loudSpeech, state, { suppressForEcho: true });
  assert.equal(echoDecision.shouldSend, false);
  assert.equal(echoDecision.framesToSend.length, 0);
});

test("processNoiseGateFrame sends pre-roll on speech onset and digital silence tail after speech ends", () => {
  let state = createInitialNoiseGateState();
  const ambientFrame = new Float32Array(64).fill(0.003);
  const speechFrame = new Float32Array(64).fill(0.15);

  // Prime previousFrame with an idle frame
  state = processNoiseGateFrame(ambientFrame, state, { holdFrames: 1, silenceTailFrames: 2 }).nextState;

  // Speech onset includes 1 pre-roll frame + current speech frame
  const onset = processNoiseGateFrame(speechFrame, state, { holdFrames: 1, silenceTailFrames: 2 });
  assert.equal(onset.shouldSend, true);
  assert.equal(onset.isSpeechActive, true);
  assert.equal(onset.framesToSend.length, 2);
  state = onset.nextState;

  // First quiet frame after speech stays open via holdFrames
  const hold = processNoiseGateFrame(ambientFrame, state, { holdFrames: 1, silenceTailFrames: 2 });
  assert.equal(hold.shouldSend, true);
  assert.equal(hold.isSpeechActive, true);
  assert.equal(hold.framesToSend.length, 1);
  state = hold.nextState;

  // Next quiet frame enters digital silence tail (all zeros so server VAD detects end-of-speech)
  const tail1 = processNoiseGateFrame(ambientFrame, state, { holdFrames: 1, silenceTailFrames: 2 });
  assert.equal(tail1.shouldSend, true);
  assert.equal(tail1.isSpeechActive, false);
  assert.equal(computeRms(tail1.framesToSend[0]), 0);
  state = tail1.nextState;

  const tail2 = processNoiseGateFrame(ambientFrame, state, { holdFrames: 1, silenceTailFrames: 2 });
  assert.equal(tail2.shouldSend, true);
  assert.equal(computeRms(tail2.framesToSend[0]), 0);
  state = tail2.nextState;

  // After silence tail finishes, transmission stops cleanly until next speech
  const idleAgain = processNoiseGateFrame(ambientFrame, state, { holdFrames: 1, silenceTailFrames: 2 });
  assert.equal(idleAgain.shouldSend, false);
  assert.equal(idleAgain.framesToSend.length, 0);
});
