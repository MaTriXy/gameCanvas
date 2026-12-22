// Auto-arrange for Game Canvas. Used by the canvas page (window.GCLayout) and the CLI (require).
// Reads left to right: each connected group becomes a tree where a node's continuation sits on
// the same row and new branches go below it. Unconnected nodes are laid out in rows underneath.
(function (root) {
  'use strict';

  // nodes: [{ id, x, y, w, h, top, branch }]   top = room needed above the node (branch banner, badge)
  // edges: [{ from, to }]
  // returns Map id -> { x, y }
  function arrange(nodes, edges, opts = {}) {
    const GX = opts.gapX ?? 110, GY = opts.gapY ?? 48, GC = opts.gapGroup ?? 150;
    const pos = new Map();
    if (!nodes.length) return pos;
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const out = new Map(), inn = new Map();
    for (const n of nodes) { out.set(n.id, []); inn.set(n.id, []); }
    for (const e of edges) {
      if (!byId.has(e.from) || !byId.has(e.to) || e.from === e.to) continue;
      out.get(e.from).push(e.to); inn.get(e.to).push(e.from);
    }
    const byPos = (a, b) => (Math.abs(a.y - b.y) > 40 ? a.y - b.y : a.x - b.x);
    // how many nodes can be reached from each node: the longest line of work is the main one
    const reach = new Map();
    for (const n of nodes) {
      const seen = new Set([n.id]); const st = [n.id];
      while (st.length) for (const o of out.get(st.pop())) if (!seen.has(o)) { seen.add(o); st.push(o); }
      reach.set(n.id, seen.size - 1);
    }
    // children: the continuation first (no new branch, same kind as the parent, leads further),
    // then new branches, then side notes; ties keep their current order
    const childOrder = (p) => (a, b) => (!!a.branch - !!b.branch) || ((a.type !== p.type) - (b.type !== p.type))
      || (reach.get(b.id) - reach.get(a.id)) || byPos(a, b);
    const rootOrder = (a, b) => (reach.get(b.id) - reach.get(a.id)) || (!!b.branch - !!a.branch) || byPos(a, b);

    // connected groups
    const group = new Map(); const groups = [];
    for (const n of nodes) {
      if (group.has(n.id)) continue;
      const g = []; const stack = [n.id]; group.set(n.id, groups.length);
      while (stack.length) {
        const id = stack.pop(); g.push(byId.get(id));
        for (const o of [...out.get(id), ...inn.get(id)]) if (!group.has(o)) { group.set(o, groups.length); stack.push(o); }
      }
      groups.push(g);
    }
    const linked = groups.filter((g) => g.length > 1).sort((a, b) => byPos(a.slice().sort(byPos)[0], b.slice().sort(byPos)[0]));
    const loose = groups.filter((g) => g.length === 1).map((g) => g[0]).sort(byPos);

    const ox = opts.origin?.x ?? Math.min(...nodes.map((n) => n.x));
    let cy = opts.origin?.y ?? Math.min(...nodes.map((n) => n.y - (n.top || 0)));
    let widest = 0;

    for (const g of linked) {
      // spanning tree, breadth first from the nodes nothing points to
      const kids = new Map(g.map((n) => [n.id, []]));
      const depth = new Map();
      const seen = new Set();
      const roots = [];
      const feeders = [];   // nodes that only point into the tree (a reference image -> a build)
      const grow = (start) => {
        roots.push(start); seen.add(start.id); depth.set(start.id, 0);
        const q = [start.id];
        while (q.length) {
          const id = q.shift();
          const p = byId.get(id);
          const ch = out.get(id).filter((c) => !seen.has(c)).map((c) => byId.get(c)).sort(childOrder(p));
          for (const c of ch) { seen.add(c.id); depth.set(c.id, depth.get(id) + 1); kids.get(id).push(c.id); q.push(c.id); }
        }
      };
      const starts = g.filter((n) => !inn.get(n.id).length).sort(rootOrder);
      for (const r of starts) {
        if (seen.has(r.id)) continue;
        if (roots.length && out.get(r.id).every((c) => seen.has(c))) { feeders.push(r); seen.add(r.id); continue; }
        grow(r);
      }
      for (const n of g.slice().sort(rootOrder)) if (!seen.has(n.id)) grow(n);   // loops
      // a feeder sits one column left of the first node it points to
      for (const f of feeders) { depth.set(f.id, Math.max(0, Math.min(...out.get(f.id).map((c) => depth.get(c))) - 1)); }

      const colW = [];
      for (const n of g) { const d = depth.get(n.id); colW[d] = Math.max(colW[d] || 0, n.w); }
      const colX = [ox];
      for (let d = 1; d < colW.length; d++) colX[d] = colX[d - 1] + colW[d - 1] + GX;
      widest = Math.max(widest, colX[colW.length - 1] + colW[colW.length - 1] - ox);

      const colBottom = [];
      // returns the bottom of the subtree
      // a node and its first child share a row, so the row is as low as the tallest banner on it
      const chainLift = (id) => Math.max(byId.get(id).top || 0, kids.get(id).length ? chainLift(kids.get(id)[0]) : 0);
      const place = (id, top, rowLift = 0) => {
        const n = byId.get(id), k = kids.get(id);
        const lift = Math.max(rowLift, chainLift(id));
        const y = top + lift;
        pos.set(id, { x: colX[depth.get(id)], y });
        colBottom[depth.get(id)] = Math.max(colBottom[depth.get(id)] ?? -Infinity, y + n.h);
        let bottom = y + n.h;
        let childTop = top;
        k.forEach((c, i) => { childTop = place(c, childTop, i === 0 ? lift : 0) + GY; });
        if (k.length) bottom = Math.max(bottom, childTop - GY);
        return bottom;
      };
      const groupTop = cy;
      for (const r of roots) cy = place(r.id, cy) + GY;
      for (const f of feeders) {   // under whatever is already in its column
        const d = depth.get(f.id);
        const y = Math.max(colBottom[d] ?? groupTop - GY, groupTop - GY) + GY + (f.top || 0);
        pos.set(f.id, { x: colX[d], y });
        colBottom[d] = y + f.h;
        cy = Math.max(cy, y + f.h + GY);
      }
      cy += GC - GY;
    }

    // unconnected nodes: rows, as wide as the widest group
    const rowW = Math.max(widest, opts.minRowWidth ?? 1300);
    let x = ox, rowH = 0;
    for (const n of loose) {
      if (x > ox && x + n.w - ox > rowW) { x = ox; cy += rowH + GY; rowH = 0; }
      pos.set(n.id, { x, y: cy + (n.top || 0) });
      x += n.w + GX * 0.6;
      rowH = Math.max(rowH, n.h + (n.top || 0));
    }
    for (const p of pos.values()) { p.x = Math.round(p.x); p.y = Math.round(p.y); }
    return pos;
  }

  // Which nodes to arrange: frames and what sits inside them keep their place.
  function arrangeable(nodes, sizeOf) {
    const frames = nodes.filter((n) => n.type === 'frame');
    const inFrame = (n) => frames.some((f) => {
      const s = sizeOf(n), cx = n.x + s.w / 2, cy = n.y + Math.min(s.h, 80) / 2;
      return cx > f.x && cx < f.x + (f.w || 640) && cy > f.y && cy < f.y + (f.h || 420);
    });
    return { frames, free: nodes.filter((n) => n.type !== 'frame' && !inFrame(n)) };
  }

  const api = { arrange, arrangeable };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCLayout = api;
})(typeof window !== 'undefined' ? window : globalThis);
