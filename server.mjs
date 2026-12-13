import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const E = process.env;
const PORT = Number(E.PORT || 3000);
const GAS = E.GAS_URL || 'https://script.google.com/macros/s/AKfycbwpM3QZ_ujJXu3V6AIRjASjuIE3TMwjI6BRLt5YRuhd8sNeLQPa51CxvsPTTzUWECIY/exec';
const ADMINS = (E.ADMIN_USERS || 'admin').toLowerCase().split(',').map(s => s.trim());
const WRITES = ['save','amend','setcounts','adduser','adddepot','addzone','setblocked','setopen','setzone','setdepots'];

const gas = async body => (await fetch(GAS, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(60000) })).json();
const send = (res, code, data, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof data === 'string' ? data : JSON.stringify(data));
};
async function read(req) {
  const parts = []; let size = 0;
  for await (const c of req) { if ((size += c.length) > 1e6) throw new Error('Requête trop grande'); parts.push(c); }
  return JSON.parse(Buffer.concat(parts).toString() || '{}');
}

// n8n : notifié après chaque écriture réussie, sans aucun mot de passe
function notify(body) {
  if (!E.N8N_WEBHOOK_URL) return;
  const data = Object.fromEntries(Object.entries(body).filter(([k]) => !/pass|pwd|mdp|pin/i.test(k)));
  fetch(E.N8N_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': E.N8N_WEBHOOK_SECRET || '' },
    body: JSON.stringify({ ...data, date: new Date().toISOString() }),
    signal: AbortSignal.timeout(10000)
  }).then(r => r.ok || console.error('n8n HTTP', r.status)).catch(e => console.error('n8n', e.message));
}

// Fichier .env selon le profil. L'utilisateur ne reçoit aucun secret.
function envFile(user, admin) {
  const q = v => String(v || '').replace(/[\r\n]/g, '');
  const common = [`APP_URL=${q(E.APP_URL || 'http://localhost:' + PORT)}`, `LIBRECHAT_URL=${q(E.LIBRECHAT_URL)}`];
  if (!admin) return [...common, `INV_USER=${q(user)}`, ''].join('\n');
  const key = () => randomBytes(32).toString('hex');
  return [...common, `PORT=${PORT}`, `GAS_URL=${q(GAS)}`, `ADMIN_USERS=${ADMINS.join(',')}`,
    `N8N_WEBHOOK_URL=${q(E.N8N_WEBHOOK_URL)}`, `N8N_WEBHOOK_SECRET=${key()}`, `MCP_API_KEY=${key()}`,
    '# Compte de lecture utilisé par LibreChat : à compléter', 'INV_USER=', 'INV_PASS=', ''].join('\n');
}

// LibreChat : serveur MCP en lecture seule
const str = { type: 'string' };
const TOOLS = [
  { name: 'depots', description: 'Liste les dépôts, zones et compteurs', inputSchema: { type: 'object', properties: {} } },
  { name: 'dashboard', description: 'Tableau de bord de l’inventaire', inputSchema: { type: 'object', properties: {} } },
  { name: 'load', description: 'Lignes d’inventaire d’un dépôt et d’une zone', inputSchema: { type: 'object', properties: { depot: str, zone: str }, required: ['depot'] } }
];
async function mcp(msg) {
  const ok = result => ({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') return ok({ protocolVersion: msg.params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'hb-inventaire', version: '1.0.0' } });
  if (msg.method === 'ping') return ok({});
  if (msg.method === 'tools/list') return ok({ tools: TOOLS });
  if (msg.method === 'tools/call' && TOOLS.some(t => t.name === msg.params?.name)) {
    const { depot, zone } = msg.params.arguments || {};
    const out = await gas({ action: msg.params.name, depot, zone, user: E.INV_USER, pass: E.INV_PASS });
    return ok({ content: [{ type: 'text', text: JSON.stringify(out) }], isError: out.ok === false });
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Méthode inconnue' } };
}
const keyOk = h => {
  const a = Buffer.from(h || ''), b = Buffer.from('Bearer ' + E.MCP_API_KEY);
  return Boolean(E.MCP_API_KEY) && a.length === b.length && timingSafeEqual(a, b);
};

let tries = 0; setInterval(() => (tries = 0), 60000).unref();

http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'GET') {
      if (path === '/' || path === '/index.html') return send(res, 200, await readFile(new URL('./index.html', import.meta.url), 'utf8'), 'text/html');
      if (path === '/health') return send(res, 200, { ok: true });
      if (path === '/api/config') return send(res, 200, { gasUrl: GAS, librechatUrl: E.LIBRECHAT_URL || '' });
    }
    if (req.method === 'POST') {
      if (path === '/api/gas') {
        const body = await read(req), out = await gas(body);
        if (out.ok !== false && WRITES.includes(body.action)) notify(body);
        return send(res, 200, out);
      }
      if (path === '/api/env') {
        if (++tries > 20) return send(res, 429, { error: 'Trop d’essais, attendez une minute.' });
        const { user, pass } = await read(req);
        const out = await gas({ action: 'depots', user, pass });
        if (!out.ok) return send(res, 401, { error: out.error || 'Identifiants refusés.' });
        const name = out.user || user;
        return send(res, 200, envFile(name, ADMINS.includes(String(name).toLowerCase())), 'text/plain');
      }
      if (path === '/mcp') {
        if (!keyOk(req.headers.authorization)) return send(res, 401, { error: 'Clé MCP invalide' });
        const msg = await read(req);
        if (msg.id === undefined) return send(res, 202, '');
        return send(res, 200, await mcp(msg));
      }
    }
    send(res, 404, { error: 'Introuvable' });
  } catch (e) {
    console.error(e.message);
    send(res, 502, { ok: false, error: 'Erreur du serveur ou du service Google.' });
  }
}).listen(PORT, () => console.log('HB inventaire sur le port ' + PORT));
