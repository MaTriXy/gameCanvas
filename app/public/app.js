// Game Canvas client. Plain JS, no build step.
'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v; else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k === 'style') el.style.cssText = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k));
  return el;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rid = (p) => p + '_' + Math.random().toString(16).slice(2, 8);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const COLORS = { yellow: '#e6c35c', orange: '#ff9f45', red: '#ff6b6b', pink: '#ff7cb7', purple: '#a67cff', blue: '#5b9dff', teal: '#3fc8c0', green: '#5cc98a', gray: '#8b93a1' };
const TYPE_COLOR = { note: 'yellow', task: 'green', question: 'orange', image: 'blue', file: 'teal', build: 'purple', frame: 'gray' };
const TYPE_LABEL = { note: 'Note', task: 'Task', question: 'Question', image: 'Image', file: 'File', build: 'Build', frame: 'Frame' };
const BRANCH_PALETTE = ['#c084fc', '#5b9dff', '#3fc8c0', '#ff9f45', '#ff7cb7', '#5cc98a', '#e6c35c', '#ff6b6b'];
const colorOf = (n) => COLORS[n.color] || n.color || COLORS[TYPE_COLOR[n.type]] || COLORS.gray;
const KINDS = {
  image: 'png jpg jpeg gif webp svg bmp avif ico', video: 'mp4 webm mov m4v ogv mkv', audio: 'mp3 wav ogg oga m4a flac aac', pdf: 'pdf',
  text: 'txt md markdown json csv tsv js mjs ts html htm css lua py yaml yml xml gd cs c cpp h ini toml log dg gzc',
};
const fileKind = (name) => { const e = String(name).split('.').pop().toLowerCase(); for (const [k, l] of Object.entries(KINDS)) if (l.split(' ').includes(e)) return k; return 'file'; };
const assetUrl = (p) => (!p ? '' : /^(https?:|data:|blob:)/.test(p) ? p : '/' + p.replace(/^\/+/, ''));
const projectUrl = (p) => (!p ? '' : /^https?:/.test(p) ? p : '/project/' + p.replace(/\\/g, '/').replace(/^\/+/, ''));

// ---------------- state ----------------
let state = { meta: { title: 'Game Canvas' }, nodes: [], edges: [] };
let info = {};
let view = { x: 0, y: 0, z: 1 };
let selected = new Set();
let selEdge = null;
let editing = null;            // node id being edited inline
let drag = null;
let mouse = { x: innerWidth / 2, y: innerHeight / 2 };
const els = new Map();
const playing = new Set();     // build nodes whose iframe is running
const docOpen = new Set();     // pdf previews opened
const textCache = new Map();
const undoStack = [];
let branchOf = new Map();
let firstState = true;

const viewport = $('#viewport'), world = $('#world'), nodesLayer = $('#nodes'), edgeG = $('#edge-g'), panel = $('#panel');
const byId = (id) => state.nodes.find((n) => n.id === id);

// ---------------- server ----------------
function localApply(op) {
  const n = op.id && byId(op.id);
  switch (op.op) {
    case 'add': state.nodes.push({ comments: [], author: 'user', createdAt: Date.now(), ...op.node }); break;
    case 'update': if (n) for (const [k, v] of Object.entries(op.set)) { if (v === null) delete n[k]; else n[k] = v; } break;
    case 'delete': state.nodes = state.nodes.filter((x) => x.id !== op.id); state.edges = state.edges.filter((e) => e.from !== op.id && e.to !== op.id); break;
    case 'link': if (!state.edges.some((e) => e.from === op.from && e.to === op.to)) state.edges.push({ id: op.edgeId, from: op.from, to: op.to, label: op.label || '', author: 'user' }); break;
    case 'unlink': state.edges = state.edges.filter((e) => e.id !== op.id); break;
    case 'label': { const e = state.edges.find((x) => x.id === op.id); if (e) e.label = op.label; break; }
  }
}
async function send(ops) {
  if (!Array.isArray(ops)) ops = [ops];
  ops.forEach(localApply);
  scheduleRender();
  try {
    const r = await fetch('/api/ops', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: 'user', ops }) });
    if (!r.ok) throw new Error(await r.text());
    return (await r.json()).results;
  } catch (e) { toast('Could not save: ' + e.message, 'user'); }
}
const pending = new Map();
function sendLater(id, set, ms = 450) {   // debounce text edits per node
  const n = byId(id); if (!n) return;
  Object.assign(n, set);
  const p = pending.get(id) || { set: {} };
  Object.assign(p.set, set);
  clearTimeout(p.t);
  p.t = setTimeout(() => { pending.delete(id); send({ op: 'update', id, set: p.set }); }, ms);
  pending.set(id, p);
  scheduleRender();
}
async function upload(file) {
  const r = await fetch('/api/upload?name=' + encodeURIComponent(file.name || 'pasted.png'), { method: 'POST', body: file });
  if (!r.ok) throw new Error('upload failed');
  return (await r.json()).path;
}

function connect() {
  const es = new EventSource('/api/stream');
  es.onopen = () => $('#conn').classList.add('on');
  es.onerror = () => $('#conn').classList.remove('on');
  es.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === 'state') onState(msg);
    else if (msg.type === 'focus') focusNode(msg.id, true);
    else if (msg.type === 'agent') agentStatus(msg);
  };
}
function onState(msg) {
  const next = msg.state;
  // keep what the user is in the middle of: dragged positions and unsent text
  if (drag && drag.ids) for (const id of drag.ids) { const a = byId(id), b = next.nodes.find((x) => x.id === id); if (a && b) Object.assign(b, { x: a.x, y: a.y, w: a.w, h: a.h }); }
  for (const [id, p] of pending) { const b = next.nodes.find((x) => x.id === id); if (b) Object.assign(b, p.set); }
  state = next;
  if (document.activeElement !== $('#title')) $('#title').value = state.meta.title || 'Game Canvas';
  for (const id of [...selected]) if (!byId(id)) selected.delete(id);
  if (selEdge && !state.edges.some((e) => e.id === selEdge)) selEdge = null;
  if (msg.events?.some((e) => e.op === 'load' || e.op === 'reload')) { agentItems().forEach((i) => readIds.add(i.id)); saveRead(); }
  if (firstState) initRead();
  render();
  if (firstState) { firstState = false; if (!localStorage.getItem(viewKey())) fitAll(false); }
  if (msg.author === 'agent' && msg.events?.length) {
    const evs = msg.events.filter((e) => e.op !== 'move');
    const talk = evs.filter((e) => e.op === 'comment' || (e.op === 'add' && ['question', 'build'].includes(e.type)));
    talk.slice(-3).forEach(replyCard);
    for (const e of evs.filter((x) => !talk.includes(x)).slice(0, 4)) toast(describe(e));
    for (const e of evs) { const el = els.get(e.id); if (el) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); } }
  }
}
function describe(e) {
  const n = byId(e.id); const t = n?.title || e.title || '';
  const name = t ? `“${esc(t.slice(0, 50))}”` : esc(e.type || 'node');
  switch (e.op) {
    case 'add': return `<b>Agent</b> added ${esc(TYPE_LABEL[n?.type || e.type] || 'node').toLowerCase()} ${t ? name : ''}`;
    case 'update': return `<b>Agent</b> updated ${name}`;
    case 'comment': return `<b>Agent</b> replied on ${name}: ${esc(String(e.text).slice(0, 80))}`;
    case 'resolve': return `<b>Agent</b> resolved a comment on ${name}`;
    case 'link': return `<b>Agent</b> connected ${esc(byId(e.from)?.title || e.from)} → ${esc(byId(e.to)?.title || e.to)}`;
    case 'delete': return `<b>Agent</b> removed ${name}`;
    case 'load': return `<b>Agent</b> loaded “${esc(e.title)}”`;
    case 'reload': return `Canvas reloaded from disk`;
    default: return `<b>Agent</b> ${esc(e.op)} ${name}`;
  }
}
// ---------------- unread agent messages ----------------
// Everything the agent writes (nodes and comments) stays "new" until you click that node.
const readIds = new Set();
let shownNew = new Set();      // ids that were new when the open panel was opened
const readKey = () => 'gc-read:' + (info.dataDir || '');
function agentItems() {
  const out = [];
  for (const n of state.nodes) {
    if (n.author === 'agent') out.push({ id: n.id, node: n.id, ts: n.createdAt || 0 });
    for (const c of n.comments || []) if (c.author === 'agent') out.push({ id: c.id, node: n.id, ts: c.ts || 0, comment: c });
  }
  return out;
}
function initRead() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(readKey())); } catch {}
  if (Array.isArray(saved)) saved.forEach((id) => readIds.add(id));
  else { agentItems().forEach((i) => readIds.add(i.id)); saveRead(); }   // first visit: start clean
}
function saveRead() { try { localStorage.setItem(readKey(), JSON.stringify([...readIds].slice(-5000))); } catch {} }
const unreadItems = () => agentItems().filter((i) => !readIds.has(i.id)).sort((a, b) => a.ts - b.ts);
function markRead(nodeId) {
  const items = unreadItems().filter((i) => i.node === nodeId);
  $$(`.reply[data-node="${nodeId}"]`).forEach((x) => x.remove());
  if (!items.length) return;
  items.forEach((i) => { readIds.add(i.id); shownNew.add(i.id); });
  saveRead(); scheduleRender();
}
function openNode(id) {
  if (!byId(id)) return;
  selEdge = null; selected.clear(); selected.add(id);
  render(); markRead(id); focusNode(id, true);
}
let unreadByNode = new Map();
function renderUnread() {
  const items = unreadItems();
  unreadByNode = new Map();
  for (const i of items) { if (!unreadByNode.has(i.node)) unreadByNode.set(i.node, []); unreadByNode.get(i.node).push(i); }
  const box = $('#inbox');
  box.hidden = !items.length;
  $('.txt', box).textContent = `${items.length} new from agent`;
  document.title = (items.length ? `(${items.length}) ` : '') + (state.meta.title || 'Game Canvas') + ' · Game Canvas';
}
function markNodeEl(el, n) {
  const items = unreadByNode.get(n.id);
  el.classList.toggle('unread', !!items);
  if (items) el.dataset.new = items.some((i) => i.comment) ? 'Agent replied' : n.type === 'question' ? 'Question for you' : `New ${(TYPE_LABEL[n.type] || 'node').toLowerCase()}`;
  else delete el.dataset.new;
}
// A card that stays until you open or dismiss it.
function replyCard(e) {
  const n = byId(e.id); if (!n) return;
  const isC = e.op === 'comment';
  const what = isC ? 'Agent replied' : n.type === 'question' ? 'Agent asks you' : 'Agent added a build';
  const card = h('div', { class: 'reply', 'data-node': n.id, role: 'button', tabindex: '0', onclick: () => openNode(n.id), onkeydown: (ev) => { if (ev.key === 'Enter') openNode(n.id); } },
    h('div', { class: 'rh' }, h('i', { class: n.type === 'build' && !isC ? 'ic-play' : 'ic-chat' }), h('b', {}, what),
      h('button', { class: 'ghost', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: (ev) => { ev.stopPropagation(); card.remove(); } }, '✕')),
    h('div', { class: 'rn' }, n.title || (n.text || '').split('\n')[0].slice(0, 60) || TYPE_LABEL[n.type]),
    h('div', { class: 'rt n-text', html: md(String((isC ? e.text : n.text) || '').slice(0, 400)) }));
  const box = $('#replies');
  box.append(card);
  while (box.children.length > 3) box.firstElementChild.remove();
}

let agent = {};
function agentStatus(a) {
  const changed = agent.seen !== a.seen || agent.listening !== a.listening;
  agent = a;
  if (changed && selected.size === 1) renderComments(byId([...selected][0]));
  const el = $('#agent-status');
  el.className = a.listening ? 'listening' : a.unseen ? 'unseen' : a.seen ? 'seen' : '';
  $('.txt', el).textContent = a.listening ? (a.unseen ? `Agent is listening · ${a.unseen} to send` : 'Agent is listening') : a.unseen ? `Agent not listening · ${a.unseen} unseen` : a.seen ? 'Agent up to date, not listening' : 'Agent hasn’t looked yet';
}
function toast(html, cls = '') {
  const t = h('div', { class: 'toast ' + cls, html });
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 4200);
}

// ---------------- view ----------------
const viewKey = () => 'gc-view:' + (info.dataDir || '');
function applyView() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
  world.style.setProperty('--iz', clamp(1 / view.z, 1, 3.5));   // keeps "new" badges readable when zoomed out
  const g = 22 * view.z;
  viewport.style.backgroundSize = `${g}px ${g}px`;
  viewport.style.backgroundPosition = `${view.x}px ${view.y}px`;
  $('#zoom-pct').textContent = Math.round(view.z * 100) + '%';
  clearTimeout(applyView.t);
  applyView.t = setTimeout(() => localStorage.setItem(viewKey(), JSON.stringify(view)), 300);
}
const toWorld = (sx, sy) => ({ x: (sx - view.x) / view.z, y: (sy - view.y) / view.z });
function zoomAt(sx, sy, z) {
  z = clamp(z, 0.1, 3);
  const w = toWorld(sx, sy);
  view.z = z; view.x = sx - w.x * z; view.y = sy - w.y * z;
  applyView();
}
function rectOf(n) {
  const el = els.get(n.id);
  return { x: n.x, y: n.y, w: el ? el.offsetWidth : n.w || 260, h: el ? el.offsetHeight : n.h || 140 };
}
function fitAll(animate = true) {
  if (!state.nodes.length) { view = { x: innerWidth / 2 - 130, y: innerHeight / 2 - 80, z: 1 }; applyView(); return; }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of state.nodes) { const r = rectOf(n); x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y - (n.branch ? 70 : 0)); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); }
  const pad = 80, W = innerWidth - (panel.hidden ? 0 : 360), H = innerHeight - 60;
  const z = clamp(Math.min((W - pad * 2) / (x1 - x0), (H - pad * 2) / (y1 - y0)), 0.15, 1.2);
  animateTo({ z, x: (W - (x1 - x0) * z) / 2 - x0 * z, y: 60 + (H - (y1 - y0) * z) / 2 - y0 * z }, animate);
}
function focusNode(id, flash) {
  const n = byId(id); if (!n) return;
  const r = rectOf(n), z = Math.max(view.z, 0.8);
  const W = innerWidth - (panel.hidden ? 0 : 360);
  animateTo({ z, x: W / 2 - (r.x + r.w / 2) * z, y: innerHeight / 2 - (r.y + r.h / 2) * z }, true);
  if (flash) { const el = els.get(id); el?.classList.remove('flash'); void el?.offsetWidth; el?.classList.add('flash'); }
}
function animateTo(t, animate) {
  if (!animate) { view = t; applyView(); return; }
  const s = { ...view }, t0 = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - t0) / 380), e = 1 - Math.pow(1 - k, 3);
    view = { x: s.x + (t.x - s.x) * e, y: s.y + (t.y - s.y) * e, z: s.z + (t.z - s.z) * e };
    applyView();
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------------- branches ----------------
function computeBranches() {
  branchOf = new Map();
  const out = new Map();
  for (const e of state.edges) { if (!out.has(e.from)) out.set(e.from, []); out.get(e.from).push(e.to); }
  const queue = [];
  for (const n of state.nodes) if (n.branch) { branchOf.set(n.id, n.id); queue.push(n.id); }
  while (queue.length) {
    const id = queue.shift();
    for (const to of out.get(id) || []) if (!branchOf.has(to)) { branchOf.set(to, branchOf.get(id)); queue.push(to); }
  }
}
function branchColor(head) {
  if (head.color) return colorOf(head);
  let hsh = 0; for (const c of head.branch || head.id) hsh = (hsh * 31 + c.charCodeAt(0)) >>> 0;
  return BRANCH_PALETTE[hsh % BRANCH_PALETTE.length];
}
const WORK = ['note', 'build', 'task'];
const isForkChild = (n) => !n.branch && WORK.includes(n.type) && state.edges.some((e) => e.to === n.id && state.edges.filter((x) => x.from === e.from && WORK.includes(byId(x.to)?.type) && !byId(x.to)?.branch).length > 1);

// ---------------- markdown-lite ----------------
function md(src) {
  const inline = (s) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*(?!\s)(.+?)\*/g, '$1<i>$2</i>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  const out = []; let list = null;
  for (const line of String(src || '').split('\n')) {
    const m = /^\s*[-*]\s+(.*)/.exec(line);
    if (m) { if (!list) { list = []; } list.push(`<li>${inline(m[1].replace(/^\[( |x)\]\s*/i, (x, c) => (c.trim() ? '☑ ' : '☐ ')))}</li>`); continue; }
    if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; }
    const hd = /^#{1,4}\s+(.*)/.exec(line);
    if (hd) out.push(`<h4>${inline(hd[1])}</h4>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push(`<ul>${list.join('')}</ul>`);
  return out.join('');
}

// ---------------- render ----------------
let raf = 0;
function scheduleRender() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }
function render() {
  computeBranches();
  renderUnread();
  const alive = new Set();
  const ordered = [...state.nodes].sort((a, b) => (a.type === 'frame') - (b.type === 'frame')).reverse();
  for (const n of ordered) {
    alive.add(n.id);
    let el = els.get(n.id);
    if (!el) { el = h('div', { 'data-id': n.id }); els.set(n.id, el); nodesLayer.append(el); }
    updateNodeEl(el, n);
  }
  for (const [id, el] of els) if (!alive.has(id)) { el.remove(); els.delete(id); playing.delete(id); }
  renderEdges();
  $('#empty').hidden = state.nodes.length > 0;
  renderPanel();
  reportSizes();
}
// tell the server how tall nodes really are (used by the agent to place new nodes without overlap)
function reportSizes() {
  clearTimeout(reportSizes.t);
  reportSizes.t = setTimeout(() => {
    const sizes = {};
    for (const n of state.nodes) { const el = els.get(n.id); if (el && n.type !== 'frame' && Math.abs((n.mh || 0) - el.offsetHeight) > 6) { sizes[n.id] = el.offsetHeight; n.mh = el.offsetHeight; } }
    if (Object.keys(sizes).length) fetch('/api/measure', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sizes }) }).catch(() => {});
  }, 1200);
}

function sigOf(n) {
  const head = branchOf.has(n.id) ? byId(branchOf.get(n.id)) : null;
  return JSON.stringify([n.type, n.title, n.text, n.status, n.color, n.image, n.file, n.kind, n.src, n.author, n.branch, n.purpose,
    head && head.id !== n.id ? [head.branch, head.color] : 0, isForkChild(n),
    (n.comments || []).map((c) => c.id + c.resolved + c.author), playing.has(n.id), docOpen.has(n.id)]);
}

function updateNodeEl(el, n) {
  el.style.left = n.x + 'px'; el.style.top = n.y + 'px';
  el.style.width = (n.w || 260) + 'px';
  el.style.height = n.type === 'frame' ? (n.h || 420) + 'px' : '';
  el.style.setProperty('--c', colorOf(n));
  el.classList.toggle('sel', selected.has(n.id));
  markNodeEl(el, n);
  if (editing === n.id) return;
  const sig = sigOf(n);
  if (el._sig === sig) return;
  el._sig = sig;
  el.className = `node ${n.type} ${n.author === 'agent' ? 'by-agent' : 'by-user'}${selected.has(n.id) ? ' sel' : ''}`;
  el.replaceChildren(...buildNode(n));
  markNodeEl(el, n);
}

function buildNode(n) {
  const kids = [];
  const headId = branchOf.get(n.id);
  const head = headId && byId(headId);
  // branch banner on the node that starts a branch
  if (n.branch) {
    const bc = branchColor(n);
    kids.push(h('div', { class: 'branch-banner', style: `--bc:${bc}`, title: 'Branch — double-click to edit', 'data-drag': '1', ondblclick: () => { select(n.id); setTimeout(() => $('#f-branch')?.focus(), 30); } },
      h('div', { class: 'bl' }, h('i', { class: 'ic-branch' }), h('small', {}, 'Branch'), n.branch),
      h('div', { class: 'bp' }, n.purpose || '')));
  } else if (isForkChild(n) && n.type !== 'frame') {
    kids.push(h('div', { class: 'name-branch', onclick: (e) => { e.stopPropagation(); startBranch(n.id); } }, '+ name this branch'));
  }
  const headRow = h('div', { class: 'n-head', 'data-drag': '1' },
    h('span', { class: 'n-type' }, TYPE_LABEL[n.type] || n.type),
    h('span', { class: 'n-title', ondblclick: (e) => { e.stopPropagation(); editTitle(n.id, e.currentTarget); } }, n.title || ''),
    head && head.id !== n.id && n.type !== 'frame' ? h('span', { class: 'branch-chip', style: `--bc:${branchColor(head)}`, title: `Branch: ${head.branch}${head.purpose ? ' — ' + head.purpose : ''}` }, h('i', { class: 'ic-branch' }), head.branch) : null,
    n.type !== 'frame' ? h('span', { class: 'who ' + (n.author === 'agent' ? 'agent' : 'user') }, n.author === 'agent' ? 'AI' : 'You') : null);
  kids.push(headRow);

  if (n.type === 'frame') {
    kids.push(h('div', { class: 'n-frame-text', html: md(n.text), ondblclick: () => select(n.id) }));
  } else {
    const body = h('div', { class: 'n-body' });
    if (n.type === 'task' || n.type === 'question') {
      const st = n.status || (n.type === 'task' ? 'todo' : 'open');
      const next = n.type === 'task' ? { todo: 'doing', doing: 'done', done: 'todo' } : { open: 'answered', answered: 'open' };
      body.append(h('div', { class: 'n-actions' }, h('span', { class: 'status ' + st, title: 'Click to change', onclick: (e) => { e.stopPropagation(); send({ op: 'update', id: n.id, set: { status: next[st] || 'todo' } }); } }, st)));
    }
    if (n.type === 'image' && n.image) body.append(imgView(n));
    if (n.type === 'file') body.append(...fileView(n));
    if (n.type === 'build') body.append(...buildView(n));
    if (n.type !== 'image' && n.type !== 'build' && n.image) body.append(imgView(n));
    body.append(h('div', { class: 'n-text', html: md(n.text), ondblclick: (e) => { if (e.target.closest('a')) return; e.stopPropagation(); editText(n.id); } }));
    kids.push(body);
  }
  const cms = n.comments || [];
  const open = cms.filter((c) => !c.resolved && c.author === 'user').length;
  const last = cms[cms.length - 1];
  // the agent has the last word here: show what it said on the node itself
  if (last?.author === 'agent' && !last.resolved) kids.push(h('div', { class: 'ai-says' },
    h('div', { class: 'ah' }, h('i', { class: 'ic-chat' }), 'Agent'), h('div', { class: 'at n-text', html: md(last.text) })));
  const foot = h('div', { class: 'n-foot' });
  if (cms.length) foot.append(h('span', { class: 'cm' + (last?.author === 'agent' && !last.resolved ? ' replied' : open ? ' open' : ''), title: open ? `${open} comment(s) waiting for the agent` : last?.author === 'agent' ? 'The agent replied' : '' },
    h('i', { class: 'ic-chat' }), String(cms.length), last?.author === 'agent' && !last.resolved ? ' · AI replied' : open ? ` · ${open} open` : ''));
  if (n.type !== 'frame') foot.append(h('span', { class: 'id' }, n.id));
  kids.push(foot);
  kids.push(h('div', { class: 'port', title: 'Drag to connect' }));
  kids.push(h('div', { class: 'resize' }));
  return kids;
}

// ---------------- images: node view, panel preview, full-screen viewer ----------------
const imgOf = (n) => (n.image ? assetUrl(n.image) : n.type === 'file' && (n.kind || fileKind(n.file || n.fileName)) === 'image' ? assetUrl(n.file) : '');
const imgView = (n) => h('div', { class: 'n-media' }, h('img', { src: imgOf(n), alt: n.title || '', draggable: 'false' }),
  h('button', { class: 'expand', title: 'View full size (or double-click the image)', 'aria-label': 'View full size', onclick: (e) => { e.stopPropagation(); openViewer(n.id); } }, h('i', { class: 'ic-expand' })));

let viewer = null;   // { id, z, x, y }
function openViewer(id) {
  const n = byId(id); if (!n || !imgOf(n)) return;
  closeViewer();
  const img = h('img', { src: imgOf(n), alt: n.title || '', draggable: 'false' });
  const all = state.nodes.filter(imgOf).sort((a, b) => a.x - b.x || a.y - b.y).map((x) => x.id);
  const go = (d) => openViewer(all[(all.indexOf(id) + d + all.length) % all.length]);
  const cap = h('span', { class: 'v-size' });
  img.onload = () => { cap.textContent = `${img.naturalWidth} × ${img.naturalHeight}`; };
  const stage = h('div', { class: 'v-stage' }, img);
  const v = { id, z: 1, x: 0, y: 0, go };
  const apply = () => { img.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.z})`; stage.classList.toggle('zoomed', v.z > 1); };
  const zoom = (z, cx = innerWidth / 2, cy = innerHeight / 2) => {
    z = clamp(z, 1, 12);
    const r = stage.getBoundingClientRect(), ox = cx - r.x - r.width / 2, oy = cy - r.y - r.height / 2;
    v.x = z === 1 ? 0 : ox - (ox - v.x) * z / v.z; v.y = z === 1 ? 0 : oy - (oy - v.y) * z / v.z; v.z = z; apply();
  };
  v.zoom = (f) => zoom(v.z * f);
  stage.addEventListener('wheel', (e) => { e.preventDefault(); zoom(v.z * Math.exp(-e.deltaY * 0.0018), e.clientX, e.clientY); }, { passive: false });
  let d = null;
  stage.onpointerdown = (e) => { if (e.button) return; d = { x: e.clientX, y: e.clientY, vx: v.x, vy: v.y, on: e.target === img, moved: false }; stage.setPointerCapture(e.pointerId); };
  stage.onpointermove = (e) => {
    if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true;
    if (d.moved && v.z > 1) { v.x = d.vx + dx; v.y = d.vy + dy; apply(); }
  };
  stage.onpointerup = (e) => { const c = d; d = null; if (!c || c.moved) return; if (!c.on) closeViewer(); else zoom(v.z > 1 ? 1 : 2.5, e.clientX, e.clientY); };
  v.el = h('div', { id: 'viewer', role: 'dialog', 'aria-modal': 'true', 'aria-label': n.title || 'Image' },
    h('div', { class: 'v-bar' }, h('b', {}, n.title || 'Image'), cap,
      h('a', { href: imgOf(n), target: '_blank', rel: 'noopener' }, h('i', { class: 'ic-ext' }), 'Open file'),
      h('button', { class: 'v-close', title: 'Close (Esc)', 'aria-label': 'Close', onclick: closeViewer }, '✕')),
    stage,
    all.length > 1 ? h('button', { class: 'v-nav prev', title: 'Previous image (←)', 'aria-label': 'Previous image', onclick: () => go(-1) }, '‹') : null,
    all.length > 1 ? h('button', { class: 'v-nav next', title: 'Next image (→)', 'aria-label': 'Next image', onclick: () => go(1) }, '›') : null);
  viewer = v;
  document.body.append(v.el);
  $('.v-close', v.el).focus();
}
function closeViewer() { if (viewer) { viewer.el.remove(); viewer = null; } }

function fileView(n) {
  const url = assetUrl(n.file), kind = n.kind || fileKind(n.file || n.fileName);
  const out = [];
  if (kind === 'video') out.push(h('div', { class: 'n-media' }, h('video', { src: url, controls: true, preload: 'metadata', class: 'no-drag' })));
  else if (kind === 'audio') out.push(h('div', { class: 'n-media', style: 'background:none' }, h('audio', { src: url, controls: true, preload: 'metadata', class: 'no-drag' })));
  else if (kind === 'image') out.push(imgView(n));
  else {
    out.push(h('div', { class: 'filecard' }, h('i', { class: 'ic-file' }), h('div', {}, h('div', { class: 'fn' }, n.fileName || (n.file || '').split('/').pop()), h('div', { class: 'fk' }, kind))));
    if (kind === 'text') {
      const pre = h('pre', {}, textCache.get(url) ?? 'loading…');
      if (!textCache.has(url)) fetch(url).then((r) => r.text()).then((t) => { textCache.set(url, t.slice(0, 4000)); pre.textContent = textCache.get(url); renderEdges(); });
      out.push(h('div', { class: 'n-media no-drag' }, pre));
    }
    if (kind === 'pdf' && docOpen.has(n.id)) out.push(h('div', { class: 'n-media' }, h('iframe', { src: url, class: 'doc' })));
  }
  out.push(h('div', { class: 'n-actions' },
    kind === 'pdf' ? h('button', { onclick: (e) => { e.stopPropagation(); docOpen.has(n.id) ? docOpen.delete(n.id) : docOpen.add(n.id); scheduleRender(); } }, docOpen.has(n.id) ? 'Hide preview' : 'Preview') : null,
    h('a', { href: url, target: '_blank', rel: 'noopener' }, h('i', { class: 'ic-ext' }), 'Open')));
  return out;
}

function buildView(n) {
  const out = [];
  if (n.src) out.push(h('div', { class: 'n-src' }, n.src));
  if (playing.has(n.id) && n.src) out.push(h('div', { class: 'n-media' }, h('iframe', { src: projectUrl(n.src), allow: 'autoplay; fullscreen; gamepad; clipboard-read; clipboard-write', allowfullscreen: true })));
  else if (n.image) out.push(imgView(n));
  if (n.src) out.push(h('div', { class: 'n-actions' },
    h('button', { class: playing.has(n.id) ? '' : 'primary', onclick: (e) => { e.stopPropagation(); playing.has(n.id) ? playing.delete(n.id) : playing.add(n.id); scheduleRender(); } }, playing.has(n.id) ? '■ Stop' : '▶ Play here'),
    h('a', { href: projectUrl(n.src), target: '_blank', rel: 'noopener' }, h('i', { class: 'ic-ext' }), 'Open in tab')));
  return out;
}

function anchor(r, side) {
  return side === 'r' ? { x: r.x + r.w, y: r.y + r.h / 2 } : side === 'l' ? { x: r.x, y: r.y + r.h / 2 } : side === 'b' ? { x: r.x + r.w / 2, y: r.y + r.h } : { x: r.x + r.w / 2, y: r.y };
}
function edgePath(a, b) {
  const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 }, cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const dx = cb.x - ca.x, dy = cb.y - ca.y;
  let s1, s2;
  if (Math.abs(dx) > Math.abs(dy) * 0.7 || (b.x > a.x + a.w + 20)) { s1 = dx >= 0 ? 'r' : 'l'; s2 = dx >= 0 ? 'l' : 'r'; }
  else { s1 = dy >= 0 ? 'b' : 't'; s2 = dy >= 0 ? 't' : 'b'; }
  const p1 = anchor(a, s1), p2 = anchor(b, s2);
  const k = Math.max(40, Math.hypot(p2.x - p1.x, p2.y - p1.y) * 0.4);
  const off = { r: [k, 0], l: [-k, 0], b: [0, k], t: [0, -k] };
  const c1 = { x: p1.x + off[s1][0], y: p1.y + off[s1][1] }, c2 = { x: p2.x + off[s2][0], y: p2.y + off[s2][1] };
  const mid = { x: 0.125 * p1.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * p2.x, y: 0.125 * p1.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * p2.y };
  return { d: `M${p1.x},${p1.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${p2.x},${p2.y}`, mid };
}
const OFF = 50000;
function renderEdges() {
  const parts = [];
  $$('.edge-label', world).forEach((x) => x.remove());
  for (const e of state.edges) {
    const a = byId(e.from), b = byId(e.to);
    if (!a || !b) continue;
    const { d, mid } = edgePath(rectOf(a), rectOf(b));
    const headId = branchOf.get(e.to);
    const col = headId && branchOf.get(e.from) === headId ? branchColor(byId(headId)) : headId === e.to ? branchColor(byId(headId)) : '#59627a';
    parts.push(`<g transform="translate(${OFF},${OFF})"><path class="e${selEdge === e.id ? ' sel' : ''}" d="${d}" marker-end="url(#arrow)" style="stroke:${selEdge === e.id ? '#fff' : col}"/><path class="hit" data-edge="${e.id}" d="${d}"/></g>`);
    if (e.label) world.append(h('div', { class: 'edge-label' + (selEdge === e.id ? ' sel' : ''), 'data-edge': e.id, style: `left:${mid.x}px;top:${mid.y}px` }, e.label));
  }
  if (drag?.kind === 'link' && drag.to) parts.push(`<g transform="translate(${OFF},${OFF})"><path class="temp" d="M${drag.p1.x},${drag.p1.y} L${drag.to.x},${drag.to.y}"/></g>`);
  edgeG.innerHTML = parts.join('');
}

// ---------------- inline editing ----------------
function editTitle(id, span) {
  editing = id;
  span.contentEditable = 'true'; span.focus();
  document.getSelection().selectAllChildren(span);
  const done = (save) => {
    span.contentEditable = 'false'; editing = null;
    const v = span.textContent.trim();
    if (save) send({ op: 'update', id, set: { title: v } }); else span.textContent = byId(id)?.title || '';
    const el = els.get(id); if (el) el._sig = null;
    scheduleRender();
  };
  span.onblur = () => done(true);
  span.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); span.blur(); } if (e.key === 'Escape') { span.onblur = null; done(false); } e.stopPropagation(); };
}
function editText(id, fresh) {
  const n = byId(id), el = els.get(id); if (!n || !el) return;
  const box = $('.n-text', el) || $('.n-frame-text', el);
  if (!box) return;
  editing = id;
  const ta = h('textarea', { class: 'n-edit', placeholder: 'Write something… (Ctrl+Enter to finish)' });
  ta.value = n.text || '';
  box.replaceWith(ta);
  const grow = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; renderEdges(); };
  ta.addEventListener('input', grow); grow(); ta.focus();
  const done = (save) => {
    editing = null; el._sig = null;
    const cur = byId(id);
    if (fresh && cur && downOn !== id && downOn !== 'panel' && !ta.value.trim() && !cur.title && !(cur.comments || []).length && !state.edges.some((e) => e.from === id || e.to === id)) { send({ op: 'delete', id }); return; }
    if (save && ta.value !== (n.text || '')) send({ op: 'update', id, set: { text: ta.value } }); else scheduleRender();
  };
  ta.onblur = () => done(true);
  ta.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Escape') { ta.onblur = null; done(false); } if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) ta.blur(); };
}

// ---------------- creating nodes ----------------
function createNode(type, at, extra = {}) {
  const id = rid('n');
  const p = at || toWorld(innerWidth / 2 - 130, innerHeight / 2 - 80);
  const w = { build: 420, frame: 640, image: 300, file: 300 }[type] || 260;
  const node = { id, type, title: '', text: '', x: Math.round(p.x), y: Math.round(p.y), w, ...extra };
  if (type === 'frame') { node.h = node.h || 420; node.title = node.title || 'New frame'; }
  if (type === 'task') node.status = 'todo';
  if (type === 'build') node.title = node.title || 'Build';
  send({ op: 'add', node });
  cancelAnimationFrame(raf); raf = 0; render();   // so the node exists right away for inline editing
  return id;
}
async function addFiles(files, at) {
  let i = 0;
  const base = at || toWorld(mouse.x, mouse.y);
  for (const f of files) {
    const p = { x: base.x + i * 30, y: base.y + i * 30 }; i++;
    try {
      toast(`Adding ${esc(f.name || 'pasted image')}…`, 'user');
      const rel = await upload(f);
      const kind = fileKind(f.name || 'x.png');
      if (kind === 'image') createNode('image', p, { image: rel, title: (f.name || 'Pasted image').replace(/\.[^.]+$/, '') });
      else createNode('file', p, { file: rel, kind, fileName: f.name, title: f.name, w: kind === 'video' ? 420 : 300 });
    } catch (e) { toast('Upload failed: ' + esc(e.message), 'user'); }
  }
}
function startBranch(id) {
  const n = byId(id); if (!n) return;
  select(id);
  if (!n.branch) send({ op: 'update', id, set: { branch: 'New branch', purpose: '' } });
  setTimeout(() => { const f = $('#f-branch'); f?.focus(); f?.select(); }, 40);
}

// ---------------- selection & panel ----------------
function select(id, add) {
  selEdge = null;
  if (!add) selected.clear();
  if (id) { if (add && selected.has(id)) selected.delete(id); else selected.add(id); }
  scheduleRender();
}
let panelFor = null;
function renderPanel() {
  const one = selected.size === 1 ? byId([...selected][0]) : null;
  const edge = !one && selEdge ? state.edges.find((e) => e.id === selEdge) : null;
  if (!one && !edge) { panel.hidden = true; panelFor = null; return; }
  panel.hidden = false;
  const key = one ? one.id : 'e:' + edge.id;
  if (panelFor === key && panel.contains(document.activeElement) && document.activeElement.matches('input,textarea,select')) { renderComments(one); return; }
  const psig = JSON.stringify([key, one || edge, one && branchOf.get(one.id) && byId(branchOf.get(one.id))?.branch]);
  if (panelFor === key && panel._sig === psig) return;
  if (panelFor !== key) shownNew = new Set((unreadByNode.get(one?.id) || []).map((i) => i.id));
  const jumpToNew = panelFor !== key && one?.comments?.some((c) => shownNew.has(c.id));
  const keepScroll = panelFor === key ? $('.p-scroll', panel)?.scrollTop : 0;
  panelFor = key; panel._sig = psig;
  if (edge) return renderEdgePanel(edge);
  requestAnimationFrame(() => { const sc = $('.p-scroll', panel); if (sc && jumpToNew) sc.scrollTop = sc.scrollHeight; else if (sc && keepScroll) sc.scrollTop = keepScroll; });
  const n = one;
  const field = (lab, input, hint) => h('div', { class: 'fld' }, h('label', {}, lab), input, hint ? h('div', { class: 'hint' }, hint) : null);
  const inp = (k, ph, tag = 'input') => {
    const el = h(tag, { id: 'f-' + k, placeholder: ph, rows: tag === 'textarea' ? (k === 'text' ? 7 : 2) : null });
    el.value = n[k] || '';
    el.oninput = () => sendLater(n.id, { [k]: el.value });
    return el;
  };
  const typeSel = h('select', { onchange: (e) => send({ op: 'update', id: n.id, set: { type: e.target.value } }) },
    ...Object.keys(TYPE_LABEL).map((t) => h('option', { value: t, selected: t === n.type }, TYPE_LABEL[t])));
  const sw = h('div', { class: 'swatches' }, h('span', { class: 'sw none' + (!n.color ? ' on' : ''), title: 'Default', onclick: () => send({ op: 'update', id: n.id, set: { color: null } }) }),
    ...Object.entries(COLORS).map(([k, v]) => h('span', { class: 'sw' + (n.color === k ? ' on' : ''), style: `background:${v}`, title: k, onclick: () => send({ op: 'update', id: n.id, set: { color: k } }) })));
  const scroll = h('div', { class: 'p-scroll' });
  if (imgOf(n)) scroll.append(h('button', { class: 'p-img', title: 'Click to view full size', onclick: () => openViewer(n.id) }, h('img', { src: imgOf(n), alt: n.title || '' }), h('span', {}, h('i', { class: 'ic-expand' }), 'View full size')));
  scroll.append(field('Title', inp('title', 'Title')));
  scroll.append(field(n.type === 'frame' ? 'Description' : 'Text', inp('text', 'Details, ideas, feedback… (markdown: **bold**, - lists)', 'textarea')));
  if (n.type === 'task') scroll.append(field('Status', h('select', { onchange: (e) => send({ op: 'update', id: n.id, set: { status: e.target.value } }) }, ...['todo', 'doing', 'done'].map((s) => h('option', { selected: n.status === s }, s)))));
  if (n.type === 'question') scroll.append(field('Status', h('select', { onchange: (e) => send({ op: 'update', id: n.id, set: { status: e.target.value } }) }, ...['open', 'answered'].map((s) => h('option', { selected: n.status === s }, s)))));
  if (n.type === 'build') scroll.append(field('Playable file or URL', inp('src', 'builds/v1/index.html'), 'Path inside the project folder (or http URL). Plays right inside the node.'));
  if (['image', 'file', 'build', 'note'].includes(n.type)) {
    const fi = h('input', { type: 'file', hidden: true, onchange: async (e) => {
      const f = e.target.files[0]; if (!f) return;
      const rel = await upload(f);
      const k = fileKind(f.name);
      if (n.type === 'file') send({ op: 'update', id: n.id, set: { file: rel, kind: k, fileName: f.name } });
      else send({ op: 'update', id: n.id, set: { image: rel } });
    } });
    const lab = n.type === 'file' ? 'Replace file' : n.image ? 'Replace image' : n.type === 'build' ? 'Add screenshot' : 'Add image';
    scroll.append(h('div', { class: 'fld' }, h('label', {}, 'Media'), h('div', { style: 'display:flex;gap:6px' }, h('button', { onclick: () => fi.click() }, lab), n.image && n.type !== 'image' ? h('button', { onclick: () => send({ op: 'update', id: n.id, set: { image: null } }) }, 'Remove image') : null, fi)));
  }
  scroll.append(field('Color', sw));
  // branch
  const headId = branchOf.get(n.id);
  const bb = h('div', { class: 'branch-box' });
  if (n.branch !== undefined && n.branch !== null) {
    bb.append(h('div', { class: 'bh' }, h('i', { class: 'ic-branch' }), 'This node starts a branch'));
    bb.append(field('Branch name', inp('branch', 'e.g. Combat — melee version')));
    bb.append(field('Purpose', inp('purpose', 'What is this branch trying out? Why does it exist?', 'textarea')));
    bb.append(h('button', { onclick: () => send({ op: 'update', id: n.id, set: { branch: null, purpose: null } }) }, 'Remove branch label'));
  } else {
    const head = headId && byId(headId);
    bb.append(h('div', { class: 'bh' }, h('i', { class: 'ic-branch' }), head ? `In branch “${head.branch}”` : 'Not in a branch'));
    if (head?.purpose) bb.append(h('div', { class: 'dim' }, head.purpose));
    bb.append(h('button', { onclick: () => startBranch(n.id) }, head ? 'Start a new branch from here' : 'Start branch here'));
  }
  if (n.type !== 'frame') scroll.append(bb);
  scroll.append(h('div', { class: 'fld' }, h('label', {}, 'Comments'), h('div', { class: 'comments', id: 'p-comments' })));
  const ct = h('textarea', { id: 'p-cin', rows: 3, placeholder: 'Comment for the agent… (Ctrl+Enter)' });
  const post = () => { const t = ct.value.trim(); if (!t) return; ct.value = ''; send({ op: 'comment', id: n.id, text: t }); };
  ct.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) post(); };
  const composer = h('div', { class: 'p-compose' }, ct, h('button', { class: 'primary', onclick: post, title: 'Ctrl+Enter' }, 'Comment'));
  panel.replaceChildren(
    h('div', { class: 'p-head' }, typeSel, h('span', { class: 'pid', title: 'Node id — click to copy (use it when talking to the agent)', onclick: () => { navigator.clipboard?.writeText(n.id); toast('Copied ' + n.id, 'user'); } }, n.id),
      h('span', { class: 'who ' + (n.author === 'agent' ? 'agent' : 'user') }, n.author === 'agent' ? 'by AI' : 'by you'),
      h('button', { class: 'x ghost', title: 'Close (Esc)', onclick: () => select(null) }, '✕')),
    scroll,
    composer,
    h('div', { class: 'p-foot' }, h('button', { onclick: () => focusNode(n.id) }, 'Center'), h('button', { class: 'danger', style: 'margin-left:auto', onclick: () => deleteSelected() }, 'Delete node')));
  renderComments(n);
}
function renderComments(n) {
  const box = $('#p-comments'); if (!box || !n) return;
  const cms = n.comments || [];
  const isNew = (c) => c.author === 'agent' && (shownNew.has(c.id) || !readIds.has(c.id));
  // did it reach the agent? (needs c.seq, so comments from before this feature show nothing)
  const delivery = (c) => c.author !== 'user' || c.resolved || !c.seq ? null
    : agent.seen >= c.seq ? h('div', { class: 'cs ok' }, '✓ Read by agent')
    : agent.listening ? h('div', { class: 'cs' }, 'Sending to agent…')
    : h('div', { class: 'cs warn' }, 'Waiting: no agent is listening. Tell it “check the canvas” in chat.');
  box.replaceChildren(...(cms.length ? cms.map((c) => h('div', { class: `cmt ${c.author}${c.resolved ? ' resolved' : ''}${isNew(c) ? ' new' : ''}` },
    h('div', { class: 'ch' }, h('span', { class: 'who ' + c.author }, c.author === 'agent' ? 'Agent' : 'You'), isNew(c) ? h('span', { class: 'newtag' }, 'New') : null, new Date(c.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }), c.resolved ? ' · resolved' : '',
      h('span', { class: 'acts' }, h('button', { onclick: () => send({ op: 'resolve', id: n.id, comment: c.id, resolved: !c.resolved }) }, c.resolved ? 'Reopen' : 'Resolve'),
        h('button', { onclick: () => send({ op: 'uncomment', id: n.id, comment: c.id }) }, 'Delete'))),
    c.author === 'agent' ? h('div', { class: 'ct n-text', html: md(c.text) }) : h('div', { class: 'ct' }, c.text), delivery(c))) : [h('div', { class: 'dim' }, 'No comments yet. Write one below and it goes to the agent by itself.')]));
  // a new comment on the open node: scroll so it's visible
  const sc = $('.p-scroll', panel);
  if (sc && renderComments.id === n.id && cms.length > renderComments.count) requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; });
  renderComments.id = n.id; renderComments.count = cms.length;
}
function renderEdgePanel(e) {
  const a = byId(e.from), b = byId(e.to);
  const li = h('input', { placeholder: 'e.g. next iteration, alternative, uses', id: 'f-elabel' }); li.value = e.label || '';
  li.oninput = () => { clearTimeout(li.t); li.t = setTimeout(() => send({ op: 'label', id: e.id, label: li.value }), 400); };
  panel.replaceChildren(
    h('div', { class: 'p-head' }, h('b', {}, 'Connection'), h('button', { class: 'x ghost', onclick: () => select(null) }, '✕')),
    h('div', { class: 'p-scroll' }, h('div', { class: 'dim' }, `${a?.title || a?.id} → ${b?.title || b?.id}`), h('div', { class: 'fld' }, h('label', {}, 'Label'), li)),
    h('div', { class: 'p-foot' }, h('button', { class: 'danger', onclick: () => { send({ op: 'unlink', id: e.id }); selEdge = null; } }, 'Delete connection')));
}
function deleteSelected() {
  if (selEdge) { send({ op: 'unlink', id: selEdge }); selEdge = null; return; }
  if (!selected.size) return;
  const ids = [...selected];
  undoStack.push({ nodes: ids.map((id) => JSON.parse(JSON.stringify(byId(id)))).filter(Boolean), edges: state.edges.filter((e) => ids.includes(e.from) || ids.includes(e.to)).map((e) => ({ ...e })) });
  selected.clear();
  send(ids.map((id) => ({ op: 'delete', id })));
  toast(`Deleted ${ids.length} node${ids.length > 1 ? 's' : ''} · Ctrl+Z to undo`, 'user');
}
function undo() {
  const u = undoStack.pop(); if (!u) return;
  if (u.moves) {
    const back = new Map(u.moves.filter(([i]) => byId(i)).map(([i, x, y]) => [i, { x, y }]));
    animateNodes(back, () => send([...back].map(([id, p]) => ({ op: 'update', id, set: p }))));
    return;
  }
  send([...u.nodes.map((n) => ({ op: 'add', node: n })), ...u.edges.map((e) => ({ op: 'link', from: e.from, to: e.to, label: e.label, edgeId: e.id }))]);
}

// ---------------- arrange ----------------
// room a node needs above it: its branch banner, the "name this branch" pill or the "new" badge
function topRoom(n) {
  const el = els.get(n.id); if (!el) return n.branch ? 80 : 0;
  const b = el.querySelector('.branch-banner');
  if (b) return b.offsetHeight + 14;
  if (el.querySelector('.name-branch')) return 34;
  return el.classList.contains('unread') ? 16 : 0;
}
function arrangeNodes() {
  const sizeOf = (n) => { const r = rectOf(n); return { w: r.w, h: r.h }; };
  const { frames, free } = GCLayout.arrangeable(state.nodes, sizeOf);
  const picked = selected.size > 1 ? free.filter((n) => selected.has(n.id)) : free;
  if (picked.length < 2) return toast(selected.size > 1 ? 'Select at least 2 nodes outside frames to arrange.' : 'Nothing to arrange yet.', 'user');
  const items = picked.map((n) => ({ id: n.id, x: n.x, y: n.y, ...sizeOf(n), top: topRoom(n), branch: n.branch || '', type: n.type }));
  const pos = GCLayout.arrange(items, state.edges);
  // keep clear of frames: the arranged nodes go below them if they would overlap
  if (frames.length) {
    const box = (list) => list.reduce((b, r) => ({ x0: Math.min(b.x0, r.x), y0: Math.min(b.y0, r.y), x1: Math.max(b.x1, r.x + r.w), y1: Math.max(b.y1, r.y + r.h) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
    const a = box(items.map((i) => ({ ...pos.get(i.id), w: i.w, h: i.h, y: pos.get(i.id).y - i.top })));
    const f = box(frames.map((n) => ({ x: n.x, y: n.y, w: n.w || 640, h: n.h || 420 })));
    if (a.x0 < f.x1 && a.x1 > f.x0 && a.y0 < f.y1 && a.y1 > f.y0) for (const p of pos.values()) p.y += f.y1 + 150 - a.y0;
  }
  const moved = [...pos].filter(([id, p]) => { const n = byId(id); return n && (n.x !== p.x || n.y !== p.y); });
  if (!moved.length) return toast('Already arranged.', 'user');
  undoStack.push({ moves: moved.map(([id]) => { const n = byId(id); return [id, n.x, n.y]; }) });
  animateNodes(new Map(moved), () => {
    send(moved.map(([id, p]) => ({ op: 'update', id, set: { x: p.x, y: p.y } })));
    if (selected.size <= 1) fitAll();
    toast(`Arranged ${moved.length} node${moved.length > 1 ? 's' : ''} · Ctrl+Z to undo`, 'user');
  });
}
// glide nodes to new positions, then call done
function animateNodes(targets, done) {
  const from = new Map([...targets.keys()].filter(byId).map((id) => [id, { x: byId(id).x, y: byId(id).y }]));
  const ids = [...from.keys()];
  drag = { kind: 'arrange', ids };   // so live updates don't fight the animation
  const t0 = performance.now(), D = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 420;
  const step = (now) => {
    const k = D ? Math.min(1, (now - t0) / D) : 1, e = 1 - Math.pow(1 - k, 3);
    for (const id of ids) {
      const n = byId(id), a = from.get(id), b = targets.get(id), el = els.get(id);
      if (!n || !b) continue;
      n.x = Math.round(a.x + (b.x - a.x) * e); n.y = Math.round(a.y + (b.y - a.y) * e);
      if (el) { el.style.left = n.x + 'px'; el.style.top = n.y + 'px'; }
    }
    renderEdges();
    if (k < 1) requestAnimationFrame(step);
    else { if (drag?.kind === 'arrange') drag = null; done(); }
  };
  requestAnimationFrame(step);
}

// ---------------- pointer interaction ----------------
const nodeAt = (x, y) => {
  for (const el of document.elementsFromPoint(x, y)) { const n = el.closest?.('.node'); if (n && !n.classList.contains('frame')) return n.dataset.id; }
  return null;
};
let downOn = null;
addEventListener('pointerdown', (e) => { downOn = e.target.closest?.('.node')?.dataset.id || (e.target.closest?.('#panel') ? 'panel' : null);
  const seen = downOn === 'panel' ? (selected.size === 1 ? [...selected][0] : null) : downOn;
  if (seen) markRead(seen);
}, true);
viewport.addEventListener('pointerdown', (e) => {
  if (e.button === 2) return;
  if (drag?.kind === 'arrange') return;
  if (!e.target.closest('input,textarea,select,[contenteditable="true"],pre')) getSelection()?.removeAllRanges();
  closePops();
  const t = e.target;
  const nodeEl = t.closest('.node');
  const id = nodeEl?.dataset.id;
  const w = toWorld(e.clientX, e.clientY);
  if (t.closest('.edge-label') || t.dataset.edge) { selected.clear(); selEdge = (t.closest('.edge-label') || t).dataset.edge; scheduleRender(); return; }
  if (t.classList.contains('port') && id) {
    const r = rectOf(byId(id));
    drag = { kind: 'link', from: id, p1: { x: r.x + r.w, y: r.y + r.h / 2 }, to: w };
    viewport.setPointerCapture(e.pointerId); return;
  }
  if (t.classList.contains('resize') && id) {
    const n = byId(id), r = rectOf(n);
    drag = { kind: 'resize', id, ids: [id], sx: e.clientX, sy: e.clientY, w: r.w, h: n.h || r.h };
    viewport.setPointerCapture(e.pointerId); return;
  }
  if (nodeEl && (t.closest('input,textarea,select,button,a,video,audio,iframe,pre,.no-drag,[contenteditable="true"],.name-branch'))) return;
  if (id) {
    if (e.shiftKey || e.ctrlKey || e.metaKey) select(id, true);
    else if (!selected.has(id)) select(id);
    const n = byId(id);
    // dragging a frame carries the nodes inside it
    const ids = new Set(selected);
    for (const sid of [...ids]) {
      const f = byId(sid);
      if (f?.type === 'frame') for (const m of state.nodes) { const r = rectOf(m); if (m.id !== f.id && r.x >= f.x && r.y >= f.y && r.x + r.w <= f.x + f.w && r.y + Math.min(r.h, 80) <= f.y + (f.h || 420)) ids.add(m.id); }
    }
    drag = { kind: 'move', ids: [...ids], sx: e.clientX, sy: e.clientY, orig: [...ids].map((i) => { const m = byId(i); return [i, m.x, m.y]; }), moved: false, n };
    viewport.setPointerCapture(e.pointerId); return;
  }
  // background
  if (e.shiftKey) { drag = { kind: 'box', sx: e.clientX, sy: e.clientY }; viewport.setPointerCapture(e.pointerId); return; }
  drag = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false };
  viewport.classList.add('panning');
  viewport.setPointerCapture(e.pointerId);
});
viewport.addEventListener('pointermove', (e) => {
  mouse = { x: e.clientX, y: e.clientY };
  if (!drag) return;
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  if (drag.kind === 'pan') {
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    view.x = drag.vx + dx; view.y = drag.vy + dy; applyView();
  } else if (drag.kind === 'move') {
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    drag.moved = true;
    for (const [i, x, y] of drag.orig) { const m = byId(i); if (m) { m.x = Math.round(x + dx / view.z); m.y = Math.round(y + dy / view.z); const el = els.get(i); if (el) { el.style.left = m.x + 'px'; el.style.top = m.y + 'px'; } } }
    renderEdges();
  } else if (drag.kind === 'resize') {
    const n = byId(drag.id); if (!n) return;
    n.w = Math.max(160, Math.round(drag.w + dx / view.z));
    if (n.type === 'frame') n.h = Math.max(120, Math.round(drag.h + dy / view.z));
    updateNodeEl(els.get(n.id), n); renderEdges();
  } else if (drag.kind === 'link') {
    drag.to = toWorld(e.clientX, e.clientY);
    const over = nodeAt(e.clientX, e.clientY);
    $$('.drop-target').forEach((x) => x.classList.remove('drop-target'));
    if (over && over !== drag.from) els.get(over)?.classList.add('drop-target');
    renderEdges();
  } else if (drag.kind === 'box') {
    const b = $('#box'); b.hidden = false;
    Object.assign(b.style, { left: Math.min(e.clientX, drag.sx) + 'px', top: Math.min(e.clientY, drag.sy) + 'px', width: Math.abs(dx) + 'px', height: Math.abs(dy) + 'px' });
  }
});
viewport.addEventListener('pointerup', (e) => {
  const d = drag; drag = null;
  viewport.classList.remove('panning');
  if (!d) return;
  if (d.kind === 'pan' && !d.moved) { select(null); }
  if (d.kind === 'move' && d.moved) { const ops = d.orig.filter(([i]) => byId(i)).map(([i]) => { const m = byId(i); return { op: 'update', id: i, set: { x: m.x, y: m.y } }; }); if (ops.length) send(ops); }
  if (d.kind === 'resize') { const n = byId(d.id); if (n) send({ op: 'update', id: n.id, set: n.type === 'frame' ? { w: n.w, h: n.h } : { w: n.w } }); }
  if (d.kind === 'link') {
    $$('.drop-target').forEach((x) => x.classList.remove('drop-target'));
    let to = nodeAt(e.clientX, e.clientY);
    if (!to) {   // dropped on empty space: create a connected note there
      const w = toWorld(e.clientX, e.clientY);
      to = createNode('note', { x: w.x, y: w.y - 30 });
      editText(to);
    }
    if (to && to !== d.from) send({ op: 'link', from: d.from, to, edgeId: rid('e') });
    renderEdges();
  }
  if (d.kind === 'box') {
    $('#box').hidden = true;
    const a = toWorld(Math.min(e.clientX, d.sx), Math.min(e.clientY, d.sy)), b = toWorld(Math.max(e.clientX, d.sx), Math.max(e.clientY, d.sy));
    selected.clear(); selEdge = null;
    for (const n of state.nodes) { const r = rectOf(n); if (r.x < b.x && r.x + r.w > a.x && r.y < b.y && r.y + r.h > a.y) selected.add(n.id); }
    scheduleRender();
  }
});
// The browser can take the pointer away mid-drag (alt-tab, touch scroll, a native drag). Finish
// the drag cleanly instead of leaving a node stuck to the mouse.
function abortDrag() {
  const d = drag; if (!d || d.kind === 'arrange') return;
  drag = null;
  viewport.classList.remove('panning');
  $('#box').hidden = true;
  $$('.drop-target').forEach((x) => x.classList.remove('drop-target'));
  if (d.kind === 'move' && d.moved) { const ops = d.orig.filter(([i]) => byId(i)).map(([i]) => { const m = byId(i); return { op: 'update', id: i, set: { x: m.x, y: m.y } }; }); if (ops.length) send(ops); }
  if (d.kind === 'resize') { const n = byId(d.id); if (n) send({ op: 'update', id: n.id, set: n.type === 'frame' ? { w: n.w, h: n.h } : { w: n.w } }); }
  renderEdges();
}
viewport.addEventListener('pointercancel', abortDrag);
viewport.addEventListener('lostpointercapture', () => setTimeout(abortDrag, 0));   // after pointerup has had its turn
viewport.addEventListener('dragstart', (e) => e.preventDefault());                 // no dragging of selected text or links
viewport.addEventListener('selectstart', (e) => { if (!e.target.closest?.('input,textarea,[contenteditable="true"],pre')) e.preventDefault(); });

viewport.addEventListener('dblclick', (e) => {
  // pointer capture can retarget the event to the viewport, so look up what is really under the mouse
  const hit = document.elementFromPoint(e.clientX, e.clientY) || e.target;
  const hitId = hit.closest('.node')?.dataset.id;
  if (hitId && hit.closest('.n-media img')) { openViewer(hitId); return; }
  if (hitId && e.target === viewport) {
    const title = hit.closest('.n-title');
    if (title) return editTitle(hitId, title);
    if (hit.closest('.n-text') && !hit.closest('a,.ai-says')) return editText(hitId);
    if (hit.closest('.branch-banner')) { select(hitId); setTimeout(() => $('#f-branch')?.focus(), 30); return; }
    if (hit.closest('.n-frame-text')) return select(hitId);
    return;
  }
  if (e.target.closest('.node:not(.frame)') || e.target.closest('.n-head,.n-frame-text')) return;
  const w = toWorld(e.clientX, e.clientY);
  const id = createNode('note', { x: w.x - 20, y: w.y - 20 });
  select(null);
  editText(id, true);
});
viewport.addEventListener('wheel', (e) => {
  if (e.target.closest('pre,.n-media iframe,textarea')) return;
  e.preventDefault();
  const k = e.ctrlKey ? 0.01 : 0.0015;
  zoomAt(e.clientX, e.clientY, view.z * Math.exp(-e.deltaY * k));
}, { passive: false });

// ---------------- keyboard, paste, drop ----------------
const typing = () => document.activeElement?.matches('input,textarea,select,[contenteditable="true"]');
addEventListener('keydown', (e) => {
  if (viewer) {   // the full-screen viewer owns the keyboard
    const k = { Escape: closeViewer, ArrowLeft: () => viewer.go(-1), ArrowRight: () => viewer.go(1), '+': () => viewer.zoom(1.4), '=': () => viewer.zoom(1.4), '-': () => viewer.zoom(1 / 1.4) }[e.key];
    if (k) { e.preventDefault(); k(); }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); openPop('files'); setTimeout(() => $('#save-name').focus(), 30); return; }
  if (e.key === 'Escape') { if (typing()) document.activeElement.blur(); closePops(); select(null); return; }
  if (typing()) return;
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); state.nodes.forEach((n) => selected.add(n.id)); scheduleRender(); }
  else if (e.key === 'f' || e.key === 'F') fitAll();
  else if ((e.key === 'a' || e.key === 'A') && !e.ctrlKey && !e.metaKey) arrangeNodes();
  else if (e.key === 'n' || e.key === 'N') { const w = toWorld(mouse.x, mouse.y); const id = createNode('note', w); select(null); editText(id, true); }
  else if (e.key === '?') openPop('help');
  else if (e.key === '0') zoomAt(innerWidth / 2, innerHeight / 2, 1);
});
addEventListener('paste', (e) => {
  if (typing()) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); addFiles(files, toWorld(mouse.x, mouse.y)); return; }
  const text = e.clipboardData?.getData('text/plain');
  if (text?.trim()) { e.preventDefault(); const id = createNode('note', toWorld(mouse.x, mouse.y), { text: text.trim() }); select(id); }
});
let dragDepth = 0;
addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; document.body.classList.add('dropping'); } });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dropping'); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dropping');
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) addFiles(files, toWorld(e.clientX, e.clientY));
});

// ---------------- toolbar & popovers ----------------
$$('[data-add]').forEach((b) => b.addEventListener('click', () => {
  const type = b.dataset.add;
  const id = createNode(type, toWorld(innerWidth / 2 - 130, innerHeight / 2 - 100));
  if (type === 'build' || type === 'frame') select(id); else select(null);
  if (type === 'build') setTimeout(() => $('#f-src')?.focus(), 60); else if (type !== 'frame') editText(id, true);
}));
$('#attach-btn').onclick = () => $('#attach-input').click();
$('#attach-input').onchange = (e) => { addFiles([...e.target.files], toWorld(innerWidth / 2 - 150, innerHeight / 2 - 100)); e.target.value = ''; };
$('#title').addEventListener('change', (e) => send({ op: 'meta', set: { title: e.target.value.trim() || 'Game Canvas' } }));
$('#title').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
$('#zoom-in').onclick = () => zoomAt(innerWidth / 2, innerHeight / 2, view.z * 1.2);
$('#zoom-out').onclick = () => zoomAt(innerWidth / 2, innerHeight / 2, view.z / 1.2);
$('#fit').onclick = () => fitAll();
$('#arrange').onclick = () => arrangeNodes();
$('#inbox').onclick = () => { const u = unreadItems()[0]; if (u) openNode(u.node); };
$('#help-btn').onclick = () => openPop('help');
$('#files-btn').onclick = () => openPop('files');
$('#send-btn').onclick = () => { openPop('send'); setTimeout(() => $('#send-text').focus(), 30); };

function closePops() { $$('.pop').forEach((p) => (p.hidden = true)); }
function openPop(name) {
  const p = $('#pop-' + name), was = !p.hidden;
  closePops();
  if (was) return;
  p.hidden = false;
  if (name === 'files') { loadSaves(); $('#save-name').focus(); }
  if (name === 'send') $('#send-text').focus();
}
$$('.pop').forEach((p) => { p.addEventListener('pointerdown', (e) => e.stopPropagation()); p.addEventListener('keydown', (e) => e.stopPropagation()); });

$('#send-go').onclick = async () => {
  await send({ op: 'ping', text: $('#send-text').value.trim() });
  $('#send-text').value = ''; closePops();
  toast(agent.listening ? 'Sent to the agent.' : 'Saved, but no agent is listening. Tell it “check the canvas” in chat.', 'user');
};
$('#send-text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#send-go').click(); });

async function loadSaves() {
  const list = $('#saves-list');
  list.replaceChildren(h('div', { class: 'dim' }, 'Loading…'));
  const { saves } = await (await fetch('/api/saves')).json();
  list.replaceChildren(...(saves.length ? saves.map((s) => h('div', { class: 'save-row' },
    h('span', { class: 'sn', title: s.file }, s.name),
    h('span', { class: 'sm' }, `${s.nodes} nodes · ${new Date(s.savedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`),
    h('button', { onclick: () => loadCanvas({ name: s.name }, s.name) }, 'Load'))) : [h('div', { class: 'dim' }, 'No snapshots yet.')]));
}
async function loadCanvas(body, label) {
  const r = await fetch('/api/load', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, author: 'user' }) });
  if (!r.ok) return toast('Load failed: ' + esc((await r.json()).error), 'user');
  closePops(); selected.clear(); playing.clear();
  toast(`Loaded “${esc(label)}”. The previous canvas was kept as “autosave-before-load”.`, 'user');
  setTimeout(() => fitAll(), 120);
}
$('#save-go').onclick = async () => {
  const r = await fetch('/api/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: $('#save-name').value }) });
  const { name } = await r.json();
  $('#save-name').value = '';
  toast(`Saved “${esc(name)}” to gamecanvas/saves/`, 'user');
  loadSaves();
};
$('#save-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#save-go').click(); });
$('#export-btn').onclick = () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: (state.meta.title || 'canvas').replace(/[^\w-]+/g, '-') + '.json' });
  document.body.append(a); a.click(); a.remove();
};
$('#import-btn').onclick = () => $('#import-input').click();
$('#import-input').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try { const data = JSON.parse(await f.text()); if (!Array.isArray(data.nodes)) throw new Error('not a canvas file'); loadCanvas({ state: data }, f.name); }
  catch (err) { toast('Import failed: ' + esc(err.message), 'user'); }
};

// ---------------- boot ----------------
(async () => {
  try { info = await (await fetch('/api/state')).json(); } catch {}
  try { const v = JSON.parse(localStorage.getItem(viewKey())); if (v && isFinite(v.z)) view = v; } catch {}
  applyView();
  connect();
})();
addEventListener('resize', () => applyView());
