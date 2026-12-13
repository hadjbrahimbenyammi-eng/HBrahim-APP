'use strict';
/* ============================================================================
 * INVENTAIRE — multi-dépôts / multi-zones, comptage en 3 passes
 * ----------------------------------------------------------------------------
 * Fichier unique : serveur HTTP + API JSON + base SQLite (node:sqlite intégré).
 * Le frontend complet (SPA) est servi depuis index.html.
 *
 * RÈGLES DE COMPTAGE :
 *  - Le compteur 1 ne peut saisir que le COMPTAGE 1.
 *  - Le compteur 2 ne peut saisir que le COMPTAGE 2.
 *  - TOUT LE MONDE peut saisir le COMPTAGE 3.
 *  - Le comptage 3 est EXIGÉ (et seulement possible) si comptage 1 ≠ comptage 2
 *    sur une même ligne (même produit, même zone).
 *  - Si comptage 1 = comptage 2 → ligne validée, quantité retenue = comptage 1.
 *  - Sinon quantité retenue = comptage 3.
 *
 * INTÉGRATIONS :
 *  - n8n        : chaque événement métier est envoyé en POST à N8N_WEBHOOK_URL.
 *  - LibreChat  : API lecture seule /api/ext/* protégée par INVENTORY_API_KEY
 *                 (avec spec OpenAPI sur /api/ext/openapi pour les Agent Actions).
 *
 * VARIABLES D'ENVIRONNEMENT (toutes optionnelles, voir README-MODIFICATIONS.md) :
 *  PORT, HOST, DEMO_DATA, INVENTORY_API_KEY,
 *  N8N_WEBHOOK_URL, N8N_WEBHOOK_SECRET,
 *  ADMIN_USERNAME, ADMIN_PASSWORD, ADMIN_NAME,
 *  COMPTAGE1_USERNAME, COMPTAGE1_PASSWORD, COMPTAGE1_NAME,
 *  COMPTAGE2_USERNAME, COMPTAGE2_PASSWORD, COMPTAGE2_NAME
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
  apiKey: env('INVENTORY_API_KEY', ''),
  n8nWebhookUrl: env('N8N_WEBHOOK_URL', ''),
  n8nWebhookSecret: env('N8N_WEBHOOK_SECRET', ''),
  demoData: env('DEMO_DATA', 'true') !== 'false',
  seed: {
    admin: {
      username: env('ADMIN_USERNAME', 'admin'),
      password: env('ADMIN_PASSWORD', 'admin'),
      name: env('ADMIN_NAME', 'Administrateur'),
    },
    compteur1: {
      username: env('COMPTAGE1_USERNAME', 'compteur1'),
      password: env('COMPTAGE1_PASSWORD', 'compteur1'),
      name: env('COMPTAGE1_NAME', 'Compteur 1'),
    },
    compteur2: {
      username: env('COMPTAGE2_USERNAME', 'compteur2'),
      password: env('COMPTAGE2_PASSWORD', 'compteur2'),
      name: env('COMPTAGE2_NAME', 'Compteur 2'),
    },
  },
};

const ROLE_LABELS = {
  admin: 'Administrateur',
  compteur1: 'Compteur 1',
  compteur2: 'Compteur 2',
};

// Qui peut saisir quel comptage : tout le monde peut faire le comptage 3 ;
// les compteurs ne peuvent faire que LEUR comptage (1 ou 2), jamais les deux.
const CAN_COUNT = {
  admin: [1, 2, 3],
  compteur1: [1, 3],
  compteur2: [2, 3],
};

const STATUS_LABELS = {
  attente_c1: 'En attente comptage 1',
  attente_c2: 'En attente comptage 2',
  ecart_c3: 'Écart — comptage 3 requis',
  valide: 'Validé (C1 = C2)',
  valide_c3: 'Validé (comptage 3)',
};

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

/* ------------------------------------------------------------- base de données */

const DB_PATH = path.join(__dirname, 'inventaire.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','compteur1','compteur2'))
);
CREATE TABLE IF NOT EXISTS depots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  nom TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS zones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  depot_id INTEGER NOT NULL REFERENCES depots(id),
  code TEXT NOT NULL,
  nom TEXT NOT NULL,
  UNIQUE (depot_id, code)
);
CREATE TABLE IF NOT EXISTS produits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  designation TEXT NOT NULL,
  unite TEXT NOT NULL DEFAULT 'U'
);
CREATE TABLE IF NOT EXISTS stocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  produit_id INTEGER NOT NULL REFERENCES produits(id),
  depot_id INTEGER NOT NULL REFERENCES depots(id),
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  quantite REAL NOT NULL DEFAULT 0,
  UNIQUE (produit_id, zone_id)
);
CREATE TABLE IF NOT EXISTS inventaires (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference TEXT UNIQUE NOT NULL,
  depot_id INTEGER NOT NULL REFERENCES depots(id),
  statut TEXT NOT NULL DEFAULT 'ouvert' CHECK (statut IN ('ouvert','cloture')),
  date_creation TEXT NOT NULL,
  date_cloture TEXT,
  cree_par INTEGER REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS inventaire_zones (
  inventaire_id INTEGER NOT NULL REFERENCES inventaires(id),
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  PRIMARY KEY (inventaire_id, zone_id)
);
CREATE TABLE IF NOT EXISTS inventaire_lignes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inventaire_id INTEGER NOT NULL REFERENCES inventaires(id),
  produit_id INTEGER NOT NULL REFERENCES produits(id),
  zone_id INTEGER NOT NULL REFERENCES zones(id),
  quantite_theorique REAL NOT NULL DEFAULT 0,
  UNIQUE (inventaire_id, produit_id, zone_id)
);
CREATE TABLE IF NOT EXISTS comptages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ligne_id INTEGER NOT NULL REFERENCES inventaire_lignes(id),
  numero INTEGER NOT NULL CHECK (numero IN (1,2,3)),
  quantite REAL NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  date_comptage TEXT NOT NULL,
  UNIQUE (ligne_id, numero)
);
`);

function seedUsers() {
  const ins = db.prepare('INSERT INTO users (username, name, password_hash, role) VALUES (?, ?, ?, ?)');
  const s = CONFIG.seed;
  ins.run(s.admin.username, s.admin.name, hashPassword(s.admin.password), 'admin');
  ins.run(s.compteur1.username, s.compteur1.name, hashPassword(s.compteur1.password), 'compteur1');
  ins.run(s.compteur2.username, s.compteur2.name, hashPassword(s.compteur2.password), 'compteur2');
}

function seedDemo() {
  const insDepot = db.prepare('INSERT INTO depots (code, nom) VALUES (?, ?)');
  insDepot.run('DEP-01', 'Dépôt Central'); // id 1
  insDepot.run('DEP-02', 'Dépôt Nord'); // id 2

  const insZone = db.prepare('INSERT INTO zones (depot_id, code, nom) VALUES (?, ?, ?)');
  insZone.run(1, 'A1', 'Allée 1 – Palettes');
  insZone.run(1, 'A2', 'Allée 2 – Picking');
  insZone.run(2, 'B1', 'Zone froide');
  insZone.run(2, 'B2', 'Zone sèche');

  const insProd = db.prepare('INSERT INTO produits (code, designation, unite) VALUES (?, ?, ?)');
  insProd.run('PRD-001', 'Ramette papier A4 (500 f.)', 'U');
  insProd.run('PRD-002', 'Cartouche toner noir', 'U');
  insProd.run('PRD-003', 'Écran 24 pouces', 'U');
  insProd.run('PRD-004', 'Clavier USB', 'U');
  insProd.run('PRD-005', 'Câble HDMI 2 m', 'U');
  insProd.run('PRD-006', 'Sachet café 1 kg', 'KG');

  const insStock = db.prepare('INSERT INTO stocks (produit_id, depot_id, zone_id, quantite) VALUES (?, ?, ?, ?)');
  insStock.run(1, 1, 1, 120);
  insStock.run(1, 1, 2, 45);
  insStock.run(2, 1, 1, 80);
  insStock.run(2, 1, 2, 30);
  insStock.run(3, 1, 1, 12);
  insStock.run(4, 1, 2, 60);
  insStock.run(5, 1, 1, 200);
  insStock.run(5, 1, 2, 75);
  insStock.run(6, 1, 2, 48);
  insStock.run(1, 2, 3, 90);
  insStock.run(2, 2, 4, 25);

  // Un inventaire de démonstration ouvert sur le dépôt 1 (zones A1 + A2).
  const inv = db.prepare(
    "INSERT INTO inventaires (reference, depot_id, statut, date_creation, cree_par) VALUES (?, ?, 'ouvert', ?, ?)"
  ).run('INV-DEMO-001', 1, now(), 1);
  const iid = Number(inv.lastInsertRowid);
  const insIZ = db.prepare('INSERT INTO inventaire_zones (inventaire_id, zone_id) VALUES (?, ?)');
  insIZ.run(iid, 1);
  insIZ.run(iid, 2);
  db.prepare(
    `INSERT INTO inventaire_lignes (inventaire_id, produit_id, zone_id, quantite_theorique)
     SELECT ?, produit_id, zone_id, quantite FROM stocks WHERE zone_id IN (1, 2)`
  ).run(iid);
}

// Les comptes initiaux (admin + compteurs) sont générés depuis les variables
// d'environnement ; les données de démo suivent DEMO_DATA (défaut : true).
if (db.prepare('SELECT COUNT(*) AS c FROM users').get().c === 0) {
  seedUsers();
  console.log('[init] Comptes initiaux créés depuis les variables d\'environnement :');
  console.log(`       admin     → ${CONFIG.seed.admin.username}`);
  console.log(`       compteur1 → ${CONFIG.seed.compteur1.username}`);
  console.log(`       compteur2 → ${CONFIG.seed.compteur2.username}`);
}
if (CONFIG.demoData && db.prepare('SELECT COUNT(*) AS c FROM depots').get().c === 0) {
  seedDemo();
  console.log('[init] Données de démonstration créées (DEMO_DATA=true).');
}

/* ----------------------------------------------------------- règles métier */

// Statut + quantité retenue d'une ligne de comptage.
function ligneStatut(l) {
  if (l.c3 !== null && l.c3 !== undefined) return ['valide_c3', l.c3];
  if (l.c1 !== null && l.c1 !== undefined && l.c2 !== null && l.c2 !== undefined) {
    if (Number(l.c1) === Number(l.c2)) return ['valide', l.c1];
    return ['ecart_c3', null];
  }
  if (l.c1 === null || l.c1 === undefined) return ['attente_c1', null];
  return ['attente_c2', null];
}

function fmtQty(q) {
  if (q === null || q === undefined) return '';
  const n = Number(q);
  if (!Number.isFinite(n)) return '';
  return Number.isInteger(n) ? String(n) : String(n);
}

function statsLignes(lignes) {
  const s = { total: lignes.length, attente_c1: 0, attente_c2: 0, ecart_c3: 0, valide: 0, progress: 0 };
  for (const l of lignes) {
    const [st] = ligneStatut(l);
    if (st === 'valide' || st === 'valide_c3') s.valide++;
    else s[st]++;
  }
  s.progress = s.total ? Math.round((100 * s.valide) / s.total) : 0;
  return s;
}

// Enrichit chaque ligne avec son statut calculé.
function decorateLignes(lignes) {
  return lignes.map((l) => {
    const [statut, retenu] = ligneStatut(l);
    return {
      ...l,
      statut,
      statutLabel: STATUS_LABELS[statut],
      retenu,
      ecart: retenu === null || retenu === undefined ? null : Number(retenu) - Number(l.theo),
    };
  });
}

const LIGNES_SQL = `
SELECT l.id AS ligne_id, l.quantite_theorique AS theo,
       z.id AS zone_id, z.code AS zone_code, z.nom AS zone_nom,
       p.id AS produit_id, p.code AS produit_code, p.designation, p.unite,
       c1.quantite AS c1, c1.date_comptage AS c1_date, u1.username AS c1_user,
       c2.quantite AS c2, c2.date_comptage AS c2_date, u2.username AS c2_user,
       c3.quantite AS c3, c3.date_comptage AS c3_date, u3.username AS c3_user
FROM inventaire_lignes l
JOIN zones z ON z.id = l.zone_id
JOIN produits p ON p.id = l.produit_id
LEFT JOIN comptages c1 ON c1.ligne_id = l.id AND c1.numero = 1
LEFT JOIN users u1 ON u1.id = c1.user_id
LEFT JOIN comptages c2 ON c2.ligne_id = l.id AND c2.numero = 2
LEFT JOIN users u2 ON u2.id = c2.user_id
LEFT JOIN comptages c3 ON c3.ligne_id = l.id AND c3.numero = 3
LEFT JOIN users u3 ON u3.id = c3.user_id
WHERE l.inventaire_id = ?
ORDER BY z.code, p.code`;

function getLignes(inventaireId) {
  return db.prepare(LIGNES_SQL).all(inventaireId);
}

function getInventaire(inventaireId) {
  return db.prepare(
    `SELECT i.*, d.nom AS depot_nom, d.code AS depot_code, uc.name AS cree_par_name
     FROM inventaires i
     JOIN depots d ON d.id = i.depot_id
     LEFT JOIN users uc ON uc.id = i.cree_par
     WHERE i.id = ?`
  ).get(inventaireId);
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

// Purge des sessions de plus de 7 jours.
setInterval(() => {
  const max = 7 * 24 * 3600 * 1000;
  for (const [sid, s] of sessions) {
    if (Date.now() - s.created > max) sessions.delete(sid);
  }
}, 3600 * 1000).unref();

/* ------------------------------------------------------------ webhooks n8n */

// Chaque événement métier est posté à N8N_WEBHOOK_URL (fire & forget).
// Un seul webhook n8n suffit : le champ "event" permet de router avec un
// noeud Switch dans le workflow n8n.
function emitEvent(event, data) {
  if (!CONFIG.n8nWebhookUrl) return;
  const payload = {
    event,
    source: 'inventaire-3-comptages',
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
      if (data.length > 1e6) {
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

function intOrNull(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function floatQty(v) {
  const n = Number(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function isUniqueError(err) {
  return /UNIQUE constraint failed/i.test(String(err && err.message));
}
function isFkError(err) {
  return /FOREIGN KEY constraint failed/i.test(String(err && err.message));
}

// Clé API machine (LibreChat, n8n, scripts) : entête Authorization: Bearer ou x-api-key.
function hasValidApiKey(req) {
  if (!CONFIG.apiKey) return false;
  const auth = String(req.headers.authorization || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const xkey = String(req.headers['x-api-key'] || '').trim();
  return (bearer !== '' && bearer === CONFIG.apiKey) || (xkey !== '' && xkey === CONFIG.apiKey);
}

function listInventairesRows() {
  return db.prepare(
    `SELECT i.*, d.nom AS depot_nom, d.code AS depot_code,
            (SELECT COUNT(*) FROM inventaire_lignes l WHERE l.inventaire_id = i.id) AS nb_lignes
     FROM inventaires i JOIN depots d ON d.id = i.depot_id
     ORDER BY CASE i.statut WHEN 'ouvert' THEN 0 ELSE 1 END, i.id DESC`
  ).all();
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

const PUBLIC = {}; // aucune auth
const AUTH = { auth: true }; // session utilisateur requise
const ADMIN = { admin: true }; // session admin requise
const EXT = { ext: true }; // clé API requise (LibreChat / n8n)

/* ------------------------------------------------------------ santé */

route('GET', '/health', (ctx) => {
  sendJson(ctx.res, 200, {
    status: 'ok',
    version: VERSION,
    uptime_s: Math.round(process.uptime()),
    n8n: CONFIG.n8nWebhookUrl ? 'configuré' : 'non configuré',
    api_ext: CONFIG.apiKey ? 'protégée' : 'désactivée (INVENTORY_API_KEY manquante)',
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

route('POST', '/api/logout', (ctx) => {
  if (ctx.sid) sessions.delete(ctx.sid);
  ctx.res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
  sendJson(ctx.res, 200, { ok: true });
}, PUBLIC);

route('GET', '/api/me', (ctx) => {
  sendJson(ctx.res, 200, { user: ctx.user });
}, PUBLIC);

/* ------------------------------------------------------------- inventaires */

route('GET', '/api/inventaires', (ctx) => {
  const data = listInventairesRows().map((inv) => {
    const lignes = getLignes(inv.id);
    const stats = statsLignes(lignes);
    const role = ctx.user.role;
    let mine;
    if (role === 'compteur1') mine = lignes.filter((l) => l.c1 === null).length;
    else if (role === 'compteur2') mine = lignes.filter((l) => l.c2 === null).length;
    else mine = lignes.filter((l) => l.c1 === null || l.c2 === null).length;
    const ecarts = lignes.filter((l) => ligneStatut(l)[0] === 'ecart_c3').length;
    return { ...inv, stats, mine, ecarts };
  });
  sendJson(ctx.res, 200, { inventaires: data });
}, AUTH);

route('POST', '/api/inventaires', (ctx) => {
  const reference = String(ctx.body.reference || '').trim();
  const depotId = intOrNull(ctx.body.depot_id);
  const zoneIds = [...new Set((Array.isArray(ctx.body.zone_ids) ? ctx.body.zone_ids : []).map(Number).filter(Number.isInteger))];
  if (!reference || !depotId || !zoneIds.length) {
    return sendJson(ctx.res, 400, { error: 'Référence, dépôt et au moins une zone obligatoires.' });
  }
  // Sécurité : ne garder que les zones appartenant réellement au dépôt choisi.
  const ph = zoneIds.map(() => '?').join(',');
  const valid = db.prepare(`SELECT id FROM zones WHERE depot_id = ? AND id IN (${ph})`)
    .all(depotId, ...zoneIds).map((r) => r.id);
  if (!valid.length) {
    return sendJson(ctx.res, 400, { error: "Les zones sélectionnées n'appartiennent pas au dépôt choisi." });
  }
  try {
    const phv = valid.map(() => '?').join(',');
    const nb = db.prepare(`SELECT COUNT(*) AS c FROM stocks WHERE zone_id IN (${phv})`).get(...valid).c;
    const res = db.prepare(
      "INSERT INTO inventaires (reference, depot_id, statut, date_creation, cree_par) VALUES (?, ?, 'ouvert', ?, ?)"
    ).run(reference, depotId, now(), ctx.user.id);
    const iid = Number(res.lastInsertRowid);
    const insIZ = db.prepare('INSERT INTO inventaire_zones (inventaire_id, zone_id) VALUES (?, ?)');
    for (const zid of valid) insIZ.run(iid, zid);
    // Photo figée : lignes de comptage copiées depuis les stocks théoriques.
    db.prepare(
      `INSERT INTO inventaire_lignes (inventaire_id, produit_id, zone_id, quantite_theorique)
       SELECT ?, produit_id, zone_id, quantite FROM stocks WHERE zone_id IN (${phv})`
    ).run(iid, ...valid);

    const depot = db.prepare('SELECT * FROM depots WHERE id = ?').get(depotId);
    emitEvent('inventaire.cree', {
      inventaire_id: iid, reference, depot: depot.code, zones: valid.length, lignes: nb,
      cree_par: ctx.user.username,
    });
    sendJson(ctx.res, 200, {
      ok: true, inventaire_id: iid, message: `Inventaire « ${reference} » créé avec ${nb} ligne(s) à compter.`,
    });
  } catch (e) {
    sendJson(ctx.res, 400, {
      error: isUniqueError(e) ? "Cette référence d'inventaire existe déjà." : 'Erreur lors de la création.',
    });
  }
}, ADMIN);

route('GET', '/api/inventaires/:id', (ctx) => {
  const inv = getInventaire(ctx.params.id);
  if (!inv) return sendJson(ctx.res, 404, { error: 'Inventaire introuvable.' });
  const lignes = decorateLignes(getLignes(inv.id));
  sendJson(ctx.res, 200, { inv, lignes, stats: statsLignes(lignes) });
}, ADMIN);

route('POST', '/api/inventaires/:id/cloturer', (ctx) => {
  const inv = getInventaire(ctx.params.id);
  if (!inv) return sendJson(ctx.res, 404, { error: 'Inventaire introuvable.' });
  const lignes = getLignes(inv.id);
  const restantes = lignes.filter((l) => {
    const [st] = ligneStatut(l);
    return st !== 'valide' && st !== 'valide_c3';
  });
  if (restantes.length) {
    return sendJson(ctx.res, 400, {
      error: `Clôture impossible : ${restantes.length} ligne(s) ne sont pas encore validée(s).`,
    });
  }
  db.prepare("UPDATE inventaires SET statut = 'cloture', date_cloture = ? WHERE id = ?").run(now(), inv.id);
  const stats = statsLignes(lignes);
  emitEvent('inventaire.cloture', {
    inventaire_id: inv.id, reference: inv.reference, depot: inv.depot_code,
    total: stats.total, validees: stats.valide, date_cloture: now(), cloture_par: ctx.user.username,
  });
  sendJson(ctx.res, 200, { ok: true, message: 'Inventaire clôturé.' });
}, ADMIN);

route('GET', '/api/inventaires/:id/export', (ctx) => {
  const inv = getInventaire(ctx.params.id);
  if (!inv) return sendJson(ctx.res, 404, { error: 'Inventaire introuvable.' });
  const lignes = decorateLignes(getLignes(inv.id));
  const sep = ';';
  const rows = [
    ['Zone', 'Code produit', 'Désignation', 'Unité', 'Qté théorique',
      'Comptage 1', 'Comptage 2', 'Comptage 3', 'Qté retenue',
      'Écart (retenue - théo)', 'Statut', 'Compteur 1', 'Compteur 2', 'Compteur 3'],
  ];
  for (const l of lignes) {
    rows.push([
      `${l.zone_code} - ${l.zone_nom}`, l.produit_code, l.designation, l.unite,
      fmtQty(l.theo), fmtQty(l.c1), fmtQty(l.c2), fmtQty(l.c3), fmtQty(l.retenu),
      l.ecart === null || l.ecart === undefined ? '' : fmtQty(l.ecart),
      l.statutLabel, l.c1_user || '', l.c2_user || '', l.c3_user || '',
    ]);
  }
  const csv = '\ufeff' + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(sep)).join('\r\n');
  const filename = inv.reference.replace(/[^a-zA-Z0-9._-]/g, '_') + '.csv';
  ctx.res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename=${filename}`,
  });
  ctx.res.end(csv);
}, ADMIN);

/* --------------------------------------------------------------- comptages */

route('GET', '/api/comptage/:id', (ctx) => {
  const inv = getInventaire(ctx.params.id);
  if (!inv) return sendJson(ctx.res, 404, { error: 'Inventaire introuvable.' });
  const lignes = getLignes(inv.id);
  const can = CAN_COUNT[ctx.user.role] || [];
  const aC1 = lignes.filter((l) => l.c1 === null);
  const aC2 = lignes.filter((l) => l.c2 === null);
  const ecarts = decorateLignes(lignes.filter((l) => ligneStatut(l)[0] === 'ecart_c3'));
  const mine = db.prepare(
    `SELECT c.numero, c.quantite, c.date_comptage, z.id AS zone_id, z.code AS zone_code, z.nom AS zone_nom,
            p.code AS produit_code, p.designation, p.unite
     FROM comptages c
     JOIN inventaire_lignes l ON l.id = c.ligne_id
     JOIN produits p ON p.id = l.produit_id
     JOIN zones z ON z.id = l.zone_id
     WHERE l.inventaire_id = ? AND c.user_id = ?
     ORDER BY c.date_comptage DESC`
  ).all(inv.id, ctx.user.id);
  const zonesInv = db.prepare(
    `SELECT DISTINCT z.id, z.code, z.nom FROM inventaire_lignes l
     JOIN zones z ON z.id = l.zone_id WHERE l.inventaire_id = ? ORDER BY z.code`
  ).all(inv.id);
  const nACompter = (can.includes(1) ? aC1.length : 0) + (can.includes(2) ? aC2.length : 0);
  sendJson(ctx.res, 200, { inv, aC1, aC2, ecarts, mine, can, nACompter, zonesInv });
}, AUTH);

route('POST', '/api/comptage/:id/saisir', (ctx) => {
  const inv = getInventaire(ctx.params.id);
  if (!inv) return sendJson(ctx.res, 404, { error: 'Inventaire introuvable.' });

  const ligneId = intOrNull(ctx.body.ligne_id);
  const numero = intOrNull(ctx.body.numero);
  const quantite = floatQty(ctx.body.quantite);
  const can = CAN_COUNT[ctx.user.role] || [];

  if (inv.statut !== 'ouvert') {
    return sendJson(ctx.res, 400, { error: 'Inventaire clôturé : saisie impossible.' });
  }
  if (!numero || ![1, 2, 3].includes(numero) || !can.includes(numero)) {
    return sendJson(ctx.res, 403, { error: "Vous n'êtes pas autorisé à saisir ce comptage." });
  }
  if (quantite === null || quantite < 0) {
    return sendJson(ctx.res, 400, { error: 'Quantité invalide.' });
  }
  const ligne = db.prepare(
    'SELECT * FROM inventaire_lignes WHERE id = ? AND inventaire_id = ?'
  ).get(ligneId, inv.id);
  if (!ligne) return sendJson(ctx.res, 404, { error: 'Ligne introuvable dans cet inventaire.' });
  const deja = db.prepare('SELECT id FROM comptages WHERE ligne_id = ? AND numero = ?').get(ligneId, numero);
  if (deja) return sendJson(ctx.res, 400, { error: 'Ce comptage a déjà été saisi pour cette ligne.' });

  // RÈGLE CLÉ : le comptage 3 n'est possible que si comptage 1 ≠ comptage 2
  // (même produit, même zone).
  if (numero === 3) {
    const l = db.prepare(
      `SELECT l.id,
              (SELECT quantite FROM comptages WHERE ligne_id = l.id AND numero = 1) AS c1,
              (SELECT quantite FROM comptages WHERE ligne_id = l.id AND numero = 2) AS c2
       FROM inventaire_lignes l WHERE l.id = ?`
    ).get(ligneId);
    if (!l || l.c1 === null || l.c2 === null || Number(l.c1) === Number(l.c2)) {
      return sendJson(ctx.res, 400, {
        error: "Le comptage 3 n'est possible que si le comptage 1 et le comptage 2 sont différents (même produit, même zone).",
      });
    }
  }

  db.prepare(
    'INSERT INTO comptages (ligne_id, numero, quantite, user_id, date_comptage) VALUES (?, ?, ?, ?, ?)'
  ).run(ligneId, numero, quantite, ctx.user.id, now());

  // Résultat de la comparaison après cette saisie.
  const l = decorateLignes(getLignes(inv.id)).find((x) => x.ligne_id === ligneId);
  let message = 'Comptage enregistré.';
  let cat = 'success';
  if (l && l.statut === 'valide') {
    message = `Ligne ${l.produit_code} : comptages 1 et 2 identiques → validée (Qté ${fmtQty(l.c1)}).`;
  } else if (l && l.statut === 'ecart_c3') {
    message = `Ligne ${l.produit_code} : écart entre comptage 1 (${fmtQty(l.c1)}) et comptage 2 (${fmtQty(l.c2)}) → comptage 3 requis.`;
    cat = 'warning';
  } else if (l && l.statut === 'valide_c3') {
    message = `Ligne ${l.produit_code} : comptage 3 enregistré → validée (Qté ${fmtQty(l.c3)}).`;
  }

  // --- Événements n8n -------------------------------------------------
  const evtBase = {
    inventaire_id: inv.id, reference: inv.reference, depot: inv.depot_code,
    ligne_id: ligneId, produit: l.produit_code, zone: l.zone_code,
    quantite, utilisateur: ctx.user.username,
  };
  emitEvent(`comptage${numero}.saisi`, evtBase);
  if (l.statut === 'ecart_c3') {
    emitEvent('ecart.detecte', { ...evtBase, c1: l.c1, c2: l.c2, comptage3_requis: true });
  } else if (l.statut === 'valide') {
    emitEvent('ligne.validee', { ...evtBase, quantite_retenu: l.retenu, methode: 'c1_egal_c2' });
  } else if (l.statut === 'valide_c3') {
    emitEvent('ligne.validee', { ...evtBase, quantite_retenu: l.retenu, methode: 'comptage3' });
  }

  sendJson(ctx.res, 200, {
    ok: true, message, cat,
    statut: l.statut,
    ligne: { ligne_id: ligneId, c1: l.c1, c2: l.c2, c3: l.c3, retenu: l.retenu },
  });
}, AUTH);

/* ------------------------------------------- administration : référentiels */

route('GET', '/api/depots', (ctx) => {
  const depots = db.prepare(
    `SELECT d.*, (SELECT COUNT(*) FROM zones z WHERE z.depot_id = d.id) AS nb_zones
     FROM depots d ORDER BY d.code`
  ).all();
  sendJson(ctx.res, 200, { depots });
}, ADMIN);

route('POST', '/api/depots', (ctx) => {
  const code = String(ctx.body.code || '').trim();
  const nom = String(ctx.body.nom || '').trim();
  if (!code || !nom) return sendJson(ctx.res, 400, { error: 'Code et nom obligatoires.' });
  try {
    db.prepare('INSERT INTO depots (code, nom) VALUES (?, ?)').run(code, nom);
    sendJson(ctx.res, 200, { ok: true, message: 'Dépôt ajouté.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: isUniqueError(e) ? 'Ce code dépôt existe déjà.' : 'Erreur lors de la création.' });
  }
}, ADMIN);

route('POST', '/api/depots/:id/supprimer', (ctx) => {
  try {
    db.prepare('DELETE FROM depots WHERE id = ?').run(ctx.params.id);
    sendJson(ctx.res, 200, { ok: true, message: 'Dépôt supprimé.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: 'Impossible : ce dépôt contient des zones ou des données liées.' });
  }
}, ADMIN);

route('GET', '/api/zones', (ctx) => {
  const depotId = intOrNull(ctx.query.get('depot'));
  let sql = `SELECT z.*, d.nom AS depot_nom, d.code AS depot_code,
                    (SELECT COUNT(*) FROM stocks s WHERE s.zone_id = z.id) AS nb_stocks
             FROM zones z JOIN depots d ON d.id = z.depot_id`;
  const params = [];
  if (depotId) {
    sql += ' WHERE z.depot_id = ?';
    params.push(depotId);
  }
  sql += ' ORDER BY d.code, z.code';
  sendJson(ctx.res, 200, { zones: db.prepare(sql).all(...params) });
}, ADMIN);

route('POST', '/api/zones', (ctx) => {
  const depotId = intOrNull(ctx.body.depot_id);
  const code = String(ctx.body.code || '').trim();
  const nom = String(ctx.body.nom || '').trim();
  if (!depotId || !code || !nom) return sendJson(ctx.res, 400, { error: 'Dépôt, code et nom obligatoires.' });
  try {
    db.prepare('INSERT INTO zones (depot_id, code, nom) VALUES (?, ?, ?)').run(depotId, code, nom);
    sendJson(ctx.res, 200, { ok: true, message: 'Zone ajoutée.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: isUniqueError(e) ? 'Ce code zone existe déjà dans ce dépôt.' : 'Erreur lors de la création.' });
  }
}, ADMIN);

route('POST', '/api/zones/:id/supprimer', (ctx) => {
  try {
    db.prepare('DELETE FROM zones WHERE id = ?').run(ctx.params.id);
    sendJson(ctx.res, 200, { ok: true, message: 'Zone supprimée.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: 'Impossible : des stocks ou des comptages utilisent cette zone.' });
  }
}, ADMIN);

route('GET', '/api/produits', (ctx) => {
  const produits = db.prepare(
    `SELECT p.*, (SELECT COUNT(*) FROM stocks s WHERE s.produit_id = p.id) AS nb_stocks
     FROM produits p ORDER BY p.code`
  ).all();
  sendJson(ctx.res, 200, { produits });
}, ADMIN);

route('POST', '/api/produits', (ctx) => {
  const code = String(ctx.body.code || '').trim();
  const designation = String(ctx.body.designation || '').trim();
  const unite = String(ctx.body.unite || 'U').trim() || 'U';
  if (!code || !designation) return sendJson(ctx.res, 400, { error: 'Code et désignation obligatoires.' });
  try {
    db.prepare('INSERT INTO produits (code, designation, unite) VALUES (?, ?, ?)').run(code, designation, unite);
    sendJson(ctx.res, 200, { ok: true, message: 'Produit ajouté.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: isUniqueError(e) ? 'Ce code produit existe déjà.' : 'Erreur lors de la création.' });
  }
}, ADMIN);

route('POST', '/api/produits/:id/supprimer', (ctx) => {
  try {
    db.prepare('DELETE FROM produits WHERE id = ?').run(ctx.params.id);
    sendJson(ctx.res, 200, { ok: true, message: 'Produit supprimé.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: 'Impossible : ce produit est utilisé dans des stocks ou des inventaires.' });
  }
}, ADMIN);

route('GET', '/api/stocks', (ctx) => {
  const stocks = db.prepare(
    `SELECT s.*, p.code AS produit_code, p.designation, p.unite,
            z.code AS zone_code, z.nom AS zone_nom, d.code AS depot_code
     FROM stocks s
     JOIN produits p ON p.id = s.produit_id
     JOIN zones z ON z.id = s.zone_id
     JOIN depots d ON d.id = z.depot_id
     ORDER BY d.code, z.code, p.code`
  ).all();
  sendJson(ctx.res, 200, { stocks });
}, ADMIN);

route('POST', '/api/stocks', (ctx) => {
  const produitId = intOrNull(ctx.body.produit_id);
  const zoneId = intOrNull(ctx.body.zone_id);
  const quantite = floatQty(ctx.body.quantite);
  if (!produitId || !zoneId || quantite === null || quantite < 0) {
    return sendJson(ctx.res, 400, { error: 'Produit, zone et quantité valide obligatoires.' });
  }
  const existing = db.prepare('SELECT id FROM stocks WHERE produit_id = ? AND zone_id = ?').get(produitId, zoneId);
  if (existing) {
    db.prepare('UPDATE stocks SET quantite = ? WHERE id = ?').run(quantite, existing.id);
    return sendJson(ctx.res, 200, { ok: true, message: 'Stock mis à jour.' });
  }
  const zone = db.prepare('SELECT depot_id FROM zones WHERE id = ?').get(zoneId);
  db.prepare('INSERT INTO stocks (produit_id, depot_id, zone_id, quantite) VALUES (?, ?, ?, ?)')
    .run(produitId, zone.depot_id, zoneId, quantite);
  sendJson(ctx.res, 200, { ok: true, message: 'Stock enregistré.' });
}, ADMIN);

route('POST', '/api/stocks/:id/modifier', (ctx) => {
  const quantite = floatQty(ctx.body.quantite);
  if (quantite === null || quantite < 0) return sendJson(ctx.res, 400, { error: 'Quantité invalide.' });
  db.prepare('UPDATE stocks SET quantite = ? WHERE id = ?').run(quantite, ctx.params.id);
  sendJson(ctx.res, 200, { ok: true, message: 'Stock mis à jour.' });
}, ADMIN);

route('POST', '/api/stocks/:id/supprimer', (ctx) => {
  db.prepare('DELETE FROM stocks WHERE id = ?').run(ctx.params.id);
  sendJson(ctx.res, 200, { ok: true, message: 'Ligne de stock supprimée.' });
}, ADMIN);

route('GET', '/api/utilisateurs', (ctx) => {
  const users = db.prepare('SELECT id, username, name, role FROM users ORDER BY username').all();
  sendJson(ctx.res, 200, { users });
}, ADMIN);

route('POST', '/api/utilisateurs', (ctx) => {
  const username = String(ctx.body.username || '').trim().toLowerCase();
  const name = String(ctx.body.name || '').trim();
  const role = String(ctx.body.role || '');
  const password = String(ctx.body.password || '');
  if (!username || !name || !ROLE_LABELS[role] || !password) {
    return sendJson(ctx.res, 400, { error: 'Tous les champs sont obligatoires.' });
  }
  try {
    db.prepare('INSERT INTO users (username, name, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(username, name, hashPassword(password), role);
    sendJson(ctx.res, 200, { ok: true, message: 'Utilisateur créé.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: isUniqueError(e) ? "Ce nom d'utilisateur existe déjà." : 'Erreur lors de la création.' });
  }
}, ADMIN);

route('POST', '/api/utilisateurs/:id/modifier', (ctx) => {
  const name = String(ctx.body.name || '').trim();
  const role = String(ctx.body.role || '');
  const password = String(ctx.body.password || '');
  if (!name || !ROLE_LABELS[role]) return sendJson(ctx.res, 400, { error: 'Nom et rôle obligatoires.' });
  db.prepare('UPDATE users SET name = ?, role = ? WHERE id = ?').run(name, role, ctx.params.id);
  if (password) {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), ctx.params.id);
  }
  sendJson(ctx.res, 200, { ok: true, message: 'Utilisateur mis à jour.' });
}, ADMIN);

route('POST', '/api/utilisateurs/:id/supprimer', (ctx) => {
  if (ctx.params.id === ctx.user.id) {
    return sendJson(ctx.res, 400, { error: 'Vous ne pouvez pas supprimer votre propre compte.' });
  }
  try {
    db.prepare('DELETE FROM users WHERE id = ?').run(ctx.params.id);
    sendJson(ctx.res, 200, { ok: true, message: 'Utilisateur supprimé.' });
  } catch (e) {
    sendJson(ctx.res, 400, { error: 'Impossible : cet utilisateur a réalisé des comptages.' });
  }
}, ADMIN);

/* ------------------------------------------------ API externe (LibreChat, n8n)
 * Lecture seule, protégée par INVENTORY_API_KEY.
 * Authorization: Bearer <INVENTORY_API_KEY>   ou   x-api-key: <INVENTORY_API_KEY>
 * -------------------------------------------------------------------------- */

route('GET', '/api/ext/resume', (ctx) => {
  const inventaires = listInventairesRows().map((inv) => {
    const stats = statsLignes(getLignes(inv.id));
    return {
      id: inv.id, reference: inv.reference, depot: inv.depot_code, depot_nom: inv.depot_nom,
      statut: inv.statut, date_creation: inv.date_creation, date_cloture: inv.date_cloture,
      stats,
    };
  });
  const ecarts = [];
  for (const inv of listInventairesRows()) {
    for (const l of decorateLignes(getLignes(inv.id))) {
      if (l.statut === 'ecart_c3') {
        ecarts.push({
          inventaire: inv.reference, produit: l.produit_code, designation: l.designation,
          zone: l.zone_code, theorique: l.theo, comptage1: l.c1, comptage2: l.c2,
        });
      }
    }
  }
  sendJson(ctx.res, 200, { inventaires, total_ecarts: ecarts.length, ecarts });
}, EXT);

route('GET', '/api/ext/inventaires', (ctx) => {
  const inventaires = listInventairesRows().map((inv) => ({
    id: inv.id, reference: inv.reference, depot: inv.depot_code, statut: inv.statut,
    nb_lignes: inv.nb_lignes, stats: statsLignes(getLignes(inv.id)),
  }));
  sendJson(ctx.res, 200, { inventaires });
}, EXT);

route('GET', '/api/ext/inventaires/:id', (ctx) => {
  const inv = getInventaire(ctx.params.id);
  if (!inv) return sendJson(ctx.res, 404, { error: 'Inventaire introuvable.' });
  sendJson(ctx.res, 200, {
    inv: { id: inv.id, reference: inv.reference, depot: inv.depot_code, statut: inv.statut },
    lignes: decorateLignes(getLignes(inv.id)),
    stats: statsLignes(getLignes(inv.id)),
  });
}, EXT);

route('GET', '/api/ext/ecarts', (ctx) => {
  const ecarts = [];
  for (const inv of listInventairesRows()) {
    for (const l of decorateLignes(getLignes(inv.id))) {
      if (l.statut === 'ecart_c3') {
        ecarts.push({
          inventaire: inv.reference, ligne_id: l.ligne_id, produit: l.produit_code,
          designation: l.designation, zone: l.zone_code, theorique: l.theo,
          comptage1: l.c1, comptage2: l.c2, comptage3_requis: true,
        });
      }
    }
  }
  sendJson(ctx.res, 200, { total: ecarts.length, ecarts });
}, EXT);

// Spec OpenAPI pour brancher l'API comme "Action" d'un agent LibreChat.
route('GET', '/api/ext/openapi', (ctx) => {
  const host = String(ctx.req.headers.host || 'localhost:5000');
  sendJson(ctx.res, 200, {
    openapi: '3.0.1',
    info: {
      title: 'API Inventaire — 3 comptages',
      version: VERSION,
      description: "Consultation des inventaires multi-dépôts/multi-zones : résumé, écarts (comptage 3 requis), détails.",
    },
    servers: [{ url: `http://${host}` }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/ext/resume': {
        get: {
          operationId: 'getResume',
          summary: 'Résumé de tous les inventaires + liste des écarts (comptage 3 requis)',
          responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/api/ext/inventaires': {
        get: {
          operationId: 'getInventaires',
          summary: 'Liste des inventaires avec statistiques',
          responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/api/ext/inventaires/{id}': {
        get: {
          operationId: 'getInventaireDetail',
          summary: "Détail d'un inventaire : lignes, comptages 1/2/3, quantités retenues",
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
          responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/api/ext/ecarts': {
        get: {
          operationId: 'getEcarts',
          summary: 'Lignes en écart (comptage 1 ≠ comptage 2) → comptage 3 requis',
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
  const ctx = {
    req, res, params: {}, query: url.searchParams, body: {},
    user, sid,
  };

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
            ? 'Clé API invalide. Utilisez Authorization: Bearer <INVENTORY_API_KEY> ou x-api-key.'
            : 'API externe désactivée : définissez INVENTORY_API_KEY.',
        });
      }
      return r.handler(ctx);
    }
    if ((r.opts.auth || r.opts.admin) && !user) {
      return sendJson(res, 401, { error: 'Non authentifié.' });
    }
    if (r.opts.admin && user.role !== 'admin') {
      return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur.' });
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
  console.log('  📦 Inventaire 3 comptages — v' + VERSION);
  console.log(`  ➜  Console  : http://localhost:${CONFIG.port}`);
  for (const ip of lanIps()) console.log(`  ➜  Réseau   : http://${ip}:${CONFIG.port}   (compteurs sur téléphone)`);
  console.log(`  ➜  n8n      : ${CONFIG.n8nWebhookUrl ? `webhook → ${CONFIG.n8nWebhookUrl}` : 'non configuré (N8N_WEBHOOK_URL)'}`);
  console.log(`  ➜  API ext  : ${CONFIG.apiKey ? 'protégée (LibreChat : /api/ext/openapi)' : 'DÉSACTIVÉE — définissez INVENTORY_API_KEY'}`);
  console.log('==========================================================');
});
