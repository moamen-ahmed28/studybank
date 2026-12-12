import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/ai.js";

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    writableEnded: false,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; this.writableEnded = true; return this; },
    write(value) { this.body += value; },
    end() { this.writableEnded = true; },
  };
}

test("refuses requests when no server key is configured", async () => {
  const old = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const res = response();
  await handler({ method: "POST", headers: {}, body: { action: "chat", messages: [] } }, res);
  assert.equal(res.statusCode, 503);
  if (old !== undefined) process.env.GEMINI_API_KEY = old;
});

test("fails closed when the shared limiter is not configured", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const res = response();
  await handler({ method: "POST", headers: {}, body: {
    action: "chat", messages: [{ role: "user", text: "Hello" }],
  } }, res);
  assert.equal(res.statusCode, 503);
});

test("streams chat responses from Gemini", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.GEMINI_MODEL = "gemini-3.1-flash-lite";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  let upstreamBody;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("redis.test")) return Response.json({ result: [1, 14, 0] });
    assert.match(String(url), /models\/gemini-3\.1-flash-lite:streamGenerateContent/);
    upstreamBody = JSON.parse(options.body);
    return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Hello there"}]}}]}\n\n', { status: 200 });
  };
  try {
    const res = response();
    const messages = Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      text: `message ${i}`,
    }));
    messages[7] = { role: "user", text: "latest message" };
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-chat" }, body: {
      action: "chat", lang: "en", lecture: "uploaded lecture text", bank: [{ q: "uploaded bank question" }], questionContext: {
        question: "Which term?", options: ["Cell", "Atom", "Mass", "Force"],
        correctAnswer: "Cell", studentAnswer: "Atom",
      }, messages, attachments: [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
        { mimeType: "application/pdf", data: "JVBERi0=" },
      ],
    } }, res);
    assert.match(res.headers["Content-Type"], /text\/event-stream/);
    assert.match(res.body, /Hello there/);
    assert.equal(res.writableEnded, true);
    assert.equal(upstreamBody.contents.length, 4);
    assert.equal(upstreamBody.contents[3].parts[0].text, "latest message");
    assert.deepEqual(upstreamBody.contents[3].parts[1], { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } });
    assert.deepEqual(upstreamBody.contents[3].parts[2], { inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } });
    assert.equal(upstreamBody.generationConfig.maxOutputTokens, 700);
    assert.match(upstreamBody.systemInstruction.parts[0].text, /Which term/);
    assert.match(upstreamBody.systemInstruction.parts[0].text, /Give a detailed explanation when the user asks/);
    assert.doesNotMatch(upstreamBody.systemInstruction.parts[0].text, /uploaded lecture text|uploaded bank question/);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("uses GEMINI_MODEL and logs the upstream 404 details", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.GEMINI_MODEL = "gemini-test-current";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  const oldError = console.error;
  let logged = "";
  globalThis.fetch = async url => String(url).includes("redis.test")
    ? Response.json({ result: [1, 14, 0] })
    : (assert.match(String(url), /models\/gemini-test-current:generateContent/),
      new Response('{"error":{"message":"model not found: gemini-test-current"}}', { status: 404 }));
  console.error = (...args) => { logged = args.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" "); };
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-model-404" }, body: {
      action: "translate", text: "Translate this", target: "Arabic",
    } }, res);
    assert.equal(res.statusCode, 502);
    assert.match(logged, /model not found: gemini-test-current/);
    assert.match(logged, /gemini-test-current/);
  } finally {
    globalThis.fetch = oldFetch;
    console.error = oldError;
  }
});

test("rejects invalid audio MIME types", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ result: [1, 14, 0] });
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-audio" }, body: {
      action: "transcribe", audio: "AAAA", mime: "text/plain",
    } }, res);
    assert.equal(res.statusCode, 400);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("sends audio only for fast transcription and returns the transcript", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.GEMINI_MODEL = "gemini-3.1-flash-lite";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  let upstreamBody;
  globalThis.fetch = async (url, options) => String(url).includes("redis.test")
    ? Response.json({ result: [1, 14, 0] })
    : (assert.match(String(url), /models\/gemini-3\.1-flash-lite:generateContent/),
      upstreamBody = JSON.parse(options.body),
      Response.json({ candidates: [{ content: { parts: [{ text: "hello world" }] } }] }));
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-transcription" }, body: {
      action: "transcribe", audio: "AAAA", mime: "audio/webm",
      messages: [{ role: "user", text: "must not be sent" }],
      lecture: "must not be sent", attachments: [{ mimeType: "application/pdf", data: "JVBERi0=" }],
    } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { text: "hello world" });
    assert.equal(upstreamBody.generationConfig.maxOutputTokens, 250);
    assert.equal(upstreamBody.contents.length, 1);
    assert.equal(upstreamBody.contents[0].parts.length, 2);
    assert.deepEqual(upstreamBody.contents[0].parts[1], { inline_data: { mime_type: "audio/webm", data: "AAAA" } });
    assert.match(upstreamBody.contents[0].parts[0].text, /Return only the spoken words/);
    assert.doesNotMatch(JSON.stringify(upstreamBody), /must not be sent/);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("returns the transcription server's actual failure reason", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async url => String(url).includes("redis.test")
    ? Response.json({ result: [1, 14, 0] })
    : new Response('{"error":{"message":"unsupported audio encoding"}}', { status: 400 });
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-transcription-error" }, body: {
      action: "transcribe", audio: "AAAA", mime: "audio/webm",
    } }, res);
    assert.equal(res.statusCode, 502);
    assert.match(res.body.error, /AI server HTTP 400/);
    assert.match(res.body.error, /unsupported audio encoding/);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("returns structured translations for all parts of a question", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  let upstreamBody;
  globalThis.fetch = async (url, options) => String(url).includes("redis.test")
    ? Response.json({ result: [1, 14, 0] })
    : (upstreamBody = JSON.parse(options.body), Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      q: "ما هي الخلية؟", opts: ["خلية", "ذرة", "كتلة", "قوة"], answer: "خلية", explanation: "المحاضرة تعرف الخلية."
    }) }] } }] }));
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-translate" }, body: {
      action: "translate", question: "What is a cell?", target: "Arabic",
      questionData: { q: "What is a cell?", opts: ["Cell", "Atom", "Mass", "Force"], answer: "Cell", explanation: "The lecture defines a cell." },
    } }, res);
    assert.deepEqual(res.body.translation, { q: "ما هي الخلية؟", opts: ["خلية", "ذرة", "كتلة", "قوة"], answer: "خلية", explanation: "المحاضرة تعرف الخلية." });
    assert.equal(upstreamBody.generationConfig.maxOutputTokens, 900);
    assert.match(upstreamBody.contents[0].parts[0].text, /opts \(same order and count\)/);
    assert.equal(res.statusCode, 200);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("enforces the shared per-IP request limit", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ result: [0, 0, 24] });
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "limited-user" }, body: {
      action: "chat", messages: [{ role: "user", text: "Hi" }],
    } }, res);
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers["Retry-After"], "24");
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("generates a lecture-grounded question bank in bounded partial batches", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  let upstreamBody;
  globalThis.fetch = async (url, options) => String(url).includes("redis.test")
    ? Response.json({ result: [1, 14, 0] })
    : (upstreamBody = JSON.parse(options.body), Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      mcq: [{ q: "Which term?", opts: ["Cell", "Atom", "Mass", "Force"], answerIndex: 0, explanation: "The lecture defines cell.", source: "A cell is the basic unit of life." }],
      essay: [{ q: "Define a cell.", answer: "A cell is the basic unit of life.", source: "A cell is the basic unit of life." }],
    }) }] } }] }));
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-generate" }, body: {
      action: "generate", material: "A cell is the basic unit of life.", mcq: 2, essay: 1,
      excludeQuestions: ["What earlier question?"], excludeOptions: ["Earlier option"],
    } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.mcq.length, 1);
    assert.equal(res.body.essay.length, 1);
    assert.equal(upstreamBody.generationConfig.maxOutputTokens, 3500);
    assert.match(upstreamBody.contents[0].parts[0].text, /What earlier question/);
    assert.match(upstreamBody.contents[0].parts[0].text, /Earlier option/);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("generates verified questions from an image without sending its filename", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  let upstreamBody;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("redis.test")) return Response.json({ result: [1, 14, 0] });
    upstreamBody = JSON.parse(options.body);
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      mcq: [{ q: "Which label is shown?", opts: ["Cell", "Atom", "Force", "Mass"], answerIndex: 0, explanation: "The image labels the diagram as a cell.", source: "Cell diagram" }],
      essay: [],
    }) }] } }] });
  };
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-image-generate" }, body: {
      action: "generate", material: "", attachments: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }],
      mcq: 1, essay: 0, filename: "not-sent-to-the-model.png",
    } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(upstreamBody.contents[0].parts[1], { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } });
    assert.doesNotMatch(upstreamBody.contents[0].parts[0].text, /not-sent-to-the-model/);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("rejects oversized lecture text without truncating it", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ result: [1, 14, 0] });
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-large-lecture" }, body: {
      action: "generate", material: "x".repeat(50_001), mcq: 1, essay: 0,
    } }, res);
    assert.equal(res.statusCode, 413);
    assert.match(res.body.error, /50,000-character limit/);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("keeps valid generated questions when another question repeats answer options", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async url => String(url).includes("redis.test")
    ? Response.json({ result: [1, 14, 0] })
    : Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      mcq: [
        { q: "Which unit?", opts: ["Cell", "Atom", "Mass", "Force"], answerIndex: 0, explanation: "Source says cell.", source: "A cell is the basic unit of life." },
        { q: "Which thing?", opts: ["Cell", "Molecule", "Energy", "Tissue"], answerIndex: 0, explanation: "Source says cell.", source: "A cell is the basic unit of life." },
      ],
      essay: [],
    }) }] } }] });
  try {
    const res = response();
    await handler({ method: "POST", headers: { "x-forwarded-for": "test-duplicate-options" }, body: {
      action: "generate", material: "A cell is the basic unit of life.", mcq: 2, essay: 0,
    } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.mcq.length, 1);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
