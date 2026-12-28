import test from "node:test";
import assert from "node:assert/strict";
import {
  buildLiveHostSystemInstruction,
  createInitialLiveTriviaScoreState,
  evaluateVerdictToolCall,
  isUnintelligibleOrNoise,
} from "./liveTriviaRules";

test("isUnintelligibleOrNoise flags empty, noise tags, fillers, and elongated sounds", () => {
  assert.equal(isUnintelligibleOrNoise(""), true);
  assert.equal(isUnintelligibleOrNoise("   "), true);
  assert.equal(isUnintelligibleOrNoise("<noise>"), true);
  assert.equal(isUnintelligibleOrNoise("[inaudible]"), true);
  assert.equal(isUnintelligibleOrNoise("(cough)"), true);
  assert.equal(isUnintelligibleOrNoise("..."), true);
  assert.equal(isUnintelligibleOrNoise("uh"), true);
  assert.equal(isUnintelligibleOrNoise("um... hmm"), true);
  assert.equal(isUnintelligibleOrNoise("aaaa"), true);
  assert.equal(isUnintelligibleOrNoise("mmmm"), true);
  assert.equal(isUnintelligibleOrNoise("[laughter] uhh"), true);
});

test("isUnintelligibleOrNoise accepts genuine spoken answers including short chemical symbols and numbers", () => {
  assert.equal(isUnintelligibleOrNoise("Paris"), false);
  assert.equal(isUnintelligibleOrNoise("um, Jupiter"), false);
  assert.equal(isUnintelligibleOrNoise("1969"), false);
  assert.equal(isUnintelligibleOrNoise("42"), false);
  assert.equal(isUnintelligibleOrNoise("O"), false);
  assert.equal(isUnintelligibleOrNoise("C"), false);
  assert.equal(isUnintelligibleOrNoise("Albert Einstein"), false);
});

test("evaluateVerdictToolCall overrides false 'correct' verdicts when heard speech is noise or empty", () => {
  const initial = createInitialLiveTriviaScoreState();

  const emptySpeech = evaluateVerdictToolCall(
    {
      question: "What is the capital of France?",
      expectedAnswer: "Paris",
      heardUserSpeech: "",
      verdict: "correct",
    },
    initial,
  );

  assert.equal(emptySpeech.wasOverridden, true);
  assert.equal(emptySpeech.enforcedVerdict, "unclear");
  assert.equal(emptySpeech.nextState.score, 0);
  assert.equal(emptySpeech.nextState.questionCount, 0);
  assert.equal(emptySpeech.toolResponse.accepted, false);

  const fillerSpeech = evaluateVerdictToolCall(
    {
      question: "What is the capital of France?",
      expectedAnswer: "Paris",
      heardUserSpeech: "uh hmm",
      verdict: "correct",
    },
    initial,
  );

  assert.equal(fillerSpeech.wasOverridden, true);
  assert.equal(fillerSpeech.enforcedVerdict, "unclear");
  assert.equal(fillerSpeech.nextState.score, 0);

  const observedNoise = evaluateVerdictToolCall(
    {
      question: "What is the capital of France?",
      expectedAnswer: "Paris",
      heardUserSpeech: "Paris",
      verdict: "correct",
    },
    initial,
    "<noise>",
  );

  assert.equal(observedNoise.wasOverridden, true);
  assert.equal(observedNoise.enforcedVerdict, "unclear");
  assert.equal(observedNoise.nextState.score, 0);
});

test("evaluateVerdictToolCall updates score accurately for genuine correct, incorrect, and unclear answers", () => {
  let state = createInitialLiveTriviaScoreState();

  const correctRes = evaluateVerdictToolCall(
    {
      question: "What is the capital of France?",
      expectedAnswer: "Paris",
      heardUserSpeech: "Paris",
      verdict: "correct",
    },
    state,
    "Paris",
  );
  assert.equal(correctRes.wasOverridden, false);
  assert.equal(correctRes.enforcedVerdict, "correct");
  assert.equal(correctRes.nextState.score, 100);
  assert.equal(correctRes.nextState.correctCount, 1);
  assert.equal(correctRes.nextState.questionCount, 1);
  state = correctRes.nextState;

  const incorrectRes = evaluateVerdictToolCall(
    {
      question: "Which planet is closest to the Sun?",
      expectedAnswer: "Mercury",
      heardUserSpeech: "Mars",
      verdict: "incorrect",
    },
    state,
    "Mars",
  );
  assert.equal(incorrectRes.wasOverridden, false);
  assert.equal(incorrectRes.enforcedVerdict, "incorrect");
  assert.equal(incorrectRes.nextState.score, 100);
  assert.equal(incorrectRes.nextState.correctCount, 1);
  assert.equal(incorrectRes.nextState.questionCount, 2);
  state = incorrectRes.nextState;

  const unclearRes = evaluateVerdictToolCall(
    {
      question: "Who painted the Mona Lisa?",
      expectedAnswer: "Leonardo da Vinci",
      heardUserSpeech: "[cough]",
      verdict: "unclear",
    },
    state,
    "[cough]",
  );
  assert.equal(unclearRes.enforcedVerdict, "unclear");
  assert.equal(unclearRes.nextState.score, 100);
  assert.equal(unclearRes.nextState.questionCount, 2);
});

test("buildLiveHostSystemInstruction enforces strict anti-sycophancy and noise rejection rules", () => {
  const instruction = buildLiveHostSystemInstruction(
    { name: "The Classic Quizmaster", prompt: "You are a witty host." },
    "Astronomy",
  );

  assert.match(instruction, /Astronomy/);
  assert.match(instruction, /NEVER accept non-speech sounds/i);
  assert.match(instruction, /NO SYCOPHANCY/i);
  assert.match(instruction, /recordTriviaVerdict/);
});
