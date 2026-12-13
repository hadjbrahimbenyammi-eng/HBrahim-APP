import http from 'node:http';
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual, createHmac } from 'node:crypto';

const E = process.env;
const PORT = Number(E.PORT || 3000), DIR = E.DATA_DIR || './data', FILE = `${DIR}/db.json`;
mkdirSync(DIR, { recursive: true });
// Secret de session : variable d'environnement, sinon généré une fois et conservé dans DATA_DIR
let SECRET = E.SESSION_SECRET || '';
if (SECRET.length < 32) {
  const f = `${DIR}/session.secret`;
  if (!existsSync(f)) writeFileSync(f, randomBytes(32).toString('hex'), { mode: 0o600 });
  SECRET = readFileSync(f, 'utf8');
  console.warn('SESSION_SECRET absent ou trop court : secret généré et conservé dans ' + f);
}
const db = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : { users: [], lines: {} };
const save = () => { writeFileSync(FILE + '.tmp', JSON.stringify(db)); renameSync(FILE + '.tmp', FILE); };

const fail = (code, msg) => { throw Object.assign(new Error(msg), { code }); };
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
const hash = (p, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(p, salt, 32).toString('hex')}`;
const findUser = n => db.users.find(u => u.name === n);
function setUser(name, password, role) {
  name = String(name || '').trim(); password = String(password || '');
  if (!/^[\w.-]{2,30}$/.test(name)) fail(400, 'Nom invalide (2 à 30 lettres ou chiffres)');
  if (password.length < 8) fail(400, `Mot de passe de ${name} : 8 caractères minimum`);
  if (!['admin', 'C1', 'C2'].includes(role)) fail(400, 'Rôle : admin, C1 ou C2');
  const u = findUser(name);
  if (u) Object.assign(u, { pass: hash(password), role }); else db.users.push({ name, role, pass: hash(password) });
}
if (E.ADMIN_PASSWORD) setUser(E.ADMIN_USER || 'admin', E.ADMIN_PASSWORD, 'admin');
for (const s of (E.USERS || '').split(';').filter(Boolean)) {
  const [n, p, r] = s.split(':');
  if (!findUser(n)) setUser(n, p, r);
}
if (!db.users.some(u => u.role === 'admin')) throw new Error('ADMIN_PASSWORD requis au premier démarrage');
save();

const sign = s => createHmac('sha256', SECRET).update(s).digest('base64url');
const token = name => { const p = Buffer.from(JSON.stringify({ name, exp: Date.now() + 12 * 3600e3 })).toString('base64url'); return `${p}.${sign(p)}`; };
function auth(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (E.API_KEY && same(t, E.API_KEY)) return { name: 'api', role: 'api' };
  const [p, s] = t.split('.');
  if (p && s && same(s, sign(p))) {
    const d = JSON.parse(Buffer.from(p, 'base64url'));
    const u = d.exp > Date.now() && findUser(d.name);
    if (u) return u;
  }
  fail(401, 'Connexion requise');
}

// Règle des 3 comptages
function state(l) {
  const { c1, c2, c3 } = l.counts;
  if (c1 && c2 && c1.q === c2.q) return { statut: 'validé', final: c1.q };
  if (c1 && c2) return c3 ? { statut: 'validé', final: c3.q } : { statut: 'C3 requis', final: null };
  return { statut: c1 || c2 ? 'en cours' : 'à compter', final: null };
}
function view(id, l, u) {
  const base = { id, depot: l.depot, zone: l.zone, code: l.code, nom: l.nom, ...state(l) };
  if (u.role === 'admin' || u.role === 'api')
    return { ...base, stock: l.stock, counts: l.counts, ecart: base.final === null || l.stock === null ? null : base.final - l.stock };
  // Comptage à l'aveugle : chacun ne voit que ses propres quantités
  const mine = {};
  for (const [k, c] of Object.entries(l.counts)) if (c.by === u.name) mine[k] = c.q;
  delete base.final;
  return { ...base, mine, fait: Object.keys(l.counts) };
}
const list = (u, f = {}) => Object.entries(db.lines).map(([id, l]) => view(id, l, u))
  .filter(l => ['depot', 'zone', 'statut'].every(k => !f[k] || l[k] === f[k]));

function notify(event, data) {
  if (!E.N8N_WEBHOOK_URL) return;
  fetch(E.N8N_WEBHOOK_URL, { method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': E.N8N_WEBHOOK_SECRET || '' },
    body: JSON.stringify({ event, date: new Date().toISOString(), ...data }) })
    .then(r => { if (!r.ok) console.error('n8n HTTP', r.status); })
    .catch(e => console.error('n8n', e.message));
}

function quantity(v) {
  const q = typeof v === 'number' ? v : String(v ?? '').trim() === '' ? NaN : Number(String(v).replace(',', '.'));
  if (!Number.isFinite(q) || q < 0) fail(400, 'Quantité invalide');
  return q;
}
function addLine({ depot, zone, code, nom, stock }) {
  const [d, z, c] = [depot, zone, code].map(v => String(v ?? '').trim());
  if (!d || !z || !c || [d, z, c].some(v => v.includes('|'))) fail(400, 'Dépôt, zone et code sont obligatoires (sans « | »)');
  const id = `${d}|${z}|${c}`;
  const old = db.lines[id];
  const s = String(stock ?? '').trim() === '' ? old?.stock ?? null : quantity(stock);
  db.lines[id] = { depot: d, zone: z, code: c, nom: String(nom ?? '').trim() || old?.nom || c, stock: s, counts: old?.counts || {} };
  return id;
}
function count(u, { id, type, q }) {
  const l = Object.hasOwn(db.lines, id) ? db.lines[id] : fail(404, 'Article introuvable');
  if (!['c1', 'c2', 'c3'].includes(type)) fail(400, 'Comptage inconnu');
  if (type !== 'c3' && u.role !== type.toUpperCase()) fail(403, `Vous n’êtes pas affecté au comptage ${type[1]}`);
  if (type === 'c3') {
    const { c1, c2 } = l.counts;
    if (!c1 || !c2 || c1.q === c2.q) fail(409, 'Le comptage 3 n’est pas requis pour cet article');
  } else if (l.counts.c1 && l.counts.c2) fail(409, 'Comptages 1 et 2 terminés : seul l’admin peut réinitialiser');
  const prev = l.counts[type];
  if (prev && prev.by !== u.name) fail(409, `Déjà compté par ${prev.by}`);
  l.counts[type] = { q: quantity(q), by: u.name, at: new Date().toISOString() };
  save();
  const s = state(l);
  if (s.statut === 'C3 requis') notify('comptage3_requis', { ligne: view(id, l, { role: 'api' }) });
  if (s.statut === 'validé') notify('article_valide', { ligne: view(id, l, { role: 'api' }) });
}

const tools = [
  { name: 'resume_inventaire', description: 'Nombre d’articles par dépôt, zone et statut', inputSchema: { type: 'object', properties: {} } },
  { name: 'lignes_inventaire', description: 'Détail des comptages et écarts (200 lignes maximum)',
    inputSchema: { type: 'object', properties: { depot: { type: 'string' }, zone: { type: 'string' }, statut: { type: 'string', enum: ['à compter', 'en cours', 'C3 requis', 'validé'] } } } }
];
function mcp({ id, method, params = {} }) {
  const ok = result => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return ok({ protocolVersion: params.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'inventaire', version: '1.0.0' } });
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools });
  if (method === 'tools/call') {
    const all = list({ role: 'api' }, params.arguments);
    let out;
    if (params.name === 'lignes_inventaire') out = { total: all.length, lignes: all.slice(0, 200) };
    else if (params.name === 'resume_inventaire') {
      out = {};
      for (const l of all) { const k = `${l.depot} / ${l.zone}`; out[k] ||= {}; out[k][l.statut] = (out[k][l.statut] || 0) + 1; }
    } else return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Outil inconnu' } };
    return ok({ content: [{ type: 'text', text: JSON.stringify(out) }] });
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Méthode inconnue' } };
}

async function body(req) {
  const parts = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 5e6) fail(413, 'Fichier trop volumineux'); parts.push(c); }
  try { return JSON.parse(Buffer.concat(parts).toString() || '{}') || {}; } catch { fail(400, 'JSON invalide'); }
}
const send = (res, code, data, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
};
const tries = new Map();

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'), route = `${req.method} ${url.pathname}`;
    if (route === 'GET /') return send(res, 200, readFileSync(new URL('./index.html', import.meta.url)), 'text/html');
    if (route === 'GET /health') return send(res, 200, { ok: true });
    if (route === 'POST /api/login') {
      const { name, password } = await body(req);
      const key = String(name), t = tries.get(key);
      if (t && t.n >= 10 && Date.now() - t.at < 9e5) fail(429, 'Trop d’essais, attendez 15 minutes');
      const u = findUser(name);
      if (!u || !same(hash(String(password), u.pass.split(':')[0]), u.pass)) {
        tries.set(key, { n: t && Date.now() - t.at < 9e5 ? t.n + 1 : 1, at: Date.now() });
        fail(401, 'Nom ou mot de passe incorrect');
      }
      tries.delete(key);
      return send(res, 200, { token: token(u.name), name: u.name, role: u.role });
    }
    const u = auth(req);
    const admin = () => { if (!['admin', 'api'].includes(u.role)) fail(403, 'Réservé à l’admin'); };
    if (route === 'POST /mcp') {
      admin();
      const m = await body(req);
      if (m.id === undefined) { res.writeHead(202); return res.end(); }
      return send(res, 200, mcp(m));
    }
    if (url.pathname === '/mcp') return send(res, 405, { error: 'POST uniquement' });
    if (route === 'GET /api/lignes') return send(res, 200, list(u, Object.fromEntries(url.searchParams)));
    if (route === 'POST /api/comptage') { count(u, await body(req)); return send(res, 200, { ok: true }); }
    if (route === 'POST /api/article') {
      const a = await body(req);
      if (Object.hasOwn(db.lines, `${a.depot}|${a.zone}|${a.code}`)) fail(409, 'Cet article existe déjà dans cette zone');
      addLine({ ...a, stock: '' }); save(); return send(res, 200, { ok: true });
    }
    admin();
    if (route === 'POST /api/import') {
      const { articles } = await body(req);
      if (!Array.isArray(articles) || articles.some(a => !a)) fail(400, 'Liste « articles » attendue');
      const before = structuredClone(db.lines);
      try { articles.forEach(addLine); } catch (e) { db.lines = before; throw e; }
      save(); return send(res, 200, { importés: articles.length });
    }
    if (route === 'POST /api/utilisateur') { const b = await body(req); setUser(b.name, b.password, b.role); save(); return send(res, 200, { ok: true }); }
    if (route === 'POST /api/reinitialiser') {
      const { id } = await body(req);
      if (!Object.hasOwn(db.lines, id)) fail(404, 'Article introuvable');
      db.lines[id].counts = {}; save(); return send(res, 200, { ok: true });
    }
    if (route === 'POST /api/vider') { db.lines = {}; save(); return send(res, 200, { ok: true }); }
    if (route === 'GET /api/export') {
      const cell = v => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s) && typeof v === 'string') s = "'" + s; return `"${s.replaceAll('"', '""')}"`; };
      const rows = list(u).map(l => [l.depot, l.zone, l.code, l.nom, l.stock, l.counts.c1?.q, l.counts.c2?.q, l.counts.c3?.q, l.final, l.ecart, l.statut]);
      const head = ['depot', 'zone', 'code', 'designation', 'stock', 'c1', 'c2', 'c3', 'final', 'ecart', 'statut'];
      return send(res, 200, '\ufeff' + [head, ...rows].map(r => r.map(cell).join(';')).join('\r\n'), 'text/csv');
    }
    fail(404, 'Route inconnue');
  } catch (e) {
    if (!e.code || typeof e.code !== 'number') console.error(e);
    send(res, typeof e.code === 'number' ? e.code : 500, { error: typeof e.code === 'number' ? e.message : 'Erreur serveur' });
  }
}).listen(PORT, () => console.log(`Inventaire sur le port ${PORT}`));
