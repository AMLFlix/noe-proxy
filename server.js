const http = require("http");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.GEMINI_API_KEY;
const NOE_TOKEN = process.env.NOE_TOKEN;
const MODEL = process.env.GEMINI_LIVE_MODEL || "gemini-3.8-live";
const UPSTREAM =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_SESSIONS = 3;

function tokenOk(given) {
  if (!NOE_TOKEN || !given) return false;
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(NOE_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

function safeClose(ws, code, reason) {
  const valid = code === 1000 || (code >= 1008 && code <= 1014) || (code >= 3000 && code <= 4999);
  try {
    ws.close(valid ? code : 1011, String(reason || "").slice(0, 100));
  } catch (_) {}
}

const server = http.createServer((req, res) => {
  const ok = req.method === "GET" && (req.url || "/").split("?")[0] === "/";
  res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
  res.end(JSON.stringify(ok ? { ok: true, service: "noe-live-proxy" } : { error: "Not found" }));
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

server.on("upgrade", (req, socket, head) => {
  const reject = (status) => {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
  if ((req.url || "").split("?")[0] !== "/live") return reject("404 Not Found");
  if (!API_KEY || !NOE_TOKEN) return reject("503 Service Unavailable");
  if (!tokenOk(req.headers["x-noe-token"])) return reject("401 Unauthorized");
  if (wss.clients.size >= MAX_SESSIONS) return reject("429 Too Many Requests");
  wss.handleUpgrade(req, socket, head, (client) => wss.emit("connection", client));
});

wss.on("connection", (client) => {
  const upstream = new WebSocket(`${UPSTREAM}?key=${encodeURIComponent(API_KEY)}`);
  const pending = [];
  let pendingBytes = 0;
  let setupSeen = false;

  client.on("message", (data, isBinary) => {
    let out = data;
    let binary = isBinary;
    if (!setupSeen) {
      // The first message is the setup. The server decides which model is used.
      try {
        const msg = JSON.parse(data.toString("utf8"));
        msg.setup.model = `models/${MODEL}`;
        out = JSON.stringify(msg);
        binary = false;
        setupSeen = true;
      } catch (_) {
        return safeClose(client, 1008, "Bad setup");
      }
    }
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(out, { binary });
    } else {
      pendingBytes += out.length;
      if (pendingBytes > 4 * MAX_MESSAGE_BYTES) return safeClose(client, 1009, "Backlog");
      pending.push([out, binary]);
    }
  });

  upstream.on("open", () => {
    for (const [data, binary] of pending.splice(0)) upstream.send(data, { binary });
  });
  upstream.on("message", (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
  });
  upstream.on("close", (code, reason) => {
    if (code !== 1000) console.warn("[live] upstream closed", code, reason.toString());
    safeClose(client, code, reason.toString());
  });
  upstream.on("error", (err) => {
    console.error("[live] upstream error:", err.message);
    safeClose(client, 1011, "Upstream error");
  });
  client.on("close", () => upstream.close());
  client.on("error", () => upstream.close());
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[Noe Live Proxy] port=${PORT} model=${MODEL} auth=${NOE_TOKEN ? "on" : "NOE_TOKEN missing"}`);
});
