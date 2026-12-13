import express from "express";
import helmet from "helmet";
import compression from "compression";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetch as undiciFetch } from "undici";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 8080);
const N8N_BASE = (process.env.N8N_WEBHOOK_BASE_URL || "").replace(/\/+$/, "");
const N8N_INVENTORY_PATH = process.env.N8N_INVENTORY_PATH || "inventaire";
const N8N_LIBRECHAT_PATH = process.env.N8N_LIBRECHAT_PATH || "librechat-auth";
const N8N_API_KEY = process.env.N8N_API_KEY || "";
const LIBRECHAT_BASE_URL = process.env.LIBRECHAT_BASE_URL || "";
const APP_BASE_URL = process.env.APP_BASE_URL || `http://localhost:${PORT}`;
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";
const RATE_WINDOW = Number(process.env.RATE_LIMIT_WINDOW_MS || 60000);
const RATE_MAX = Number(process.env.RATE_LIMIT_MAX || 120);

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(compression());
app.use(express.json({ limit: "1mb" }));

app.use((req, res, next) => {
  const allowed = CORS_ORIGIN === "*" ? "*" : CORS_ORIGIN.split(",").map(s => s.trim());
  if (CORS_ORIGIN === "*") res.setHeader("Access-Control-Allow-Origin", "*");
  else if (req.headers.origin && allowed.includes(req.headers.origin)) {
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Api-Key");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(rateLimit({ windowMs: RATE_WINDOW, max: RATE_MAX }));

async function callN8n(pathname, body) {
  if (!N8N_BASE) throw new Error("N8N_WEBHOOK_BASE_URL non configuré");
  const url = `${N8N_BASE}/${pathname.replace(/^\/+/, "")}`;
  const r = await undiciFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(N8N_API_KEY ? { "X-Api-Key": N8N_API_KEY } : {}) },
    body: JSON.stringify(body || {})
  });
  const text = await r.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!r.ok) throw new Error(`n8n ${r.status}: ${data?.error || text}`);
  return data;
}

app.get("/api/config", (req, res) => res.json({ ok: true, librechat: { baseUrl: LIBRECHAT_BASE_URL } }));
app.post("/api/n8n/*", async (req, res) => {
  try { res.json(await callN8n(`${N8N_INVENTORY_PATH}/${req.params[0]}`, req.body)); }
  catch (err) { res.status(502).json({ ok: false, error: err.message }); }
});
app.post("/api/auth/login", async (req, res) => {
  try { res.json(await callN8n(N8N_LIBRECHAT_PATH, req.body)); }
  catch (err) { res.status(502).json({ ok: false, error: err.message }); }
});

app.use(express.static(__dirname, { extensions: ["html"] }));
app.get("*", (req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ ok: false, error: "Not found" });
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => console.log(`Serveur prêt sur le port ${PORT}`));
