// ============================================================================
// F.A.B.S. — Gestion des Rapports Commerciaux — Version Node.js v2
// Serveur API + SPA statique + intégrations n8n (webhooks) & LibreChat (IA)
// ============================================================================
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ----------------------------------------------------------------------------
// 1. ENVIRONNEMENT & CONFIGURATION
// ----------------------------------------------------------------------------
const {
  PORT = 3000,
  JWT_SECRET = crypto.randomBytes(48).toString('hex'),
  JWT_EXPIRES_HOURS = '12',
  DB_PATH = './data/fabs_reporting.db',
  ADMIN_USERNAME = 'admin',
  ADMIN_EMAIL = 'admin@fabs.dz',
  ADMIN_PASSWORD = 'Admin123!',
  ADMIN_NAME = 'Responsable Commercial',
  N8N_WEBHOOK_URL = '',
  N8N_WEBHOOK_SECRET = '',
  N8N_API_KEY = '',
  N8N_EVENT_ENTRY_CREATED = '',
  N8N_EVENT_CLAIM_CREATED = '',
  LIBRECHAT_API_URL = '',
  LIBRECHAT_API_KEY = '',
  LIBRECHAT_MODEL = 'gpt-4o-mini',
  LIBRECHAT_ASSISTANT_ID = '',
  CORS_ORIGIN = '*',
  ALLOW_REGISTRATION = 'false'
} = process.env;

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
if (!process.env.JWT_SECRET) {
  console.warn('[WARN] JWT_SECRET non définie : une clé aléatoire a été générée (les sessions seront invalidées à chaque redémarrage). Définissez JWT_SECRET dans votre fichier .env.');
}

// ----------------------------------------------------------------------------
// 2. BASE DE DONNÉES SQLITE
// ----------------------------------------------------------------------------
fs.mkdirSync(path.dirname(path.resolve(__dirname, DB_PATH)), { recursive: true });
const db = new Database(path.resolve(__dirname, DB_PATH));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','user')),
  phone TEXT NOT NULL DEFAULT '',
  zone TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS daily_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  commercial_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_date TEXT NOT NULL,
  week_number INTEGER NOT NULL,
  year INTEGER NOT NULL,
  month INTEGER NOT NULL,
  quarter INTEGER NOT NULL,
  semester INTEGER NOT NULL,
  client_name TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL CHECK(channel IN ('TEL','COMP')),
  purpose TEXT NOT NULL CHECK(purpose IN ('PC','DEV','REL','REC','INF','SUP')),
  quote_number TEXT NOT NULL DEFAULT '',
  order_number TEXT NOT NULL DEFAULT '',
  amount_da REAL NOT NULL DEFAULT 0,
  payment_method TEXT NOT NULL DEFAULT '',
  quote_status TEXT NOT NULL DEFAULT '',
  is_claim INTEGER NOT NULL DEFAULT 0,
  claim_nature TEXT NOT NULL DEFAULT '',
  corrective_action TEXT NOT NULL DEFAULT '',
  resolution_delay TEXT NOT NULL DEFAULT '',
  is_closed INTEGER NOT NULL DEFAULT 0,
  observations TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'web',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_entries_period ON daily_entries(commercial_id, year, month, week_number);

CREATE TABLE IF NOT EXISTS monthly_targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  commercial_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year INTEGER NOT NULL,
  month INTEGER NOT NULL,
  target_revenue_da REAL NOT NULL DEFAULT 0,
  target_orders INTEGER NOT NULL DEFAULT 0,
  target_quotes INTEGER NOT NULL DEFAULT 0,
  target_contacts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(commercial_id, year, month)
);

CREATE TABLE IF NOT EXISTS weekly_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  commercial_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year INTEGER NOT NULL,
  week_number INTEGER NOT NULL,
  positive_points TEXT NOT NULL DEFAULT '',
  difficulties TEXT NOT NULL DEFAULT '',
  next_week_priorities TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(commercial_id, year, week_number)
);

CREATE TABLE IF NOT EXISTS manager_appreciations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  commercial_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_type TEXT NOT NULL,
  period_key TEXT NOT NULL,
  rating TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(commercial_id, period_type, period_key)
);

CREATE TABLE IF NOT EXISTS integrations_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  direction TEXT NOT NULL,           -- 'out' (vers n8n/LibreChat) | 'in' (depuis n8n)
  system TEXT NOT NULL,              -- 'n8n' | 'librechat'
  event TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,              -- 'ok' | 'error'
  payload TEXT NOT NULL DEFAULT '',
  response TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Seed du compte Admin par défaut (variables d'environnement)
const adminCount = db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role='admin'`).get().n;
if (adminCount === 0) {
  db.prepare(`INSERT INTO users (full_name, username, email, password_hash, role, zone)
              VALUES (?, ?, ?, ?, 'admin', 'Direction Commerciale')`)
    .run(ADMIN_NAME, ADMIN_USERNAME, ADMIN_EMAIL, bcrypt.hashSync(ADMIN_PASSWORD, 10));
  console.log(`[BOOT] Compte admin créé : ${ADMIN_USERNAME} / (mot de passe défini via ADMIN_PASSWORD)`);
}

// ----------------------------------------------------------------------------
// 3. HELPERS MÉTIER (calendrier, normalisation, KPI)
// ----------------------------------------------------------------------------
const MONTHS_FR = ['Janvier','Février','Mars','Avril','Mai','Juin','Juillet','Août','Septembre','Octobre','Novembre','Décembre'];

function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

function calendarInfo(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return { year: y, month: m, quarter: Math.floor((m - 1) / 3) + 1, semester: m <= 6 ? 1 : 2, weekNumber: isoWeek(dt) };
}

const cleanId = v => ['', '/', '-', '—', 'n/a', 'neant'].includes(String(v ?? '').trim().toLowerCase()) ? '' : String(v ?? '').trim();
const normChannel = v => ({ tel: 'TEL', téléphone: 'TEL', comp: 'COMP', comptoir: 'COMP' })[String(v ?? '').trim().toLowerCase()] || 'TEL';
const normPurpose = v => ({ pc: 'PC', commande: 'PC', dev: 'DEV', devis: 'DEV', rel: 'REL', relance: 'REL', rec: 'REC', réclamation: 'REC', inf: 'INF', info: 'INF', sup: 'SUP', sav: 'SUP' })[String(v ?? '').trim().toLowerCase()] || 'INF';
const normPayment = v => ({ esp: 'ESP', espèces: 'ESP', chq: 'CHQ', chèque: 'CHQ', virt: 'VIRT', virement: 'VIRT', diff: 'DIFF', différé: 'DIFF' })[String(v ?? '').trim().toLowerCase()] || '';
const normStatus = v => ({ accepté: 'ACCEPTÉ', accepte: 'ACCEPTÉ', refusé: 'REFUSÉ', refuse: 'REFUSÉ', 'en att': 'EN ATT', 'en attente': 'EN ATT' })[String(v ?? '').trim().toLowerCase()] || '';
const isYes = v => ['o','oui','yes','1','true','x'].includes(String(v ?? '').trim().toLowerCase());

function computeMetrics(entries, targets = []) {
  const m = {
    totalContacts: 0, incomingCalls: 0, outgoingRelances: 0, totalCalls: 0,
    telQuotes: 0, telOrders: 0, telRevenueDA: 0,
    counterClients: 0, counterQuotes: 0, counterOrders: 0, counterRevenueDA: 0,
    totalQuotes: 0, quotesAccepted: 0, quotesRefused: 0, quotesPending: 0,
    totalOrders: 0, totalRevenueDA: 0, averageBasketDA: 0,
    totalClaims: 0, closedClaims: 0, openClaims: 0, claimClosureRate: 100,
    quoteConversionRate: 0, targetRevenueDA: 0, achievementRate: 0, achievementStatus: 'Non défini',
    paymentBreakdownDA: { ESP: 0, CHQ: 0, VIRT: 0, DIFF: 0, AUTRE: 0 },
    purposeBreakdown: { PC: 0, DEV: 0, REL: 0, REC: 0, INF: 0, SUP: 0 }
  };
  for (const e of entries) {
    m.totalContacts++; m.totalRevenueDA += e.amount_da;
    const hasOrder = !!e.order_number;
    if (e.channel === 'TEL') {
      m.totalCalls++;
      if (e.purpose === 'REL') m.outgoingRelances++; else m.incomingCalls++;
      if (e.purpose === 'DEV') m.telQuotes++;
      if (hasOrder) m.telOrders++;
      m.telRevenueDA += e.amount_da;
    } else {
      m.counterClients++;
      if (e.purpose === 'DEV') m.counterQuotes++;
      if (hasOrder) m.counterOrders++;
      m.counterRevenueDA += e.amount_da;
    }
    if (e.purpose === 'DEV') m.totalQuotes++;
    if (e.quote_status === 'ACCEPTÉ') m.quotesAccepted++;
    else if (e.quote_status === 'REFUSÉ') m.quotesRefused++;
    else if (e.quote_status === 'EN ATT') m.quotesPending++;
    if (hasOrder) m.totalOrders++;
    if (e.is_claim) { m.totalClaims++; if (e.is_closed) m.closedClaims++; else m.openClaims++; }
    const pm = e.payment_method || (e.amount_da > 0 ? 'AUTRE' : null);
    if (pm) m.paymentBreakdownDA[pm] = (m.paymentBreakdownDA[pm] || 0) + e.amount_da;
    m.purposeBreakdown[e.purpose] = (m.purposeBreakdown[e.purpose] || 0) + 1;
  }
  m.quoteConversionRate = m.totalQuotes > 0 ? Math.round(m.quotesAccepted / m.totalQuotes * 1000) / 10 : 0;
  m.averageBasketDA = m.totalOrders > 0 ? Math.round(m.totalRevenueDA / m.totalOrders * 100) / 100 : 0;
  m.claimClosureRate = m.totalClaims > 0 ? Math.round(m.closedClaims / m.totalClaims * 1000) / 10 : 100;
  m.targetRevenueDA = targets.reduce((s, t) => s + t.target_revenue_da, 0);
  if (m.targetRevenueDA > 0) {
    m.achievementRate = Math.round(m.totalRevenueDA / m.targetRevenueDA * 1000) / 10;
    m.achievementStatus = m.achievementRate >= 100 ? 'Objectif atteint' : m.achievementRate >= 80 ? 'En cours' : 'En retard';
  }
  return m;
}

// ----------------------------------------------------------------------------
// 4. INTÉGRATIONS : n8n (webhooks) & LibreChat (IA)
// ----------------------------------------------------------------------------
async function sendToN8N(event, payload) {
  const url = event === 'claim' ? (N8N_EVENT_CLAIM_CREATED || N8N_WEBHOOK_URL) : (N8N_EVENT_ENTRY_CREATED || N8N_WEBHOOK_URL);
  if (!url) return { skipped: true };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(N8N_WEBHOOK_SECRET ? { 'X-Fabs-Secret': N8N_WEBHOOK_SECRET } : {}),
        ...(N8N_API_KEY ? { 'X-N8N-API-KEY': N8N_API_KEY } : {})
      },
      body: JSON.stringify({ event, source: 'fabs-reporting', timestamp: new Date().toISOString(), data: payload })
    });
    const bodyText = await res.text().catch(() => '');
    db.prepare(`INSERT INTO integrations_log (direction, system, event, status, payload, response) VALUES ('out','n8n',?,?,?,?)`)
      .run(event, res.ok ? 'ok' : 'error', JSON.stringify(payload), bodyText.slice(0, 2000));
    return { ok: res.ok, status: res.status };
  } catch (err) {
    db.prepare(`INSERT INTO integrations_log (direction, system, event, status, payload, response) VALUES ('out','n8n',?,?,?,?)`)
      .run(event, 'error', JSON.stringify(payload), String(err.message));
    return { ok: false, error: err.message };
  }
}

async function askLibreChat(question, context) {
  if (!LIBRECHAT_API_URL) throw new Error('LIBRECHAT_API_URL non configurée. Renseignez-la dans le fichier .env.');
  const res = await fetch(`${LIBRECHAT_API_URL.replace(/\/+$/, '')}/api/ask/openAI`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(LIBRECHAT_API_KEY ? { Authorization: `Bearer ${LIBRECHAT_API_KEY}` } : {})
    },
    body: JSON.stringify({
      model: LIBRECHAT_MODEL,
      assistant_id: LIBRECHAT_ASSISTANT_ID || undefined,
      prompt: question,
      context
    })
  });
  const text = await res.text();
  db.prepare(`INSERT INTO integrations_log (direction, system, event, status, payload, response) VALUES ('out','librechat','chat',?,?,?)`)
    .run(res.ok ? 'ok' : 'error', question.slice(0, 500), text.slice(0, 2000));
  if (!res.ok) throw new Error(`LibreChat a répondu ${res.status} : ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { return { text }; }
}

// ----------------------------------------------------------------------------
// 5. APPLICATION EXPRESS + AUTH JWT (cookie httpOnly)
// ----------------------------------------------------------------------------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.use(cors({ origin: CORS_ORIGIN === '*' ? true : CORS_ORIGIN.split(','), credentials: true }));

const COOKIE_NAME = 'fabs_token';
function signToken(user) {
  return jwt.sign({ id: user.id, username: user.username, role: user.role, name: user.full_name },
    JWT_SECRET, { expiresIn: `${Number(JWT_EXPIRES_HOURS) || 12}h` });
}
function authRequired(req, res, next) {
  const token = req.cookies?.[COOKIE_NAME] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Non authentifié. Veuillez vous connecter.' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.prepare(`SELECT id, full_name, username, email, role, phone, zone, is_active FROM users WHERE id=?`).get(payload.id);
    if (!user || !user.is_active) return res.status(401).json({ error: 'Compte introuvable ou désactivé.' });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'Session invalide ou expirée.' });
  }
}
const adminRequired = (req, res, next) =>
  req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Accès réservé aux administrateurs (admin).' });

// ---------------------------- AUTH ----------------------------
app.post('/api/auth/login', (req, res) => {
  const { identifier, password } = req.body || {};
  const user = db.prepare(`SELECT * FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE`)
    .get(String(identifier || '').trim(), String(identifier || '').trim());
  if (!user || !user.is_active || !bcrypt.compareSync(String(password || ''), user.password_hash)) {
    return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });
  }
  res.cookie(COOKIE_NAME, signToken(user), {
    httpOnly: true, sameSite: 'lax', secure: IS_PRODUCTION, maxAge: (Number(JWT_EXPIRES_HOURS) || 12) * 3600 * 1000
  });
  res.json({ id: user.id, fullName: user.full_name, username: user.username, email: user.email, role: user.role, zone: user.zone });
});

app.post('/api/auth/logout', (_req, res) => res.clearCookie(COOKIE_NAME).json({ ok: true }));
app.get('/api/auth/me', authRequired, (req, res) => res.json(req.user));

app.post('/api/auth/change-password', authRequired, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 6) return res.status(400).json({ error: 'Nouveau mot de passe : 6 caractères minimum.' });
  const row = db.prepare(`SELECT password_hash FROM users WHERE id=?`).get(req.user.id);
  if (!bcrypt.compareSync(String(currentPassword || ''), row.password_hash)) return res.status(400).json({ error: 'Mot de passe actuel incorrect.' });
  db.prepare(`UPDATE users SET password_hash=? WHERE id=?`).run(bcrypt.hashSync(newPassword, 10), req.user.id);
  res.json({ ok: true });
});

if (ALLOW_REGISTRATION === 'true') {
  app.post('/api/auth/register', (req, res) => {
    const { fullName, username, email, password } = req.body || {};
    if (!fullName || !username || !email || !password || String(password).length < 6)
      return res.status(400).json({ error: 'Champs requis manquants ou mot de passe trop court (6 car. min).' });
    try {
      const info = db.prepare(`INSERT INTO users (full_name, username, email, password_hash, role) VALUES (?,?,?,?,'user')`)
        .run(fullName.trim(), username.trim(), email.trim(), bcrypt.hashSync(password, 10));
      res.status(201).json({ id: info.lastInsertRowid });
    } catch {
      res.status(400).json({ error: 'Nom d\'utilisateur ou e-mail déjà utilisé.' });
    }
  });
}

// ---------------------------- UTILISATEURS (admin) ----------------------------
app.get('/api/users', authRequired, adminRequired, (_req, res) => {
  res.json(db.prepare(`SELECT id, full_name, username, email, role, phone, zone, is_active, created_at FROM users ORDER BY role='admin' DESC, full_name`).all());
});

app.post('/api/users', authRequired, adminRequired, (req, res) => {
  const { fullName, username, email, password, phone = '', zone = '', role = 'user' } = req.body || {};
  if (!fullName || !username || !email || !password || String(password).length < 6)
    return res.status(400).json({ error: 'Champs requis manquants ou mot de passe trop court (6 car. min).' });
  try {
    const info = db.prepare(`INSERT INTO users (full_name, username, email, password_hash, role, phone, zone) VALUES (?,?,?,?,?,?,?)`)
      .run(fullName.trim(), username.trim(), email.trim(), bcrypt.hashSync(password, 10),
           role === 'admin' ? 'admin' : 'user', phone.trim(), zone.trim());
    res.status(201).json({ id: info.lastInsertRowid });
  } catch {
    res.status(400).json({ error: 'Nom d\'utilisateur ou e-mail déjà utilisé.' });
  }
});

app.put('/api/users/:id', authRequired, adminRequired, (req, res) => {
  const { fullName, email, phone = '', zone = '', isActive, newPassword } = req.body || {};
  const target = db.prepare(`SELECT * FROM users WHERE id=?`).get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  if (target.role === 'admin' && isActive === false) return res.status(400).json({ error: 'Impossible de désactiver le compte admin principal.' });
  db.prepare(`UPDATE users SET full_name=?, email=?, phone=?, zone=?, is_active=? ${newPassword ? ', password_hash=?' : ''} WHERE id=?`)
    .run(...(newPassword
      ? [fullName ?? target.full_name, email ?? target.email, phone, zone, isActive ? 1 : 0, bcrypt.hashSync(newPassword, 10), target.id]
      : [fullName ?? target.full_name, email ?? target.email, phone, zone, isActive ? 1 : 0, target.id]));
  res.json({ ok: true });
});

app.delete('/api/users/:id', authRequired, adminRequired, (req, res) => {
  const target = db.prepare(`SELECT * FROM users WHERE id=?`).get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  if (target.role === 'admin') return res.status(400).json({ error: 'Le compte admin ne peut pas être supprimé.' });
  db.prepare(`DELETE FROM users WHERE id=?`).run(target.id);
  res.json({ ok: true });
});

// ---------------------------- SAISIES QUOTIDIENNES ----------------------------
function serializeEntry(e) {
  return {
    id: e.id, commercialId: e.commercial_id, commercialName: e.commercial_name || '',
    entryDate: e.entry_date, weekNumber: e.week_number, year: e.year, month: e.month, quarter: e.quarter, semester: e.semester,
    clientName: e.client_name, channel: e.channel, purpose: e.purpose,
    quoteNumber: e.quote_number, orderNumber: e.order_number, amountDA: e.amount_da,
    paymentMethod: e.payment_method, quoteStatus: e.quote_status,
    isClaim: !!e.is_claim, claimNature: e.claim_nature, correctiveAction: e.corrective_action,
    resolutionDelay: e.resolution_delay, isClosed: !!e.is_closed, observations: e.observations,
    source: e.source, createdAt: e.created_at
  };
}

app.get('/api/entries', authRequired, (req, res) => {
  const { commercialId, year, month, weekNumber, quarter, semester, channel, purpose, onlyClaims, onlyOpenClaims, search, page = 1, pageSize = 50 } = req.query;
  const where = []; const params = [];
  if (req.user.role !== 'admin') { where.push('e.commercial_id = ?'); params.push(req.user.id); }
  else if (commercialId) { where.push('e.commercial_id = ?'); params.push(Number(commercialId)); }
  if (year) { where.push('e.year = ?'); params.push(Number(year)); }
  if (month) { where.push('e.month = ?'); params.push(Number(month)); }
  if (weekNumber) { where.push('e.week_number = ?'); params.push(Number(weekNumber)); }
  if (quarter) { where.push('e.quarter = ?'); params.push(Number(quarter)); }
  if (semester) { where.push('e.semester = ?'); params.push(Number(semester)); }
  if (channel) { where.push('e.channel = ?'); params.push(String(channel)); }
  if (purpose) { where.push('e.purpose = ?'); params.push(String(purpose)); }
  if (onlyClaims === 'true') where.push('e.is_claim = 1');
  if (onlyOpenClaims === 'true') where.push('e.is_claim = 1 AND e.is_closed = 0');
  if (search) { where.push(`(e.client_name LIKE ? OR e.quote_number LIKE ? OR e.order_number LIKE ? OR e.observations LIKE ?)`); const q = `%${search}%`; params.push(q, q, q, q); }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = db.prepare(`SELECT COUNT(*) n FROM daily_entries e ${whereSql}`).get(...params).n;
  const size = Math.min(Math.max(Number(pageSize), 10), 500);
  const rows = db.prepare(`
    SELECT e.*, u.full_name AS commercial_name FROM daily_entries e JOIN users u ON u.id = e.commercial_id
    ${whereSql} ORDER BY e.entry_date DESC, e.id DESC LIMIT ? OFFSET ?`).all(...params, size, (Number(page) - 1) * size);
  res.json({ items: rows.map(serializeEntry), totalCount: total, page: Number(page), pageSize: size });
});

app.post('/api/entries', authRequired, async (req, res) => {
  const b = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.entryDate || ''))) return res.status(400).json({ error: 'Date invalide (format AAAA-MM-JJ).' });
  const commercialId = req.user.role === 'admin' && b.commercialId ? Number(b.commercialId) : req.user.id;
  if (req.user.role !== 'admin' && commercialId !== req.user.id) return res.status(403).json({ error: 'Accès refusé.' });
  const purpose = normPurpose(b.purpose);
  const isClaim = isYes(b.isClaim) || purpose === 'REC' ? 1 : 0;
  const cal = calendarInfo(b.entryDate);
  const info = db.prepare(`
    INSERT INTO daily_entries (commercial_id, entry_date, week_number, year, month, quarter, semester,
      client_name, channel, purpose, quote_number, order_number, amount_da, payment_method, quote_status,
      is_claim, claim_nature, corrective_action, resolution_delay, is_closed, observations, source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'web')`)
    .run(commercialId, b.entryDate, cal.weekNumber, cal.year, cal.month, cal.quarter, cal.semester,
      String(b.clientName || '').trim(), normChannel(b.channel), purpose, cleanId(b.quoteNumber), cleanId(b.orderNumber),
      Math.max(0, Number(b.amountDA) || 0), normPayment(b.paymentMethod), normStatus(b.quoteStatus),
      isClaim, String(b.claimNature || ''), String(b.correctiveAction || ''), String(b.resolutionDelay || ''),
      isClaim && isYes(b.isClosed) ? 1 : 0, String(b.observations || ''));
  const entry = db.prepare(`SELECT e.*, u.full_name AS commercial_name FROM daily_entries e JOIN users u ON u.id=e.commercial_id WHERE e.id=?`).get(info.lastInsertRowid);
  // Déclencheur n8n (non bloquant pour l'utilisateur)
  sendToN8N(isClaim ? 'claim' : 'entry', serializeEntry(entry)).catch(() => {});
  res.status(201).json(serializeEntry(entry));
});

app.put('/api/entries/:id', authRequired, (req, res) => {
  const entry = db.prepare(`SELECT * FROM daily_entries WHERE id=?`).get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Saisie introuvable.' });
  if (req.user.role !== 'admin' && entry.commercial_id !== req.user.id) return res.status(403).json({ error: 'Accès refusé.' });
  const b = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.entryDate || ''))) return res.status(400).json({ error: 'Date invalide (format AAAA-MM-JJ).' });
  const purpose = normPurpose(b.purpose);
  const isClaim = isYes(b.isClaim) || purpose === 'REC' ? 1 : 0;
  const cal = calendarInfo(b.entryDate);
  db.prepare(`UPDATE daily_entries SET entry_date=?, week_number=?, year=?, month=?, quarter=?, semester=?,
      client_name=?, channel=?, purpose=?, quote_number=?, order_number=?, amount_da=?, payment_method=?,
      quote_status=?, is_claim=?, claim_nature=?, corrective_action=?, resolution_delay=?, is_closed=?,
      observations=?, updated_at=datetime('now') WHERE id=?`)
    .run(b.entryDate, cal.weekNumber, cal.year, cal.month, cal.quarter, cal.semester,
      String(b.clientName || '').trim(), normChannel(b.channel), purpose, cleanId(b.quoteNumber), cleanId(b.orderNumber),
      Math.max(0, Number(b.amountDA) || 0), normPayment(b.paymentMethod), normStatus(b.quoteStatus), isClaim,
      String(b.claimNature || ''), String(b.correctiveAction || ''), String(b.resolutionDelay || ''),
      isClaim && isYes(b.isClosed) ? 1 : 0, String(b.observations || ''), entry.id);
  res.json({ ok: true });
});

app.delete('/api/entries/:id', authRequired, (req, res) => {
  const entry = db.prepare(`SELECT * FROM daily_entries WHERE id=?`).get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Saisie introuvable.' });
  if (req.user.role !== 'admin' && entry.commercial_id !== req.user.id) return res.status(403).json({ error: 'Accès refusé.' });
  db.prepare(`DELETE FROM daily_entries WHERE id=?`).run(entry.id);
  res.json({ ok: true });
});

// ---------------------------- TABLEAUX DE BORD (4 périodes) ----------------------------
app.get('/api/dashboard', authRequired, (req, res) => {
  const periodType = { weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Quarterly', semiannual: 'SemiAnnual' }[String(req.query.periodType || 'monthly').toLowerCase()] || 'Monthly';
  const year = Number(req.query.year) || new Date().getFullYear();
  const month = Number(req.query.month) || (new Date().getMonth() + 1);
  const quarter = Number(req.query.quarter) || Math.floor((month - 1) / 3) + 1;
  const semester = Number(req.query.semester) || (month <= 6 ? 1 : 2);
  const weekNumber = req.query.weekNumber ? Number(req.query.weekNumber) : null;
  const commercialId = req.user.role === 'admin' ? (req.query.commercialId ? Number(req.query.commercialId) : null) : req.user.id;

  const entriesWhere = [];
  const params = [];
  if (commercialId) { entriesWhere.push('commercial_id = ?'); params.push(commercialId); }
  let periodSql = '';
  if (periodType === 'Weekly') periodSql = weekNumber ? 'week_number = @week' : 'month = @month';
  else if (periodType === 'Monthly') periodSql = 'month = @month';
  else if (periodType === 'Quarterly') periodSql = 'quarter = @quarter';
  else periodSql = 'semester = @semester';
  entriesWhere.push(periodSql);
  entriesWhere.push('year = @year');
  const named = { year, month, quarter, semester, week: weekNumber };
  const entries = db.prepare(`SELECT * FROM daily_entries WHERE year = @year AND ${periodSql}`).all(named);

  // Sous-périodes pour graphiques
  const buckets = [];
  if (periodType === 'Weekly' && weekNumber) {
    const dates = [...new Set(entries.map(e => e.entry_date))].sort();
    for (const d of dates) {
      buckets.push({ key: d, label: new Date(d + 'T12:00:00').toLocaleDateString('fr-FR', { weekday: 'short', day: '2-digit', month: '2-digit' }), metrics: computeMetrics(entries.filter(e => e.entry_date === d)) });
    }
  } else if (periodType === 'Weekly' || periodType === 'Monthly') {
    const weeks = [...new Set(entries.map(e => e.week_number))].sort((a, b) => a - b);
    for (const w of weeks) buckets.push({ key: `${year}-W${String(w).padStart(2, '0')}`, label: `Sem. ${w}`, metrics: computeMetrics(entries.filter(e => e.week_number === w)) });
  } else {
    const start = periodType === 'Quarterly' ? (quarter - 1) * 3 + 1 : (semester === 1 ? 1 : 7);
    for (let m = start; m < start + 3 * (periodType === 'Quarterly' ? 1 : 2); m++) {
      const monthEntries = entries.filter(e => e.month === m);
      const monthTargets = commercialId
        ? db.prepare(`SELECT * FROM monthly_targets WHERE commercial_id=? AND year=? AND month=?`).all(commercialId, year, m)
        : db.prepare(`SELECT * FROM monthly_targets WHERE year=? AND month=?`).all(year, m);
      buckets.push({ key: `${year}-${String(m).padStart(2, '0')}`, label: MONTHS_FR[m - 1], metrics: computeMetrics(monthEntries, monthTargets) });
    }
  }

  const targets = commercialId
    ? db.prepare(`SELECT * FROM monthly_targets WHERE commercial_id=? AND year=? AND month=?`).all(commercialId, year, month)
    : db.prepare(`SELECT * FROM monthly_targets WHERE year=? AND month=?`).all(year, month);
  const summary = computeMetrics(entries, targets);

  // Classement multi-commerciaux (admin)
  const ranking = [];
  if (req.user.role === 'admin') {
    const commercials = db.prepare(`SELECT id, full_name, zone FROM users WHERE role='user' ORDER BY full_name`).all();
    for (const c of commercials) {
      const ce = entries.filter(e => e.commercial_id === c.id);
      const ct = commercialId ? [] : db.prepare(`SELECT * FROM monthly_targets WHERE commercial_id=? AND year=? AND month=?`).all(c.id, year, month);
      ranking.push({ commercialId: c.id, commercialName: c.full_name, zone: c.zone, metrics: computeMetrics(ce, ct) });
    }
    ranking.sort((a, b) => b.metrics.totalRevenueDA - a.metrics.totalRevenueDA || b.metrics.totalOrders - a.metrics.totalOrders);
    ranking.forEach((r, i) => r.rank = i + 1);
  }

  // Alertes automatiques
  const alerts = [];
  const scope = ranking.length && !commercialId ? ranking : [{ commercialId, commercialName: commercialId ? (db.prepare(`SELECT full_name FROM users WHERE id=?`).get(commercialId)?.full_name || '') : 'Équipe', metrics: summary }];
  for (const s of scope) {
    const m = s.metrics;
    const name = s.commercialName || 'Équipe';
    if (m.targetRevenueDA > 0) alerts.push({ indicator: "Taux d'atteinte CA", who: name, value: `${m.achievementRate} %`, threshold: '≥ 80 %', severity: m.achievementRate >= 100 ? 'ok' : m.achievementRate >= 80 ? 'warning' : 'danger' });
    if (m.totalQuotes > 0) alerts.push({ indicator: 'Taux transf. devis', who: name, value: `${m.quoteConversionRate} %`, threshold: '≥ 60 %', severity: m.quoteConversionRate >= 60 ? 'ok' : 'danger' });
    alerts.push({ indicator: 'Récla. non clôturées', who: name, value: String(m.openClaims), threshold: '0', severity: m.openClaims === 0 ? 'ok' : 'danger' });
    if (m.totalContacts === 0) alerts.push({ indicator: 'Activité', who: name, value: '0 contact', threshold: '> 0', severity: 'warning' });
  }
  alerts.sort((a, b) => ({ danger: 0, warning: 1, ok: 2 }[a.severity] - ({ danger: 0, warning: 1, ok: 2 }[b.severity])));

  // Notes hebdo & appréciation
  const weeklyNotes = weekNumber || periodType === 'Weekly'
    ? db.prepare(`SELECT w.*, u.full_name AS commercial_name FROM weekly_notes w JOIN users u ON u.id=w.commercial_id WHERE w.year=? ${weekNumber ? 'AND w.week_number=?' : ''}`).all(year, ...(weekNumber ? [weekNumber] : [])).map(w => ({ commercialId: w.commercial_id, commercialName: w.commercial_name, weekNumber: w.week_number, positivePoints: w.positive_points, difficulties: w.difficulties, nextWeekPriorities: w.next_week_priorities }))
    : [];

  const periodKey = periodType === 'Weekly' ? `${year}-W${String(weekNumber || isoWeek(new Date())).padStart(2, '0')}`
    : periodType === 'Monthly' ? `${year}-${String(month).padStart(2, '0')}`
    : periodType === 'Quarterly' ? `${year}-T${quarter}` : `${year}-S${semester}`;
  const appreciation = commercialId
    ? db.prepare(`SELECT * FROM manager_appreciations WHERE commercial_id=? AND period_type=? AND period_key=?`).get(commercialId, periodType, periodKey) || null
    : null;

  res.json({
    periodType, periodKey, year, commercialId,
    periodLabel: periodType === 'Weekly' ? (weekNumber ? `Semaine ${weekNumber} — ${year}` : `Hebdomadaire — ${MONTHS_FR[month - 1]} ${year}`)
      : periodType === 'Monthly' ? `${MONTHS_FR[month - 1]} ${year}`
      : periodType === 'Quarterly' ? `Trimestre ${quarter} (${year})` : `Semestre ${semester} (${year})`,
    summary, buckets, ranking, alerts, weeklyNotes,
    appreciation: appreciation ? { rating: appreciation.rating, comment: appreciation.comment, updatedAt: appreciation.updated_at } : null
  });
});

// ---------------------------- OBJECTIFS (admin) ----------------------------
app.get('/api/targets', authRequired, (req, res) => {
  const year = Number(req.query.year) || new Date().getFullYear();
  const commercialId = req.user.role === 'admin' ? (req.query.commercialId ? Number(req.query.commercialId) : null) : req.user.id;
  const rows = commercialId
    ? db.prepare(`SELECT * FROM monthly_targets WHERE commercial_id=? AND year=? ORDER BY month`).all(commercialId, year)
    : db.prepare(`SELECT * FROM monthly_targets WHERE year=? ORDER BY commercial_id, month`).all(year);
  res.json(rows.map(r => ({ commercialId: r.commercial_id, year: r.year, month: r.month, targetRevenueDA: r.target_revenue_da, targetOrders: r.target_orders, targetQuotes: r.target_quotes, targetContacts: r.target_contacts })));
});

app.put('/api/targets', authRequired, adminRequired, (req, res) => {
  const { commercialId, year, month, targetRevenueDA = 0, targetOrders = 0, targetQuotes = 0, targetContacts = 0 } = req.body || {};
  if (!commercialId || !year || !(month >= 1 && month <= 12)) return res.status(400).json({ error: 'Paramètres invalides (commercialId, year, month requis).' });
  db.prepare(`INSERT INTO monthly_targets (commercial_id, year, month, target_revenue_da, target_orders, target_quotes, target_contacts)
              VALUES (?,?,?,?,?,?,?)
              ON CONFLICT(commercial_id, year, month) DO UPDATE SET target_revenue_da=excluded.target_revenue_da,
                target_orders=excluded.target_orders, target_quotes=excluded.target_quotes,
                target_contacts=excluded.target_contacts, updated_at=datetime('now')`)
    .run(commercialId, year, month, Math.max(0, Number(targetRevenueDA)), Math.max(0, Number(targetOrders)), Math.max(0, Number(targetQuotes)), Math.max(0, Number(targetContacts)));
  res.json({ ok: true });
});

// ---------------------------- NOTES HEBDO & APPRÉCIATIONS ----------------------------
app.put('/api/weekly-notes', authRequired, (req, res) => {
  const { year, weekNumber, positivePoints = '', difficulties = '', nextWeekPriorities = '' } = req.body || {};
  const commercialId = req.user.role === 'admin' && req.body.commercialId ? Number(req.body.commercialId) : req.user.id;
  db.prepare(`INSERT INTO weekly_notes (commercial_id, year, week_number, positive_points, difficulties, next_week_priorities)
              VALUES (?,?,?,?,?,?)
              ON CONFLICT(commercial_id, year, week_number) DO UPDATE SET positive_points=excluded.positive_points,
                difficulties=excluded.difficulties, next_week_priorities=excluded.next_week_priorities, updated_at=datetime('now')`)
    .run(commercialId, year, weekNumber, positivePoints, difficulties, nextWeekPriorities);
  res.json({ ok: true });
});

app.put('/api/appreciations', authRequired, adminRequired, (req, res) => {
  const { commercialId, periodType, periodKey, rating = '', comment = '' } = req.body || {};
  if (!commercialId || !periodType || !periodKey) return res.status(400).json({ error: 'commercialId, periodType et periodKey requis.' });
  db.prepare(`INSERT INTO manager_appreciations (commercial_id, period_type, period_key, rating, comment)
              VALUES (?,?,?,?,?)
              ON CONFLICT(commercial_id, period_type, period_key) DO UPDATE SET rating=excluded.rating,
                comment=excluded.comment, updated_at=datetime('now')`)
    .run(commercialId, periodType, periodKey, rating, comment);
  res.json({ ok: true });
});

// ============================================================================
// INTÉGRATION n8n — Webhook ENTRANT (n8n → FABS) protégé par secret partagé
// ============================================================================
app.post('/api/n8n/webhook', (req, res) => {
  const secret = req.headers['x-fabs-secret'] || req.query.secret || '';
  if (N8N_WEBHOOK_SECRET && secret !== N8N_WEBHOOK_SECRET) {
    return res.status(401).json({ error: 'Secret de webhook invalide.' });
  }
  const b = req.body || {};
  const events = [];
  if (Array.isArray(b.entries)) {
    for (const e of b.entries) {
      const date = String(e.entryDate || e.entry_date || new Date().toISOString().slice(0, 10));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { events.push({ ok: false, error: `Date invalide : ${date}` }); continue; }
      const commercial = e.commercialUsername ? db.prepare(`SELECT id FROM users WHERE username=? COLLATE NOCASE`).get(String(e.commercialUsername)) : null;
      const commercialId = commercial?.id || Number(e.commercialId) || db.prepare(`SELECT id FROM users WHERE role='user' LIMIT 1`).get()?.id;
      if (!commercialId) { events.push({ ok: false, error: 'Aucun commercial disponible.' }); continue; }
      const purpose = normPurpose(e.purpose);
      const isClaim = isYes(e.isClaim) || purpose === 'REC' ? 1 : 0;
      const cal = calendarInfo(date);
      const info = db.prepare(`INSERT INTO daily_entries (commercial_id, entry_date, week_number, year, month, quarter, semester,
          client_name, channel, purpose, quote_number, order_number, amount_da, payment_method, quote_status,
          is_claim, claim_nature, corrective_action, resolution_delay, is_closed, observations, source)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'n8n')`)
        .run(commercialId, date, cal.weekNumber, cal.year, cal.month, cal.quarter, cal.semester,
          String(e.clientName || ''), normChannel(e.channel), purpose, cleanId(e.quoteNumber), cleanId(e.orderNumber),
          Math.max(0, Number(e.amountDA) || 0), normPayment(e.paymentMethod), normStatus(e.quoteStatus),
          isClaim, String(e.claimNature || ''), String(e.correctiveAction || ''), String(e.resolutionDelay || ''),
          isClaim && isYes(e.isClosed) ? 1 : 0, String(e.observations || ''));
      events.push({ ok: true, id: info.lastInsertRowid });
    }
  } else {
    return res.status(400).json({ error: "Payload attendu : { entries: [ ... ] } — cf. README-MODIFICATIONS.md." });
  }
  db.prepare(`INSERT INTO integrations_log (direction, system, event, status, payload, response) VALUES ('in','n8n','entries','ok',?,?)`)
    .run(JSON.stringify(b).slice(0, 2000), JSON.stringify(events).slice(0, 2000));
  res.json({ ok: true, inserted: events.filter(e => e.ok).length, events });
});

// ============================================================================
// INTÉGRATION LibreChat — Assistant IA avec contexte des KPI de la période
// ============================================================================
app.post('/api/ai/chat', authRequired, async (req, res) => {
  try {
    const { question } = req.body || {};
    if (!question) return res.status(400).json({ error: 'La question est requise.' });
    // Contexte : KPI du mois courant de l'utilisateur
    const year = new Date().getFullYear();
    const month = new Date().getMonth() + 1;
    const cid = req.user.role === 'admin' ? null : req.user.id;
    const entries = cid
      ? db.prepare(`SELECT * FROM daily_entries WHERE commercial_id=? AND year=? AND month=?`).all(cid, year, month)
      : db.prepare(`SELECT * FROM daily_entries WHERE year=? AND month=?`).all(year, month);
    const kpi = computeMetrics(entries);
    const context = `Rapport F.A.B.S. ${req.user.full_name} — ${MONTHS_FR[month - 1]} ${year} : CA total ${kpi.totalRevenueDA} DA, ${kpi.totalOrders} commandes, ${kpi.totalQuotes} devis (${kpi.quoteConversionRate}% transformés), ${kpi.totalClaims} réclamations dont ${kpi.openClaims} ouvertes, panier moyen ${kpi.averageBasketDA} DA. Réponds en français, de façon concise et orientée business.`;
    const answer = await askLibreChat(String(question).slice(0, 4000), context);
    res.json({ ok: true, answer: answer.text || answer.content || JSON.stringify(answer) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Journal des intégrations (admin) + santé
app.get('/api/integrations/log', authRequired, adminRequired, (_req, res) => {
  res.json(db.prepare(`SELECT * FROM integrations_log ORDER BY id DESC LIMIT 100`).all());
});
app.get('/api/integrations/status', authRequired, (_req, res) => {
  res.json({
    n8n: { configured: Boolean(N8N_WEBHOOK_URL), webhookUrl: N8N_WEBHOOK_URL ? '***configuré***' : '', events: { entry: Boolean(N8N_EVENT_ENTRY_CREATED), claim: Boolean(N8N_EVENT_CLAIM_CREATED) } },
    librechat: { configured: Boolean(LIBRECHAT_API_URL), url: LIBRECHAT_API_URL ? '***configuré***' : '', model: LIBRECHAT_MODEL }
  });
});
app.get('/health', (_req, res) => res.json({ ok: true, version: '2.0.0' }));

// ---------------------------- SPA STATIQUE ----------------------------
app.use(express.static(__dirname));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(Number(PORT), '0.0.0.0', () => {
  console.log(`\n  F.A.B.S. Reporting v2.0.0 démarré : http://localhost:${PORT}`);
  console.log(`  n8n : ${N8N_WEBHOOK_URL ? 'connecté (' + N8N_WEBHOOK_URL + ')' : 'non configuré (N8N_WEBHOOK_URL)'} | Webhook entrant : /api/n8n/webhook`);
  console.log(`  LibreChat : ${LIBRECHAT_API_URL ? 'connecté (' + LIBRECHAT_API_URL + ')' : 'non configuré (LIBRECHAT_API_URL)'}\n`);
});
