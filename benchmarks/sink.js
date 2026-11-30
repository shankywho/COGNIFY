// Minimal HTTP sink for benchmarks. POST anything: counts requests per
// Idempotency-Key. GET /stats returns totals; POST /reset clears them.
const http = require("http");
let counts = new Map();
let total = 0;
http
  .createServer((req, res) => {
    if (req.method === "GET" && req.url === "/stats") {
      const duplicates = [...counts.values()].filter((n) => n > 1).length;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ requests: total, distinctKeys: counts.size, keysDeliveredMoreThanOnce: duplicates }));
    }
    if (req.method === "POST" && req.url === "/reset") {
      counts = new Map();
      total = 0;
      return res.end("ok");
    }
    req.resume();
    req.on("end", () => {
      total++;
      const key = String(req.headers["idempotency-key"] || "none");
      counts.set(key, (counts.get(key) || 0) + 1);
      res.setHeader("content-type", "application/json");
      res.end('{"ok":true}');
    });
  })
  .listen(8099, () => console.log("sink listening on 8099"));
