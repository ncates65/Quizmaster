import React, { useState } from 'react';
import { PERSONALITIES } from '../constants';
import { Personality, GameMode } from '../types';

interface SetupScreenProps {
  onStart: (topic: string, personality: Personality, mode: GameMode) => void;
}

const SetupScreen: React.FC<SetupScreenProps> = ({ onStart }) => {
  const [topic, setTopic] = useState('');
  const [selectedPersonalityId, setSelectedPersonalityId] = useState(PERSONALITIES[0].id);
  const [mode, setMode] = useState<GameMode>(GameMode.STANDARD);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const personality = PERSONALITIES.find(p => p.id === selectedPersonalityId);
    if (topic && personality) {
      onStart(topic, personality, mode);
    }
  };

  return (
    <div className="max-w-2xl mx-auto p-6 bg-slate-800 rounded-2xl shadow-xl neon-glow border border-slate-700">
      <h1 className="text-4xl font-bold mb-2 text-center text-transparent bg-clip-text bg-gradient-to-r from-purple-400 to-pink-600">
        TriviaAI
      </h1>
      <p className="text-slate-400 text-center mb-8">The Game Show of the Future</p>

      <form onSubmit={handleSubmit} className="space-y-6">
        <div>
          <label className="block text-sm font-medium text-slate-300 mb-2">
            What's the topic?
          </label>
          <input
            type="text"
            required
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            placeholder="e.g., 80s Movies, Quantum Physics, Taylor Swift"
            className="w-full px-4 py-3 bg-slate-900 border border-slate-700 rounded-lg focus:ring-2 focus:ring-purple-500 focus:outline-none text-white placeholder-slate-500 transition"
          />
        </div>

        <div>
          <label className="block text-sm font-medium text-slate-300 mb-2">
            Choose your Host
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {PERSONALITIES.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setSelectedPersonalityId(p.id)}
                className={`p-4 rounded-xl border text-left transition-all duration-200 ${
                  selectedPersonalityId === p.id
                    ? 'bg-purple-900/40 border-purple-500 ring-1 ring-purple-500'
                    : 'bg-slate-900 border-slate-700 hover:border-slate-600'
                }`}
              >
                <div className="font-semibold text-purple-300">{p.name}</div>
                <div className="text-xs text-slate-400 mt-1">{p.description}</div>
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="block text-sm font-medium text-slate-300 mb-2">
            Game Mode
          </label>
          <div className="flex gap-4">
            <button
              type="button"
              onClick={() => setMode(GameMode.STANDARD)}
              className={`flex-1 py-3 px-4 rounded-lg border text-center transition ${
                mode === GameMode.STANDARD
                  ? 'bg-blue-900/30 border-blue-500 text-blue-200'
                  : 'bg-slate-900 border-slate-700 text-slate-400'
              }`}
            >
              <span className="block font-bold">Standard</span>
              <span className="text-xs opacity-75">Text + TTS + Verified Facts</span>
            </button>
            <button
              type="button"
              onClick={() => setMode(GameMode.LIVE)}
              className={`flex-1 py-3 px-4 rounded-lg border text-center transition ${
                mode === GameMode.LIVE
                  ? 'bg-red-900/30 border-red-500 text-red-200'
                  : 'bg-slate-900 border-slate-700 text-slate-400'
              }`}
            >
              <span className="block font-bold">Live Voice</span>
              <span className="text-xs opacity-75">Real-time Conversational AI</span>
            </button>
          </div>
        </div>

        <button
          type="submit"
          className="w-full py-4 bg-gradient-to-r from-purple-600 to-pink-600 text-white font-bold rounded-xl hover:opacity-90 transition-opacity shadow-lg"
        >
          Start Game
        </button>
      </form>
    </div>
  );
};

export default SetupScreen;
