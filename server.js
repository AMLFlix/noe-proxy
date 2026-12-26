const http = require("http");
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.GEMINI_API_KEY;
const MODELS = [
  process.env.GEMINI_MODEL || "gemini-3.8-flash",
  process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite"
];
const VOICE_MY = process.env.TTS_VOICE_MY || "my-MM-NilarNeural";
const VOICE_EN = process.env.TTS_VOICE_EN || "en-US-AvaMultilingualNeural";
const MAX_BODY_BYTES = 15 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

// Adapt the app's request to current Gemini models
function prepare(body) {
  const config = body.generationConfig || {};
  delete config.temperature;
  config.thinkingConfig = { thinkingLevel: "low" };
  // Thinking tokens count against this limit, so small values give empty replies
  config.maxOutputTokens = Math.max(config.maxOutputTokens || 0, 2048);
  body.generationConfig = config;
  return JSON.stringify(body);
}

async function generate(body) {
  const payload = prepare(body);
  let last = { status: 502, text: JSON.stringify({ error: { message: "No model reachable" } }) };
  for (const model of MODELS) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
          body: payload,
          signal: AbortSignal.timeout(25000)
        }
      );
      const text = await resp.text();
      last = { status: resp.status, text };
      if (resp.ok) return last;
      console.warn(`[Chat] ${model} HTTP ${resp.status}: ${text.slice(0, 500)}`);
      if (![404, 429, 500, 502, 503, 504].includes(resp.status)) return last;
    } catch (err) {
      console.warn(`[Chat] ${model} failed: ${err.message}`);
    }
  }
  return last;
}

async function edgeTts(text) {
  const tts = new MsEdgeTTS();
  let timer;
  try {
    const work = (async () => {
      const voice = /[\u1000-\u109F]/.test(text) ? VOICE_MY : VOICE_EN;
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(text);
      const chunks = [];
      for await (const chunk of audioStream) chunks.push(chunk);
      return Buffer.concat(chunks);
    })();
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Edge TTS timeout")), 12000);
    });
    const audio = await Promise.race([work, timeout]);
    if (audio.length < 400) throw new Error("Edge TTS returned empty audio");
    return audio;
  } finally {
    clearTimeout(timer);
    tts.close();
  }
}

async function googleTts(text) {
  const lang = /[\u1000-\u109F]/.test(text) ? "my" : "en";
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${lang}&q=${encodeURIComponent(text.slice(0, 195))}`;
  const resp = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(10000)
  });
  if (!resp.ok) throw new Error(`Google TTS HTTP ${resp.status}`);
  return Buffer.from(await resp.arrayBuffer());
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/") {
      return sendJson(res, 200, { ok: true, version: 3, models: MODELS, voice: VOICE_MY });
    }

    if (req.method === "POST" && urlPath === "/api/chat") {
      if (!API_KEY) return sendJson(res, 500, { error: { message: "GEMINI_API_KEY missing" } });
      const result = await generate(JSON.parse(await readBody(req)));
      res.writeHead(result.status, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(result.text);
    }

    if (req.method === "POST" && urlPath === "/api/tts") {
      const text = String(JSON.parse((await readBody(req)) || "{}").text || "").trim();
      if (!text) return sendJson(res, 400, { error: "Missing text" });
      let audio;
      try {
        audio = await edgeTts(text);
      } catch (err) {
        console.warn("[TTS] Edge failed:", err.message || err);
        audio = await googleTts(text);
      }
      res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": audio.length });
      return res.end(audio);
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("[Server Error]", err);
    return sendJson(res, 500, { error: { message: err.message } });
  }
});

server.listen(PORT, "0.0.0.0", () => console.log(`[Noe Proxy v3] port ${PORT} | ${MODELS.join(" -> ")}`));
