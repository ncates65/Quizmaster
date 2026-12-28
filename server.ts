import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import {
  Behavior,
  EndSensitivity,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  ThinkingLevel,
  Type,
  type FunctionDeclaration,
  type LiveServerMessage,
} from "@google/genai";
import {
  buildLiveHostSystemInstruction,
  createInitialLiveTriviaScoreState,
  evaluateVerdictToolCall,
  type LiveTriviaScoreState,
} from "./lib/liveTriviaRules";
import {
  ActiveSessionTracker,
  RATE_LIMIT_DEFAULTS,
  SlidingWindowRateLimiter,
  extractClientIp,
  formatRetryWait,
} from "./lib/rateLimiter";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === "production";

interface ServerPersonality {
  id: string;
  name: string;
  prompt: string;
  voiceName: string;
}

const PERSONALITIES: Record<string, ServerPersonality> = {
  quizmaster: {
    id: "quizmaster",
    name: "The Classic Quizmaster",
    prompt:
      "You are a professional game show host. You are witty, encouraging, but strict about the rules. Use dramatic pauses.",
    voiceName: "Fenrir",
  },
  roastbot: {
    id: "roastbot",
    name: "RoastBot 9000",
    prompt:
      "You are a sarcastic robot host. You love to gently roast the player when they get things wrong and begrudgingly congratulate them when they are right.",
    voiceName: "Puck",
  },
  professor: {
    id: "professor",
    name: "Professor Puzzle",
    prompt:
      "You are an enthusiastic professor. You love teaching and always provide interesting historical context or scientific facts after every answer.",
    voiceName: "Kore",
  },
  hype: {
    id: "hype",
    name: "Hype Beast",
    prompt:
      "You are a high-energy esports shoutcaster hosting a trivia game. Use modern slang, be incredibly loud and excited. Everything is EPIC.",
    voiceName: "Zephyr",
  },
};

const ALLOWED_DIFFICULTIES = new Set(["easy", "medium", "hard"]);
const ALLOWED_VOICES = new Set(Object.values(PERSONALITIES).map((p) => p.voiceName));

const recordTriviaVerdictDeclaration: FunctionDeclaration = {
  name: "recordTriviaVerdict",
  description:
    "Records the strict grading verdict for the player's spoken response to the current trivia question. Call this on every turn after the player speaks.",
  behavior: Behavior.NON_BLOCKING,
  parameters: {
    type: Type.OBJECT,
    properties: {
      question: {
        type: Type.STRING,
        description: "The trivia question that was asked.",
      },
      expectedAnswer: {
        type: Type.STRING,
        description: "The exact factual correct answer to the question.",
      },
      heardUserSpeech: {
        type: Type.STRING,
        description:
          "Verbatim words you clearly heard the player say, or empty string if only noise, non-speech sounds, or unintelligible audio was heard.",
      },
      verdict: {
        type: Type.STRING,
        enum: ["correct", "incorrect", "unclear"],
        description:
          "'correct' ONLY if the player clearly spoke the factual right answer; 'incorrect' if they gave a wrong answer or passed; 'unclear' if only noise, non-speech sounds, or unintelligible audio was heard.",
      },
    },
    required: ["question", "expectedAnswer", "heardUserSpeech", "verdict"],
  },
};

// Shared module-scope Gemini clients
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

function getErrorStatusAndMessage(err: unknown): { status: number; message: string } {
  const errObj = err as { status?: number; code?: number; message?: string } | null;
  const rawMessage = errObj?.message || "An unexpected error occurred while contacting Gemini.";
  const status =
    typeof errObj?.status === "number" && errObj.status >= 400 && errObj.status < 600
      ? errObj.status
      : typeof errObj?.code === "number" && errObj.code >= 400 && errObj.code < 600
        ? errObj.code
        : 500;
  return { status, message: rawMessage };
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("```")) {
    return trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  return trimmed;
}

const questionRateLimiter = new SlidingWindowRateLimiter({
  windows: RATE_LIMIT_DEFAULTS.questionWindows,
});

const speechRateLimiter = new SlidingWindowRateLimiter({
  windows: RATE_LIMIT_DEFAULTS.speechWindows,
});

const liveSessionStartLimiter = new SlidingWindowRateLimiter({
  windows: RATE_LIMIT_DEFAULTS.liveSessionStartWindows,
});

const liveSessionTracker = new ActiveSessionTracker({
  maxPerClient: RATE_LIMIT_DEFAULTS.liveMaxConcurrentPerClient,
  maxGlobal: RATE_LIMIT_DEFAULTS.liveMaxConcurrentGlobal,
});

function createRateLimitMiddleware(
  limiter: SlidingWindowRateLimiter,
  actionLabel: string,
): express.RequestHandler {
  return (req, res, next) => {
    const clientIp = extractClientIp(req, 1);
    const decision = limiter.consume(clientIp);

    res.setHeader("RateLimit-Limit", String(decision.limit));
    res.setHeader("RateLimit-Remaining", String(decision.remaining));
    res.setHeader("RateLimit-Reset", String(Math.ceil(decision.resetAtMs / 1000)));

    if (!decision.allowed) {
      res.setHeader("Retry-After", String(decision.retryAfterSeconds));
      res.status(429).json({
        error: `Too many ${actionLabel} requests. Please wait ${formatRetryWait(decision.retryAfterSeconds)} and try again.`,
        retryAfterSeconds: decision.retryAfterSeconds,
      });
      return;
    }

    next();
  };
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));

// Standard Mode: Generate a grounded trivia question
app.post("/api/trivia/question", createRateLimitMiddleware(questionRateLimiter, "trivia question"), async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      res.status(500).json({ error: "Server is missing GEMINI_API_KEY configuration." });
      return;
    }

    const body = req.body as {
      topic?: unknown;
      personalityId?: unknown;
      difficulty?: unknown;
    };

    const topic = typeof body.topic === "string" ? body.topic.trim() : "";
    if (!topic || topic.length > 200) {
      res.status(400).json({ error: "Please provide a valid topic (1-200 characters)." });
      return;
    }

    const personalityId = typeof body.personalityId === "string" ? body.personalityId : "";
    const personality = PERSONALITIES[personalityId];
    if (!personality) {
      res.status(400).json({ error: "Invalid host personality selected." });
      return;
    }

    const rawDifficulty = typeof body.difficulty === "string" ? body.difficulty.toLowerCase() : "medium";
    const difficulty = ALLOWED_DIFFICULTIES.has(rawDifficulty) ? rawDifficulty : "medium";

    const prompt = `
      Generate a ${difficulty} difficulty trivia question about "${topic}".
      The host personality is: ${personality.prompt}.
      Return the response in strictly valid JSON format.
      The response must include:
      - question: The question text (phrased by the persona).
      - options: An array of 4 possible answers.
      - correctAnswer: The exact text of the correct option.
      - context: A short, interesting fact explaining the answer (phrased by the persona).

      Ensure the information is accurate.
    `;

    const interaction = await ai.interactions.create({
      model: "gemini-helium",
      input: prompt,
      tools: [{ type: "google_search" }],
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            question: { type: "string" },
            options: { type: "array", items: { type: "string" } },
            correctAnswer: { type: "string" },
            context: { type: "string" },
          },
          required: ["question", "options", "correctAnswer", "context"],
        },
      },
      store: false,
    });

    const outputText = interaction.output_text;
    if (!outputText) {
      res.status(502).json({ error: "No trivia question was generated." });
      return;
    }

    const data = JSON.parse(stripJsonCodeFences(outputText)) as {
      question: string;
      options: string[];
      correctAnswer: string;
      context: string;
    };

    // Extract verified web citations from interaction steps
    const seenUrls = new Set<string>();
    const groundingChunks: Array<{ web: { uri: string; title?: string } }> = [];

    for (const step of interaction.steps ?? []) {
      if (step.type === "model_output") {
        for (const block of step.content ?? []) {
          if (block.type === "text") {
            for (const ann of block.annotations ?? []) {
              if (
                ann.type === "url_citation" &&
                typeof ann.url === "string" &&
                isSafeHttpUrl(ann.url) &&
                !seenUrls.has(ann.url)
              ) {
                seenUrls.add(ann.url);
                groundingChunks.push({
                  web: {
                    uri: ann.url,
                    title: typeof ann.title === "string" ? ann.title : undefined,
                  },
                });
              }
            }
          }
        }
      }
    }

    res.json({
      question: data.question,
      options: data.options,
      correctAnswer: data.correctAnswer,
      context: data.context,
      groundingMetadata: groundingChunks.length > 0 ? { groundingChunks } : undefined,
    });
  } catch (err) {
    console.error("Error generating trivia question:", err);
    const { status, message } = getErrorStatusAndMessage(err);
    res.status(status).json({ error: message });
  }
});

// Standard Mode: Text-to-Speech via Gemini 3.8 Flash Lite TTS
app.post("/api/trivia/speech", createRateLimitMiddleware(speechRateLimiter, "speech"), async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      res.status(500).json({ error: "Server is missing GEMINI_API_KEY configuration." });
      return;
    }

    const body = req.body as {
      text?: unknown;
      voiceName?: unknown;
    };

    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text || text.length > 2000) {
      res.status(400).json({ error: "Please provide valid speech text (1-2000 characters)." });
      return;
    }

    const requestedVoice = typeof body.voiceName === "string" ? body.voiceName : "Fenrir";
    const voice = ALLOWED_VOICES.has(requestedVoice) ? requestedVoice : "Fenrir";

    const interaction = await audioAi.interactions.create({
      model: "gemini-3.8-flash-lite-tts",
      input: text,
      response_format: { type: "audio" },
      generation_config: {
        speech_config: [
          {
            language: "en-US",
            voice,
          },
        ],
      },
      store: false,
    });

    const audio = interaction.output_audio;
    if (!audio?.data) {
      res.status(502).json({ error: "No audio was generated." });
      return;
    }

    res.json({
      audio: audio.data,
      mimeType: audio.mime_type || "audio/wav",
    });
  } catch (err) {
    console.error("TTS Error:", err);
    const { status, message } = getErrorStatusAndMessage(err);
    res.status(status).json({ error: message });
  }
});

async function startServer() {
  const server = http.createServer(app);

  // Live API WebSocket proxy mounted exclusively on /api/live
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
  });

  server.on("upgrade", (request, socket, head) => {
    try {
      const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
      if (url.pathname === "/api/live") {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit("connection", ws, request);
        });
      }
    } catch {
      socket.destroy();
    }
  });

  wss.on("connection", (clientWs: WebSocket, request: http.IncomingMessage) => {
    const clientIp = extractClientIp(request, 1);
    let session: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;
    let isStarting = false;
    let isClosed = false;
    let hasSessionSlot = false;
    let sessionTimeout: ReturnType<typeof setTimeout> | null = null;
    let scoreState: LiveTriviaScoreState = createInitialLiveTriviaScoreState();
    let currentTurnInputTranscript = "";

    // Per-connection WebSocket message flood guard (1-second window)
    let msgWindowStart = Date.now();
    let msgCountInWindow = 0;

    const sendToClient = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const cleanup = () => {
      if (isClosed) return;
      isClosed = true;
      if (sessionTimeout) {
        clearTimeout(sessionTimeout);
        sessionTimeout = null;
      }
      if (hasSessionSlot) {
        liveSessionTracker.release(clientIp);
        hasSessionSlot = false;
      }
      if (session) {
        try {
          session.close();
        } catch {
          // Ignore close errors
        }
        session = null;
      }
    };

    clientWs.on("message", async (rawData) => {
      const now = Date.now();
      if (now - msgWindowStart >= 1000) {
        msgWindowStart = now;
        msgCountInWindow = 0;
      }
      msgCountInWindow += 1;

      if (msgCountInWindow > RATE_LIMIT_DEFAULTS.liveMessagesPerSecond * 2) {
        sendToClient({
          type: "error",
          message: "Audio stream rate limit exceeded. Please restart the session.",
        });
        clientWs.close(1008, "Rate limit exceeded");
        cleanup();
        return;
      }
      if (msgCountInWindow > RATE_LIMIT_DEFAULTS.liveMessagesPerSecond) {
        return;
      }

      let msg: { type?: unknown; topic?: unknown; personalityId?: unknown; data?: unknown };
      try {
        msg = JSON.parse(rawData.toString());
      } catch {
        sendToClient({ type: "error", message: "Invalid message format." });
        return;
      }

      if (msg.type === "start") {
        if (session || isStarting) return;
        isStarting = true;

        const startLimit = liveSessionStartLimiter.consume(clientIp);
        if (!startLimit.allowed) {
          sendToClient({
            type: "error",
            message: `Too many Live Voice sessions started recently. Please wait ${formatRetryWait(startLimit.retryAfterSeconds)} before starting another.`,
          });
          clientWs.close(1008, "Session start rate limit exceeded");
          cleanup();
          return;
        }

        const slot = liveSessionTracker.acquire(clientIp);
        if (!slot.allowed) {
          const message =
            slot.reason === "global_limit"
              ? "Live Voice is currently at capacity. Please try again in a moment."
              : "You already have the maximum number of active Live Voice sessions open. Please close another tab and try again.";
          sendToClient({ type: "error", message });
          clientWs.close(slot.reason === "global_limit" ? 1013 : 1008, message);
          cleanup();
          return;
        }
        hasSessionSlot = true;

        if (!process.env.GEMINI_API_KEY) {
          sendToClient({ type: "error", message: "Server is missing GEMINI_API_KEY configuration." });
          clientWs.close();
          cleanup();
          return;
        }

        const topic = typeof msg.topic === "string" ? msg.topic.trim() : "";
        const personalityId = typeof msg.personalityId === "string" ? msg.personalityId : "";
        const personality = PERSONALITIES[personalityId];

        if (!topic || topic.length > 200 || !personality) {
          sendToClient({ type: "error", message: "Invalid topic or host personality." });
          clientWs.close();
          cleanup();
          return;
        }

        try {
          const liveSession = await liveAi.live.connect({
            model: "gemini-4-live",
            config: {
              responseModalities: [Modality.AUDIO],
              thinkingConfig: {
                thinkingLevel: ThinkingLevel.LOW,
              },
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: personality.voiceName },
                },
              },
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              realtimeInputConfig: {
                automaticActivityDetection: {
                  startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
                  endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
                  prefixPaddingMs: 250,
                  silenceDurationMs: 800,
                },
              },
              tools: [{ functionDeclarations: [recordTriviaVerdictDeclaration] }],
              systemInstruction: buildLiveHostSystemInstruction(personality, topic),
            },
            callbacks: {
              onopen: () => {
                // Ready signal is sent once liveSession is assigned below
              },
              onmessage: (liveMessage: LiveServerMessage) => {
                const content = liveMessage.serverContent;

                if (content?.inputTranscription?.text) {
                  currentTurnInputTranscript = `${currentTurnInputTranscript}${content.inputTranscription.text}`;
                  sendToClient({
                    type: "inputTranscript",
                    text: content.inputTranscription.text,
                    finished: Boolean(content.inputTranscription.finished),
                  });
                }

                if (content?.outputTranscription?.text) {
                  sendToClient({
                    type: "outputTranscript",
                    text: content.outputTranscription.text,
                    finished: Boolean(content.outputTranscription.finished),
                  });
                }

                for (const part of content?.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    sendToClient({ type: "audio", data: part.inlineData.data });
                  }
                }

                if (content?.interrupted) {
                  sendToClient({ type: "interrupted" });
                }

                if (content?.turnComplete) {
                  sendToClient({ type: "turnComplete" });
                }

                for (const call of liveMessage.toolCall?.functionCalls ?? []) {
                  if (call.name === "recordTriviaVerdict") {
                    const evaluation = evaluateVerdictToolCall(
                      (call.args ?? {}) as Record<string, unknown>,
                      scoreState,
                      currentTurnInputTranscript,
                    );
                    scoreState = evaluation.nextState;
                    currentTurnInputTranscript = "";

                    sendToClient({
                      type: "verdict",
                      verdict: evaluation.enforcedVerdict,
                      wasOverridden: evaluation.wasOverridden,
                      heardUserSpeech: evaluation.heardUserSpeech,
                      expectedAnswer: evaluation.expectedAnswer,
                      score: evaluation.nextState.score,
                      correctCount: evaluation.nextState.correctCount,
                      questionCount: evaluation.nextState.questionCount,
                    });

                    if (session) {
                      session.sendToolResponse({
                        functionResponses: [
                          {
                            id: call.id,
                            name: call.name,
                            response: evaluation.toolResponse,
                          },
                        ],
                      });
                    }
                  }
                }
              },
              onclose: () => {
                sendToClient({ type: "closed" });
                if (clientWs.readyState === WebSocket.OPEN) {
                  clientWs.close();
                }
              },
              onerror: (err: unknown) => {
                console.error("Gemini Live error:", err);
                const { message } = getErrorStatusAndMessage(err);
                sendToClient({ type: "error", message });
              },
            },
          });

          if (isClosed) {
            liveSession.close();
            return;
          }

          session = liveSession;
          sessionTimeout = setTimeout(() => {
            if (isClosed) return;
            sendToClient({
              type: "error",
              message: "Live Voice session limit (10 minutes) reached. Start a new session to keep playing!",
            });
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.close(1000, "Session time limit reached");
            }
            cleanup();
          }, RATE_LIMIT_DEFAULTS.liveMaxSessionDurationMs);

          sendToClient({ type: "ready" });
          // Prompt the host to greet the player and ask the first question right away
          session.sendRealtimeInput({
            text: "Hello! I'm ready to play. Please welcome me briefly and ask the first trivia question.",
          });
        } catch (err) {
          console.error("Failed to connect to Gemini Live:", err);
          const { message } = getErrorStatusAndMessage(err);
          sendToClient({ type: "error", message });
          clientWs.close();
          cleanup();
        }
        return;
      }

      if (msg.type === "audio" && typeof msg.data === "string" && session) {
        try {
          session.sendRealtimeInput({
            audio: {
              data: msg.data,
              mimeType: "audio/pcm;rate=16000",
            },
          });
        } catch (err) {
          console.error("Error forwarding audio to Gemini Live:", err);
        }
        return;
      }

      if (msg.type === "audioStreamEnd" && session) {
        try {
          session.sendRealtimeInput({ audioStreamEnd: true });
        } catch (err) {
          console.error("Error signaling audioStreamEnd to Gemini Live:", err);
        }
      }
    });

    clientWs.on("close", cleanup);
    clientWs.on("error", cleanup);
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.use((req, res, next) => {
      if (req.method === "GET" && !req.path.startsWith("/api")) {
        res.sendFile(path.join(distDir, "index.html"));
        return;
      }
      next();
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
