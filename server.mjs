'use strict';
/* ============================================================================
 * RÉCLAMATIONS CLIENTS — suivi par commercial, rôles admin/commercial
 * ----------------------------------------------------------------------------
 * Fichier unique : serveur HTTP + API JSON + base SQLite (node:sqlite intégré).
 * Le frontend complet (SPA) est servi depuis index.html.
 *
 * RÔLES :
 *  - admin      : tout voir, gérer clients/utilisateurs, supprimer, exporter
 *  - commercial : voir uniquement SES réclamations, créer, ajouter des suivis
 *
 * INTÉGRATIONS :
 *  - n8n        : chaque événement métier est envoyé en POST à N8N_WEBHOOK_URL.
 *  - LibreChat  : API lecture seule /api/ext/* protégée par RECLAMATIONS_API_KEY
 *                 (avec spec OpenAPI sur /api/ext/openapi pour les Agent Actions).
 *
 * VARIABLES D'ENVIRONNEMENT (toutes optionnelles, voir README-MODIFICATIONS.md) :
 *  PORT, HOST, DATA_DIR, DEMO_DATA, RECLAMATIONS_API_KEY,
 *  N8N_WEBHOOK_URL, N8N_WEBHOOK_SECRET,
 *  ADMIN_USERNAME, ADMIN_PASSWORD, ADMIN_NAME,
 *  COMMERCIAL_USERNAME, COMMERCIAL_PASSWORD, COMMERCIAL_NAME
 * ==========================================================================*/

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '1.0.0';

/* ------------------------------------------------------------------ config */

const env = (k, d) => {
  const v = process.env[k];
  return v === undefined || v === '' ? d : v;
};

const CONFIG = {
  port: Number(env('PORT', 5000)),
  host: env('HOST', '0.0.0.0'),
  // Dossier de la base SQLite : à monter en volume pour rendre les données persistantes.
  dataDir: env('DATA_DIR', path.join(__dirname, 'data')),
  apiKey: env('RECLAMATIONS_API_KEY', ''),
  n8nWebhookUrl: env('N8N_WEBHOOK_URL', ''),
  n8nWebhookSecret: env('N8N_WEBHOOK_SECRET', ''),
  demoData: env('DEMO_DATA', 'true') !== 'false',
  seed: {
    admin: {
      username: env('ADMIN_USERNAME', 'admin'),
      password: env('ADMIN_PASSWORD', 'admin'),
      name: env('ADMIN_NAME', 'Administrateur'),
    },
    commercial: {
      username: env('COMMERCIAL_USERNAME', 'commercial'),
      password: env('COMMERCIAL_PASSWORD', 'commercial'),
      name: env('COMMERCIAL_NAME', 'Commercial Démo'),
    },
  },
};

const ROLE_LABELS = {
  admin: 'Administrateur',
  commercial: 'Commercial',
};

const STATUTS = ['Nouvelle', 'En cours', 'Résolue', 'Fermée'];
const PRIORITES = ['Haute', 'Moyenne', 'Basse'];
const TYPES = ['Produit défectueux', 'Livraison', 'Facturation', 'Service / SAV', 'Retard', 'Autre'];

/* ------------------------------------------------------- mots de passe */

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(String(password), salt, 64);
  const ref = Buffer.from(hash, 'hex');
  return ref.length === test.length && crypto.timingSafeEqual(ref, test);
}

function now() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/* ------------------------------------------------------------- base de données */

try {
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });
} catch (e) {
  console.error(`[erreur] Impossible de créer le dossier de données "${CONFIG.dataDir}" : ${e.message}`);
  console.error('         Vérifiez que le volume monté sur DATA_DIR est accessible en écriture.');
  process.exit(1);
}
const DB_PATH = path.join(CONFIG.dataDir, 'reclamations.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  email TEXT DEFAULT '',
  tel TEXT DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','commercial'))
);
CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nom TEXT UNIQUE NOT NULL,
  contact TEXT DEFAULT '',
  email TEXT DEFAULT '',
  tel TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS reclamations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT UNIQUE NOT NULL,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  com_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  priorite TEXT NOT NULL CHECK (priorite IN ('Haute','Moyenne','Basse')),
  date TEXT NOT NULL,
  statut TEXT NOT NULL CHECK (statut IN ('Nouvelle','En cours','Résolue','Fermée')),
  objet TEXT NOT NULL,
  desc TEXT DEFAULT '',
  solution TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS suivis (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rec_id INTEGER NOT NULL REFERENCES reclamations(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  txt TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id)
);
`);

function seedUsers() {
  const ins = db.prepare(
    'INSERT INTO users (username, name, email, tel, password_hash, role) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const s = CONFIG.seed;
  const admin = ins.run(s.admin.username, s.admin.name, '', '', hashPassword(s.admin.password), 'admin');
  const com = ins.run(s.commercial.username, s.commercial.name, '', '', hashPassword(s.commercial.password), 'commercial');
  return { adminId: Number(admin.lastInsertRowid), comId: Number(com.lastInsertRowid) };
}

function seedDemo(ids) {
  const insClient = db.prepare('INSERT INTO clients (nom, contact, email, tel) VALUES (?, ?, ?, ?)');
  insClient.run('TechnoPlus SARL', 'M. Rossi', 'contact@technoplus.fr', '01 45 78 90 12');
  insClient.run('Distribution Ouest', 'Mme Lefèvre', 'a.lefevre@dist-ouest.fr', '02 99 12 34 56');
  insClient.run('Alpha Industrie', 'M. Nguyen', 'p.nguyen@alpha-ind.fr', '03 20 55 66 77');

  const insRec = db.prepare(
    `INSERT INTO reclamations (ref, client_id, com_id, type, priorite, date, statut, objet, desc, solution)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insRec.run('REC-2026-001', 1, ids.comId, 'Produit défectueux', 'Haute', '2026-12-01', 'En cours',
    'Machine série X200 en panne', 'Panne moteur constatée après 2 semaines.', 'Remplacement prévu sous garantie.');
  insRec.run('REC-2026-002', 2, ids.comId, 'Livraison', 'Moyenne', '2026-12-05', 'Nouvelle',
    'Colis incomplet commande #4521', '2 références manquantes.', '');
  insRec.run('REC-2026-003', 3, ids.comId, 'Facturation', 'Moyenne', '2026-11-28', 'Résolue',
    'Double prélèvement facture NOV-118', 'Montant débité deux fois.', 'Avoir émis et confirmé.');
  db.prepare(`INSERT INTO suivis (rec_id, date, txt, user_id) VALUES (?, ?, ?, ?)`)
    .run(1, '2026-12-02', 'Prise en charge par le SAV, diagnostic en cours.', ids.adminId);
}

// Les comptes initiaux (admin + commercial démo) sont générés depuis les variables
// d'environnement ; les données de démo suivent DEMO_DATA (défaut : true).
if (db.prepare('SELECT COUNT(*) AS c FROM users').get().c === 0) {
  const ids = seedUsers();
  console.log('[init] Comptes initiaux créés depuis les variables d\'environnement :');
  console.log(`       admin      → ${CONFIG.seed.admin.username}`);
  console.log(`       commercial → ${CONFIG.seed.commercial.username}`);
  if (CONFIG.demoData) {
    seedDemo(ids);
    console.log('[init] Données de démonstration créées (DEMO_DATA=true).');
  }
}

/* ----------------------------------------------------------- helpers métier */

function nextRef() {
  const year = new Date().getFullYear();
  let max = 0;
  for (const r of db.prepare('SELECT ref FROM reclamations').all()) {
    const m = String(r.ref || '').match(new RegExp('^REC-' + year + '-(\\d+)$'));
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return 'REC-' + year + '-' + String(max + 1).padStart(3, '0');
}

function recFull(r) {
  const client = db.prepare('SELECT nom, contact, email, tel FROM clients WHERE id = ?').get(r.client_id) || {};
  const com = db.prepare('SELECT username, name, email, tel FROM users WHERE id = ?').get(r.com_id) || {};
  return {
    ...r,
    clientNom: client.nom || '—',
    comNom: com.name || com.username || '—',
    comEmail: com.email || '',
    suivis: db.prepare(
      `SELECT s.date, s.txt, u.name AS auteur FROM suivis s
       LEFT JOIN users u ON u.id = s.user_id WHERE s.rec_id = ? ORDER BY s.id`
    ).all(r.id),
  };
}

function stats() {
  const all = db.prepare(
    `SELECT r.*, c.nom AS client_nom, u.name AS com_nom FROM reclamations r
     JOIN clients c ON c.id = r.client_id JOIN users u ON u.id = r.com_id`
  ).all();
  const nb = (s) => all.filter((r) => r.statut === s).length;
  const resolut = nb('Résolue') + nb('Fermée');
  const urgentes = all.filter((r) => r.priorite === 'Haute' && (r.statut === 'Nouvelle' || r.statut === 'En cours'));
  const retards = urgentes.filter((r) => (Date.now() - new Date(r.date + 'T00:00:00')) / 86400000 > 7);
  return {
    total: all.length,
    nouvelle: nb('Nouvelle'),
    encours: nb('En cours'),
    resolue: nb('Résolue'),
    fermee: nb('Fermée'),
    urgentes: urgentes.length,
    retards: retards.map((r) => ({ ref: r.ref, objet: r.objet, com: r.com_nom, jours: Math.floor((Date.now() - new Date(r.date + 'T00:00:00')) / 86400000) })),
    tauxResolution: all.length ? Math.round((100 * resolut) / all.length) : 0,
    parCommercial: parCommercial(all),
  };
}

function parCommercial(all) {
  const out = [];
  for (const u of db.prepare("SELECT id, username, name, email, tel FROM users WHERE role = 'commercial' ORDER BY name").all()) {
    const mine = all.filter((r) => r.com_id === u.id);
    const res = mine.filter((r) => r.statut === 'Résolue' || r.statut === 'Fermée').length;
    out.push({
      id: u.id, nom: u.name, username: u.username, email: u.email, tel: u.tel,
      total: mine.length,
      encours: mine.filter((r) => r.statut === 'Nouvelle' || r.statut === 'En cours').length,
      resolues: res,
      urgentes: mine.filter((r) => r.priorite === 'Haute' && (r.statut === 'Nouvelle' || r.statut === 'En cours')).length,
      taux: mine.length ? Math.round((100 * res) / mine.length) : 0,
    });
  }
  return out;
}

/* --------------------------------------------------------------- sessions */

const sessions = new Map(); // sid -> { userId, created }

function parseCookies(req) {
  const out = {};
  const h = req.headers.cookie;
  if (!h) return out;
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function newSession(res, userId) {
  const sid = crypto.randomBytes(24).toString('hex');
  sessions.set(sid, { userId, created: Date.now() });
  res.setHeader('Set-Cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax`);
  return sid;
}

function loadUser(req) {
  const sid = parseCookies(req).sid || null;
  const sess = sid ? sessions.get(sid) : null;
  if (!sess) return { user: null, sid: null };
  const user = db.prepare('SELECT id, username, name, role FROM users WHERE id = ?').get(sess.userId);
  if (!user) {
    sessions.delete(sid);
    return { user: null, sid: null };
  }
  return { user, sid };
}

setInterval(() => {
  const max = 7 * 24 * 3600 * 1000;
  for (const [sid, s] of sessions) {
    if (Date.now() - s.created > max) sessions.delete(sid);
  }
}, 3600 * 1000).unref();

/* ------------------------------------------------------------ webhooks n8n */

// Chaque événement métier est posté à N8N_WEBHOOK_URL (fire & forget).
// Le champ "event" permet de router avec un noeud Switch dans le workflow n8n.
function emitEvent(event, data) {
  if (!CONFIG.n8nWebhookUrl) return;
  const payload = {
    event,
    source: 'gestion-reclamations',
    version: VERSION,
    timestamp: new Date().toISOString(),
    data,
  };
  const headers = { 'Content-Type': 'application/json' };
  if (CONFIG.n8nWebhookSecret) headers['x-webhook-secret'] = CONFIG.n8nWebhookSecret;
  fetch(CONFIG.n8nWebhookUrl, { method: 'POST', headers, body: JSON.stringify(payload) })
    .then((r) => console.log(`[n8n] ${event} → HTTP ${r.status}`))
    .catch((e) => console.error(`[n8n] ${event} échec : ${e.message}`));
}

/* ------------------------------------------------------------ helpers HTTP */

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 5e6) {
        req.destroy();
        resolve({});
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function isUniqueError(err) {
  return /UNIQUE constraint failed/i.test(String(err && err.message));
}

// Clé API machine (LibreChat, n8n, scripts) : entête Authorization: Bearer ou x-api-key.
function hasValidApiKey(req) {
  if (!CONFIG.apiKey) return false;
  const auth = String(req.headers.authorization || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const xkey = String(req.headers['x-api-key'] || '').trim();
  return (bearer !== '' && bearer === CONFIG.apiKey) || (xkey !== '' && xkey === CONFIG.apiKey);
}

/* ----------------------------------------------------------------- routes */

const routes = [];

function route(method, pattern, handler, opts = {}) {
  const names = [];
  const regex = new RegExp(
    '^' + pattern.replace(/:[a-zA-Z]+/g, (m) => {
      names.push(m.slice(1));
      return '(\\d+)';
    }) + '$'
  );
  routes.push({ method, regex, handler, opts, names });
}

const PUBLIC = {};
const AUTH = { auth: true };
const ADMIN = { admin: true };
const EXT = { ext: true };

/* ------------------------------------------------------------ santé */

route('GET', '/health', (ctx) => {
  sendJson(ctx.res, 200, {
    status: 'ok',
    version: VERSION,
    uptime_s: Math.round(process.uptime()),
    n8n: CONFIG.n8nWebhookUrl ? 'configuré' : 'non configuré',
    api_ext: CONFIG.apiKey ? 'protégée' : 'désactivée (RECLAMATIONS_API_KEY manquante)',
  });
}, PUBLIC);

/* ------------------------------------------------- authentification */

route('POST', '/api/login', (ctx) => {
  const username = String(ctx.body.username || '').trim();
  const password = String(ctx.body.password || '');
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!row || !verifyPassword(password, row.password_hash)) {
    return sendJson(ctx.res, 401, { error: 'Identifiant ou mot de passe incorrect.' });
  }
  newSession(ctx.res, row.id);
  sendJson(ctx.res, 200, {
    user: { id: row.id, username: row.username, name: row.name, role: row.role, roleLabel: ROLE_LABELS[row.role] },
  });
}, PUBLIC);

const logoutHandler = (ctx) => {
  if (ctx.sid) sessions.delete(ctx.sid);
  ctx.res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
  sendJson(ctx.res, 200, { ok: true });
};
route('POST', '/api/logout', logoutHandler, PUBLIC);
route('GET', '/api/logout', logoutHandler, PUBLIC);

route('GET', '/api/me', (ctx) => {
  sendJson(ctx.res, 200, { user: ctx.user });
}, PUBLIC);

/* ------------------------------------------------------------- données */

route('GET', '/api/data', (ctx) => {
  // Un commercial ne voit que SES réclamations ; les clients sont visibles de tous.
  let recs = db.prepare(
    `SELECT r.*, c.nom AS client_nom, u.name AS com_nom FROM reclamations r
     JOIN clients c ON c.id = r.client_id JOIN users u ON u.id = r.com_id
     ORDER BY r.date DESC, r.id DESC`
  ).all();
  if (ctx.user.role !== 'admin') recs = recs.filter((r) => r.com_id === ctx.user.id);
  sendJson(ctx.res, 200, {
    user: ctx.user,
    clients: db.prepare('SELECT * FROM clients ORDER BY nom').all(),
    reclamations: recs.map(recFull),
    stats: stats(),
    meta: { statuts: STATUTS, priorites: PRIORITES, types: TYPES, nextRef: nextRef() },
  });
}, AUTH);

/* ---------------------------------------------------------- réclamations */

route('POST', '/api/reclamations', (ctx) => {
  const b = ctx.body;
  const clientId = Number(b.clientId);
  // Un commercial est toujours assigné à lui-même ; l'admin choisit librement
  // (par défaut : le premier commercial de la liste).
  let comId = Number(b.comId);
  if (ctx.user.role !== 'admin') {
    comId = ctx.user.id;
  } else if (!comId) {
    const first = db.prepare("SELECT id FROM users WHERE role = 'commercial' ORDER BY id LIMIT 1").get();
    comId = first ? first.id : 0;
  }
  const ref = String(b.ref || '').trim() || nextRef();
  if (!b.objet || !clientId) return sendJson(ctx.res, 400, { error: 'Client et objet obligatoires.' });
  const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(clientId);
  if (!client) return sendJson(ctx.res, 400, { error: 'Client introuvable.' });
  const com = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'commercial'").get(comId);
  if (!com) return sendJson(ctx.res, 400, { error: 'Commercial introuvable (créez un compte commercial dans ⚙️ Utilisateurs).' });
  // Un commercial ne peut assigner qu'à lui-même.
  if (ctx.user.role !== 'admin') comId = ctx.user.id;
  try {
    const res = db.prepare(
      `INSERT INTO reclamations (ref, client_id, com_id, type, priorite, date, statut, objet, desc, solution)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(ref, clientId, comId, TYPES.includes(b.type) ? b.type : TYPES[0],
      PRIORITES.includes(b.priorite) ? b.priorite : 'Moyenne',
      String(b.date || '').trim() || today(),
      STATUTS.includes(b.statut) ? b.statut : 'Nouvelle',
      String(b.objet).trim(), String(b.desc || ''), String(b.solution || ''));
    const id = Number(res.lastInsertRowid);
    emitEvent('reclamation.creee', { id, ref, objet: b.objet, client: clientId, commercial: comId, cree_par: ctx.user.username });
    sendJson(ctx.res, 200, { ok: true, id, ref, message: `Réclamation ${ref} créée.` });
  } catch (e) {
    sendJson(ctx.res, 400, { error: isUniqueError(e) ? 'Cette référence existe déjà.' : 'Erreur lors de la création.' });
  }
}, AUTH);

route('POST', '/api/reclamations/:id/modifier', (ctx) => {
  const rec = db.prepare('SELECT * FROM reclamations WHERE id = ?').get(ctx.params.id);
  if (!rec) return sendJson(ctx.res, 404, { error: 'Réclamation introuvable.' });
  if (ctx.user.role !== 'admin' && rec.com_id !== ctx.user.id) {
    return sendJson(ctx.res, 403, { error: "Vous ne pouvez modifier que vos propres réclamations." });
  }
  const b = ctx.body;
  const comId = ctx.user.role === 'admin' ? Number(b.comId || rec.com_id) : rec.com_id;
  db.prepare(
    `UPDATE reclamations SET client_id = ?, com_id = ?, type = ?, priorite = ?, date = ?,
       statut = ?, objet = ?, desc = ?, solution = ? WHERE id = ?`
  ).run(
    Number(b.clientId || rec.client_id), comId,
    TYPES.includes(b.type) ? b.type : rec.type,
    PRIORITES.includes(b.priorite) ? b.priorite : rec.priorite,
    String(b.date || rec.date),
    STATUTS.includes(b.statut) ? b.statut : rec.statut,
    String(b.objet || rec.objet).trim(),
    b.desc !== undefined ? String(b.desc) : rec.desc,
    b.solution !== undefined ? String(b.solution) : rec.solution,
    rec.id
  );
  emitEvent('reclamation.modifiee', { id: rec.id, ref: rec.ref, statut: b.statut || rec.statut, modifie_par: ctx.user.username });
  sendJson(ctx.res, 200, { ok: true, message: 'Réclamation mise à jour.' });
}, AUTH);

route('POST', '/api/reclamations/:id/suivi', (ctx) => {
  const rec = db.prepare('SELECT * FROM reclamations WHERE id = ?').get(ctx.params.id);
  if (!rec) return sendJson(ctx.res, 404, { error: 'Réclamation introuvable.' });
  if (ctx.user.role !== 'admin' && rec.com_id !== ctx.user.id) {
    return sendJson(ctx.res, 403, { error: "Vous ne pouvez suivre que vos propres réclamations." });
  }
  const txt = String(ctx.body.txt || '').trim();
  if (!txt) return sendJson(ctx.res, 400, { error: 'Commentaire obligatoire.' });
  const date = String(ctx.body.date || '').trim() || today();
  db.prepare('INSERT INTO suivis (rec_id, date, txt, user_id) VALUES (?, ?, ?, ?)').run(rec.id, date, txt, ctx.user.id);
  emitEvent('suivi.ajoute', { id: rec.id, ref: rec.ref, date, txt, auteur: ctx.user.username });
  sendJson(ctx.res, 200, { ok: true, message: 'Suivi ajouté.' });
}, AUTH);

route('POST', '/api/reclamations/:id/supprimer', (ctx) => {
  const rec = db.prepare('SELECT * FROM reclamations WHERE id = ?').get(ctx.params.id);
  if (!rec) return sendJson(ctx.res, 404, { error: 'Réclamation introuvable.' });
  db.prepare('DELETE FROM suivis WHERE rec_id = ?').run(rec.id);
  db.prepare('DELETE FROM reclamations WHERE id = ?').run(rec.id);
  emitEvent('reclamation.supprimee', { id: rec.id, ref: rec.ref, supprime_par: ctx.user.username });
  sendJson(ctx.res, 200, { ok: true, message: 'Réclamation supprimée.' });
}, ADMIN);

/* --------------------------------------------------------------- clients */

route('POST', '/api/clients', (ctx) => {
  const nom = String(ctx.body.nom || '').trim();
  if (!nom) return sendJson(ctx.res, 400, { error: 'Nom du client obligatoire.' });
  try {
    const res = db.prepare('INSERT INTO clients (nom, contact, email, tel) VALUES (?, ?, ?, ?)')
      .run(nom, String(ctx.body.contact || ''), String(ctx.body.email || ''), String(ctx.body.tel || ''));
    emitEvent('client.cree', { id: Number(res.lastInsertRowid), nom, cree_par: ctx.user.username });
    sendJson(ctx.res, 200, { ok: true, id: Number(res.lastInsertRowid), message: 'Client ajouté.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: isUniqueError(e) ? 'Ce client existe déjà.' : 'Erreur lors de la création.' });
  }
}, AUTH);

route('POST', '/api/clients/import', (ctx) => {
  const clients = Array.isArray(ctx.body.clients) ? ctx.body.clients : [];
  let added = 0, ignored = 0;
  for (const c of clients) {
    const nom = String(c.nom || '').trim();
    if (!nom) continue;
    const exists = db.prepare('SELECT id FROM clients WHERE nom = ? COLLATE NOCASE').get(nom);
    if (exists) { ignored++; continue; }
    db.prepare('INSERT INTO clients (nom, contact, email, tel) VALUES (?, ?, ?, ?)')
      .run(nom, String(c.contact || ''), String(c.email || ''), String(c.tel || ''));
    added++;
  }
  emitEvent('clients.importes', { ajoutes: added, ignores: ignored, par: ctx.user.username });
  sendJson(ctx.res, 200, { ok: true, added, ignored, message: `${added} client(s) importé(s), ${ignored} ignoré(s).` });
}, AUTH);

route('POST', '/api/clients/:id/supprimer', (ctx) => {
  const nb = db.prepare('SELECT COUNT(*) AS c FROM reclamations WHERE client_id = ?').get(ctx.params.id).c;
  if (nb) return sendJson(ctx.res, 400, { error: `Impossible : ${nb} réclamation(s) liée(s) à ce client.` });
  db.prepare('DELETE FROM clients WHERE id = ?').run(ctx.params.id);
  sendJson(ctx.res, 200, { ok: true, message: 'Client supprimé.' });
}, ADMIN);

/* ------------------------------------------------------------ utilisateurs */

route('GET', '/api/utilisateurs', (ctx) => {
  const users = db.prepare(
    `SELECT id, username, name, email, tel, role,
       (SELECT COUNT(*) FROM reclamations r WHERE r.com_id = users.id) AS nb_reclamations
     FROM users ORDER BY role DESC, name`
  ).all();
  sendJson(ctx.res, 200, { users });
}, ADMIN);

route('POST', '/api/utilisateurs', (ctx) => {
  const username = String(ctx.body.username || '').trim().toLowerCase();
  const name = String(ctx.body.name || '').trim();
  const email = String(ctx.body.email || '').trim();
  const tel = String(ctx.body.tel || '').trim();
  const role = String(ctx.body.role || 'commercial');
  const password = String(ctx.body.password || '');
  if (!username || !name || !password || !ROLE_LABELS[role]) {
    return sendJson(ctx.res, 400, { error: 'Identifiant, nom, mot de passe et rôle valides obligatoires.' });
  }
  try {
    db.prepare('INSERT INTO users (username, name, email, tel, password_hash, role) VALUES (?, ?, ?, ?, ?, ?)')
      .run(username, name, email, tel, hashPassword(password), role);
    emitEvent('utilisateur.cree', { username, role, cree_par: ctx.user.username });
    sendJson(ctx.res, 200, { ok: true, message: 'Utilisateur créé.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: isUniqueError(e) ? "Ce nom d'utilisateur existe déjà." : 'Erreur lors de la création.' });
  }
}, ADMIN);

route('POST', '/api/utilisateurs/:id/modifier', (ctx) => {
  const b = ctx.body;
  const name = String(b.name || '').trim();
  const role = String(b.role || '');
  if (!name || !ROLE_LABELS[role]) return sendJson(ctx.res, 400, { error: 'Nom et rôle obligatoires.' });
  db.prepare('UPDATE users SET name = ?, email = ?, tel = ?, role = ? WHERE id = ?')
    .run(name, String(b.email || ''), String(b.tel || ''), role, ctx.params.id);
  if (String(b.password || '')) {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(b.password), ctx.params.id);
  }
  sendJson(ctx.res, 200, { ok: true, message: 'Utilisateur mis à jour.' });
}, ADMIN);

route('POST', '/api/utilisateurs/:id/supprimer', (ctx) => {
  if (Number(ctx.params.id) === ctx.user.id) {
    return sendJson(ctx.res, 400, { error: 'Vous ne pouvez pas supprimer votre propre compte.' });
  }
  const nb = db.prepare('SELECT COUNT(*) AS c FROM reclamations WHERE com_id = ?').get(ctx.params.id).c;
  if (nb) return sendJson(ctx.res, 400, { error: `Impossible : ${nb} réclamation(s) assignée(s) à cet utilisateur.` });
  db.prepare('DELETE FROM users WHERE id = ?').run(ctx.params.id);
  sendJson(ctx.res, 200, { ok: true, message: 'Utilisateur supprimé.' });
}, ADMIN);

/* ------------------------------------------------------------ export CSV */

route('GET', '/api/export', (ctx) => {
  const rows = [
    ['Référence', 'Client', 'Commercial', 'Type', 'Objet', 'Priorité', 'Statut', 'Date', 'Description', 'Solution', 'Nb suivis'],
  ];
  let recs = db.prepare(
    `SELECT r.*, c.nom AS client_nom, u.name AS com_nom FROM reclamations r
     JOIN clients c ON c.id = r.client_id JOIN users u ON u.id = r.com_id ORDER BY r.ref`
  ).all();
  if (ctx.user.role !== 'admin') recs = recs.filter((r) => r.com_id === ctx.user.id);
  for (const r of recs) {
    rows.push([
      r.ref, r.client_nom, r.com_nom, r.type, r.objet, r.priorite, r.statut, r.date,
      r.desc || '', r.solution || '',
      db.prepare('SELECT COUNT(*) AS c FROM suivis WHERE rec_id = ?').get(r.id).c,
    ]);
  }
  const csv = '\ufeff' + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\r\n');
  ctx.res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename=reclamations_${today()}.csv`,
  });
  ctx.res.end(csv);
}, AUTH);

/* ------------------------------------------------ API externe (LibreChat, n8n)
 * Lecture seule, protégée par RECLAMATIONS_API_KEY.
 * Authorization: Bearer <RECLAMATIONS_API_KEY>   ou   x-api-key: <RECLAMATIONS_API_KEY>
 * -------------------------------------------------------------------------- */

route('GET', '/api/ext/stats', (ctx) => {
  sendJson(ctx.res, 200, stats());
}, EXT);

route('GET', '/api/ext/reclamations', (ctx) => {
  const statut = ctx.query.get('statut');
  const priorite = ctx.query.get('priorite');
  let recs = db.prepare(
    `SELECT r.*, c.nom AS client_nom, u.name AS com_nom FROM reclamations r
     JOIN clients c ON c.id = r.client_id JOIN users u ON u.id = r.com_id ORDER BY r.date DESC`
  ).all();
  if (statut) recs = recs.filter((r) => r.statut === statut);
  if (priorite) recs = recs.filter((r) => r.priorite === priorite);
  sendJson(ctx.res, 200, { total: recs.length, reclamations: recs });
}, EXT);

route('GET', '/api/ext/reclamations/:id', (ctx) => {
  const rec = db.prepare(
    `SELECT r.*, c.nom AS client_nom, u.name AS com_nom FROM reclamations r
     JOIN clients c ON c.id = r.client_id JOIN users u ON u.id = r.com_id WHERE r.id = ?`
  ).get(ctx.params.id);
  if (!rec) return sendJson(ctx.res, 404, { error: 'Réclamation introuvable.' });
  sendJson(ctx.res, 200, { reclamation: recFull(rec) });
}, EXT);

route('GET', '/api/ext/urgentes', (ctx) => {
  const all = db.prepare(
    `SELECT r.*, c.nom AS client_nom, u.name AS com_nom FROM reclamations r
     JOIN clients c ON c.id = r.client_id JOIN users u ON u.id = r.com_id`
  ).all().filter((r) => r.priorite === 'Haute' && (r.statut === 'Nouvelle' || r.statut === 'En cours'));
  sendJson(ctx.res, 200, {
    total: all.length,
    urgentes: all.map((r) => ({
      id: r.id, ref: r.ref, objet: r.objet, client: r.client_nom, commercial: r.com_nom,
      statut: r.statut, date: r.date,
      jours: Math.floor((Date.now() - new Date(r.date + 'T00:00:00')) / 86400000),
    })),
  });
}, EXT);

route('GET', '/api/ext/clients', (ctx) => {
  const clients = db.prepare(
    `SELECT c.*, (SELECT COUNT(*) FROM reclamations r WHERE r.client_id = c.id) AS nb_reclamations
     FROM clients c ORDER BY c.nom`
  ).all();
  sendJson(ctx.res, 200, { clients });
}, EXT);

// Spec OpenAPI pour brancher l'API comme "Action" d'un agent LibreChat.
route('GET', '/api/ext/openapi', (ctx) => {
  const host = String(ctx.req.headers.host || 'localhost:5000');
  sendJson(ctx.res, 200, {
    openapi: '3.0.1',
    info: {
      title: 'API Réclamations Clients',
      version: VERSION,
      description: 'Consultation des réclamations clients : statistiques, listes, urgences, clients.',
    },
    servers: [{ url: `http://${host}` }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/ext/stats': {
        get: {
          operationId: 'getStats',
          summary: 'Statistiques globales : totaux par statut, urgentes, taux de résolution, répartition par commercial',
          responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/api/ext/reclamations': {
        get: {
          operationId: 'getReclamations',
          summary: 'Liste des réclamations (filtres optionnels : statut, priorite)',
          parameters: [
            { name: 'statut', in: 'query', schema: { type: 'string', enum: STATUTS } },
            { name: 'priorite', in: 'query', schema: { type: 'string', enum: PRIORITES } },
          ],
          responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/api/ext/reclamations/{id}': {
        get: {
          operationId: 'getReclamationDetail',
          summary: "Détail d'une réclamation avec son historique de suivi",
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
          responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/api/ext/urgentes': {
        get: {
          operationId: 'getUrgentes',
          summary: 'Réclamations urgentes (priorité Haute) non résolues',
          responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/api/ext/clients': {
        get: {
          operationId: 'getClients',
          summary: 'Liste des clients avec le nombre de réclamations',
          responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
    },
  });
}, EXT);

/* -------------------------------------------------------------- index.html */

const INDEX_PATH = path.join(__dirname, 'index.html');

function serveIndex(res) {
  fs.readFile(INDEX_PATH, (err, buf) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('index.html introuvable');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buf);
  });
}

/* --------------------------------------------------------------- dispatch */

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    return serveIndex(res);
  }

  const { user, sid } = loadUser(req);
  const ctx = { req, res, params: {}, query: url.searchParams, body: {}, user, sid };

  if (req.method === 'POST') {
    ctx.body = await readJsonBody(req);
  }

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.regex.exec(pathname);
    if (!m) continue;
    ctx.params = {};
    r.names.forEach((n, i) => { ctx.params[n] = Number(m[i + 1]); });

    if (r.opts.ext) {
      if (!hasValidApiKey(req)) {
        return sendJson(res, CONFIG.apiKey ? 401 : 503, {
          error: CONFIG.apiKey
            ? 'Clé API invalide. Utilisez Authorization: Bearer <RECLAMATIONS_API_KEY> ou x-api-key.'
            : 'API externe désactivée : définissez RECLAMATIONS_API_KEY.',
        });
      }
      return r.handler(ctx);
    }
    if ((r.opts.auth || r.opts.admin) && !user) {
      return sendJson(res, 401, { error: 'Non authentifié.' });
    }
    if (r.opts.admin && user.role !== 'admin') {
      return sendJson(res, 403, { error: "Accès réservé à l'administrateur." });
    }
    return r.handler(ctx);
  }

  if (pathname.startsWith('/api/')) {
    return sendJson(res, 404, { error: 'Route API inconnue.' });
  }
  sendJson(res, 404, { error: 'Page introuvable. Ouvrez / pour la console web.' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Erreur interne du serveur.' });
    } else {
      res.end();
    }
  });
});

function lanIps() {
  const out = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

server.listen(CONFIG.port, CONFIG.host, () => {
  console.log('==========================================================');
  console.log('  📋 Réclamations Clients — v' + VERSION);
  console.log(`  ➜  Console  : http://localhost:${CONFIG.port}`);
  for (const ip of lanIps()) console.log(`  ➜  Réseau   : http://${ip}:${CONFIG.port}`);
  console.log(`  ➜  n8n      : ${CONFIG.n8nWebhookUrl ? `webhook → ${CONFIG.n8nWebhookUrl}` : 'non configuré (N8N_WEBHOOK_URL)'}`);
  console.log(`  ➜  API ext  : ${CONFIG.apiKey ? 'protégée (LibreChat : /api/ext/openapi)' : 'DÉSACTIVÉE — définissez RECLAMATIONS_API_KEY'}`);
  console.log(`  ➜  Données  : ${DB_PATH}`);
  console.log('==========================================================');
});
