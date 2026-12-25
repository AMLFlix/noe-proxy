import http from "http";
import { WebSocketServer, WebSocket } from "ws";

const PORT = process.env.PORT || 8080;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end(`Noe Proxy Online (key=${GEMINI_API_KEY ? "SET" : "MISSING"})`);
});

const wss = new WebSocketServer({ server });

wss.on("connection", (clientWs, req) => {
  console.log("[Client] Connected:", req.url);

  const reqUrl = new URL(req.url, `http://${req.headers.host}`);
  if (!reqUrl.searchParams.has("key") && GEMINI_API_KEY) {
    reqUrl.searchParams.set("key", GEMINI_API_KEY);
  }

  const targetUrl = `wss://generativelanguage.googleapis.com${reqUrl.pathname}${reqUrl.search}`;
  // IPv6 hang မဖြစ်အောင် IPv4 (family: 4) နဲ့ 10s handshake timeout သတ်မှတ်ထားသည်
  const targetWs = new WebSocket(targetUrl, {
    family: 4,
    handshakeTimeout: 10000,
  });
  const pending = [];

  clientWs.on("ping", (data) => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.pong(data);
  });

  const heartbeat = setInterval(() => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.ping();
  }, 15000);

  targetWs.on("open", () => {
    console.log(`[Upstream] Connected to Gemini Live (queued=${pending.length})`);
    while (pending.length > 0) {
      const { data, isBinary } = pending.shift();
      targetWs.send(data, { binary: isBinary });
    }
  });

  clientWs.on("message", (data, isBinary) => {
    if (!isBinary) {
      console.log("[Client->Upstream] Text:", data.toString().slice(0, 120));
    }
    if (targetWs.readyState === WebSocket.OPEN) {
      targetWs.send(data, { binary: isBinary });
    } else if (targetWs.readyState === WebSocket.CONNECTING) {
      pending.push({ data, isBinary });
    }
  });

  targetWs.on("message", (data, isBinary) => {
    const preview = data.toString("utf8").slice(0, 120);
    if (preview.includes("setupComplete") || preview.includes("error")) {
      console.log("[Upstream->Client]:", preview);
    }
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data, { binary: isBinary });
    }
  });

  clientWs.on("close", (code, reason) => {
    clearInterval(heartbeat);
    console.log(`[Client] Closed: code=${code}, reason=${reason?.toString()}`);
    if (targetWs.readyState === WebSocket.OPEN || targetWs.readyState === WebSocket.CONNECTING) {
      targetWs.close();
    }
  });

  targetWs.on("close", (code, reason) => {
    clearInterval(heartbeat);
    const reasonText = reason?.toString() || "Upstream closed";
    console.log(`[Upstream] Closed: code=${code}, reason=${reasonText}`);
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(1000, `${code}: ${reasonText}`.slice(0, 120));
    }
  });

  clientWs.on("error", (err) => {
    clearInterval(heartbeat);
    console.error("[Client] Error:", err.message);
    targetWs.close();
  });

  targetWs.on("error", (err) => {
    clearInterval(heartbeat);
    console.error("[Upstream] Error:", err.message);
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(1011, `Upstream error: ${err.message}`.slice(0, 120));
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Noe WS Proxy listening on port ${PORT} | API Key: ${GEMINI_API_KEY ? "SET" : "MISSING"}`);
});
