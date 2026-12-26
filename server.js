const http = require("http");

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_TTS_MODEL = process.env.GEMINI_TTS_MODEL || "gemini-2.5-flash-preview-tts";
const GEMINI_TTS_VOICE = process.env.GEMINI_TTS_VOICE || "Aoede";
const MAX_BODY_BYTES = 15 * 1024 * 1024;

let geminiTtsCooldownUntil = 0;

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

function wrapPcmAsWav(pcmBuffer, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // Linear PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]);
}

async function synthesizeGeminiTts(text) {
  if (!API_KEY) throw new Error("GEMINI_API_KEY missing");

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent?key=${encodeURIComponent(API_KEY)}`;
  const payload = {
    contents: [
      {
        parts: [{ text }]
      }
    ],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: GEMINI_TTS_VOICE
          }
        }
      }
    }
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    if (!resp.ok) {
      const errTxt = await resp.text();
      if (resp.status === 429) {
        geminiTtsCooldownUntil = Date.now() + 60 * 1000;
      }
      throw new Error(`Gemini TTS HTTP ${resp.status}: ${errTxt.slice(0, 180)}`);
    }

    const json = await resp.json();
    const parts = json?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find((p) => p.inlineData && p.inlineData.data);
    if (!audioPart) throw new Error("No inlineData audio in Gemini TTS response");

    const mime = String(audioPart.inlineData.mimeType || "audio/L16;codec=pcm;rate=24000");
    const rawBuf = Buffer.from(audioPart.inlineData.data, "base64");
    if (rawBuf.length < 400) throw new Error("Gemini TTS returned empty audio");

    if (mime.toLowerCase().includes("wav")) {
      return { buffer: rawBuf, contentType: "audio/wav" };
    }
    const rateMatch = mime.match(/rate=(\d+)/i);
    const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
    const wavBuf = wrapPcmAsWav(rawBuf, sampleRate, 1, 16);
    return { buffer: wavBuf, contentType: "audio/wav" };
  } finally {
    clearTimeout(timer);
  }
}

function splitBurmeseSafeChunks(text, maxLen = 195) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return [clean];

  const parts = [];
  let remaining = clean;
  while (remaining.length > maxLen) {
    const slice = remaining.slice(0, maxLen);
    let cut = Math.max(
      slice.lastIndexOf("။"),
      slice.lastIndexOf("၊"),
      slice.lastIndexOf("."),
      slice.lastIndexOf("?"),
      slice.lastIndexOf("!"),
      slice.lastIndexOf(" ")
    );
    if (cut < 30) {
      cut = maxLen;
      while (cut > 30 && /[\u102B-\u103F\u1056-\u1059]/.test(remaining[cut])) cut--;
    } else {
      cut += 1;
    }
    const piece = remaining.slice(0, cut).trim();
    if (piece) parts.push(piece);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

async function synthesizeGoogleTts(text) {
  const lang = /[\u1000-\u109F]/.test(text) ? "my" : "en";
  const chunks = splitBurmeseSafeChunks(text, 195);

  const buffers = await Promise.all(
    chunks.map(async (chunk) => {
      const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${lang}&q=${encodeURIComponent(chunk)}`;
      const resp = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
      });
      if (!resp.ok) throw new Error(`Google TTS HTTP ${resp.status}`);
      return Buffer.from(await resp.arrayBuffer());
    })
  );

  const merged = Buffer.concat(buffers);
  if (merged.length < 400) throw new Error("Empty Google TTS audio");
  return { buffer: merged, contentType: "audio/mpeg" };
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/") {
      return sendJson(res, 200, {
        ok: true,
        service: "noe-hybrid-proxy",
        model: GEMINI_MODEL,
        ttsModel: GEMINI_TTS_MODEL,
        ttsVoice: GEMINI_TTS_VOICE,
        pcmWav: true
      });
    }

    if (req.method === "POST" && urlPath === "/api/chat") {
      if (!API_KEY) return sendJson(res, 500, { error: "GEMINI_API_KEY missing" });
      const rawBody = await readBody(req);
      const targetUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(API_KEY)}`;
      const upstream = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawBody
      });
      const upstreamText = await upstream.text();
      res.writeHead(upstream.status, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(upstreamText);
    }

    if (req.method === "POST" && urlPath === "/api/tts") {
      const rawBody = await readBody(req);
      const parsed = JSON.parse(rawBody || "{}");
      const text = String(parsed.text || "").trim();
      if (!text) return sendJson(res, 400, { error: "Missing text" });

      let result = null;
      let provider = "gemini-wav";

      if (Date.now() >= geminiTtsCooldownUntil) {
        try {
          result = await synthesizeGeminiTts(text);
        } catch (err) {
          console.warn("[TTS] Gemini TTS failed -> Google fallback:", err.message);
        }
      }

      if (!result) {
        provider = "google-mp3";
        result = await synthesizeGoogleTts(text);
      }

      console.log(`[TTS] provider=${provider} type=${result.contentType} bytes=${result.buffer.length}`);
      res.writeHead(200, {
        "Content-Type": result.contentType,
        "Content-Length": result.buffer.length,
        "X-TTS-Provider": provider
      });
      return res.end(result.buffer);
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("[Server Error]", err);
    return sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[Noe Hybrid Proxy] Listening on port ${PORT} | chat=${GEMINI_MODEL} | tts=${GEMINI_TTS_MODEL}`);
});
