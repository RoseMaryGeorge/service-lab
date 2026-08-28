'use strict';

// One codebase, five roles. ROLE env var picks behaviour. The roles map to the
// standard enterprise API layering (application/integration layers, not infra):
//
//   ogw     -> gateway: security, routing, JWT, rate-limit, request-id (edge)
//   facade  -> consumer-facing business API: validate + orchestrate + aggregate
//   irl     -> integration/mediation layer: transform (JSON<->XML), retry
//   okapi   -> enterprise integration adapter in front of the backend
//   backend -> mock ServiceNow (in-memory system of record)
//
// Channel -> OGW -> Facade -> IRL -> OKAPI -> ServiceNow
// Kept to a single small Docker image so the whole thing stays light.

const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const ROLE = process.env.ROLE || 'backend';
const PORT = Number(process.env.PORT || 8080);

// Shared demo secrets (fine for a local lab; never do this in real life).
const JWT_SECRET = process.env.JWT_SECRET || 'local-lab-secret';
const CLIENT_ID = process.env.CLIENT_ID || 'demo-client';
const CLIENT_SECRET = process.env.CLIENT_SECRET || 'demo-secret';

// Where each layer forwards to (k8s Service DNS names inside the cluster).
const FACADE_URL = process.env.FACADE_URL || 'http://facade:8080';
const IRL_URL = process.env.IRL_URL || 'http://irl:8080';
const OKAPI_URL = process.env.OKAPI_URL || 'http://okapi:8080';
const BACKEND_URL = process.env.BACKEND_URL || 'http://backend:8080';

const app = express();
app.use(express.json());
// OKAPI receives XML from IRL, so it also needs a text body parser.
if (ROLE === 'okapi') app.use(express.text({ type: ['application/xml', 'text/xml'] }));

const log = (...a) => console.log(`[${ROLE}]`, ...a);

// Every role answers /health so Kubernetes probes can check it.
app.get('/health', (_req, res) => res.json({ role: ROLE, status: 'up' }));

// --- small helpers -----------------------------------------------------------
async function postJson(url, body, headers = {}) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${url} -> ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
}
async function withRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) { last = e; await new Promise((r) => setTimeout(r, 100 * (i + 1))); }
  }
  throw last;
}
const xmlField = (xml, tag) => (xml.match(new RegExp(`<${tag}>(.*?)</${tag}>`)) || [])[1] || null;

// ============================================================ OGW (edge/security)
if (ROLE === 'ogw') {
  const LIMIT = Number(process.env.RATE_LIMIT || 100);
  const WINDOW_MS = 60_000;
  let windowStart = Date.now();
  let hits = 0;

  // OAuth-style token endpoint (no auth needed to get a token).
  app.post('/token', (req, res) => {
    const { client_id, client_secret } = req.body || {};
    if (client_id !== CLIENT_ID || client_secret !== CLIENT_SECRET) {
      return res.status(401).json({ error: 'invalid_client' });
    }
    const token = jwt.sign({ sub: client_id, scope: 'r2r.request' }, JWT_SECRET, { expiresIn: '5m' });
    res.json({ access_token: token, token_type: 'Bearer', expires_in: 300 });
  });

  // Edge concerns for every other request: rate-limit, then JWT, then route.
  app.use((req, res, next) => {
    const now = Date.now();
    if (now - windowStart > WINDOW_MS) { windowStart = now; hits = 0; }
    if (++hits > LIMIT) return res.status(429).json({ error: 'rate_limited', limit: LIMIT, window: '60s' });
    next();
  });

  app.all('*', async (req, res) => {
    const reqId = req.headers['x-request-id'] || crypto.randomUUID();
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'missing_token' });
    try { jwt.verify(token, JWT_SECRET); }
    catch { return res.status(401).json({ error: 'invalid_token' }); }

    const started = Date.now();
    try {
      const hasBody = !['GET', 'HEAD'].includes(req.method);
      const r = await fetch(`${FACADE_URL}${req.originalUrl}`, {
        method: req.method,
        headers: { 'content-type': 'application/json', 'x-request-id': reqId },
        body: hasBody ? JSON.stringify(req.body || {}) : undefined,
      });
      const text = await r.text();
      log(`${req.method} ${req.originalUrl} -> ${r.status} (${Date.now() - started}ms) rid=${reqId}`);
      res.status(r.status).set('content-type', r.headers.get('content-type') || 'application/json');
      res.set('x-request-id', reqId).send(text);
    } catch (e) {
      res.status(502).json({ error: 'facade_unreachable', detail: String(e) });
    }
  });
}

// ================================================ FACADE (business contract)
if (ROLE === 'facade') {
  // One clean call for the consumer. Internally it aggregates two operations
  // (entitlement check + ticket creation) via the IRL layer.
  app.post('/createAccessRequest', async (req, res) => {
    const { user, system } = req.body || {};
    if (!user || !system) return res.status(400).json({ error: 'user_and_system_required' });
    try {
      const ent = await postJson(`${IRL_URL}/entitlement`, { user, system });
      if (!ent.entitled) {
        log(`denied user=${user} system=${system}`);
        return res.status(403).json({ status: 'denied', user, system, reason: 'not_entitled' });
      }
      const ticket = await postJson(`${IRL_URL}/ticket`, { user, system });
      log(`createAccessRequest user=${user} system=${system} -> ${ticket.id}`);
      res.status(201).json({ status: 'created', user, system, entitled: true, ticket });
    } catch (e) {
      res.status(502).json({ error: 'orchestration_failed', detail: String(e) });
    }
  });
}

// =============================================== IRL (integration/mediation)
if (ROLE === 'irl') {
  // Entitlement: simple JSON mediation/passthrough to OKAPI.
  app.post('/entitlement', async (req, res) => {
    try {
      res.json(await postJson(`${OKAPI_URL}/entitlement`, req.body || {}));
    } catch (e) {
      res.status(502).json({ error: 'okapi_unreachable', detail: String(e) });
    }
  });

  // Ticket: transform the clean JSON into the backend's XML contract, with retry.
  app.post('/ticket', async (req, res) => {
    const { user, system } = req.body || {};
    const xml = `<AccessRequest><User>${user}</User><System>${system}</System></AccessRequest>`;
    log(`transform JSON -> XML: ${xml}`);
    try {
      const data = await withRetry(async () => {
        const r = await fetch(`${OKAPI_URL}/tickets`, {
          method: 'POST',
          headers: { 'content-type': 'application/xml' },
          body: xml,
        });
        if (!r.ok) throw new Error(`okapi -> ${r.status}`);
        return JSON.parse(await r.text());
      });
      res.status(201).json(data);
    } catch (e) {
      res.status(502).json({ error: 'okapi_failed', detail: String(e) });
    }
  });
}

// ============================================ OKAPI (integration adapter)
if (ROLE === 'okapi') {
  // Entitlement rule (stands in for an enterprise entitlement service).
  app.post('/entitlement', (req, res) => {
    const { user, system } = req.body || {};
    const entitled = system !== 'restricted';
    log(`entitlement user=${user} system=${system} -> ${entitled}`);
    res.json({ user, system, entitled });
  });

  // Receives XML from IRL, adapts it to the backend's JSON API.
  app.post('/tickets', async (req, res) => {
    const xml = typeof req.body === 'string' ? req.body : '';
    const user = xmlField(xml, 'User');
    const system = xmlField(xml, 'System');
    log(`parse XML -> user=${user} system=${system}`);
    if (!user || !system) return res.status(400).json({ error: 'bad_xml' });
    try {
      const ticket = `INC-${system}-${user}`.toUpperCase();
      res.status(201).json(await postJson(`${BACKEND_URL}/tickets`, { ticket }));
    } catch (e) {
      res.status(502).json({ error: 'backend_unreachable', detail: String(e) });
    }
  });
}

// ============================================ BACKEND (mock ServiceNow)
if (ROLE === 'backend') {
  const store = new Map();
  app.post('/tickets', (req, res) => {
    const { ticket } = req.body || {};
    if (!ticket) return res.status(400).json({ error: 'ticket_required' });
    const record = { id: ticket, state: 'new', created_at: new Date().toISOString() };
    store.set(ticket, record);
    log('stored', ticket);
    res.status(201).json(record);
  });
  app.get('/tickets/:id', (req, res) => {
    const rec = store.get(req.params.id);
    if (!rec) return res.status(404).json({ error: 'not_found' });
    res.json(rec);
  });
}

app.listen(PORT, () => log(`listening on :${PORT}`));
