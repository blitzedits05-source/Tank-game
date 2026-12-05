import express from "express";
import multer from "multer";
import crypto from "node:crypto";

const app = express();
const port = process.env.PORT || 10000;
const token = process.env.BRIDGE_TOKEN;
if (!token) {
  console.error("BRIDGE_TOKEN environment variable is required");
  process.exit(1);
}
app.use(express.json({ limit: "32kb" }));
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = ["image/png", "image/jpeg"].includes(file.mimetype);
    cb(ok ? null : new Error("Only PNG and JPEG images are accepted"), ok);
  }
});
let latestImage = null;
let pendingCommand = null;
let lastAck = null;

function auth(req, res, next) {
  const supplied = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}
app.get("/", (_req, res) => res.type("html").send(`<!doctype html><html lang="ru"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tank AI Bridge</title><style>body{font:16px system-ui;background:#111;color:#eee;margin:20px}input,button{padding:10px;margin:5px;background:#222;color:#fff;border:1px solid #555;border-radius:8px}img{max-width:100%;height:auto}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><h2>Tank AI Bridge</h2><p>Панель локального моста. Вставь токен, чтобы просмотреть последний снимок.</p><input id="t" placeholder="BRIDGE_TOKEN" style="width:90%"><button id="connectBtn" type="button">Подключить</button><p id="status">Не подключено</p><img id="shot"><pre id="info"></pre><script>
(() => {
  const tokenInput = document.getElementById('t');
  const connectButton = document.getElementById('connectBtn');
  const statusEl = document.getElementById('status');
  const shotEl = document.getElementById('shot');
  const infoEl = document.getElementById('info');
  const savedToken = localStorage.getItem('tankBridgeToken') || '';
  if (savedToken) tokenInput.value = savedToken;

  async function connect() {
    const t = tokenInput.value.trim();
    if (!t) { statusEl.textContent = 'Вставь токен'; return; }
    localStorage.setItem('tankBridgeToken', t);
    connectButton.disabled = true;
    statusEl.textContent = 'Токен сохранён. Подключение...';
    try {
      const response = await fetch('/api/latest', {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + t },
        cache: 'no-store'
      });
      if (!response.ok) {
        statusEl.textContent = 'Токен сохранён, ошибка подключения: HTTP ' + response.status;
        return;
      }
      const data = await response.json();
      statusEl.textContent = data.image ? 'Снимок получен: ' + data.receivedAt : 'Подключено. Снимков пока нет';
      if (data.image) shotEl.src = data.image;
      infoEl.textContent = JSON.stringify({ pendingCommand: data.pendingCommand, lastAck: data.lastAck }, null, 2);
    } catch (error) {
      statusEl.textContent = 'Ошибка сети: ' + (error && error.message ? error.message : 'не удалось связаться с сервером');
    } finally {
      connectButton.disabled = false;
    }
  }
  connectButton.addEventListener('click', connect);
  if (savedToken) connect();
})();
</script></html>`));
app.get("/health", (_req, res) => res.json({ ok: true }));
app.post("/api/screenshot", auth, upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Attach PNG/JPEG as multipart field 'image'" });
  latestImage = { mime: req.file.mimetype, data: req.file.buffer.toString("base64"), receivedAt: new Date().toISOString() };
  res.json({ ok: true, receivedAt: latestImage.receivedAt });
});
app.post("/api/screenshot-raw", auth, express.raw({ type: ["image/png", "image/jpeg"], limit: "8mb" }), (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: "Send PNG/JPEG bytes as the request body" });
  const mime = req.headers["content-type"];
  latestImage = { mime, data: req.body.toString("base64"), receivedAt: new Date().toISOString() };
  res.json({ ok: true, receivedAt: latestImage.receivedAt });
});
app.post("/api/analyze", auth, async (_req, res) => {
  if (!latestImage) return res.status(404).json({ error: "No screenshot received yet" });
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "OPENAI_API_KEY is not configured on the server" });

  try {
    const imageUrl = `data:${latestImage.mime};base64,${latestImage.data}`;
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
        instructions: "Ты — игровой помощник Blitz AI. Анализируй скриншот игры World of Tanks Blitz. Кратко опиши, что видно, положение игрока, ближайшие угрозы и безопасное следующее действие. Не выдумывай детали, которых не видно. Не выполняй действия сам.",
        input: [{
          role: "user",
          content: [
            { type: "input_text", text: "Проанализируй этот последний скриншот игры. Дай короткий и конкретный совет на русском." },
            { type: "input_image", image_url: imageUrl, detail: "high" }
          ]
        }],
        max_output_tokens: 350
      })
    });

    const data = await response.json();
    if (!response.ok) {
      console.error("OpenAI API error:", response.status, data?.error?.message || "unknown error");
      return res.status(502).json({ error: "OpenAI API request failed", status: response.status, details: data?.error?.message || "Unknown API error" });
    }

    const analysis = (data.output || [])
      .flatMap(item => item.content || [])
      .filter(item => item.type === "output_text")
      .map(item => item.text)
      .join("\\n")
      .trim();

    if (!analysis) return res.status(502).json({ error: "OpenAI returned no text", responseId: data.id || null });
    res.json({ ok: true, model: process.env.OPENAI_MODEL || "gpt-4.1-mini", analysis, receivedAt: latestImage.receivedAt });
  } catch (error) {
    console.error("Screenshot analysis failed:", error?.message || error);
    res.status(502).json({ error: "Could not analyze screenshot" });
  }
});
app.get("/api/latest", auth, (_req, res) => {
  res.json({
    image: latestImage ? `data:${latestImage.mime};base64,${latestImage.data}` : null,
    receivedAt: latestImage?.receivedAt || null,
    pendingCommand,
    lastAck
  });
});
app.post("/api/command", auth, (req, res) => {
  if (pendingCommand) return res.status(409).json({ error: "A command is already pending" });
  const c = req.body || {};
  if (c.type === "tap" && Number.isFinite(c.x) && Number.isFinite(c.y)) {
    pendingCommand = { id: crypto.randomUUID(), type: "tap", x: Math.round(c.x), y: Math.round(c.y) };
  } else if (c.type === "swipe" && [c.x1,c.y1,c.x2,c.y2].every(Number.isFinite)) {
    pendingCommand = { id: crypto.randomUUID(), type: "swipe", x1:Math.round(c.x1), y1:Math.round(c.y1), x2:Math.round(c.x2), y2:Math.round(c.y2), durationMs:Math.min(1500,Math.max(100,Number(c.durationMs)||300)) };
  } else return res.status(400).json({ error: "Use tap{x,y} or swipe{x1,y1,x2,y2,durationMs?}" });
  res.status(201).json({ ok: true, command: pendingCommand });
});
app.get("/api/command/next", auth, (_req, res) => res.json({ command: pendingCommand }));
app.post("/api/command/ack", auth, (req, res) => {
  if (!pendingCommand || req.body?.id !== pendingCommand.id) return res.status(404).json({ error: "Command not found" });
  lastAck = { id: pendingCommand.id, status: req.body.status === "done" ? "done" : "failed", at: new Date().toISOString() };
  pendingCommand = null;
  res.json({ ok: true, lastAck });
});
app.use((err, _req, res, _next) => res.status(err instanceof multer.MulterError ? 413 : 400).json({ error: err.message || "Bad request" }));
app.listen(port, "0.0.0.0", () => console.log(`Tank AI Bridge listening on ${port}`));
