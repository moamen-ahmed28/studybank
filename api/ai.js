import { createHash, randomUUID } from "node:crypto";

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 15;

async function checkRateLimit(req, res) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Rate limiter is not configured.");

  const forwarded = req.headers["x-real-ip"] || req.headers["x-forwarded-for"] || "unknown";
  const ip = String(Array.isArray(forwarded) ? forwarded[0] : forwarded).split(",")[0].trim();
  const id = createHash("sha256").update(ip).digest("hex");
  const now = Date.now();
  const script = [
    "local now = tonumber(ARGV[1])",
    "local window = tonumber(ARGV[2])",
    "local limit = tonumber(ARGV[3])",
    "redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)",
    "local count = redis.call('ZCARD', KEYS[1])",
    "if count >= limit then",
    "  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')",
    "  return {0, 0, math.ceil((tonumber(oldest[2]) + window - now) / 1000)}",
    "end",
    "redis.call('ZADD', KEYS[1], now, ARGV[4])",
    "redis.call('PEXPIRE', KEYS[1], window * 2)",
    "return {1, limit - count - 1, 0}",
  ].join("\n");
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(["EVAL", script, "1", `studybank:rate:${id}`, String(now), String(WINDOW_MS), String(MAX_REQUESTS), randomUUID()]),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Rate limiter returned HTTP ${response.status}.`);
  const data = await response.json();
  if (!Array.isArray(data.result) || data.result.length < 3) throw new Error("Rate limiter returned an invalid response.");
  const [allowed, remaining, retryAfter] = data.result.map(Number);
  res.setHeader("X-RateLimit-Limit", String(MAX_REQUESTS));
  res.setHeader("X-RateLimit-Remaining", String(Math.max(0, remaining)));
  if (!allowed) res.setHeader("Retry-After", String(Math.max(1, retryAfter)));
  return allowed === 1;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(503).json({ error: "AI is not configured on this site yet." });

  try {
    if (!await checkRateLimit(req, res)) return res.status(429).json({ error: "You reached the limit of 15 requests per minute. Wait a moment and try again." });
  } catch (error) {
    console.error("Rate limiter unavailable:", error?.message || "unknown error");
    return res.status(503).json({ error: "AI is temporarily unavailable because request protection is not configured." });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: "Invalid JSON." }); }
  }
  if (!body || typeof body !== "object") return res.status(400).json({ error: "Invalid request." });

  const action = body.action;
  const model = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite";
  if (!/^gemini-[A-Za-z0-9.-]+$/.test(model)) {
    console.error("Invalid GEMINI_MODEL configuration:", model);
    return res.status(500).json({ error: "AI model configuration is invalid." });
  }
  let parts;
  let generationConfig = { temperature: 0.4, maxOutputTokens: action === "chat" ? 400 : 500 };
  if (action === "chat") {
    if (!Array.isArray(body.messages) || body.messages.length > 12) {
      return res.status(400).json({ error: "Invalid conversation." });
    }
    const lang = body.lang === "ar" ? "Egyptian Arabic" : "English";
    const lecture = String(body.lecture || "").slice(0, 18000);
    const bank = Array.isArray(body.bank) ? body.bank.slice(0, 30) : [];
    const context = [
      "You are Lucid AI, an interactive study companion. Answer general questions too; do not restrict yourself to the lecture. Usually answer concisely in 1-3 sentences. Give a detailed explanation or steps when the user asks for detail.",
      `Reply in ${lang}, matching the user's latest message when practical.`,
      lecture ? `Lecture material (use only when relevant):\n${lecture}` : "",
      bank.length ? `Question bank:\n${JSON.stringify(bank).slice(0, 7000)}` : "",
    ].filter(Boolean).join("\n\n");
    const contents = body.messages.slice(-6).map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.text || "").slice(0, 5000) }],
    })).filter(m => m.parts[0].text);
    if (!contents.length || contents.length > 6 || contents[contents.length - 1].role !== "user") {
      return res.status(400).json({ error: "A user message is required." });
    }
    parts = { systemInstruction: { parts: [{ text: context }] }, contents };
  } else if (action === "generate") {
    const material = String(body.material || "").slice(0, 18000);
    const mcq = Number(body.mcq), essay = Number(body.essay);
    if (!material.trim() || !Number.isInteger(mcq) || mcq < 0 || mcq > 60 || !Number.isInteger(essay) || essay < 0 || essay > 30 || mcq + essay < 1) {
      return res.status(400).json({ error: "Lecture text and valid question counts are required." });
    }
    const language = /[\u0600-\u06ff]/.test(material) ? "Arabic" : "English";
    const prompt = `Write exactly ${mcq} multiple-choice questions and exactly ${essay} essay questions using only the lecture below. Write questions and answers in ${language}. Each MCQ must have exactly four distinct options, one correct answer, answerIndex as a zero-based integer, and a clear step-by-step explanation. Each essay must have a useful model answer. For every question include source, copied verbatim as one continuous passage from the lecture that supports the answer. Return only JSON with this shape: {"mcq":[{"q":"...","opts":["...","...","...","..."],"answerIndex":0,"explanation":"...","source":"..."}],"essay":[{"q":"...","answer":"...","source":"..."}]}. Do not add Markdown or extra fields.\n\nLECTURE:\n${material}`;
    parts = { contents: [{ role: "user", parts: [{ text: prompt }] }] };
    generationConfig = { temperature: 0.2, maxOutputTokens: 7000, responseMimeType: "application/json" };
  } else if (action === "translate") {
    const text = String(body.text || "").slice(0, 3000);
    const target = body.target === "Arabic" ? "Arabic" : "English";
    if (!text) return res.status(400).json({ error: "Text is required." });
    parts = { contents: [{ role: "user", parts: [{ text: `Translate the following study question into ${target}. Preserve technical terms and return only the translation:\n${text}` }] }] };
  } else if (action === "transcribe") {
    const audio = String(body.audio || "");
    const mime = String(body.mime || "audio/webm").slice(0, 100);
    if (!audio || audio.length > 4_000_000 || !/^audio\/[a-z0-9.+-]+(?:;[^;\r\n]{1,60})?$/i.test(mime)) {
      return res.status(400).json({ error: "Audio is missing or too large." });
    }
    parts = { contents: [{ role: "user", parts: [
      { text: "Transcribe exactly as spoken. Detect Arabic, English, or both in the same recording. Keep each language in its original script. Return only the transcript." },
      { inline_data: { mime_type: mime, data: audio } },
    ] }] };
  } else {
    return res.status(400).json({ error: "Unknown action." });
  }

  let streaming = false;
  try {
    const url = action === "chat"
      ? `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`
      : `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const upstream = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ ...parts, generationConfig }),
      signal: AbortSignal.timeout(25000),
    });
    if (!upstream.ok) {
      const details = (await upstream.text()).slice(0, 2000);
      console.error("Gemini request failed:", { status: upstream.status, model, details });
      return res.status(502).json({ error: "The AI service could not answer. Please try again." });
    }
    if (action === "chat") {
      if (!upstream.body) return res.status(502).json({ error: "The AI service returned no response stream." });
      streaming = true;
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("X-Accel-Buffering", "no");
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "", sent = false;
      const consume = line => {
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") return;
        try {
          const item = JSON.parse(data);
          const text = (item.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
          if (text) { res.write(`data: ${JSON.stringify({ text })}\n\n`); sent = true; }
        } catch {
          throw new Error("Invalid AI stream event.");
        }
      };
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          consume(buffer.slice(0, newline).trim());
          buffer = buffer.slice(newline + 1);
        }
      }
      if (buffer.trim()) consume(buffer.trim());
      if (!sent) res.write(`data: ${JSON.stringify({ error: "The AI service returned an empty answer." })}\n\n`);
      res.end();
      return;
    }
    const data = await upstream.json();
    const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").trim();
    if (!text) return res.status(502).json({ error: "The AI service returned an empty answer." });
    if (action === "generate") {
      let bank;
      try { bank = JSON.parse(text); } catch { return res.status(502).json({ error: "The AI returned an invalid question bank. Try again." }); }
      const mcq = Array.isArray(bank.mcq) ? bank.mcq : [];
      const essay = Array.isArray(bank.essay) ? bank.essay : [];
      const lecture = String(body.material || "").replace(/\s+/g, " ").trim().toLowerCase();
      const traced = q => typeof q.source === "string" && lecture.includes(q.source.replace(/\s+/g, " ").trim().toLowerCase());
      const validMCQ = mcq.length === Number(body.mcq) && mcq.every(q =>
        q && typeof q.q === "string" && q.q.trim() &&
        Array.isArray(q.opts) && q.opts.length === 4 && q.opts.every(x => typeof x === "string" && x.trim()) &&
        new Set(q.opts.map(x => x.trim().toLowerCase())).size === 4 &&
        Number.isInteger(q.answerIndex) && q.answerIndex >= 0 && q.answerIndex < 4 &&
        typeof q.explanation === "string" && q.explanation.trim() && traced(q));
      const validEssay = essay.length === Number(body.essay) && essay.every(q =>
        q && typeof q.q === "string" && q.q.trim() &&
        typeof q.answer === "string" && q.answer.trim() && traced(q));
      if (!validMCQ || !validEssay) return res.status(502).json({ error: "The AI could not produce the requested number of lecture-verified questions. Try fewer questions or a longer lecture." });
      return res.status(200).json({ mcq, essay });
    }
    return res.status(200).json({ text });
  } catch (error) {
    console.error("Gemini request error:", { model, name: error?.name, message: error?.message, stack: error?.stack });
    if (streaming) {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: "The AI service stopped responding. Please try again." })}\n\n`);
        res.end();
      }
      return;
    }
    return res.status(502).json({ error: "Could not reach the AI service. Please try again." });
  }
}
