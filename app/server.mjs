#!/usr/bin/env node
// Game Canvas server. Zero dependencies.
//   node server.mjs [--dir <project>] [--port 4777] [--open]
// Serves the canvas UI, a JSON op API, live updates (SSE), assets and the project folder.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { Store, DATA_DIRNAME, mimeOf } from './store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const projectDir = path.resolve(args.dir || process.cwd());
const store = new Store(path.join(projectDir, DATA_DIRNAME));
const publicDir = path.join(here, 'public');
const clients = new Set();

function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith('--')) {
      const k = a[i].slice(2);
      o[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
    }
  }
  return o;
}

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req, limit = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function broadcast(msg) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of clients) res.write(data);
}
const pushState = (author, events) => {
  broadcast({ type: 'state', state: store.state, author, events });
  if (author === 'user') broadcast({ type: 'agent', ...agentStatus() });
};

// What the agent has seen: written by the CLI to gamecanvas/agent.json.
const agentFile = path.join(store.dir, 'agent.json');
function agentStatus() {
  let a = {};
  try { a = JSON.parse(fs.readFileSync(agentFile, 'utf8')); } catch {}
  const seen = a.seen || 0;
  const unseen = store.readEvents(seen).filter((e) => e.author === 'user' && e.op !== 'move').length;
  let alive = true;
  if (a.pid) { try { process.kill(a.pid, 0); } catch { alive = false; } }
  const listening = !!a.waiting && alive && Date.now() < (a.waitingUntil || 0);
  return { seen, unseen, listening, at: a.at || 0 };
}
fs.watchFile(agentFile, { interval: 700 }, () => broadcast({ type: 'agent', ...agentStatus() }));
setInterval(() => { if (clients.size) broadcast({ type: 'agent', ...agentStatus() }); }, 5000);   // notice a listener that died

// Serve a file from root, refusing anything outside it. Supports Range (video/audio seeking).
function serveFile(req, res, root, rel) {
  let p;
  try { p = path.resolve(root, '.' + path.sep + decodeURIComponent(rel)); } catch { return send(res, 400, 'bad path', 'text/plain'); }
  const base = path.resolve(root);
  if (p !== base && !p.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) return send(res, 403, 'forbidden', 'text/plain');
  fs.stat(p, (err, st) => {
    if (err) return send(res, 404, 'not found', 'text/plain');
    if (st.isDirectory()) return serveFile(req, res, root, path.relative(root, path.join(p, 'index.html')));
    const type = mimeOf(p);
    const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
    if (range) {
      const start = range[1] ? +range[1] : 0;
      const end = range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
      res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
      fs.createReadStream(p, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' });
      fs.createReadStream(p).pipe(res);
    }
  });
}

// Only this computer's own canvas page (or a local tool such as the CLI) may talk to the server.
// Without this, any website open in the browser could write to the canvas, and so to the agent.
const LOCAL = /^(localhost|127\.0\.0\.1)(:\d+)?$/i;
function allowed(req) {
  const host = req.headers.host || '';
  if (!LOCAL.test(host)) return false;                       // DNS rebinding
  const origin = req.headers.origin;
  if (origin && origin !== 'http://' + host) return false;   // another site or another local app
  const site = req.headers['sec-fetch-site'];
  return !(site === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate');
}

const server = http.createServer(async (req, res) => {
  if (!allowed(req)) return send(res, 403, { error: 'forbidden' });
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveFile(req, res, publicDir, 'index.html');
    if (req.method === 'GET' && p.startsWith('/static/')) return serveFile(req, res, publicDir, p.slice(8));
    if (req.method === 'GET' && p.startsWith('/assets/')) return serveFile(req, res, store.assetsDir, p.slice(8));
    if (req.method === 'GET' && p.startsWith('/project/')) return serveFile(req, res, projectDir, p.slice(9));

    if (p === '/api/state' && req.method === 'GET') return send(res, 200, { state: store.state, projectDir, dataDir: store.dir });

    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify({ type: 'state', state: store.state, author: null, events: [] })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'agent', ...agentStatus() })}\n\n`);
      clients.add(res);
      const ka = setInterval(() => res.write(': ka\n\n'), 20000);
      req.on('close', () => { clearInterval(ka); clients.delete(res); });
      return;
    }

    if (p === '/api/ops' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const out = store.apply(body.ops || [], body.author);
      pushState(body.author === 'agent' ? 'agent' : 'user', out.events);
      return send(res, 200, { seq: out.seq, results: out.results });
    }

    // Raw upload: POST /api/upload?name=file.png  (body = bytes)
    if (p === '/api/upload' && req.method === 'POST') {
      const buf = await readBody(req);
      const rel = store.saveAsset(buf, url.searchParams.get('name') || 'file');
      return send(res, 200, { path: rel });
    }

    // Tell open browsers to pan to a node.
    if (p === '/api/focus' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      broadcast({ type: 'focus', id: body.id });
      return send(res, 200, { ok: true });
    }

    // Browser reports rendered node heights so the agent can place nodes without overlaps. Not logged as a change.
    if (p === '/api/measure' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      let changed = false;
      for (const [id, mh] of Object.entries(body.sizes || {})) { const n = store.node(id); if (n && n.mh !== mh) { n.mh = mh; changed = true; } }
      if (changed) store.save();
      return send(res, 200, { ok: true });
    }

    if (p === '/api/saves' && req.method === 'GET') return send(res, 200, { saves: store.listSaves() });
    if (p === '/api/save' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      return send(res, 200, { name: store.saveSnapshot(body.name) });
    }
    if (p === '/api/load' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const out = store.loadSnapshot(body.name || body.state, body.author);
      pushState(body.author === 'agent' ? 'agent' : 'user', out.events);
      return send(res, 200, { ok: true, seq: out.seq });
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

// Pick up hand edits to canvas.json made while the server runs.
fs.watchFile(store.file, { interval: 1000 }, (cur) => {
  if (!store.lastWrite || Math.abs(cur.mtimeMs - store.lastWrite) < 1) return;
  try { store.load(); store.lastWrite = cur.mtimeMs; pushState('agent', [{ op: 'reload' }]); } catch (e) { console.error(e.message); }
});

let port = Number(args.port) || 4777;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && port < 4800) { port++; server.listen(port, '127.0.0.1'); }
  else { console.error(e.message); process.exit(1); }
});
server.on('listening', () => {
  const url = `http://localhost:${port}`;
  fs.writeFileSync(path.join(store.dir, 'server.json'), JSON.stringify({ url, port, pid: process.pid, projectDir, startedAt: Date.now() }, null, 2));
  console.log(`Game Canvas running at ${url}`);
  console.log(`Project: ${projectDir}`);
  console.log(`Data:    ${store.dir}`);
  if (args.open) {
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd);
  }
});
server.listen(port, '127.0.0.1');

const cleanup = () => { try { fs.unlinkSync(path.join(store.dir, 'server.json')); } catch {} process.exit(0); };
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
