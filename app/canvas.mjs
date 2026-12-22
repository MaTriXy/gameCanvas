#!/usr/bin/env node
// Game Canvas CLI: how the agent reads and writes the shared canvas.
// Run from the game project folder (or pass --dir <project>). Every write is
// authored as "agent". Writes go through the server when it runs (so the
// browser updates live) and straight to gamecanvas/canvas.json when it does not.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const GCLayout = createRequire(import.meta.url)('./public/layout.js');
import { Store, findDataDir, DATA_DIRNAME, fileKind, NODE_TYPES } from './store.mjs';

const HELP = `Game Canvas CLI   (node canvas.mjs <command> ... [--dir <project>])

SERVER
  start [--open] [--port N]   start the canvas server for this project in the background, print its URL
  stop                        stop it
  hook                        one-line summary of unread user changes (for a UserPromptSubmit hook; silent if none)

READ
  status                      server URL, counts, unread user activity
  news [--peek] [--all]       what the USER did since you last looked (marks it seen)
  wait [--timeout S]          block until the user changes anything, then print news. Returns at once on
                              "Send to agent", 4s after a comment, 10s after other changes (nodes,
                              files, edits, links, deletions). --timeout 0 = no limit (default 900s)
  read [--json]               the whole canvas as an outline (paths of every image/file to open)
  node <id>                   one node in full, with comments and links

WRITE (author = agent)
  add <type> [--title T] [--text X] [--after <id>] [--label L] [--x N --y N] [--w N --h N]
             [--color C] [--status S] [--src path-or-url] [--image path] [--branch NAME --purpose WHY]
             types: ${NODE_TYPES.join(', ')}
  attach <file> [--title T] [--text X] [--after <id>] [--x N --y N]
                              copy any file (image, video, audio, pdf, doc, code) into the canvas
  update <id> [--title] [--text] [--append X] [--status] [--color] [--src] [--image] [--x --y --w --h]
              [--branch NAME] [--purpose WHY]
  branch <id> <name> [--purpose WHY]   make this node the start of a named branch (everything after it inherits it)
  comment <id> <text>         reply on a node
  resolve <id> <commentId>    mark a user comment handled   (reopen <id> <commentId> to undo)
  link <fromId> <toId> [--label L]      unlink <edgeId>
  delete <id>
  focus <id>                  pan the user's browser to a node
  arrange [--only id,id,...]  tidy the layout: reads left to right, branches below (only when the user asks)
  ops '<json array>' | ops @file.json   batch raw ops

SAVE / LOAD (snapshots in gamecanvas/saves/, assets stay in gamecanvas/assets/)
  saves                       list snapshots
  save [name]                 snapshot the canvas
  load <name>                 replace the canvas with a snapshot (current one autosaved first)
  import <file.json>          load a canvas JSON file from anywhere
  export <file.json>          write the canvas JSON somewhere
`;

// ---------- args ----------
const argv = process.argv.slice(2);
const flags = {}; const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    flags[k] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  } else pos.push(a);
}
const cmd = pos.shift();
if (!cmd || cmd === 'help' || flags.help) { console.log(HELP); process.exit(0); }

const dataDir = flags.dir ? path.join(path.resolve(flags.dir), DATA_DIRNAME) : findDataDir();
if (cmd === 'hook' && !fs.existsSync(path.join(dataDir, 'canvas.json'))) process.exit(0);
const store = new Store(dataDir);
const appDir = path.dirname(fileURLToPath(import.meta.url));
const cursorFile = path.join(store.dir, 'agent.json');

// ---------- server ----------
async function serverUrl() {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(store.dir, 'server.json'), 'utf8'));
    const r = await fetch(info.url + '/api/state', { signal: AbortSignal.timeout(1500) });
    if (r.ok) return info.url;
  } catch {}
  return null;
}
async function post(route, body) {
  const url = await serverUrl();
  if (!url) return null;
  const r = await fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${route} failed: ${r.status} ${await r.text()}`);
  return r.json();
}
async function applyOps(ops) {
  const viaServer = await post('/api/ops', { author: 'agent', ops });
  if (viaServer) { store.load(); return viaServer.results; }
  return store.apply(ops, 'agent').results;
}

// ---------- helpers ----------
const S = () => store.state;
const byId = (id) => S().nodes.find((n) => n.id === id);
const need = (id) => { const n = byId(id); if (!n) die(`No node ${id}. Run "read" to list ids.`); return n; };
function die(msg) { console.error(msg); process.exit(1); }
const q = (s) => `"${String(s || '').replace(/\s+/g, ' ').slice(0, 80)}"`;
const label = (n) => (n ? `${n.id} ${n.type}${n.title ? ' ' + q(n.title) : ''}` : '(deleted)');
const EST_H = { note: 150, task: 100, question: 140, image: 300, file: 400, build: 300, frame: 420 };
function estH(n) {
  if (n.mh) return n.mh;   // measured by the browser
  if (n.h) return n.h;
  const lines = String(n.text || '').split('\n').reduce((a, l) => a + Math.max(1, Math.ceil(l.length / 34)), 0);
  return (EST_H[n.type] || 150) + Math.min(lines, 20) * 18;
}
const overlaps = (a, b) => a.x < b.x + b.w + 30 && a.x + a.w + 30 > b.x && a.y < b.y + b.h + 30 && a.y + a.h + 30 > b.y;
function freeSpot(x, y, w, h) {
  const rects = S().nodes.filter((n) => n.type !== 'frame').map((n) => ({ x: n.x, y: n.y, w: n.w || 260, h: estH(n) }));
  for (let i = 0; i < 60; i++) {
    const r = { x, y: y + i * 60, w, h };
    if (!rects.some((o) => overlaps(r, o))) return r;
  }
  return { x, y, w, h };
}
function place(after, w, h) {
  if (flags.x !== undefined || flags.y !== undefined) return { x: +flags.x || 0, y: +flags.y || 0 };
  const nodes = S().nodes.filter((n) => n.type !== 'frame');
  const anchor = after ? need(after) : nodes.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  if (!anchor) return { x: 0, y: 0 };
  return freeSpot(anchor.x + (anchor.w || 260) + 90, anchor.y, w, h);
}
const abs = (rel) => (rel ? (/^(https?:|data:)/.test(rel) ? rel : store.absAsset(rel)) : '');
function srcInfo(src, url) {
  if (!src) return '';
  if (/^https?:/.test(src)) return src;
  return `${path.join(store.projectDir, src)}${url ? `  (live: ${url}/project/${src.replace(/\\/g, '/')})` : ''}`;
}
function cursor() { try { return JSON.parse(fs.readFileSync(cursorFile, 'utf8')).seen || 0; } catch { return 0; } }
// Merges, so running "news" while a listener runs does not hide the listener from the canvas.
function setCursor(seq, extra = {}) {
  let old = {}; try { old = JSON.parse(fs.readFileSync(cursorFile, 'utf8')); } catch {}
  fs.writeFileSync(cursorFile, JSON.stringify({ ...old, seen: seq, at: Date.now(), ...extra }, null, 2));
}
const fmtTime = (t) => new Date(t).toLocaleString();

function nodeBlock(n, url, indent = '') {
  const L = [];
  const st = n.status ? ` · ${n.status}` : '';
  const bh = branches().get(n.id); const head = bh && byId(bh);
  L.push(`${indent}### ${n.id} · ${n.type}${st} · by ${n.author || 'user'}${n.title ? ' · ' + q(n.title) : ''}   @(${n.x},${n.y}) w${n.w || ''}${n.color ? ' color:' + n.color : ''}`);
  if (n.branch) L.push(`${indent}  ⑂ STARTS BRANCH ${q(n.branch)}${n.purpose ? ' — purpose: ' + n.purpose.replace(/\n/g, ' ') : ' — (no purpose written yet)'}`);
  else if (head) L.push(`${indent}  ⑂ in branch ${q(head.branch)} (started at ${head.id})`);
  if (n.text) L.push(n.text.split('\n').map((l) => indent + '  ' + l).join('\n'));
  if (n.image) L.push(`${indent}  image: ${abs(n.image)}`);
  if (n.file) L.push(`${indent}  file (${n.kind || fileKind(n.file)}): ${abs(n.file)}${n.fileName ? '  [' + n.fileName + ']' : ''}`);
  if (n.src) L.push(`${indent}  playable: ${srcInfo(n.src, url)}`);
  const out = S().edges.filter((e) => e.from === n.id).map((e) => `→ ${label(byId(e.to))}${e.label ? ` [${e.label}]` : ''}`);
  const inn = S().edges.filter((e) => e.to === n.id).map((e) => `← ${label(byId(e.from))}${e.label ? ` [${e.label}]` : ''}`);
  if (inn.length || out.length) L.push(`${indent}  links: ${[...inn, ...out].join(' ; ')}`);
  for (const c of n.comments || []) L.push(`${indent}  💬 ${c.id} [${c.author}${c.resolved ? ', resolved' : ''}] ${c.text.replace(/\n/g, ' / ')}`);
  return L.join('\n');
}

// Branch = a node with a "branch" label plus everything reachable after it (until another branch starts).
function branches() {
  const of = new Map(); const out = new Map();
  for (const e of S().edges) { if (!out.has(e.from)) out.set(e.from, []); out.get(e.from).push(e.to); }
  const queue = [];
  for (const n of S().nodes) if (n.branch) { of.set(n.id, n.id); queue.push(n.id); }
  while (queue.length) { const id = queue.shift(); for (const to of out.get(id) || []) if (!of.has(to)) { of.set(to, of.get(id)); queue.push(to); } }
  return of;
}
const inside = (n, f) => {
  const cx = n.x + (n.w || 260) / 2, cy = n.y + 60;
  return cx > f.x && cx < f.x + f.w && cy > f.y && cy < f.y + (f.h || 400);
};
const order = (a, b) => (Math.abs(a.y - b.y) > 120 ? a.y - b.y : a.x - b.x);

function openItems() {
  const items = [];
  for (const n of S().nodes) {
    for (const c of n.comments || []) if (c.author === 'user' && !c.resolved) items.push(`- comment ${c.id} on ${label(n)}: ${q(c.text)}`);
    if (n.type === 'task' && n.status !== 'done' && n.author === 'user') items.push(`- task ${label(n)} (${n.status})`);
    if (n.type === 'question' && n.status === 'open' && n.author === 'agent' && !(n.comments || []).some((c) => c.author === 'user')) items.push(`- your question ${label(n)} is still unanswered`);
  }
  return items;
}

function describeEvent(e, url) {
  const n = byId(e.id);
  const who = e.author === 'agent' ? 'Agent' : 'User';
  switch (e.op) {
    case 'add': {
      if (!n) return `${who} added ${e.type} ${q(e.title)} (since deleted)`;
      let s = `${who} ADDED ${label(n)}`;
      if (n.text) s += `\n    text: ${n.text.replace(/\n/g, '\n          ')}`;
      if (n.branch) s += `\n    starts branch ${q(n.branch)}: ${n.purpose || ''}`;
      { const bh = branches().get(n.id); if (bh && bh !== n.id) s += `\n    in branch ${q(byId(bh)?.branch)}`; }
      if (n.image) s += `\n    image → open it: ${abs(n.image)}`;
      if (n.file) s += `\n    ${n.kind || 'file'} → open it: ${abs(n.file)}`;
      if (n.src) s += `\n    playable: ${srcInfo(n.src, url)}`;
      const ins = S().edges.filter((x) => x.to === n.id).map((x) => label(byId(x.from)));
      if (ins.length) s += `\n    connected from: ${ins.join(', ')}`;
      return s;
    }
    case 'update': {
      if (!n) return `${who} edited ${q(e.title)} (since deleted)`;
      let s = `${who} EDITED ${e.keys.join(', ')} of ${label(n)}`;
      if (e.keys.includes('text')) s += `\n    text now: ${String(n.text || '').replace(/\n/g, '\n              ')}`;
      if (e.keys.includes('status')) s += `\n    status now: ${n.status}`;
      if (e.keys.includes('branch') || e.keys.includes('purpose')) s += n.branch ? `\n    branch: ${q(n.branch)} — purpose: ${n.purpose || '(none)'}` : `\n    branch label removed`;
      if (e.keys.includes('image')) s += `\n    image → ${abs(n.image)}`;
      if (e.keys.includes('file')) s += `\n    file → ${abs(n.file)}`;
      return s;
    }
    case 'move': return `${who} moved/resized ${label(n)}`;
    case 'delete': return `${who} DELETED ${e.type} ${q(e.title)} (${e.id})`;
    case 'link': return `${who} LINKED ${label(byId(e.from))} → ${label(byId(e.to))}${e.label ? ` [${e.label}]` : ''}`;
    case 'unlink': return `${who} removed link ${e.from} → ${e.to}`;
    case 'label': return `${who} labeled link ${e.from} → ${e.to}: ${q(e.label)}`;
    case 'comment': return `${who} COMMENTED on ${n ? label(n) : e.id}: ${q(e.text).length > 82 ? JSON.stringify(e.text) : q(e.text)}   (comment ${e.comment})`;
    case 'resolve': return `${who} resolved comment ${e.comment} on ${label(n)}`;
    case 'reopen': return `${who} reopened comment ${e.comment} on ${label(n)}`;
    case 'uncomment': return `${who} deleted comment ${e.comment} on ${label(n)}`;
    case 'meta': return `${who} changed canvas ${e.keys.join(', ')}`;
    case 'ping': return `>>> ${who} pressed "Send to agent"${e.text ? ': ' + JSON.stringify(e.text) : ''}`;
    case 'load': return `${who} LOADED ${q(e.title)} (${e.nodes} nodes) — the canvas was replaced, run "read"`;
    case 'reload': return `canvas.json was edited by hand`;
    default: return `${who} ${e.op} ${e.id || ''}`;
  }
}

function userEvents(since, all) {
  return store.readEvents(since).filter((e) => e.author === 'user' && (all || e.op !== 'move'));
}

// Is this change worth waking the agent for? Not while a new node is still empty (the user is
// typing in it), and not for cosmetics. Those are still reported with the next real change.
function isBlank(n) {
  const title = (n.type === 'frame' && n.title === 'New frame') || (n.type === 'build' && n.title === 'Build') ? '' : n.title;
  return !(title || n.text || n.image || n.file || n.src || n.branch || (n.comments || []).length);
}
function wakes(e) {
  if (['meta', 'resolve', 'uncomment'].includes(e.op)) return false;
  if (e.op === 'add') { const n = byId(e.id); return !!n && !isBlank(n); }
  if (e.op === 'update') { const n = byId(e.id); return !!n && !isBlank(n) && e.keys.some((k) => !['color', 'x', 'y', 'w', 'h'].includes(k)); }
  if (e.op === 'link' || e.op === 'label') { const a = byId(e.from), b = byId(e.to); return !!a && !!b && !isBlank(a) && !isBlank(b); }
  if (e.op === 'delete') return !store.readEvents(cursor()).some((x) => x.op === 'add' && x.id === e.id);   // added and removed again: nothing happened
  return true;
}

function printNews(since, url, all, upTo = Infinity) {
  let evs = userEvents(since, all).filter((e) => e.seq <= upTo);
  const added = new Set(evs.filter((e) => e.op === 'add').map((e) => e.id));
  const gone = new Set(evs.filter((e) => e.op === 'delete' && added.has(e.id)).map((e) => e.id));
  evs = evs.filter((e) => !gone.has(e.id));   // created and removed again: nothing to report
  // collapse repeated edits of the same node/fields (typing produces many)
  const seen = new Set(); const out = [];
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i];
    const key = e.op === 'update' ? `u:${e.id}:${e.keys.join(',')}` : e.op === 'move' ? `m:${e.id}` : null;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    // an add followed by edits: the add line already shows the final content
    if (e.op === 'update' && evs.some((x) => x.op === 'add' && x.id === e.id)) continue;
    out.unshift(e);
  }
  if (!out.length) { console.log('Nothing new from the user since you last looked.'); return 0; }
  console.log(`USER ACTIVITY since your last look (${out.length} change${out.length > 1 ? 's' : ''}):\n`);
  for (const e of out) console.log(`[${fmtTime(e.ts)}] ${describeEvent(e, url)}`);
  const open = openItems();
  if (open.length) console.log(`\nOPEN FOR YOU:\n${open.join('\n')}`);
  console.log(`\nOpen any image/file path above with your Read tool to actually see it.`);
  return out.length;
}

// ---------- commands ----------
const url = ['hook', 'start', 'stop', 'add', 'attach', 'update', 'branch', 'comment', 'resolve', 'reopen', 'link', 'unlink', 'delete', 'ops'].includes(cmd) ? null : await serverUrl();
const maxSeq = () => store.readEvents(0).reduce((m, e) => Math.max(m, e.seq), S().seq);

switch (cmd) {
  case 'start': {
    const running = await serverUrl();
    if (running) {
      console.log(running + '   (already running)');
      if (flags.open) spawn(process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open', process.platform === 'win32' ? ['/c', 'start', '', running] : [running], { detached: true, stdio: 'ignore' }).unref();
      break;
    }
    try { fs.unlinkSync(path.join(store.dir, 'server.json')); } catch {}
    const args = [path.join(appDir, 'server.mjs'), '--dir', store.projectDir];
    if (flags.port) args.push('--port', String(flags.port));
    if (flags.open) args.push('--open');
    const logFile = fs.openSync(path.join(store.dir, 'server.log'), 'a');
    const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', logFile, logFile], windowsHide: true });
    child.unref();
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const u = await serverUrl();
      if (u) { console.log(u); console.log(`project: ${store.projectDir}\ndata:    ${store.dir}`); process.exit(0); }
    }
    die('Server did not start. See ' + path.join(store.dir, 'server.log'));
    break;
  }
  case 'stop': {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(store.dir, 'server.json'), 'utf8'));
      process.kill(info.pid);
      try { fs.unlinkSync(path.join(store.dir, 'server.json')); } catch {}
      console.log('stopped ' + info.url);
    } catch { console.log('not running'); }
    break;
  }
  case 'hook': {
    const evs = userEvents(cursor(), false);
    if (!evs.length) break;
    const kinds = {};
    for (const e of evs) kinds[e.op] = (kinds[e.op] || 0) + 1;
    const parts = Object.entries(kinds).map(([k, v]) => `${v} ${k}`).join(', ');
    const ping = evs.filter((e) => e.op === 'ping').pop();
    console.log(`[Game Canvas] The user changed the shared canvas since you last looked (${parts})${ping ? ` and pressed "Send to agent"${ping.text ? ': ' + JSON.stringify(ping.text) : ''}` : ''}. Before answering, run: node "${path.join(appDir, 'canvas.mjs')}" news   — then open any image/file paths it lists.`);
    break;
  }
  case 'status': {
    const unread = userEvents(cursor(), false).length;
    console.log(`Canvas:  ${S().meta.title}`);
    console.log(`Data:    ${store.dir}`);
    console.log(`Server:  ${url ? url + '  (running)' : 'NOT running — start it with: node "' + path.join(appDir, 'canvas.mjs') + '" start'}`);
    console.log(`Nodes:   ${S().nodes.length}   Links: ${S().edges.length}`);
    console.log(`Unread:  ${unread} user change${unread === 1 ? '' : 's'} since your last look${unread ? ' → run "news"' : ''}`);
    const open = openItems();
    if (open.length) console.log(`Open:\n${open.join('\n')}`);
    break;
  }
  case 'read': {
    if (flags.json) { console.log(JSON.stringify(S(), null, 2)); break; }
    const nodes = S().nodes;
    console.log(`# ${S().meta.title}  —  ${nodes.length} nodes, ${S().edges.length} links`);
    console.log(`data: ${store.dir}${url ? '   live: ' + url : ''}`);
    if (S().meta.brief) console.log(`\nBRIEF: ${S().meta.brief}`);
    const open = openItems();
    if (open.length) console.log(`\n## OPEN FOR YOU\n${open.join('\n')}`);
    const heads = nodes.filter((n) => n.branch);
    if (heads.length) {
      const of = branches();
      console.log('\n## BRANCHES (lines of work — keep new nodes in the right one)');
      for (const b of heads.sort(order)) {
        const members = nodes.filter((n) => of.get(n.id) === b.id);
        console.log(`- ${q(b.branch)} starts at ${b.id} · ${members.length} node${members.length > 1 ? 's' : ''}${b.purpose ? '\n    purpose: ' + b.purpose.replace(/\n/g, ' ') : '\n    purpose: (missing — ask or fill it in)'}`);
      }
      const work = (k) => k && ['note', 'build', 'task'].includes(k.type);
      const forks = nodes.filter((n) => { const kids = S().edges.filter((e) => e.from === n.id).map((e) => byId(e.to)).filter(work); return n.type !== 'frame' && kids.filter((k) => !k.branch).length > 1; });
      for (const f of forks) console.log(`- fork at ${label(f)}: two or more lines of work continue from it without branch names — name them`);
    }
    const frames = nodes.filter((n) => n.type === 'frame').sort(order);
    const placed = new Set();
    for (const f of frames) {
      console.log(`\n## FRAME ${f.id} ${q(f.title)}${f.text ? ' — ' + f.text.replace(/\n/g, ' ') : ''}`);
      for (const c of f.comments || []) console.log(`  💬 ${c.id} [${c.author}${c.resolved ? ', resolved' : ''}] ${c.text}`);
      const kids = nodes.filter((n) => n.type !== 'frame' && !placed.has(n.id) && inside(n, f)).sort(order);
      for (const n of kids) { placed.add(n.id); console.log('\n' + nodeBlock(n, url, '  ')); }
    }
    const rest = nodes.filter((n) => n.type !== 'frame' && !placed.has(n.id)).sort(order);
    if (rest.length) console.log(frames.length ? '\n## NOT IN A FRAME' : '\n## NODES');
    for (const n of rest) console.log('\n' + nodeBlock(n, url));
    break;
  }
  case 'node': {
    const n = need(pos[0]);
    console.log(nodeBlock(n, url));
    console.log('\nraw: ' + JSON.stringify(n));
    break;
  }
  case 'news': {
    const since = cursor(), upTo = maxSeq();
    store.load();
    printNews(since, url, !!flags.all, upTo);
    if (!flags.peek) setCursor(upTo);
    break;
  }
  case 'wait': {
    const timeout = flags.timeout === undefined ? 900000 : +flags.timeout ? +flags.timeout * 1000 : Infinity;
    let since = cursor();
    const t0 = Date.now();
    setCursor(since, { waiting: true, waitingUntil: t0 + Math.min(timeout, 1e12), pid: process.pid });
    const stopWaiting = () => { try { setCursor(cursor(), { waiting: false }); } catch {} };
    process.on('SIGINT', () => { stopWaiting(); process.exit(0); });
    process.on('SIGTERM', () => { stopWaiting(); process.exit(0); });
    let upTo = since;
    for (;;) {
      since = Math.max(since, cursor());   // "news" may have been read meanwhile: don't report it twice
      const evs = userEvents(since, false);
      const now = Date.now();
      upTo = evs.reduce((m, e) => Math.max(m, e.seq), since);
      // "Send to agent" returns right away
      if (evs.some((e) => e.op === 'ping')) break;
      // comments send themselves, 4s after the last one (so a burst arrives together)
      const removed = new Set(evs.filter((e) => e.op === 'uncomment').map((e) => e.comment));
      const comments = evs.filter((e) => (e.op === 'comment' || e.op === 'reopen') && !removed.has(e.comment));
      if (comments.length && now - comments[comments.length - 1].ts > 4000) break;
      // everything else sends itself once the user pauses for 10s
      if (evs.length) {
        try { store.load(); } catch { /* being written, next tick */ }
        const work = evs.filter(wakes);
        if (work.length && now - evs[evs.length - 1].ts > 10000) break;
      }
      if (now - t0 > timeout) { stopWaiting(); console.log(`No user activity in ${timeout / 1000}s.`); process.exit(0); }
      await new Promise((r) => setTimeout(r, 1000));
    }
    store.load();
    printNews(since, url, false, upTo);
    setCursor(upTo, { waiting: false });   // only what was printed: anything newer wakes the next listener
    break;
  }
  case 'add': {
    const type = pos[0];
    if (!NODE_TYPES.includes(type)) die(`Type must be one of: ${NODE_TYPES.join(', ')}`);
    const w = +flags.w || (type === 'build' ? 420 : type === 'frame' ? 640 : 260);
    const h = +flags.h || (type === 'frame' ? 420 : 0);
    const at = place(flags.after, w, h || EST_H[type]);
    const node = { type, title: str(flags.title), text: str(flags.text), x: at.x, y: at.y, w };
    if (h) node.h = h;
    for (const k of ['color', 'status', 'src']) if (flags[k]) node[k] = flags[k];
    if (flags.branch) { node.branch = str(flags.branch); node.purpose = str(flags.purpose); }
    if (flags.image) node.image = await importFile(flags.image);
    const ops = [{ op: 'add', node }];
    const [id] = await applyOps(ops);
    if (flags.after) await applyOps([{ op: 'link', from: flags.after, to: id, label: str(flags.label) }]);
    console.log(id);
    break;
  }
  case 'attach': {
    const file = pos[0];
    if (!file || !fs.existsSync(file)) die('attach needs an existing file path');
    const rel = await importFile(file);
    const kind = fileKind(file);
    const type = kind === 'image' ? 'image' : 'file';
    const w = kind === 'video' ? 420 : 300;
    const at = place(flags.after, w, 240);
    const node = { type, title: str(flags.title) || path.basename(file), text: str(flags.text), x: at.x, y: at.y, w };
    if (type === 'image') node.image = rel; else { node.file = rel; node.kind = kind; node.fileName = path.basename(file); }
    const [id] = await applyOps([{ op: 'add', node }]);
    if (flags.after) await applyOps([{ op: 'link', from: flags.after, to: id, label: str(flags.label) }]);
    console.log(id);
    break;
  }
  case 'update': {
    const n = need(pos[0]);
    const set = {};
    for (const k of ['title', 'text', 'status', 'color', 'src', 'branch', 'purpose']) if (flags[k] !== undefined) set[k] = str(flags[k]);
    for (const k of ['x', 'y', 'w', 'h']) if (flags[k] !== undefined) set[k] = +flags[k];
    if (flags.image) set.image = await importFile(flags.image);
    if (flags.file) { set.file = await importFile(flags.file); set.fileName = path.basename(flags.file); }
    const op = { op: 'update', id: n.id, set };
    if (flags.append) op.append = str(flags.append);
    await applyOps([op]);
    console.log('updated ' + n.id);
    break;
  }
  case 'branch': {
    const n = need(pos[0]);
    const name = pos.slice(1).join(' ') || str(flags.name);
    if (!name) die('branch needs a name: branch <id> "Combat — melee" --purpose "why this line exists"');
    await applyOps([{ op: 'update', id: n.id, set: { branch: name, purpose: str(flags.purpose) || n.purpose || '' } }]);
    console.log(`branch ${q(name)} starts at ${n.id}`);
    break;
  }
  case 'comment': {
    const n = need(pos[0]);
    const text = pos.slice(1).join(' ') || str(flags.text);
    if (!text) die('comment needs text');
    const [cid] = await applyOps([{ op: 'comment', id: n.id, text }]);
    console.log(cid);
    break;
  }
  case 'resolve': case 'reopen': {
    need(pos[0]);
    const r = await applyOps([{ op: 'resolve', id: pos[0], comment: pos[1], resolved: cmd === 'resolve' }]);
    console.log(r[0] ? `${cmd}d ${pos[1]}` : 'no such comment');
    break;
  }
  case 'link': {
    need(pos[0]); need(pos[1]);
    const [eid] = await applyOps([{ op: 'link', from: pos[0], to: pos[1], label: str(flags.label) }]);
    console.log(eid);
    break;
  }
  case 'unlink': { await applyOps([{ op: 'unlink', id: pos[0] }]); console.log('ok'); break; }
  case 'delete': { need(pos[0]); await applyOps([{ op: 'delete', id: pos[0] }]); console.log('deleted ' + pos[0]); break; }
  case 'arrange': {
    const sizeOf = (n) => ({ w: n.w || 260, h: estH(n) });
    const { frames, free } = GCLayout.arrangeable(S().nodes, sizeOf);
    const only = flags.only ? new Set(String(flags.only).split(',')) : null;
    const picked = only ? free.filter((n) => only.has(n.id)) : free;
    if (picked.length < 2) die('Nothing to arrange.');
    const items = picked.map((n) => ({ id: n.id, x: n.x, y: n.y, ...sizeOf(n), branch: n.branch || '', type: n.type,
      top: n.branch ? 64 + Math.ceil(String(n.purpose || '').length / 48) * 17 : 0 }));
    const pos = GCLayout.arrange(items, S().edges);
    if (frames.length) {
      const fy = Math.max(...frames.map((f) => f.y + (f.h || 420))), fx0 = Math.min(...frames.map((f) => f.x)), fx1 = Math.max(...frames.map((f) => f.x + (f.w || 640)));
      const ay = Math.min(...items.map((i) => pos.get(i.id).y - i.top)), ax0 = Math.min(...items.map((i) => pos.get(i.id).x)), ax1 = Math.max(...items.map((i) => pos.get(i.id).x + i.w));
      const fy0 = Math.min(...frames.map((f) => f.y));
      if (ax0 < fx1 && ax1 > fx0 && ay < fy) for (const p of pos.values()) if (p.y >= fy0 - 400) p.y += fy + 150 - ay;
    }
    const ops = [...pos].filter(([id, p]) => { const n = byId(id); return n.x !== p.x || n.y !== p.y; }).map(([id, p]) => ({ op: 'update', id, set: p }));
    if (ops.length) await applyOps(ops);
    console.log(`arranged ${ops.length} node${ops.length === 1 ? '' : 's'}`);
    break;
  }
  case 'focus': {
    need(pos[0]);
    const r = await post('/api/focus', { id: pos[0] });
    console.log(r ? 'focused' : 'server not running');
    break;
  }
  case 'ops': {
    const raw = pos[0]?.startsWith('@') ? fs.readFileSync(pos[0].slice(1), 'utf8') : pos[0];
    const ops = JSON.parse(raw);
    console.log(JSON.stringify(await applyOps(ops)));
    break;
  }
  case 'saves': {
    const list = store.listSaves();
    if (!list.length) console.log('No saves yet.');
    for (const s of list) console.log(`${s.name}   ${s.nodes} nodes   ${fmtTime(s.savedAt)}`);
    break;
  }
  case 'save': {
    const r = await post('/api/save', { name: pos[0] });
    console.log('saved ' + (r ? r.name : store.saveSnapshot(pos[0])));
    break;
  }
  case 'load': case 'import': {
    let arg = pos[0];
    if (!arg) die(`${cmd} needs a ${cmd === 'load' ? 'save name' : 'file path'}`);
    if (cmd === 'import') arg = JSON.parse(fs.readFileSync(arg, 'utf8'));
    const r = await post('/api/load', { name: typeof arg === 'string' ? arg : undefined, state: typeof arg === 'string' ? undefined : arg, author: 'agent' });
    if (!r) store.loadSnapshot(arg, 'agent');
    store.load();
    console.log(`loaded — ${S().nodes.length} nodes (previous canvas kept as save "autosave-before-load")`);
    break;
  }
  case 'export': {
    if (!pos[0]) die('export needs a file path');
    fs.writeFileSync(pos[0], JSON.stringify(S(), null, 2));
    console.log('wrote ' + path.resolve(pos[0]) + `  (assets it references live in ${store.assetsDir})`);
    break;
  }
  default:
    console.log(HELP);
    process.exit(1);
}

function str(v) { return v === undefined || v === true ? '' : String(v).replace(/\\n/g, '\n'); }
async function importFile(p) {
  if (/^https?:/.test(p)) return p;
  if (!fs.existsSync(p)) die('No such file: ' + p);
  const full = path.resolve(p);
  if (full.startsWith(store.assetsDir + path.sep)) return 'assets/' + path.basename(full);
  return store.saveAsset(fs.readFileSync(full), path.basename(full));
}
