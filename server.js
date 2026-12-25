import http from "http";
import { WebSocketServer, WebSocket } from "ws";

const PORT = process.env.PORT || 8080;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Noe Proxy Online");
});

const wss = new WebSocketServer({ server });

wss.on("connection", (clientWs, req) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);

  if (!reqUrl.searchParams.has("key") && GEMINI_API_KEY) {
    reqUrl.searchParams.set("key", GEMINI_API_KEY);
  }

  const targetUrl = `wss://generativelanguage.googleapis.com${reqUrl.pathname}${reqUrl.search}`;
  const targetWs = new WebSocket(targetUrl);
  const pending = [];

  targetWs.on("open", () => {
    while (pending.length > 0) {
      const { data, isBinary } = pending.shift();
      targetWs.send(data, { binary: isBinary });
    }
  });

  clientWs.on("message", (data, isBinary) => {
    if (targetWs.readyState === WebSocket.OPEN) {
      targetWs.send(data, { binary: isBinary });
    } else if (targetWs.readyState === WebSocket.CONNECTING) {
      pending.push({ data, isBinary });
    }
  });

  targetWs.on("message", (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data, { binary: isBinary });
    }
  });

  clientWs.on("close", () => {
    if (targetWs.readyState === WebSocket.OPEN || targetWs.readyState === WebSocket.CONNECTING) {
      targetWs.close();
    }
  });

  targetWs.on("close", (code, reason) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(1000, reason?.toString() || "Upstream closed");
    }
  });

  clientWs.on("error", () => targetWs.close());
  targetWs.on("error", (err) => {
    console.error("Upstream error:", err.message);
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(1011, "Upstream error");
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Noe WS Proxy listening on port ${PORT}`);
});
