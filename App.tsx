import React, { useState } from 'react';
import SetupScreen from './components/SetupScreen';
import StandardGame from './components/StandardGame';
import LiveGame from './components/LiveGame';
import { Personality, GameMode } from './types';

const App: React.FC = () => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [topic, setTopic] = useState('');
  const [personality, setPersonality] = useState<Personality | null>(null);
  const [mode, setMode] = useState<GameMode>(GameMode.STANDARD);

  const handleStartGame = (selectedTopic: string, selectedPersonality: Personality, selectedMode: GameMode) => {
    setTopic(selectedTopic);
    setPersonality(selectedPersonality);
    setMode(selectedMode);
    setIsPlaying(true);
  };

  const handleEndGame = () => {
    setIsPlaying(false);
    setTopic('');
    setPersonality(null);
  };

  return (
    <div className="min-h-screen bg-slate-900 text-slate-100 selection:bg-purple-500/30">
      <header className="p-4 border-b border-slate-800 bg-slate-900/50 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-6xl mx-auto flex justify-between items-center">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 bg-gradient-to-br from-purple-500 to-pink-500 rounded-lg flex items-center justify-center font-bold">T</div>
            <span className="font-bold tracking-tight">TriviaAI</span>
          </div>
          {isPlaying && (
            <button onClick={handleEndGame} className="text-sm text-slate-400 hover:text-white transition">
              Exit Game
            </button>
          )}
        </div>
      </header>

      <main className="container mx-auto px-4 py-8">
        {!isPlaying ? (
          <SetupScreen onStart={handleStartGame} />
        ) : (
          <>
            {personality && mode === GameMode.STANDARD && (
              <StandardGame 
                topic={topic} 
                personality={personality} 
                onEndGame={handleEndGame} 
              />
            )}
            {personality && mode === GameMode.LIVE && (
              <LiveGame 
                topic={topic} 
                personality={personality} 
                onEndGame={handleEndGame} 
              />
            )}
          </>
        )}
      </main>

      <footer className="fixed bottom-4 left-4 right-4 text-center pointer-events-none">
        <p className="text-xs text-slate-600">
           Powered by Google Gemini 3 Flash & Live API
        </p>
      </footer>
    </div>
  );
};

export default App;
