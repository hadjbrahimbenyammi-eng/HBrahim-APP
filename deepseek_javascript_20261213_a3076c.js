import express from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================
//  VARIABLES D'ENVIRONNEMENT
// ============================================================
const PORT          = Number(process.env.PORT || 3000);
const N8N_URL       = process.env.N8N_URL       || 'http://n8n:5678';
const LIBRECHAT_URL = process.env.LIBRECHAT_URL || 'http://librechat:3080';
const ADMIN_USERS   = (process.env.ADMIN_USERS   || 'admin').split(',').map(s => s.trim()).filter(Boolean);
const BASIC_USERS   = (process.env.BASIC_USERS   || 'user1,user2').split(',').map(s => s.trim()).filter(Boolean);
const N8N_WEBHOOK_TOKEN = process.env.N8N_WEBHOOK_TOKEN || 'change-me';

const app = express();
app.disable('x-powered-by');

// ============================================================
//  SÉCURITÉ & MIDDLEWARE
// ============================================================
app.use(helmet({
  contentSecurityPolicy: false, // nécessaire pour proxifier n8n & LibreChat
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));
app.use(compression());
app.use(morgan('tiny'));

// ============================================================
//  API UTILITAIRE (users / admins depuis .env)
// ============================================================
app.get('/api/config', (req, res) => {
  res.json({
    app: 'inventaire-hb',
    version: '6.0.0',
    n8n:  { url: '/n8n/',       webhook: `${N8N_URL}/webhook/inventaire` },
    librechat: { url: '/chat/' },
    admins: ADMIN_USERS,
    users:  BASIC_USERS,
    webhookProtected: Boolean(N8N_WEBHOOK_TOKEN && N8N_WEBHOOK_TOKEN !== 'change-me')
  });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, ts: new Date().toISOString() });
});

// ============================================================
//  PROXY n8n  →  /n8n/  (UI + webhooks)
// ============================================================
app.use('/n8n', createProxyMiddleware({
  target: N8N_URL,
  changeOrigin: true,
  ws: true,
  pathRewrite: { '^/n8n': '' },
  onProxyReq: (proxyReq, req) => {
    // Injecte un token interne pour sécuriser les webhooks
    if (req.url.startsWith('/webhook/') && N8N_WEBHOOK_TOKEN) {
      proxyReq.setHeader('X-Inventaire-Token', N8N_WEBHOOK_TOKEN);
    }
  },
  onError: (err, req, res) => {
    console.error('[n8n proxy]', err.message);
    res.status(502).json({ ok: false, error: 'n8n indisponible' });
  }
}));

// ============================================================
//  PROXY LibreChat  →  /chat/
// ============================================================
app.use('/chat', createProxyMiddleware({
  target: LIBRECHAT_URL,
  changeOrigin: true,
  ws: true,
  pathRewrite: { '^/chat': '' },
  onError: (err, req, res) => {
    console.error('[librechat proxy]', err.message);
    res.status(502).json({ ok: false, error: 'LibreChat indisponible' });
  }
}));

// ============================================================
//  WEBHOOK SORTANT n8n (pour que l'inventaire notifie n8n)
// ============================================================
app.use(express.json({ limit: '2mb' }));
app.post('/api/notify', async (req, res) => {
  const auth = req.headers['x-inventaire-token'];
  if (N8N_WEBHOOK_TOKEN && auth !== N8N_WEBHOOK_TOKEN) {
    return res.status(401).json({ ok: false, error: 'token invalide' });
  }
  try {
    const target = `${N8N_URL}/webhook/inventaire`;
    const r = await fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Inventaire-Token': N8N_WEBHOOK_TOKEN
      },
      body: JSON.stringify(req.body)
    });
    res.json({ ok: r.ok, status: r.status });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

// ============================================================
//  STATIQUE (index.html + assets)
// ============================================================
app.use(express.static(__dirname, {
  index: 'index.html',
  maxAge: '1h',
  setHeaders: (res, file) => {
    if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));

// Fallback SPA
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/n8n') || req.path.startsWith('/chat')) return next();
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ============================================================
//  DÉMARRAGE
// ============================================================
app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Inventaire HB — http://0.0.0.0:${PORT}`);
  console.log(`   n8n       → ${N8N_URL}`);
  console.log(`   LibreChat → ${LIBRECHAT_URL}`);
  console.log(`   Admins    : ${ADMIN_USERS.join(', ')}`);
  console.log(`   Users     : ${BASIC_USERS.join(', ')}`);
});