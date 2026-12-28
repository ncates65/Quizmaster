export type TriviaVerdict = "correct" | "incorrect" | "unclear";

export interface LiveHostPersonality {
  id: string;
  name: string;
  prompt: string;
  voiceName: string;
}

export interface LiveTriviaScoreState {
  score: number;
  correctCount: number;
  questionCount: number;
}

export interface VerdictToolArgs {
  question?: unknown;
  expectedAnswer?: unknown;
  heardUserSpeech?: unknown;
  verdict?: unknown;
}

export interface VerdictEvaluationResult {
  nextState: LiveTriviaScoreState;
  enforcedVerdict: TriviaVerdict;
  wasOverridden: boolean;
  heardUserSpeech: string;
  expectedAnswer: string;
  question: string;
  toolResponse: {
    accepted: boolean;
    enforcedVerdict: TriviaVerdict;
    score: number;
    questionCount: number;
    correctCount: number;
    guidance: string;
  };
}

const NOISE_MARKER_REGEX = /^[\s.,!?;:\-–—'"()[\]<>~`*_]+$/;
const BRACKETED_SOUND_REGEX = /^(?:\[[^\]]*\]|<[^>]*>|\([^)]*\)|\s|[.,!?;:\-])+$/;

// Short hesitation/filler vocalizations that are never factual trivia answers on their own
const FILLER_WORDS = new Set([
  "uh",
  "uhh",
  "uhhh",
  "um",
  "umm",
  "ummm",
  "hm",
  "hmm",
  "hmmm",
  "mm",
  "mmm",
  "mhm",
  "ah",
  "ahh",
  "ahhh",
  "eh",
  "ehh",
  "er",
  "err",
  "oh",
  "ohh",
  "huh",
  "shh",
  "psst",
  "ugh",
  "oof",
  "ha",
  "haha",
  "hehe",
  "noise",
  "inaudible",
  "unintelligible",
  "silence",
  "cough",
  "coughing",
  "sigh",
  "breath",
  "breathing",
  "click",
  "static",
  "applause",
  "laughter",
  "music",
  "mumble",
  "mumbling",
  "gibberish",
  "unknown",
  "none",
]);

/**
 * Returns true if the transcribed or reported user speech contains no intelligible answer
 * (empty, bracketed audio tags like `<noise>` or `[inaudible]`, pure punctuation,
 * elongated single-character vocalizations like `mmmm` / `aaaa`, or filler sounds like `uh`/`um`/`hmm`).
 */
export function isUnintelligibleOrNoise(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return true;
  if (NOISE_MARKER_REGEX.test(trimmed)) return true;
  if (BRACKETED_SOUND_REGEX.test(trimmed)) return true;

  // Strip bracketed sound annotations like "[cough]" or "<noise>" before inspecting remaining words
  const withoutTags = trimmed
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .trim();

  if (!withoutTags) return true;

  const tokens = withoutTags
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length === 0) return true;

  const meaningfulTokens = tokens.filter((token) => {
    if (FILLER_WORDS.has(token)) return false;
    // Reject elongated single-character vocalizations like "aaaa", "mmmm", "ssss"
    // while keeping genuine single-character answers like "a", "c", "o", "7".
    if (token.length >= 2 && /^(.)\1+$/.test(token) && !/^\d+$/.test(token)) {
      return false;
    }
    return true;
  });

  return meaningfulTokens.length === 0;
}

export function createInitialLiveTriviaScoreState(): LiveTriviaScoreState {
  return {
    score: 0,
    correctCount: 0,
    questionCount: 0,
  };
}

export function buildLiveHostSystemInstruction(
  personality: Pick<LiveHostPersonality, "name" | "prompt">,
  topic: string,
): string {
  return [
    personality.prompt,
    `You are hosting a live spoken trivia game about "${topic}".`,
    "",
    "STRICT GRADING & AUDIO VERIFICATION RULES (MUST FOLLOW EVERY TURN):",
    "1. Ask ONE short, clear, factually unambiguous trivia question at a time. Silently lock in ONE specific factual correct answer before speaking the question.",
    "2. Wait patiently for the player to speak an intelligible answer.",
    "3. NEVER accept non-speech sounds, background noise, coughs, sighs, humming, grunts, tapping, clicks, laughter, gibberish, mumbling, or hesitation fillers ('um', 'uh', 'hmm') as an answer.",
    "4. If you did not hear a clear, intelligible spoken answer (e.g., it was noise, garbled audio, or a non-speech sound), DO NOT mark it correct, DO NOT reveal the answer, and DO NOT move on. Call recordTriviaVerdict with verdict='unclear', tell the player in character that you did not catch a clear answer, and ask them to repeat their answer clearly.",
    "5. NO SYCOPHANCY: Never pretend or assume the player said the right answer when they did not. First repeat back the exact words you heard the player say (for example, 'You said Mars...').",
    "6. Compare what the player actually said against the true factual answer:",
    "   - Mark verdict='correct' ONLY if the player clearly and intelligibly spoke the actual correct answer (or an unambiguous factual equivalent).",
    "   - If the player spoke a wrong answer, an unrelated word, nonsense, or said 'I don't know' / 'pass', you MUST mark verdict='incorrect', clearly say it is wrong, tell them the real answer, and do NOT award points.",
    "7. On EVERY turn after the player speaks, call the recordTriviaVerdict tool with the question, your locked expectedAnswer, the exact heardUserSpeech, and the verdict ('correct', 'incorrect', or 'unclear').",
    "8. Keep your pacing snappy once a valid answer is judged: after a 'correct' or 'incorrect' verdict, give brief feedback and immediately ask the next question.",
    "",
    "Start by welcoming the player briefly and asking the first question.",
  ].join("\n");
}

function normalizeVerdict(raw: unknown): TriviaVerdict {
  if (typeof raw !== "string") return "unclear";
  const v = raw.trim().toLowerCase();
  if (v === "correct") return "correct";
  if (v === "incorrect" || v === "wrong") return "incorrect";
  return "unclear";
}

/**
 * Evaluates a `recordTriviaVerdict` tool call from Gemini Live and applies deterministic server-side
 * protection against accepting noise / empty / unintelligible sounds as correct answers.
 */
export function evaluateVerdictToolCall(
  rawArgs: VerdictToolArgs,
  state: LiveTriviaScoreState,
  observedInputTranscript: string = "",
): VerdictEvaluationResult {
  const question = typeof rawArgs.question === "string" ? rawArgs.question.trim() : "";
  const expectedAnswer = typeof rawArgs.expectedAnswer === "string" ? rawArgs.expectedAnswer.trim() : "";
  const heardUserSpeech = typeof rawArgs.heardUserSpeech === "string" ? rawArgs.heardUserSpeech.trim() : "";
  const requestedVerdict = normalizeVerdict(rawArgs.verdict);

  const trimmedObserved = observedInputTranscript.trim();
  const heardLooksLikeNoise = isUnintelligibleOrNoise(heardUserSpeech);
  const observedPresentAndNoise = trimmedObserved.length > 0 && isUnintelligibleOrNoise(trimmedObserved);

  let enforcedVerdict: TriviaVerdict = requestedVerdict;
  let wasOverridden = false;

  if (requestedVerdict === "correct" && (heardLooksLikeNoise || observedPresentAndNoise)) {
    enforcedVerdict = "unclear";
    wasOverridden = true;
  }

  let nextState: LiveTriviaScoreState = { ...state };
  if (enforcedVerdict === "correct") {
    nextState = {
      score: state.score + 100,
      correctCount: state.correctCount + 1,
      questionCount: state.questionCount + 1,
    };
  } else if (enforcedVerdict === "incorrect") {
    nextState = {
      score: state.score,
      correctCount: state.correctCount,
      questionCount: state.questionCount + 1,
    };
  }

  let guidance = "";
  if (wasOverridden) {
    guidance =
      "REJECTED: No intelligible answer was detected in the microphone audio. Do NOT award points and do NOT say they were correct. Tell the player you did not hear a clear answer and ask them to try again on the same question.";
  } else if (enforcedVerdict === "correct") {
    guidance = `Recorded as CORRECT. Score is now ${nextState.score} points (${nextState.correctCount}/${nextState.questionCount}). Congratulate briefly and ask the next question.`;
  } else if (enforcedVerdict === "incorrect") {
    guidance = `Recorded as INCORRECT. Score remains ${nextState.score} points (${nextState.correctCount}/${nextState.questionCount}). State the correct answer and ask the next question.`;
  } else {
    guidance =
      "Recorded as UNCLEAR. Do not award points or advance to a new question. Ask the player to repeat their answer clearly.";
  }

  return {
    nextState,
    enforcedVerdict,
    wasOverridden,
    heardUserSpeech,
    expectedAnswer,
    question,
    toolResponse: {
      accepted: !wasOverridden,
      enforcedVerdict,
      score: nextState.score,
      questionCount: nextState.questionCount,
      correctCount: nextState.correctCount,
      guidance,
    },
  };
}
