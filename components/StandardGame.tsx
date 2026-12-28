import React, { useState, useEffect, useCallback } from 'react';
import { Personality, TriviaQuestion } from '../types';
import { generateTriviaQuestion, generateSpeech, playAudioBuffer } from '../services/genai';

interface StandardGameProps {
  topic: string;
  personality: Personality;
  onEndGame: () => void;
}

const StandardGame: React.FC<StandardGameProps> = ({ topic, personality, onEndGame }) => {
  const [currentQuestion, setCurrentQuestion] = useState<TriviaQuestion | null>(null);
  const [loading, setLoading] = useState(true);
  const [score, setScore] = useState(0);
  const [questionCount, setQuestionCount] = useState(0);
  const [selectedOption, setSelectedOption] = useState<string | null>(null);
  const [showResult, setShowResult] = useState(false);
  const [feedbackText, setFeedbackText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [groundingLinks, setGroundingLinks] = useState<any[]>([]);

  // Sound/TTS state
  const [isPlayingAudio, setIsPlayingAudio] = useState(false);

  const fetchNextQuestion = useCallback(async () => {
    setLoading(true);
    setError(null);
    setShowResult(false);
    setSelectedOption(null);
    setFeedbackText('');
    setGroundingLinks([]);

    try {
      const q = await generateTriviaQuestion(topic, personality);
      setCurrentQuestion(q);
      
      // Extract links if available
      if (q.groundingMetadata?.groundingChunks) {
        setGroundingLinks(q.groundingMetadata.groundingChunks);
      }

      // Announce question via TTS
      const intro = `Question ${questionCount + 1}. ${q.question}`;
      const buffer = await generateSpeech(intro, personality.voiceName);
      if (buffer) {
        setIsPlayingAudio(true);
        playAudioBuffer(buffer, () => setIsPlayingAudio(false));
      }

    } catch (e) {
      console.error(e);
      setError(e instanceof Error ? e.message : "Error generating question. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [topic, personality, questionCount]);

  useEffect(() => {
    fetchNextQuestion();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleAnswer = async (option: string) => {
    if (selectedOption || !currentQuestion) return; // Prevent double answer

    setSelectedOption(option);
    setShowResult(true);
    setQuestionCount(prev => prev + 1);

    const isCorrect = option === currentQuestion.correctAnswer;
    if (isCorrect) setScore(prev => prev + 100);

    // Generate host reaction
    let reaction = '';
    if (isCorrect) {
      reaction = `Correct! ${currentQuestion.context}`;
    } else {
      reaction = `Wrong! The answer is ${currentQuestion.correctAnswer}. ${currentQuestion.context}`;
    }
    setFeedbackText(reaction);

    // TTS the reaction
    const buffer = await generateSpeech(reaction, personality.voiceName);
    if (buffer) {
      setIsPlayingAudio(true);
      playAudioBuffer(buffer, () => setIsPlayingAudio(false));
    }
  };

  if (loading && !currentQuestion) {
    return (
      <div className="flex flex-col items-center justify-center h-96">
        <div className="animate-spin rounded-full h-16 w-16 border-t-2 border-b-2 border-purple-500 mb-4"></div>
        <p className="text-purple-300 animate-pulse">Generating Question from the Ether...</p>
      </div>
    );
  }

  if (error && !currentQuestion) {
    return (
      <div className="max-w-xl mx-auto mt-12 p-8 bg-slate-800/90 rounded-2xl border border-rose-500/40 text-center space-y-5">
        <div className="text-rose-300 text-lg font-medium" role="alert">
          {error}
        </div>
        <div className="flex justify-center gap-4">
          <button
            type="button"
            onClick={onEndGame}
            className="px-5 py-2.5 bg-slate-700 hover:bg-slate-600 rounded-lg text-slate-200 transition"
          >
            Return to Menu
          </button>
          <button
            type="button"
            onClick={fetchNextQuestion}
            className="px-6 py-2.5 bg-purple-600 hover:bg-purple-500 text-white font-semibold rounded-lg transition"
          >
            Try Again
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto">
      {/* Header */}
      <div className="flex justify-between items-center mb-6 p-4 bg-slate-800 rounded-xl border border-slate-700">
        <div>
          <h2 className="text-xl font-bold text-white">{topic}</h2>
          <p className="text-sm text-slate-400">Host: {personality.name}</p>
        </div>
        <div className="text-right">
          <div className="text-3xl font-mono text-purple-400">{score} PTS</div>
          <div className="text-xs text-slate-500">Question {questionCount + 1}</div>
        </div>
      </div>

      {/* Host Avatar / Status */}
      <div className="flex justify-center mb-8">
        <div className={`relative w-24 h-24 rounded-full flex items-center justify-center border-2 ${isPlayingAudio ? 'border-green-400 shadow-[0_0_20px_rgba(74,222,128,0.5)]' : 'border-slate-600'}`}>
           <div className="text-4xl">
              {personality.id === 'roastbot' ? '🤖' : personality.id === 'hype' ? '🔥' : personality.id === 'professor' ? '👨‍🏫' : '🎙️'}
           </div>
           {isPlayingAudio && (
             <div className="absolute -bottom-2 px-2 py-0.5 bg-green-900 text-green-300 text-xs rounded-full">Speaking</div>
           )}
        </div>
      </div>

      {/* Inline Error Banner when Next Question fails (e.g. 429 rate limit) */}
      {error && currentQuestion && (
        <div
          className="mb-6 p-4 bg-rose-950/60 border border-rose-500/50 rounded-xl flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-rose-200 text-sm"
          role="alert"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={fetchNextQuestion}
            className="px-4 py-1.5 bg-rose-600 hover:bg-rose-500 text-white font-semibold rounded-lg shrink-0 transition"
          >
            Retry
          </button>
        </div>
      )}

      {/* Question Card */}
      {currentQuestion && (
        <div className="bg-slate-900/80 p-6 rounded-2xl border border-slate-700 shadow-2xl mb-6">
          <h3 className="text-2xl font-medium text-center mb-8 text-white leading-relaxed">
            {currentQuestion.question}
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {currentQuestion.options.map((option, idx) => {
              let btnClass = "bg-slate-800 hover:bg-slate-700 border-slate-600";
              if (showResult) {
                if (option === currentQuestion.correctAnswer) btnClass = "bg-green-900/50 border-green-500 text-green-200";
                else if (option === selectedOption) btnClass = "bg-red-900/50 border-red-500 text-red-200";
                else btnClass = "bg-slate-800 opacity-50";
              }

              return (
                <button
                  key={idx}
                  onClick={() => handleAnswer(option)}
                  disabled={showResult}
                  className={`p-4 rounded-xl border transition-all duration-300 text-left font-medium ${btnClass}`}
                >
                  <span className="opacity-50 mr-2">{String.fromCharCode(65 + idx)}.</span> {option}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Feedback & Grounding */}
      {showResult && (
        <div className="animate-in fade-in slide-in-from-bottom-4 duration-500">
          <div className="bg-slate-800 p-6 rounded-xl border border-slate-700 mb-6">
            <h4 className="text-lg font-bold text-purple-300 mb-2">Host's Note:</h4>
            <p className="text-slate-300">{feedbackText}</p>
            
            {groundingLinks.length > 0 && (
              <div className="mt-4 pt-4 border-t border-slate-700">
                <p className="text-xs text-slate-500 mb-2">Verified Sources:</p>
                <div className="flex flex-wrap gap-2">
                  {groundingLinks.map((chunk, i) => {
                    const uri = chunk.web?.uri;
                    if (typeof uri !== 'string') return null;
                    let hostname = '';
                    try {
                      const parsed = new URL(uri);
                      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
                      hostname = parsed.hostname;
                    } catch {
                      return null;
                    }
                    return (
                      <a key={i} href={uri} target="_blank" rel="noreferrer" className="text-xs bg-slate-900 px-2 py-1 rounded text-blue-400 hover:underline truncate max-w-[200px]">
                        {chunk.web.title || hostname}
                      </a>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="flex justify-end gap-4">
            <button 
              onClick={onEndGame}
              className="px-6 py-3 rounded-lg text-slate-400 hover:text-white transition"
            >
              Quit Game
            </button>
            <button
              onClick={fetchNextQuestion}
              className="px-8 py-3 bg-purple-600 hover:bg-purple-500 text-white font-bold rounded-lg shadow-lg transition transform hover:scale-105"
            >
              Next Question
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default StandardGame;
