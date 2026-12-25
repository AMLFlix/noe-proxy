const http = require("http");

let MsEdgeTTS = null;
let OUTPUT_FORMAT = null;
try {
  const pkg = require("msedge-tts");
  MsEdgeTTS = pkg.MsEdgeTTS;
  OUTPUT_FORMAT = pkg.OUTPUT_FORMAT;
} catch (err) {
  console.warn("[TTS] msedge-tts unavailable, clients will use Android TTS fallback:", err.message);
}

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const MAX_BODY_BYTES = 15 * 1024 * 1024; // 15MB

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

async function synthesizeEdgeTts(text) {
  if (!MsEdgeTTS || !OUTPUT_FORMAT) {
    throw new Error("msedge-tts not loaded");
  }

  const hasBurmese = /[\u1000-\u109F]/.test(text);
  const voice = hasBurmese ? "my-MM-NilarNeural" : "en-US-AvaNeural";

  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("TTS timeout")), 9000);
    const result = tts.toStream(text);
    const stream = result && result.audioStream ? result.audioStream : result;
    const chunks = [];

    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => {
      clearTimeout(timer);
      try { tts.close(); } catch (_) {}
      const buf = Buffer.concat(chunks);
      if (buf.length < 200) reject(new Error("Empty TTS buffer"));
      else resolve(buf);
    });
    stream.on("error", (err) => {
      clearTimeout(timer);
      try { tts.close(); } catch (_) {}
      reject(err);
    });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/") {
      return sendJson(res, 200, {
        ok: true,
        service: "noe-hybrid-proxy",
        model: GEMINI_MODEL,
        ttsReady: Boolean(MsEdgeTTS)
      });
    }

    if (req.method === "POST" && urlPath === "/api/chat") {
      if (!API_KEY) {
        return sendJson(res, 500, { error: "GEMINI_API_KEY not configured on Railway" });
      }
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
      if (!text) {
        return sendJson(res, 400, { error: "Missing text" });
      }

      try {
        const mp3Buffer = await synthesizeEdgeTts(text);
        res.writeHead(200, {
          "Content-Type": "audio/mpeg",
          "Content-Length": mp3Buffer.length
        });
        return res.end(mp3Buffer);
      } catch (ttsErr) {
        console.warn("[TTS] Edge-TTS failed:", ttsErr.message);
        return sendJson(res, 502, { error: ttsErr.message });
      }
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("[Server Error]", err);
    return sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[Noe Hybrid Proxy] Listening on port ${PORT} | model=${GEMINI_MODEL}`);
});
