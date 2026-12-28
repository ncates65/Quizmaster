export enum GameMode {
  STANDARD = 'STANDARD',
  LIVE = 'LIVE'
}

export interface Personality {
  id: string;
  name: string;
  description: string;
  prompt: string;
  voiceName: string; // For TTS/Live
}

export interface TriviaQuestion {
  question: string;
  options: string[];
  correctAnswer: string; // The text of the correct option
  context: string; // Fun fact or context
}

export interface GameState {
  topic: string;
  personality: Personality;
  score: number;
  questionCount: number;
  mode: GameMode;
  isPlaying: boolean;
}

// For Standard Game
export interface QuestionResult {
  isCorrect: boolean;
  userAnswer: string;
  correctAnswer: string;
  explanation: string;
}
