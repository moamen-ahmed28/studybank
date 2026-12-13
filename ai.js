import { createHash, randomUUID } from "node:crypto";

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 15;
const MAX_REQUEST_BYTES = 3 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
const ALLOWED_ATTACHMENT_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "application/pdf"]);

function cleanModelText(value) {
  return String(value || "")
    .replace(/\$\$?([\s\S]*?)\$\$?/g, "$1")
    .replace(/\\frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, "($1) / ($2)")
    .replace(/\\infty\b/g, "∞")
    .replace(/\\to\b|\\rightarrow\b/g, "→")
    .replace(/\\leftarrow\b/g, "←")
    .replace(/\\leq?\b/g, "≤")
    .replace(/\\geq?\b/g, "≥")
    .replace(/\\times\b|\\cdot\b/g, "×")
    .replace(/\\div\b/g, "÷")
    .replace(/\\sqrt\s*\{([^{}]+)\}/g, "√($1)")
    .replace(/\\pi\b/g, "π")
    .replace(/\\text\s*\{([^{}]*)\}/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/(^|\s)#{1,6}\s+/g, "$1")
    .trim();
}

function parseAttachments(input) {
  if (input == null) return [];
  if (!Array.isArray(input) || input.length > 8) throw new Error("Attach up to 8 supported files.");
  let total = 0;
  return input.map(file => {
    if (!file || !ALLOWED_ATTACHMENT_TYPES.has(file.mimeType) || typeof file.data !== "string" ||
        !file.data.length || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) {
      throw new Error("Only PNG, JPG, WEBP, and PDF attachments are supported.");
    }
    const bytes = Math.floor(file.data.length * 3 / 4);
    total += bytes;
    if (total > MAX_ATTACHMENT_BYTES) throw new Error("Attachments exceed the 2 MB limit.");
    return { inlineData: { mimeType: file.mimeType, data: file.data } };
  });
}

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
  if ((action === "chat" || action === "generate" || action === "transcribe") && Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_REQUEST_BYTES) {
    if (action === "transcribe") return res.status(413).json({ error: "Audio request exceeds the 3 MB limit. Record a shorter clip and try again." });
    return res.status(413).json({ error: "Request exceeds the 3 MB limit. Remove an attachment or use a smaller file." });
  }

  const model = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite";
  if (!/^gemini-[A-Za-z0-9.-]+$/.test(model)) {
    console.error("Invalid GEMINI_MODEL configuration:", model);
    return res.status(500).json({ error: "AI model configuration is invalid." });
  }
  let parts;
  let generationConfig = { temperature: 0.4, maxOutputTokens: action === "chat" ? 700 : action === "transcribe" ? 250 : 500 };
  if (action === "chat") {
    if (!Array.isArray(body.messages) || body.messages.length > 12) {
      return res.status(400).json({ error: "Invalid conversation." });
    }
    const lang = body.lang === "ar" ? "Egyptian Arabic" : "English";
    const context = [
      "You are Lucid AI, an interactive study companion. Answer general questions too; do not restrict yourself to the lecture. Usually answer concisely with clear paragraphs or short numbered steps. Give a detailed explanation when the user asks. Never cut off a requested explanation. Render math in readable Unicode/plain text (for example 1 / x^n, ∞, →, x², √, ÷, ≤, ≥, π); do not use $ delimiters, LaTeX commands, or Markdown bold stars.",
      `The interface language is ${lang}, but reply in the language of the user's latest message. Follow an explicit language request in that message.`,
      body.questionContext ? `The student asked about this exact question. Explain the answer, using their selected response if present:\n${JSON.stringify(body.questionContext).slice(0, 5000)}` : "",
    ].filter(Boolean).join("\n\n");
    const contents = body.messages.slice(-4).map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.text || "").slice(0, 5000) }],
    })).filter(m => m.parts[0].text);
    if (!contents.length || contents.length > 4 || contents[contents.length - 1].role !== "user") {
      return res.status(400).json({ error: "A user message is required." });
    }
    parts = { systemInstruction: { parts: [{ text: context }] }, contents };
  } else if (action === "generate") {
    const material = String(body.material || "");
    const mcq = Number(body.mcq), essay = Number(body.essay);
    let attachments;
    try { attachments = parseAttachments(body.attachments); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    if (material.length > 50_000) return res.status(413).json({ error: "Lecture text exceeds the 50,000-character limit. Upload a smaller file." });
    if ((!material.trim() && !attachments.length) || !Number.isInteger(mcq) || mcq < 0 || mcq > 5 || !Number.isInteger(essay) || essay < 0 || essay > 5 || mcq + essay < 1 || mcq + essay > 5) {
      return res.status(400).json({ error: "Lecture text and valid question counts are required." });
    }
    const language = material.trim() ? (/[\u0600-\u06ff]/.test(material) ? "Arabic" : "English") : (body.lang === "ar" ? "Arabic" : "English");
    const visualOnly = !material.trim();
    const excludedOptions = Array.isArray(body.excludeOptions) ? body.excludeOptions.filter(x => typeof x === "string").slice(0, 80) : [];
    const excludedQuestions = Array.isArray(body.excludeQuestions) ? body.excludeQuestions.filter(x => typeof x === "string").slice(0, 40) : [];
    const prompt = `Create up to ${mcq} multiple-choice questions and up to ${essay} essay questions from the actual lecture content provided${visualOnly ? " in the attached PDF/image" : ""}. Return as many valid questions as the source supports, but never invent facts or pad the count. Ask clear questions that test understanding or application of distinct concepts, using only the lecture explanation. MCQ distractors must be plausible, closely related and similar in length; no silly options and no "all of the above" or "none of the above"; do not make fill-in-the-blank questions. Write in ${language}${visualOnly ? ", detecting the lecture language in the attachment" : ""}. Each MCQ has exactly four different relevant options, exactly one correct option, a zero-based answerIndex, and a short explanation of why it is correct. No option may repeat another option in this batch or any of these earlier options: ${JSON.stringify(excludedOptions)}. Do not repeat these earlier question ideas: ${JSON.stringify(excludedQuestions)}. Essay items need a concise model answer. Give source as an exact supporting quote from the lecture text${visualOnly ? " or a brief transcription of visible lecture wording" : ""}. Use readable math symbols such as ∞, →, x², √, ÷, ≤, ≥, π; do not use $ delimiters, LaTeX commands, or **. Return JSON only in this shape: {"mcq":[{"q":"...","opts":["...","...","...","..."],"answerIndex":0,"explanation":"...","source":"..."}],"essay":[{"q":"...","answer":"...","source":"..."}]}. Do not add Markdown or extra fields.${material.trim() ? `\n\nLECTURE CONTENT:\n${material}` : ""}`;
    parts = { contents: [{ role: "user", parts: [{ text: prompt }, ...attachments] }] };
    generationConfig = { temperature: 0.2, maxOutputTokens: 3500, responseMimeType: "application/json" };
  } else if (action === "translate") {
    const text = String(body.question || body.text || "").slice(0, 3000);
    const target = body.target === "Arabic" ? "Arabic" : "English";
    if (!text) return res.status(400).json({ error: "Text is required." });
    if (JSON.stringify(body.questionData || "").length > 6000) return res.status(413).json({ error: "This question is too long to translate." });
    if (body.questionData) {
      const questionData = body.questionData;
      if (!questionData || typeof questionData.q !== "string" || !Array.isArray(questionData.opts)) return res.status(400).json({ error: "Question and options are required." });
      parts = { contents: [{ role: "user", parts: [{ text: `Translate this quiz item into ${target}. Return only valid JSON with fields q, opts (same order and count), answer, explanation. Translate wording but preserve all mathematical notation, technical symbols, and equations exactly. No Markdown.\n${JSON.stringify(questionData)}` }] }] };
      generationConfig = { temperature: 0.1, maxOutputTokens: 900, responseMimeType: "application/json" };
    } else {
      parts = { contents: [{ role: "user", parts: [{ text: `Translate the following study question into ${target}. Preserve technical terms and return only the translation:\n${text}` }] }] };
    }
  } else if (action === "transcribe") {
    const audio = String(body.audio || "");
    const mime = String(body.mime || "audio/webm").slice(0, 100);
    if (!audio || audio.length > 4_000_000 || !/^audio\/[a-z0-9.+-]+(?:;[^;\r\n]{1,60})?$/i.test(mime)) {
      return res.status(400).json({ error: "Audio is missing or too large." });
    }
    parts = { contents: [{ role: "user", parts: [
      { text: "Transcribe the attached audio only. Return only the spoken words, with no explanation, preamble, or additional content. Preserve the original language and script." },
      { inline_data: { mime_type: mime, data: audio } },
    ] }] };
    generationConfig = { temperature: 0, maxOutputTokens: 250 };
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
      if (action === "transcribe") return res.status(502).json({ error: `Audio transcription failed (AI server HTTP ${upstream.status}): ${details.slice(0, 500) || "unknown server error"}` });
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
      const traced = q => typeof q.source === "string" && q.source.trim() &&
        (lecture ? lecture.includes(q.source.replace(/\s+/g, " ").trim().toLowerCase()) : true);
      const validMCQ = q => q && typeof q.q === "string" && q.q.trim() &&
        !/_{2,}|fill\s+in\s+the\s+missing|complete\s+the\s+blank/i.test(q.q) &&
        Array.isArray(q.opts) && q.opts.length === 4 && q.opts.every(x => typeof x === "string" && x.trim()) &&
        new Set(q.opts.map(x => x.trim().toLowerCase())).size === 4 &&
        !q.opts.some(x => /(all|none) of the (above|these)|كل ما سبق|جميع ما سبق|لا شيء مما سبق/i.test(x)) &&
        Number.isInteger(q.answerIndex) && q.answerIndex >= 0 && q.answerIndex < 4 &&
        typeof q.explanation === "string" && q.explanation.trim() && traced(q);
      const validEssay = q => q && typeof q.q === "string" && q.q.trim() &&
        typeof q.answer === "string" && q.answer.trim() && traced(q);
      const usedOptions = new Set((Array.isArray(body.excludeOptions) ? body.excludeOptions : []).filter(x => typeof x === "string").map(x => x.trim().toLowerCase()));
      const excludedQuestions = new Set((Array.isArray(body.excludeQuestions) ? body.excludeQuestions : []).filter(x => typeof x === "string").map(x => x.trim().toLowerCase()));
      const validMCQItems = mcq.slice(0, Number(body.mcq)).filter(q => validMCQ(q) && (() => {
        const key = q.q.trim().toLowerCase();
        const options = q.opts.map(option => option.trim().toLowerCase());
        if (excludedQuestions.has(key) || options.some(option => usedOptions.has(option))) return false;
        options.forEach(option => usedOptions.add(option));
        excludedQuestions.add(key);
        return true;
      })());
      const validEssayItems = essay.slice(0, Number(body.essay)).filter(q => validEssay(q) && (() => {
        const key = q.q.trim().toLowerCase();
        if (excludedQuestions.has(key)) return false;
        excludedQuestions.add(key);
        return true;
      })());
      if (validMCQItems.length + validEssayItems.length === 0) return res.status(422).json({ error: "The AI could not produce valid, distinct questions from this lecture batch." });
      return res.status(200).json({
        mcq: validMCQItems.map(q => ({ ...q, q: cleanModelText(q.q), opts: q.opts.map(cleanModelText), explanation: cleanModelText(q.explanation), source: cleanModelText(q.source) })),
        essay: validEssayItems.map(q => ({ ...q, q: cleanModelText(q.q), answer: cleanModelText(q.answer), source: cleanModelText(q.source) })),
      });
    }
    if (action === "translate" && body.questionData) {
      let translated;
      try { translated = JSON.parse(text); } catch { return res.status(502).json({ error: "The AI returned an invalid translation." }); }
      if (typeof translated.q !== "string" || !Array.isArray(translated.opts) || translated.opts.length !== body.questionData.opts.length ||
          translated.opts.some(option => typeof option !== "string") ||
          (translated.answer != null && typeof translated.answer !== "string") ||
          (translated.explanation != null && typeof translated.explanation !== "string")) {
        return res.status(502).json({ error: "The AI returned an incomplete translation." });
      }
      return res.status(200).json({ translation: {
        q: cleanModelText(translated.q),
        opts: translated.opts.map(cleanModelText),
        answer: cleanModelText(translated.answer),
        explanation: cleanModelText(translated.explanation),
      } });
    }
    return res.status(200).json({ text: cleanModelText(text) });
  } catch (error) {
    console.error("Gemini request error:", { model, name: error?.name, message: error?.message, stack: error?.stack });
    if (action === "transcribe") {
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      return res.status(timedOut ? 504 : 502).json({ error: timedOut
        ? "Audio transcription timed out on the AI server. Try a shorter recording."
        : `Could not reach the AI server for transcription: ${error?.message || "network error"}` });
    }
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
