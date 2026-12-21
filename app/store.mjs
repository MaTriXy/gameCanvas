// Shared data layer for Game Canvas. Used by the server and the CLI.
// All canvas data for a project lives in <project>/gamecanvas/:
//   canvas.json   the live canvas (nodes, edges, comments, meta)
//   assets/       every file dropped or attached (images, video, audio, docs)
//   saves/        named snapshots (JSON) you can load back
//   events.jsonl  append-only log of every change (who did what)
//   agent.json    the agent's read cursor (which events it has already seen)
//   server.json   port/pid of the running server
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIRNAME = 'gamecanvas';

export function findDataDir(start = process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    const cand = path.join(dir, DATA_DIRNAME);
    if (fs.existsSync(path.join(cand, 'canvas.json'))) return cand;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return path.join(path.resolve(start), DATA_DIRNAME);
}

export const rid = (p) => p + '_' + crypto.randomBytes(4).toString('hex').slice(0, 6);

const EXT_KIND = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico'],
  video: ['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv'],
  audio: ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'aac'],
  pdf: ['pdf'],
  text: ['txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'js', 'mjs', 'ts', 'html', 'htm', 'css', 'lua', 'py', 'yaml', 'yml', 'xml', 'gd', 'cs', 'c', 'cpp', 'h', 'ini', 'toml', 'log', 'dg', 'gzc'],
};
export function fileKind(name = '') {
  const ext = String(name).split('.').pop().toLowerCase();
  for (const [k, list] of Object.entries(EXT_KIND)) if (list.includes(ext)) return k;
  return 'file';
}

export const MIME = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
  csv: 'text/plain; charset=utf-8', lua: 'text/plain; charset=utf-8', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif', ico: 'image/x-icon', mp4: 'video/mp4', webm: 'video/webm',
  mov: 'video/quicktime', m4v: 'video/mp4', ogv: 'video/ogg', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac', pdf: 'application/pdf', wasm: 'application/wasm', glb: 'model/gltf-binary',
  gltf: 'model/gltf+json', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
};
export const mimeOf = (p) => MIME[String(p).split('.').pop().toLowerCase()] || 'application/octet-stream';

export const NODE_TYPES = ['note', 'task', 'question', 'image', 'file', 'build', 'frame'];
const DEFAULT_SIZE = {
  note: [260, 0], task: [240, 0], question: [280, 0], image: [300, 0], file: [300, 0], build: [420, 0], frame: [640, 420],
};

function blankState() {
  const now = Date.now();
  return { version: 1, seq: 0, meta: { title: 'Game Canvas', createdAt: now, updatedAt: now }, nodes: [], edges: [] };
}

export class Store {
  constructor(dataDir) {
    this.dir = path.resolve(dataDir);
    this.projectDir = path.dirname(this.dir);
    this.file = path.join(this.dir, 'canvas.json');
    this.eventsFile = path.join(this.dir, 'events.jsonl');
    this.assetsDir = path.join(this.dir, 'assets');
    this.savesDir = path.join(this.dir, 'saves');
    for (const d of [this.dir, this.assetsDir, this.savesDir]) fs.mkdirSync(d, { recursive: true });
    this.load();
  }

  load() {
    if (fs.existsSync(this.file)) {
      try { this.state = normalize(JSON.parse(fs.readFileSync(this.file, 'utf8'))); }
      catch (e) { throw new Error(`canvas.json is not valid JSON (${e.message}). Fix or delete ${this.file}`); }
    } else {
      this.state = blankState();
      this.save();
    }
    return this.state;
  }

  save() {
    this.state.meta.updatedAt = Date.now();
    const tmp = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
    this.lastWrite = fs.statSync(this.file).mtimeMs;
  }

  node(id) { return this.state.nodes.find((n) => n.id === id); }

  // Apply a batch of ops. Returns { seq, results, events }.
  apply(ops, author = 'user') {
    if (!Array.isArray(ops)) ops = [ops];
    author = author === 'agent' ? 'agent' : 'user';
    const results = [];
    const events = [];
    const seq = ++this.state.seq;
    for (const op of ops) {
      const { result, event } = this.applyOne(op, author);
      results.push(result);
      if (event) events.push({ seq, ts: Date.now(), author, ...event });
    }
    this.save();
    if (events.length) fs.appendFileSync(this.eventsFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return { seq, results, events };
  }

  applyOne(op, author) {
    const S = this.state;
    const now = Date.now();
    switch (op.op) {
      case 'add': {
        const n = { ...(op.node || {}) };
        n.type = NODE_TYPES.includes(n.type) ? n.type : 'note';
        n.id = n.id && !this.node(n.id) ? n.id : rid('n');
        const [dw, dh] = DEFAULT_SIZE[n.type];
        n.title ??= ''; n.text ??= '';
        n.x = Math.round(Number(n.x) || 0); n.y = Math.round(Number(n.y) || 0);
        n.w = Math.round(Number(n.w) || dw); if (!n.h && dh) n.h = dh;
        if (n.type === 'file' && n.file && !n.kind) n.kind = fileKind(n.file);
        if (n.type === 'task' && !n.status) n.status = 'todo';
        if (n.type === 'question' && !n.status) n.status = 'open';
        n.comments = Array.isArray(n.comments) ? n.comments : [];
        n.author ??= author; n.createdAt ??= now; n.updatedAt = now;
        S.nodes.push(n);
        return { result: n.id, event: { op: 'add', id: n.id, type: n.type, title: n.title } };
      }
      case 'update': {
        const n = this.node(op.id);
        if (!n) return { result: null };
        const set = { ...(op.set || {}) };
        delete set.id; delete set.comments; delete set.author; delete set.createdAt;
        if (op.append) set.text = (n.text ? n.text + '\n' : '') + op.append;
        const keys = Object.keys(set).filter((k) => JSON.stringify(n[k]) !== JSON.stringify(set[k]));
        if (!keys.length) return { result: n.id };
        for (const k of keys) {
          if (set[k] === null) delete n[k];
          else n[k] = ['x', 'y', 'w', 'h'].includes(k) ? Math.round(Number(set[k])) : set[k];
        }
        if (set.file && n.type === 'file') n.kind = fileKind(set.file);
        n.updatedAt = now;
        const geomOnly = keys.every((k) => ['x', 'y', 'w', 'h'].includes(k));
        return { result: n.id, event: { op: geomOnly ? 'move' : 'update', id: n.id, keys, title: n.title } };
      }
      case 'delete': {
        const n = this.node(op.id);
        if (!n) return { result: null };
        S.nodes = S.nodes.filter((x) => x.id !== op.id);
        S.edges = S.edges.filter((e) => e.from !== op.id && e.to !== op.id);
        return { result: op.id, event: { op: 'delete', id: op.id, type: n.type, title: n.title } };
      }
      case 'link': {
        if (!this.node(op.from) || !this.node(op.to) || op.from === op.to) return { result: null };
        const dup = S.edges.find((e) => e.from === op.from && e.to === op.to);
        if (dup) return { result: dup.id };
        const e = { id: op.edgeId && !S.edges.some((x) => x.id === op.edgeId) ? op.edgeId : rid('e'), from: op.from, to: op.to, label: op.label || '', author };
        S.edges.push(e);
        return { result: e.id, event: { op: 'link', id: e.id, from: e.from, to: e.to, label: e.label } };
      }
      case 'unlink': {
        const e = S.edges.find((x) => x.id === op.id);
        if (!e) return { result: null };
        S.edges = S.edges.filter((x) => x.id !== op.id);
        return { result: op.id, event: { op: 'unlink', id: op.id, from: e.from, to: e.to } };
      }
      case 'label': {
        const e = S.edges.find((x) => x.id === op.id);
        if (!e) return { result: null };
        e.label = op.label || '';
        return { result: e.id, event: { op: 'label', id: e.id, from: e.from, to: e.to, label: e.label } };
      }
      case 'comment': {
        const n = this.node(op.id);
        if (!n || !String(op.text || '').trim()) return { result: null };
        const c = { id: rid('c'), author, text: String(op.text), ts: now, seq: S.seq, resolved: false };
        n.comments.push(c); n.updatedAt = now;
        return { result: c.id, event: { op: 'comment', id: n.id, comment: c.id, text: c.text, title: n.title } };
      }
      case 'resolve': {
        const n = this.node(op.id);
        const c = n?.comments.find((x) => x.id === op.comment);
        if (!c) return { result: null };
        c.resolved = op.resolved !== false; n.updatedAt = now;
        return { result: c.id, event: { op: c.resolved ? 'resolve' : 'reopen', id: n.id, comment: c.id, title: n.title } };
      }
      case 'uncomment': {
        const n = this.node(op.id);
        if (!n) return { result: null };
        n.comments = n.comments.filter((x) => x.id !== op.comment);
        return { result: op.comment, event: { op: 'uncomment', id: n.id, comment: op.comment } };
      }
      case 'meta': {
        Object.assign(S.meta, op.set || {});
        return { result: true, event: { op: 'meta', keys: Object.keys(op.set || {}) } };
      }
      case 'ping': {
        return { result: true, event: { op: 'ping', text: String(op.text || '') } };
      }
      default:
        return { result: null };
    }
  }

  // ---- assets ----
  saveAsset(buf, originalName = 'file') {
    const base = path.basename(originalName).replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '-').slice(-80) || 'file';
    const name = crypto.randomBytes(3).toString('hex') + '-' + base;
    fs.writeFileSync(path.join(this.assetsDir, name), buf);
    return 'assets/' + name;
  }
  absAsset(rel) { return rel ? path.join(this.dir, rel) : ''; }

  // ---- events ----
  readEvents(since = 0) {
    if (!fs.existsSync(this.eventsFile)) return [];
    return fs.readFileSync(this.eventsFile, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.seq > since);
  }

  // ---- saves (snapshots) ----
  listSaves() {
    return fs.readdirSync(this.savesDir).filter((f) => f.endsWith('.json')).map((f) => {
      const st = fs.statSync(path.join(this.savesDir, f));
      let nodes = 0; try { nodes = JSON.parse(fs.readFileSync(path.join(this.savesDir, f), 'utf8')).nodes.length; } catch {}
      return { name: f.replace(/\.json$/, ''), file: 'saves/' + f, savedAt: st.mtimeMs, nodes };
    }).sort((a, b) => b.savedAt - a.savedAt);
  }
  saveSnapshot(name) {
    name = String(name || '').trim().replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '-') || 'canvas-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    fs.writeFileSync(path.join(this.savesDir, name + '.json'), JSON.stringify({ ...this.state, savedAs: name }, null, 2));
    return name;
  }
  // Replace the live canvas with a snapshot (by save name) or a raw state object.
  loadSnapshot(nameOrState, author = 'user') {
    let data = nameOrState;
    if (typeof nameOrState === 'string') {
      const f = path.join(this.savesDir, path.basename(nameOrState).replace(/\.json$/, '') + '.json');
      if (!fs.existsSync(f)) throw new Error('No save named ' + nameOrState);
      data = JSON.parse(fs.readFileSync(f, 'utf8'));
    }
    // keep the current canvas recoverable
    this.saveSnapshot('autosave-before-load');
    const seq = this.state.seq + 1;
    this.state = normalize(data);
    this.state.seq = seq;
    delete this.state.savedAs;
    this.save();
    const ev = { seq, ts: Date.now(), author, op: 'load', title: typeof nameOrState === 'string' ? nameOrState : 'imported JSON', nodes: this.state.nodes.length };
    fs.appendFileSync(this.eventsFile, JSON.stringify(ev) + '\n');
    return { seq, events: [ev] };
  }
}

function normalize(s) {
  const b = blankState();
  s = s && typeof s === 'object' ? s : {};
  return {
    version: 1,
    seq: Number(s.seq) || 0,
    meta: { ...b.meta, ...(s.meta || {}) },
    nodes: (Array.isArray(s.nodes) ? s.nodes : []).filter((n) => n && n.id).map((n) => ({ comments: [], ...n })),
    edges: (Array.isArray(s.edges) ? s.edges : []).filter((e) => e && e.id && e.from && e.to),
  };
}
