
// WISE KING AI — MULTI-PROVIDER RECOVERY ENGINE
// Vercel Serverless Function: api/chat.js

const GEMINI_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite"
];

const DEEPSEEK_MODELS = [
  "deepseek-flash",
  "deepseek-v4-pro"
];

const sleep = (ms) =>
  new Promise(resolve => setTimeout(resolve, ms));

async function requestWithRetry(url, options) {
  let lastError;

  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal
      });

      const data = await response.json().catch(() => ({}));

      if (response.ok) {
        if (data.error) {
          throw new Error(data.error.message || "Provider generation failed");
        }
        return data;
      }

      const error = new Error(
        data?.error?.message || `Provider HTTP ${response.status}`
      );

      error.status = response.status;
      throw error;

    } catch (error) {
      lastError = error;

      const retryable = [
        408, 429, 500, 502, 503, 504
      ].includes(error.status) ||
        !error.status ||
        error.name === "AbortError";

      if (!retryable || attempt === 2) break;

      const delay = Math.min(1000 * (2 ** attempt), 5000);
      const jitter = Math.floor(Math.random() * 500);

      await sleep(delay + jitter);

    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error("Provider unavailable");
}

async function callGemini(messages, model) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("Gemini API key is not configured");

  const system = messages
    .filter(m => m.role === "system")
    .map(m => m.content)
    .join("\n\n");

  const contents = messages
    .filter(m => m.role !== "system")
    .map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }]
    }));

  const data = await requestWithRetry(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: system
          ? { parts: [{ text: system }] }
          : undefined,
        contents,
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 8192
        }
      })
    }
  );

  const answer = data.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("")
    .trim();

  if (!answer) throw new Error("Gemini returned an empty response");

  return answer;
}

async function callDeepSeek(messages, model) {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("DeepSeek API key is not configured");

  const data = await requestWithRetry(
    "https://api.deepseek.com/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        max_tokens: 8192
      })
    }
  );

  const answer = data.choices?.[0]?.message?.content?.trim();

  if (!answer) throw new Error("DeepSeek returned an empty response");

  return answer;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  try {
    const {
      messages,
      provider = "gemini",
      model
    } = req.body || {};

    if (!Array.isArray(messages) || messages.length === 0 ||
        messages.length > 100) {
      return res.status(400).json({
        error: "Invalid conversation messages"
      });
    }

    const validMessages = messages.every(m =>
      m &&
      ["system", "user", "assistant"].includes(m.role) &&
      typeof m.content === "string"
    );

    if (!validMessages ||
        messages.some(m => m.content.length > 100000)) {
      return res.status(400).json({
        error: "Invalid message format or size"
      });
    }

    const selectedProvider =
      provider === "deepseek" ? "deepseek" : "gemini";

    const geminiModel = GEMINI_MODELS.includes(model)
      ? model
      : "gemini-3.8-flash";

    const deepseekModel = DEEPSEEK_MODELS.includes(model)
      ? model
      : "deepseek-flash";

    const providers = selectedProvider === "gemini"
      ? [
          ["Gemini", () => callGemini(messages, geminiModel)],
          ["DeepSeek", () => callDeepSeek(messages, "deepseek-flash")]
        ]
      : [
          ["DeepSeek", () => callDeepSeek(messages, deepseekModel)],
          ["Gemini", () => callGemini(messages, "gemini-3.8-flash")]
        ];

    const failures = [];

    for (const [name, generate] of providers) {
      try {
        const answer = await generate();

        return res.status(200).json({
          success: true,
          answer,
          provider: name,
          fallbackUsed: failures.length > 0
        });

      } catch (error) {
        failures.push({
          provider: name,
          message: error.message
        });

        console.error(`[Wise King] ${name} failed:`, error.message);
      }
    }

    return res.status(503).json({
      success: false,
      error: "All configured AI providers are temporarily unavailable.",
      retryable: true
    });

  } catch (error) {
    console.error("[Wise King] Backend error:", error);

    return res.status(500).json({
      success: false,
      error: "Wise King encountered a server error."
    });
  }
}
