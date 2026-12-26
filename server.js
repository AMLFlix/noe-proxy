const http = require("http");

let MsEdgeTTS = null;
let OUTPUT_FORMAT = null;
try {
  const pkg = require("msedge-tts");
  MsEdgeTTS = pkg.MsEdgeTTS;
  OUTPUT_FORMAT = pkg.OUTPUT_FORMAT;
} catch (_) {}

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const MAX_BODY_BYTES = 15 * 1024 * 1024;

let edgeBlockedUntil = 0;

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
  if (!MsEdgeTTS || !OUTPUT_FORMAT) throw new Error("msedge-tts not loaded");
  const hasBurmese = /[\u1000-\u109F]/.test(text);
  const voice = hasBurmese ? "my-MM-NilarNeural" : "en-US-AvaNeural";

  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Edge-TTS timeout")), 2200);
    const result = tts.toStream(text);
    const stream = result && result.audioStream ? result.audioStream : result;
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => {
      clearTimeout(timer);
      try { tts.close(); } catch (_) {}
      const buf = Buffer.concat(chunks);
      if (buf.length < 800) reject(new Error("Edge-TTS empty"));
      else resolve(buf);
    });
    stream.on("error", (err) => {
      clearTimeout(timer);
      try { tts.close(); } catch (_) {}
      reject(err);
    });
  });
}

// Burmese-safe splitter: never cuts inside a Burmese syllable/combining mark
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
      // Avoid cutting before Myanmar combining marks (U+102B..U+103F)
      cut = maxLen;
      while (cut > 30 && /[\u102B-\u103F\u1056-\u1059]/.test(remaining[cut])) {
        cut--;
      }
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
  return merged;
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/") {
      return sendJson(res, 200, {
        ok: true,
        service: "noe-hybrid-proxy",
        model: GEMINI_MODEL,
        smoothTts: true,
        edgeSkipped: Date.now() < edgeBlockedUntil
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

      let mp3Buffer = null;
      let provider = "google";

      if (MsEdgeTTS && Date.now() >= edgeBlockedUntil) {
        try {
          mp3Buffer = await synthesizeEdgeTts(text);
          provider = "edge";
        } catch (edgeErr) {
          edgeBlockedUntil = Date.now() + 30 * 60 * 1000;
          console.warn("[TTS] Edge blocked/slow, bypassing for 30m:", edgeErr.message);
        }
      }

      if (!mp3Buffer) {
        mp3Buffer = await synthesizeGoogleTts(text);
        provider = "google";
      }

      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": mp3Buffer.length,
        "X-TTS-Provider": provider
      });
      return res.end(mp3Buffer);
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
