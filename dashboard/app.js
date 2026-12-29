// Contagion Protocol dashboard.
//
// Pure observer + command sender: it renders whatever the aggregator's
// observability stream says and sends control-plane commands through the
// aggregator's proxy. It never computes game logic. It shows the game as a
// player sees it; the admin view adds the secretly infected nodes and the
// details of a clicked node.

// How to read this file, top to bottom:
//   1. constants and the `state` object (everything the page remembers)
//   2. layout: where each node goes on the map
//   3. graph: drawing the SVG (links, nodes) and updating it
//   4. inspector: the admin strip with one node's details
//   5. header, tools and end screen
//   6. bulletin: the news feed on the bottom left
//   7. moving packets and speech bubbles (pure decoration)
//   8. websocket: where the data comes in. Start here if you want to follow
//      the flow: connect() -> onmessage -> state changes -> markDirty() ->
//      one repaint every 250 ms
//   9. controls: speed, trust slider, snipe/cure drag, bulletin resize
//
// The rule behind it all: the page only shows what it is told. Every number
// comes from the aggregator, nothing here decides who is infected.

const SVG_NS = "http://www.w3.org/2000/svg";
let W = 1000;                // canvas width: follows the map panel's shape (fitCanvas)
const H = 640;
const R = 22;                 // node radius
const MAX_EVENTS = 5000;      // kept in memory to rebuild the bulletin
const BASE_TICK_MS = 5000;    // "1×" speed
const MAX_ROWS = 600;         // rendered in the bulletin
const STALE_S = 4;            // node_status older than this = node looks stuck

// The whole memory of the page. Websocket messages write into it, the
// render functions read from it. When a new game starts the aggregator
// sends a fresh snapshot and most of this is replaced.
const state = {
  topology: null,
  neighbors: {},     // id -> [ids]
  nodeStates: {},    // id -> {state, ts}
  status: {},        // id -> latest node_status event
  // counters the aggregator works out from all the events: who infected
  // whom, how many couriers died at each node (the X badge), how many alerts
  // were raised about each node (the ! badge)
  debug: { infected_by: {}, death_points: {}, anomalies_about: {}, alerts_about: {}, run_outcomes: {} },
  gameStatus: {},
  positions: {},
  selected: null,
  events: [],
  dirty: false,
  // the admin view adds only the secretly infected nodes and a details
  // panel for a clicked node; everything else is the player's view
  admin: false,
  // one-shot pop-ups already shown in this game
  shown: {},
  alertCounts: {},  // alerts seen per node this game, for the headlines
  worriedUntil: {},  // node -> time until which its face looks worried
  lastTick: {},      // node -> last tick seen, to animate its heartbeats
};

// Shortcut for getElementById, and every element we touch, looked up once
// at load so the rest of the code doesn't search the page again.
const $ = (id) => document.getElementById(id);
const els = {
  svg: $("graph-svg"), graph: $("graph"),
  statRuns: $("stat-runs"),
  ws: $("ws-indicator"), banner: $("banner"),
  startTrustSlider: $("start-trust-slider"), startTrustValue: $("start-trust-value"),
  optAdmin: $("opt-admin"), viewName: $("view-name"),
  toasts: $("toasts"),
  pvPause: $("pv-pause"), pvRestart: $("pv-restart"), pvTrust: $("pv-trust"), pvTrustValue: $("pv-trust-value"),
  toolSnipe: $("tool-snipe"), toolSnipeLabel: $("tool-snipe-label"),
  toolCure: $("tool-cure"), toolCureLabel: $("tool-cure-label"),
  reticle: $("reticle"), pin: $("bulletin-pin"), logPanel: $("log-panel"), pauseSign: $("pause-sign"),
  endScreen: $("end-screen"), endTitle: $("end-title"), endScore: $("end-score"),
  endChart: $("end-chart"), endReveal: $("end-reveal"),
  strip: { cure: $("strip-cure"), cureFill: $("strip-cure-fill"), tick: $("strip-tick") },
  startTrustExplain: $("start-trust-explain"),
  btnStart: $("btn-start"),
  speedButtons: document.querySelectorAll(".speed-group button"),
  startOverlay: $("start-overlay"), startInfo: $("start-info"),
  inspector: $("inspector"),
  log: $("log"),
};

// everything that ends up in innerHTML goes through esc(): event fields come
// from POST /events, which anyone who can reach the aggregator can call
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// "node-07" -> "07", for labels
const short = (id) => esc(id ? String(id).replace("node-", "") : "?");
// a small coloured label with a state name, e.g. OVERT
const tag = (s) => `<span class="tag ${esc(s)}">${esc(s)}</span>`;
// the real state of a node (what the admin sees)
const nodeState = (id) => state.nodeStates[id]?.state || "HEALTHY";
// What the current view may show: to a player a hidden infection looks
// exactly like a healthy node (zombies, cured and dead are visible to all).
const shownState = (id) => {
  const s = nodeState(id);
  return !state.admin && s === "INCUBATING" ? "HEALTHY" : s;
};
// patient zero is a secret too, so only the admin view gets to know it
const isPZ = (id) => state.admin && id === state.topology?.patient_zero;

// -- layout (force-directed, computed once per topology) ------------------

// Give the canvas the shape of the map panel, so a wide screen gets a wide
// network instead of a tall one with empty bands at the sides. Also measure,
// in canvas units, how far the floating bulletin reaches into the map.
function fitCanvas() {
  const r = els.graph.getBoundingClientRect();
  if (r.width < 50 || r.height < 50) return;
  W = Math.round(Math.min(2400, Math.max(900, H * r.width / r.height)));
  const b = els.logPanel.getBoundingClientRect();
  state.bulletinPad = b.width > 0 ? (b.right - r.left) * (W / r.width) + 20 : null;
}

// Returns { nodeId: {x, y} } in canvas units.
function layout(topology) {
  const ids = topology.nodes.map((n) => n.id);
  const idx = Object.fromEntries(ids.map((id, i) => [id, i]));
  const edges = topology.edges.map(([a, b]) => [idx[a], idx[b]]);
  // the bulletin floats over the bottom-left corner, so the network keeps
  // to the right of it
  const padX = 70, padLeft = state.bulletinPad ?? 380, padTop = 90, padBottom = 80;
  const box = { left: padLeft, right: W - padX, top: padTop, bottom: H - padBottom };

  // The game's map is drawn by hand: each node has its place (x, y from 0
  // to 1). Only a topology without positions (a generated one, e.g. for the
  // analysis runs) gets a computed layout.
  if (topology.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))) {
    const pos = {};
    for (const n of topology.nodes) {
      pos[n.id] = { x: box.left + n.x * (box.right - box.left), y: box.top + n.y * (box.bottom - box.top) };
    }
    return pos;
  }

  // A force layout lands in a different arrangement depending on where it
  // starts, and some arrangements tangle the links in the middle. Try a few
  // starts (seeded, so the map is the same on every reload; 64 take about
  // 0.1 s for 25 nodes) and keep the one
  // whose links cross least and run through other nodes least.
  let best = null;
  for (let attempt = 0; attempt < 64; attempt++) {
    const pts = forceLayout(ids.length, edges, attempt);
    fitToBox(pts, box);
    for (let round = 0; round < 4; round++) {
      spreadOut(pts, box);
      if (!pushOffLinks(pts, edges, box)) break;
    }
    const score = linkScore(pts, edges);
    if (!best || score < best.score) best = { pts, score };
  }
  const pos = {};
  ids.forEach((id, i) => { pos[id] = { x: best.pts[i].x, y: best.pts[i].y }; });
  return pos;
}

// A tiny random number generator that gives the same numbers for the same
// seed (Math.random can't be seeded). Only the force layout uses it, so the
// same network always gets the same picture.
function seededRandom(seed) {
  let t = seed * 0x9e3779b9 + 0x6d2b79f5;
  return () => {
    t = (t + 0x6d2b79f5) | 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

// Repulsion between all nodes, springs along links, a weak pull to the
// centre. Attempt 0 starts from a ring, the others from random spots.
function forceLayout(n, edges, attempt) {
  const rnd = seededRandom(attempt + 1);
  const arr = Array.from({ length: n }, (_, i) => {
    if (attempt === 0) {
      const a = (2 * Math.PI * i) / n;
      return { x: W / 2 + 250 * Math.cos(a), y: H / 2 + 250 * Math.sin(a), vx: 0, vy: 0 };
    }
    return { x: W / 2 + (rnd() - 0.5) * 600, y: H / 2 + (rnd() - 0.5) * 600, vx: 0, vy: 0 };
  });
  for (let iter = 0; iter < 300; iter++) {
    for (let i = 0; i < n; i++) {
      let fx = 0, fy = 0;
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const dx = arr[i].x - arr[j].x, dy = arr[i].y - arr[j].y;
        const d2 = Math.max(dx * dx + dy * dy, 40), d = Math.sqrt(d2);
        fx += (dx / d) * (40000 / d2);
        fy += (dy / d) * (40000 / d2);
      }
      arr[i].vx = (arr[i].vx + fx + (W / 2 - arr[i].x) * 0.002) * 0.6;
      arr[i].vy = (arr[i].vy + fy + (H / 2 - arr[i].y) * 0.002) * 0.6;
    }
    for (const [a, b] of edges) {
      const dx = arr[b].x - arr[a].x, dy = arr[b].y - arr[a].y;
      const d = Math.max(Math.hypot(dx, dy), 1), f = (d - 140) * 0.02;
      arr[a].vx += (dx / d) * f; arr[a].vy += (dy / d) * f;
      arr[b].vx -= (dx / d) * f; arr[b].vy -= (dy / d) * f;
    }
    arr.forEach((p) => { p.x += p.vx; p.y += p.vy; });
  }
  return arr;
}

// Stretch the points so they fill the box exactly (keeps the shape).
function fitToBox(pts, box) {
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  for (const p of pts) {
    p.x = ((p.x - minX) / Math.max(maxX - minX, 1)) * (box.right - box.left) + box.left;
    p.y = ((p.y - minY) / Math.max(maxY - minY, 1)) * (box.bottom - box.top) + box.top;
  }
}

// Distance from point p to the segment a-b.
function segmentDistance(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return { d: Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy), t };
}

const LINK_CLEARANCE = R + 12;

// A link drawn through a node it doesn't belong to looks like it connects
// to that node. Slide such nodes sideways off the link.
function pushOffLinks(pts, edges, box) {
  let moved = false;
  for (const [a, b] of edges) {
    const A = pts[a], B = pts[b];
    for (let i = 0; i < pts.length; i++) {
      if (i === a || i === b) continue;
      const p = pts[i], { d, t } = segmentDistance(p, A, B);
      if (d >= LINK_CLEARANCE || t <= 0 || t >= 1) continue;
      moved = true;
      // perpendicular to the link, on whichever side the node already is
      let nx = -(B.y - A.y), ny = B.x - A.x;
      const nl = Math.hypot(nx, ny) || 1;
      nx /= nl; ny /= nl;
      if ((p.x - A.x) * nx + (p.y - A.y) * ny < 0) { nx = -nx; ny = -ny; }
      const push = LINK_CLEARANCE - d + 2;
      p.x = Math.min(box.right, Math.max(box.left, p.x + nx * push));
      p.y = Math.min(box.bottom, Math.max(box.top, p.y + ny * push));
    }
  }
  return moved;
}

// True if segment a-b crosses segment c-d. `side` says on which side of a
// line a point is; two segments cross when each one has the other's ends on
// opposite sides.
function linksCross(a, b, c, d) {
  const side = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
}

// Lower is cleaner: crossings, plus links through other nodes (worse),
// plus overlapping nodes (worst).
function linkScore(pts, edges) {
  let score = 0;
  for (let i = 0; i < edges.length; i++) {
    const [a, b] = edges[i];
    for (let j = i + 1; j < edges.length; j++) {
      const [c, d] = edges[j];
      if (a === c || a === d || b === c || b === d) continue;
      if (linksCross(pts[a], pts[b], pts[c], pts[d])) score += 1;
    }
    for (let k = 0; k < pts.length; k++) {
      if (k !== a && k !== b && segmentDistance(pts[k], pts[a], pts[b]).d < LINK_CLEARANCE) score += 4;
    }
  }
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      if (Math.abs(pts[i].x - pts[j].x) < 2 * R + 24 && Math.abs(pts[i].y - pts[j].y) < 2 * R + 36) score += 10;
    }
  }
  return score;
}

// Fitting the force layout into the box can squeeze nodes together, more so
// the bigger the network. Push apart any two nodes whose footprints (the dot
// plus the two text lines under it) overlap, keeping everyone inside the box.
function spreadOut(points, box) {
  const gapX = 2 * R + 24, gapY = 2 * R + 36;
  for (let iter = 0; iter < 400; iter++) {
    let moved = false;
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const a = points[i], b = points[j];
        const dx = b.x - a.x, dy = b.y - a.y;
        const overlapX = gapX - Math.abs(dx), overlapY = gapY - Math.abs(dy);
        if (overlapX <= 0 || overlapY <= 0) continue;
        moved = true;
        // separate along the axis that needs the smaller push
        if (overlapX / gapX < overlapY / gapY) {
          const s = (dx >= 0 ? 1 : -1) * overlapX / 2;
          a.x -= s; b.x += s;
        } else {
          const s = (dy >= 0 ? 1 : -1) * overlapY / 2;
          a.y -= s; b.y += s;
        }
      }
    }
    for (const p of points) {
      p.x = Math.min(box.right, Math.max(box.left, p.x));
      p.y = Math.min(box.bottom, Math.max(box.top, p.y));
    }
    if (!moved) break;
  }
}

// -- graph ------------------------------------------------------------------

// The SVG is split into layers (<g> groups) drawn in this order, so packets
// go over links, nodes over packets, and speech bubbles over everything.
const layers = {};
const nodeEls = {};   // id -> {circle, sub, badges, title, face}
const halfEls = {};   // "a|b" -> line from a towards the midpoint with b

// Create an SVG element with its attributes and (optionally) attach it.
// SVG elements need createElementNS, plain createElement won't draw them.
function svgEl(name, attrs, parent) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  if (parent) parent.appendChild(el);
  return el;
}

// Draw the whole map from scratch: called when a game loads, the window is
// resized or the view changes. During play only updateNode() runs, which
// changes classes and text on the elements made here.
function renderGraph() {
  const svg = els.svg;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = "";
  for (const name of ["edges", "paths", "fx", "nodes", "bubbles"]) layers[name] = svgEl("g", {}, svg);

  // Long links (the network's shortcuts) cross the map, often through the
  // middle: draw them fainter so the local links around each node read first.
  const linkLen = ([a, b]) => Math.hypot(state.positions[a].x - state.positions[b].x, state.positions[a].y - state.positions[b].y);
  const lens = state.topology.edges.map(linkLen).sort((x, y) => x - y);
  const longLink = 1.5 * (lens[lens.length >> 1] || 0);
  for (const edge of state.topology.edges) {
    const [a, b] = edge;
    const pa = state.positions[a], pb = state.positions[b];
    const mx = (pa.x + pb.x) / 2, my = (pa.y + pb.y) / 2;
    const long = linkLen(edge) > longLink ? " long" : "";
    // every link is drawn as two halves, one per end, because each node has
    // its own opinion of the link (its trust and whether it uses TCP or UDP)
    halfEls[`${a}|${b}`] = svgEl("line", { class: `half unknown${long}`, x1: pa.x, y1: pa.y, x2: mx, y2: my }, layers.edges);
    halfEls[`${b}|${a}`] = svgEl("line", { class: `half unknown${long}`, x1: pb.x, y1: pb.y, x2: mx, y2: my }, layers.edges);
  }

  for (const node of state.topology.nodes) {
    const id = node.id, p = state.positions[id];
    const g = svgEl("g", {}, layers.nodes);
    const circle = svgEl("circle", { cx: p.x, cy: p.y, r: R, class: "node-dot" }, g);
    circle.dataset.id = id;
    circle.addEventListener("click", () => {
      // the node talks back; in the admin view its details open below too
      if (state.admin) selectNode(id);
      const s = shownState(id);
      if (s !== "DEAD") say(id, quipText(s === "OVERT" ? "zombieIdle" : "poked"), { urgent: true });
    });
    const face = drawFace(g, id, p.x, p.y, R);
    const name = svgEl("text", { class: "node-name", x: p.x, y: p.y + R + 15 }, g);
    name.textContent = `${nodeName(id)} · ${short(id)}`;
    const sub = svgEl("text", { class: "node-sub", x: p.x, y: p.y + R + 28 }, g);
    const badges = svgEl("text", { class: "node-badges", x: p.x + R + 4, y: p.y - R + 2 }, g);
    const title = svgEl("title", {}, circle);
    nodeEls[id] = { circle, sub, badges, title, face };
  }
  for (const node of state.topology.nodes) updateNode(node.id);
}

// Bring one node's drawing up to date: colour (via the CSS class), face,
// the small text under the name, the X and ! badges, and its two halves of
// each link. Called for every node on each repaint, so it must stay cheap.
function updateNode(id) {
  const ne = nodeEls[id];
  if (!ne) return;
  const s = shownState(id);
  const st = state.status[id];
  // no status for a few seconds = the container is probably stuck or stopped
  const stale = st && (Date.now() / 1000 - st.ts) > STALE_S;
  // keep the aim highlight through the regular redraws
  const aimed = aim && aim.target === id ? ` target${aim.action === "cure" ? " cure-target" : ""}` : "";
  const selected = state.selected === id && state.admin ? " selected" : "";
  ne.circle.setAttribute("class", `node-dot ${s}${selected}${stale ? " stale" : ""}${aimed}`);

  setMood(ne.face, s === "OVERT" ? "zombie" : s === "DEAD" ? "dead" : s === "CURED" ? "cured"
    : (state.worriedUntil[id] || 0) > Date.now() ? "worried" : "happy");

  let sub = s === "OVERT" ? "zombie" : s.toLowerCase();
  if (s === "INCUBATING" && st?.hunting) sub += " · hunting!";
  else if (s === "INCUBATING" && st?.ticks_to_overt != null) sub += ` · overt in ${st.ticks_to_overt}t`;
  if (stale && state.admin) sub += " · no status!";
  ne.sub.textContent = sub;

  const d = state.debug;
  const parts = [];
  if (d.death_points[id]) parts.push(`✗${d.death_points[id]}`);
  if (d.alerts_about[id]) parts.push(`!${d.alerts_about[id]}`);
  ne.badges.textContent = parts.join(" ");
  ne.title.textContent = `${id} — ${s}${isPZ(id) ? " (patient zero)" : ""}`;

  // this node's own view of each link: its half of every edge
  if (st?.tiers) {
    for (const [nb, tier] of Object.entries(st.tiers)) {
      const half = halfEls[`${id}|${nb}`];
      if (!half) continue;
      half.classList.remove("unknown", "tcp", "udp");
      half.classList.add(s === "DEAD" ? "unknown" : tier);
      // more trust = a more solid line
      half.style.strokeOpacity = 0.35 + 0.65 * (st.trust?.[nb] ?? 0);
    }
  }
}

// A ring that grows out of a node and fades (the CSS does the animation).
function pulseNode(id) {
  const p = state.positions[id];
  if (!p) return;
  const c = svgEl("circle", { class: "pulse", cx: p.x, cy: p.y, r: R }, layers.fx);
  setTimeout(() => c.remove(), 850);
}

// Draw a courier's route over the map for 5 seconds (red if it got lost).
function highlightPath(path, failed) {
  const pts = path.map((id) => state.positions[id]).filter(Boolean);
  if (pts.length < 2) return;
  const pl = svgEl("polyline", { class: `path-hl${failed ? " failed" : ""}`,
    points: pts.map((p) => `${p.x},${p.y}`).join(" ") }, layers.paths);
  setTimeout(() => pl.remove(), 5000);
}

// Clicking the selected node again deselects it.
function selectNode(id) {
  const prev = state.selected;
  state.selected = prev === id ? null : id;
  if (prev) updateNode(prev);
  if (state.selected) updateNode(state.selected);
  renderInspector();
}

// -- inspector ----------------------------------------------------------------

function row(label, value) {
  return `<div class="row"><span>${label}</span><b>${value}</b></div>`;
}

// The admin strip under the map: everything known about the selected node.
// Built as one HTML string; every value from the network goes through esc().
function renderInspector() {
  const id = state.selected;
  if (!id) {
    els.inspector.innerHTML = `<p class="muted">Click a node on the map to see its details.</p>`;
    return;
  }
  const s = nodeState(id);
  const st = state.status[id] || {};
  const d = state.debug;
  const age = st.ts ? Date.now() / 1000 - Number(st.ts) : null;
  const by = d.infected_by[id];

  let infection = "not infected";
  if (by) {
    infection = by.cause === "patient_zero" ? "patient zero (seeded at start)"
      : `by <b>${esc(by.by)}</b> via ${esc(by.tier)} at its tick ${esc(by.tick ?? "?")}`;
  } else if (id === state.topology.patient_zero) infection = "patient zero";

  let overt = "-";
  if (s === "INCUBATING" && st.incubation_end_tick != null) {
    overt = `at tick ${esc(st.incubation_end_tick)} (in ${esc(st.ticks_to_overt)} ticks)`;
  } else if (s === "OVERT") overt = "already overt";

  const neighborRows = (state.neighbors[id] || []).map((nb) => {
    const score = Number(st.trust?.[nb] ?? 0) || 0;
    const tier = st.tiers?.[nb] || "?";
    const thr = Number(st.threshold ?? 0.5) || 0;
    return `<tr>
      <td><a href="#" data-select="${nb}">${short(nb)}</a></td>
      <td>${tag(nodeState(nb))}</td>
      <td><span class="trust-bar"><i style="width:${score * 100}%"></i><u style="left:${thr * 100}%"></u></span> ${score.toFixed(2)}</td>
      <td>${esc(tier.toUpperCase())}${(st.down || []).includes(nb) ? " <span class='bad' title='failure detector: considered down'>down</span>" : ""}</td>
      <td>${esc(st.anomalies?.[nb] || "")}</td>
    </tr>`;
  }).join("");

  const c = st.stats || {};
  const counter = (label, key) => row(label, esc(c[key] || 0));

  els.inspector.innerHTML = `
    <div class="title">${esc(nodeName(id))} <span class="muted">${esc(id)}</span> ${tag(s)} ${isPZ(id) ? "<span class='muted'>patient zero</span>" : ""}</div>
    ${row("local tick", esc(st.tick ?? "-"))}
    ${row("last status", age == null ? "none yet" : age > STALE_S
      ? `<span class="stale-warn">${age.toFixed(1)}s ago — node stuck or down?</span>` : `${age.toFixed(1)}s ago`)}
    ${row("infection", infection)}
    ${row("turns overt", overt)}
    ${row("knows of outbreak", !st.outbreak_known ? "no — won't start cure runs yet"
      : st.outbreak_known.how === "always_on" ? "n/a (CURE_AFTER_OUTBREAK off)"
      : `since tick ${esc(st.outbreak_known.tick)} (garbled reply from ${short(st.outbreak_known.source)})`)}
    ${row("trust threshold", st.threshold != null ? Number(st.threshold).toFixed(2) : "-")}
    ${row("next cure run it starts", st.next_cure_run_tick != null ? `tick ${esc(st.next_cure_run_tick)}` : "-")}
    ${row("clock", st.tick_ms != null ? `${esc(st.tick_ms)} ms/tick${st.paused ? " · <b>paused</b>" : ""}` : "-")}

    <h3>Neighbors (this node's local view)</h3>
    <table>
      <thead><tr><th>node</th><th>state</th><th>trust</th><th>tier</th><th title="heartbeat anomalies this node saw from it">⚠ seen</th></tr></thead>
      <tbody>${neighborRows}</tbody>
    </table>

    <h3>What others observed about it</h3>
    ${row("cure runs that died here", d.death_points[id] || 0)}
    ${row("heartbeat anomalies reported about it", d.anomalies_about[id] || 0)}
    ${row("alerts raised about it", d.alerts_about[id] || 0)}

    <h3>Its own counters</h3>
    <div class="counters">
      ${counter("heartbeats sent", "heartbeats_sent")}
      ${counter("hb anomalies seen", "heartbeat_anomalies")}
      ${counter("trust syncs sent", "trust_syncs_sent")}
      ${row("pending pings", esc(st.pending_heartbeats ?? 0))}
      ${counter("exposures sent", "exposures_sent")}
      ${counter("exposures received", "exposures_received")}
      ${counter("runs originated", "runs_originated")}
      ${counter("runs relayed", "runs_relayed")}
      ${counter("runs dropped", "runs_dropped")}
      ${counter("runs completed", "runs_completed")}
      ${counter("alerts raised", "alerts_raised")}
      ${counter("alerts seen", "alerts_seen")}
    </div>
  `;
  bindInspector();
}

// The neighbour names in the table are links that select that neighbour.
// They have to be bound again each time, because innerHTML made new elements.
function bindInspector() {
  els.inspector.querySelectorAll("[data-select]").forEach((a) =>
    a.addEventListener("click", (e) => { e.preventDefault(); selectNode(a.dataset.select); }));
}

// the result comes back as events (pop-up, bulletin line, node state)
async function doAction(action, id) {
  if (!id) return;
  await fetch(`/control/${id}/${action}`, { method: "POST" }).catch(() => null);
}

// -- header / status ------------------------------------------------------------

// Everything that depends on the game as a whole (not one node): the cure
// bar, the day counter, the tools, the pause sign, the end banner.
function renderStatus() {
  const g = state.gameStatus || {};
  renderCure(g);
  renderStrip(g);
  checkMilestones(g);
  els.statRuns.textContent = `${g.runs_started ?? 0} started · ${g.runs_completed ?? 0} ok · ${g.runs_failed ?? 0} failed`;
  els.statRuns.title = Object.entries(state.debug.run_outcomes || {}).map(([k, v]) => `${k}: ${v}`).join("\n");
  renderSpeed();

  // paused: a striped sign floating on the map, so nothing else moves
  els.pauseSign.hidden = !(g.started && g.speed?.paused && !g.over);

  // g.over is decided once by the aggregator and sticks until restart
  if (g.over === "loss") {
    els.banner.className = "loss";
    els.banner.textContent = "OUTBREAK COMPLETE — nobody healthy is left. You lost. Press restart to play again.";
  } else if (g.over === "stable") {
    els.banner.className = "win";
    els.banner.textContent = `Infection wiped out! Final score: ${g.score} / ${g.total} nodes alive.`;
  } else if (g.over === "time_up") {
    els.banner.className = "paused";
    els.banner.textContent = `Time's up (${g.max_ticks} ticks). Score: ${g.score} / ${g.total} nodes alive, `
      + `${g.overt} still zombies, ${g.state_counts?.INCUBATING ?? 0} still infected.`;
  } else {
    els.banner.className = "";
    els.banner.textContent = "";
  }
}

// Change a number and make it "bump" (a short CSS animation), but only if
// it really changed, so the numbers don't flash on every repaint.
function setStat(el, value) {
  const text = String(value);
  if (el.textContent === text) return;
  el.textContent = text;
  el.classList.remove("bump");
  void el.offsetWidth;  // restart the animation
  el.classList.add("bump");
}

// The top strip: cure percentage with its fill bar, and the day.
function renderStrip(g) {
  const pct = Math.round(Math.min(1, g.cure_progress || 0) * 100);
  setStat(els.strip.cure, `${pct}%`);
  els.strip.cureFill.style.setProperty("--p", `${pct}%`);
  els.strip.cureFill.parentElement.classList.toggle("ready", pct >= 100);
  setStat(els.strip.tick, g.tick ?? 0);
}

// Non-blocking pop-up; the game keeps running underneath.
function popup(text, kind = "info") {
  const div = document.createElement("div");
  div.className = `toast ${kind}`;
  div.textContent = text;
  els.toasts.appendChild(div);
  setTimeout(() => div.remove(), 3200);
}

// Run fn only the first time `key` is seen in this game (state.shown is
// emptied when a new game starts).
function once(key, fn) {
  if (state.shown[key]) return;
  state.shown[key] = true;
  fn();
}

// Pop-ups for big moments, each shown once per game. The end screen waits
// 1.5 s so the player sees the last move first.
function checkMilestones(g) {
  if (!g.started) return;
  if ((g.cure_progress || 0) >= 1) once("cure", () => popup("CURE READY", "good"));
  if (g.over === "loss") once("over", () => popup("OUTBREAK COMPLETE — YOU LOST", "danger"));
  if (g.over === "stable") once("over", () => popup("INFECTION WIPED OUT", "good"));
  if (g.over === "time_up") once("over", () => popup("TIME'S UP", "info"));
  if (g.over) once("end_screen", () => setTimeout(showEndScreen, 1500));
}

// -- end screen: score, infection curve, and who was secretly infected -----

// Order of the bands in the end curve, from the bottom up.
const CURVE_ORDER = ["DEAD", "OVERT", "INCUBATING", "CURED", "HEALTHY"];
const CURVE_COLOR = { HEALTHY: "#3fb950", INCUBATING: "#d29922", OVERT: "#f85149", CURED: "#58a6ff", DEAD: "#45505c" };

// A stacked area chart: for each day, the number of nodes in each state,
// stacked on top of each other. `below` keeps the top of the bands drawn so
// far, and each band is a polygon from its top edge back along its bottom.
function curveSvg(series, total) {
  const Wc = 600, Hc = 200;
  if (series.length < 2 || !total) return "<p class='muted'>Not enough data for a curve.</p>";
  const t0 = series[0].tick, t1 = series[series.length - 1].tick || 1;
  const x = (tick) => ((tick - t0) / Math.max(t1 - t0, 1)) * Wc;
  const y = (n) => Hc - (n / total) * Hc;
  const below = series.map(() => 0);
  let paths = "";
  for (const s of CURVE_ORDER) {
    const top = series.map((p, i) => below[i] + (Number(p[s]) || 0));
    const pts = series.map((p, i) => `${x(p.tick)},${y(top[i])}`)
      .concat(series.map((p, i) => `${x(p.tick)},${y(below[i])}`).reverse());
    paths += `<polygon points="${pts.join(" ")}" fill="${CURVE_COLOR[s]}" />`;
    top.forEach((v, i) => { below[i] = v; });
  }
  return `<svg viewBox="0 0 ${Wc} ${Hc}" preserveAspectRatio="none">${paths}</svg>`
    + `<div class="end-legend"><span>tick ${esc(t0)}</span><span style="margin-left:auto">tick ${esc(t1)}</span></div>`;
}

// When the game is over the aggregator gives a summary (the curve data and
// who infected whom), and the end screen reveals the secret infections.
async function showEndScreen() {
  let summary;
  try {
    summary = await (await fetch("/game/summary")).json();
  } catch (_) {
    return;
  }
  const g = summary.game_status || {};
  const titles = { stable: ["Infection wiped out!", "win"], loss: ["The network fell", "loss"],
    time_up: ["Time's up", "time_up"] };
  const [title, cls] = titles[g.over] || ["Game over", ""];
  els.endTitle.textContent = title;
  els.endTitle.className = cls;
  const c = g.state_counts || {};
  els.endScore.textContent = `Score ${g.score ?? 0} / ${g.total ?? 0} nodes alive · ${c.DEAD ?? 0} dead · `
    + `${c.CURED ?? 0} cured · ${c.OVERT ?? 0} zombies · lasted ${g.tick ?? 0} ticks`;
  els.endChart.innerHTML = curveSvg(summary.series || [], g.total);

  const infections = Object.entries(summary.infected_by || {})
    .sort((a, b) => (a[1].tick ?? 0) - (b[1].tick ?? 0));
  els.endReveal.innerHTML = infections.map(([node, info]) => {
    const how = info.cause === "patient_zero" ? "<b>patient zero</b>"
      : `infected by <b>${short(info.by)}</b> via ${esc(String(info.tier || "").replace("_", " "))}`;
    return `<li><b>node ${short(node)}</b> — ${how} at tick ${esc(info.tick ?? 0)} `
      + `<span class="muted">→ ended ${tag(nodeState(node))}</span></li>`;
  }).join("") || "<li class='muted'>Nobody else was infected.</li>";
  els.endScreen.hidden = false;
}

$("end-close").addEventListener("click", () => { els.endScreen.hidden = true; });
$("end-restart").addEventListener("click", async () => {
  els.endScreen.hidden = true;
  await fetch("/control/restart", { method: "POST" });
});

// Pop-ups that come from single events instead of the game status.
function eventPopup(ev) {
  if (ev.type === "state_change" && ev.to === "OVERT") {
    once("first_zombie", () => popup("FIRST ZOMBIE SIGHTED", "danger"));
  } else if (ev.type === "player_action") {
    if (ev.correct) popup(ev.action === "snipe" ? "TARGET WAS INFECTED" : "PATIENT CURED", "good");
    else popup("A SURVIVOR WAS KILLED", "danger");
  }
}

// The two tool buttons, SNIPE and CURE. Each button is also a progress bar
// (--p is how full it is, --fill-ms how long the CSS takes to get there):
// the cure button fills up with the research, and after a use both tools
// refill while they reload.
function renderCure(g) {
  const progress = Math.min(1, g.cure_progress || 0);
  const pct = Math.round(progress * 100);
  const ready = progress >= 1;
  // each tool is its own loader -- the cure fills with the
  // research, then both refill while they recharge after use
  const live = g.started && !g.over;
  // While recharging, the bar glides towards where it will be at the END of
  // the current day, so it is exactly full when the reload is over; then it
  // snaps back to empty (no transition) and the tool is usable again.
  const recharge = (action) => {
    const left = g.cooldown_left?.[action] || 0, total = g.cooldown?.[action] || 1;
    return left > 0 ? Math.round(((total - left + 1) / total) * 100) : null;
  };
  const tickMs = `${g.speed?.tick_ms ?? 400}ms`;
  const snipeReload = recharge("snipe");
  els.toolSnipe.style.setProperty("--fill-ms", snipeReload !== null ? tickMs : "0ms");
  els.toolSnipe.style.setProperty("--p", `${snipeReload ?? 0}%`);
  els.toolSnipe.disabled = !live || snipeReload !== null;
  els.toolSnipeLabel.textContent = snipeReload !== null ? "RELOADING" : "SNIPE";

  const cureReload = ready ? recharge("cure") : null;
  const usable = ready && live && cureReload === null;
  els.toolCure.style.setProperty("--fill-ms", cureReload !== null || !ready ? tickMs : "0ms");
  els.toolCure.style.setProperty("--p", `${cureReload ?? pct}%`);
  els.toolCure.classList.toggle("ready", usable);
  els.toolCure.disabled = !usable;
  els.toolCureLabel.textContent = usable ? "CURE" : cureReload !== null ? "RECHARGING" : `CURE ${pct}%`;
}

// -- bulletin -----------------------------------------------------------------

// News-style headlines for the few things a player could know
// (what they did, what became visibly true, alerts and cure couriers).
// null = not news; the event stays out of the feed.
// "Julia (06)" in bold, for headlines
const who = (id) => `<b>${esc(nodeName(id))}</b> (${short(id)})`;

// Turn an event into a line of news, or null if the player shouldn't hear
// about it. This is the filter that keeps secrets out of the bulletin.
function headline(ev) {
  const n = who(ev.node);
  switch (ev.type) {
    case "alert_raised":
      // one story per node, not one per alert: first report, then every 5th
      if (ev._nth === 1) return `First reports of strange behaviour around ${who(ev.about)}`;
      return ev._nth % 5 === 0 ? `${who(ev.about)}: ${ev._nth} reports of strange behaviour so far` : null;
    case "cure_run_result":
      if (ev.success) return "Cure courier arrived — research advances";
      return ev.died_at ? `A cure courier went missing near ${who(ev.died_at)}` : null;
    case "state_change":
      return ev.to === "OVERT" ? `<span class="bad">ZOMBIE sighted at ${n}!</span>` : null;
    case "outbreak_detected":
      return ev._first ? `<b>Outbreak confirmed: ${n} starts sending samples, cure research begins</b>` : null;
    case "player_action":
      if (ev.action === "snipe") {
        return ev.correct ? `<span class="ok">${n} neutralised — it was infected</span>`
          : `<span class="bad">${n} was healthy. A survivor is dead.</span>`;
      }
      return ev.correct ? `<span class="ok">${n} cured</span>`
        : `<span class="bad">The cure killed healthy ${n}</span>`;
    default:
      return null;
  }
}

// an event shows in the bulletin only if it makes a headline
const visible = (ev) => headline(ev) !== null;

// One bulletin line. Clicking it shows the courier's path, if there is one,
// and in the admin view selects the node it is about.
function makeRow(ev) {
  const div = document.createElement("div");
  // the player's own shots and cures stand out from the news
  div.className = `log-row${ev.type === "player_action" ? " player-action" : ""}`;
  div.innerHTML = `<span class="tick">Day ${esc(ev.tick ?? "?")}</span><span class="msg">${headline(ev)}</span>`;
  if (ev.path || ev.node) {
    div.classList.add("clickable");
    div.title = ev.path ? "click: show the courier's path" : "";
    div.addEventListener("click", () => {
      if (ev.path) highlightPath(ev.path, ev.type === "cure_run_result" && !ev.success);
      const target = ev.died_at || ev.node;
      if (state.admin && target && target !== state.selected) selectNode(target);
    });
  }
  return div;
}

// Redraw the whole bulletin from the stored events, newest first. Used after
// a snapshot or a view change; during play pushEvent() adds one line at a time.
function rebuildLog() {
  els.log.innerHTML = "";
  const frag = document.createDocumentFragment();
  let shown = 0;
  for (let i = state.events.length - 1; i >= 0 && shown < MAX_ROWS; i--) {
    if (!visible(state.events[i])) continue;
    frag.appendChild(makeRow(state.events[i]));
    shown++;
  }
  els.log.appendChild(frag);
}

// Store a new event and, if it is news, put it at the top of the bulletin.
// _first and _nth are notes we add ourselves (they don't come from the
// network) so headline() knows if this is the first outbreak report or
// the n-th alert about the same node.
function pushEvent(ev) {
  if (ev.type === "outbreak_detected" && !state.researchStarted) {
    state.researchStarted = true;
    ev._first = true;
  }
  if (ev.type === "alert_raised") {
    state.alertCounts[ev.about] = (state.alertCounts[ev.about] || 0) + 1;
    ev._nth = state.alertCounts[ev.about];
  }
  state.events.push(ev);
  if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
  if (!visible(ev)) return;
  els.log.prepend(makeRow(ev));
  while (els.log.children.length > MAX_ROWS) els.log.lastChild.remove();
}

// -- moving packets --------------------------------------------------------

const MAX_PACKETS = 60;  // keeps a weak PC responsive at 8× speed
const PACKET_MS = 650;
// Packets on the screen right now: { el, a (from), b (to), start time }.
// One requestAnimationFrame loop moves them all, and it stops by itself
// when the list is empty.
const packets = [];
let packetLoop = null;

// A dot travelling along an edge for one real message (cure courier,
// alert, infection attempt). Purely visual; drawn from observed events.
function spawnPacket(from, to, kind) {
  // alerts come in floods and heartbeats are constant: leave room for the cure couriers
  const limit = kind === "alert" ? MAX_PACKETS - 20 : kind === "ping" ? MAX_PACKETS - 30 : MAX_PACKETS;
  if (!layers.fx || packets.length >= limit) return;
  const a = state.positions[from], b = state.positions[to];
  if (!a || !b) return;
  const el = svgEl("circle", { class: `packet ${kind}`, r: kind === "cure" ? 6 : kind === "ping" ? 2.5 : 4, cx: a.x, cy: a.y }, layers.fx);
  packets.push({ el, a, b, start: performance.now() });
  if (!packetLoop) packetLoop = requestAnimationFrame(stepPackets);
}

// One animation frame: move every packet along its link. The list is walked
// backwards so finished packets can be removed without skipping any.
function stepPackets(now) {
  for (let i = packets.length - 1; i >= 0; i--) {
    const p = packets[i];
    const t = Math.min(1, (now - p.start) / PACKET_MS);
    const e = t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2;  // ease in-out
    p.el.setAttribute("cx", p.a.x + (p.b.x - p.a.x) * e);
    p.el.setAttribute("cy", p.a.y + (p.b.y - p.a.y) * e);
    if (t >= 1) { p.el.remove(); packets.splice(i, 1); }
  }
  packetLoop = packets.length ? requestAnimationFrame(stepPackets) : null;
}

// Every tick each node really does ping all its neighbors; the status report
// tells us its clock moved, so draw those heartbeats.
function pingNeighbors(st) {
  const last = state.lastTick[st.node];
  state.lastTick[st.node] = st.tick;
  if (last == null || st.tick <= last || st.state === "DEAD" || st.paused) return;
  for (const nb of state.neighbors[st.node] || []) {
    if (nodeState(nb) !== "DEAD") spawnPacket(st.node, nb, "ping");
  }
}

// -- speech bubbles -----------------------------------------------------------

const QUIP_GAP_MS = 1500;     // at most one new bubble this often
const QUIP_NODE_MS = 15000;   // the same node doesn't chatter more than this
const MAX_BUBBLES = 3;
// when someone last spoke: "any" for the whole map, plus one entry per node
const lastQuip = { any: 0 };

// Show a speech bubble over a node for about 4 seconds. Normal quips are
// rate-limited so the map doesn't turn into a wall of text; urgent ones (a
// click, a shot, a zombie appearing) always show, pushing out the oldest.
function say(id, text, { urgent = false } = {}) {
  const now = Date.now();
  if (!layers.bubbles || !state.positions[id] || nodeState(id) === "DEAD") return;
  if (!urgent && (now - lastQuip.any < QUIP_GAP_MS || now - (lastQuip[id] || 0) < QUIP_NODE_MS)) return;
  if (layers.bubbles.childNodes.length >= MAX_BUBBLES) {
    if (!urgent) return;
    layers.bubbles.firstChild.remove();
  }
  lastQuip.any = lastQuip[id] = now;
  const p = state.positions[id];
  const w = Math.min(260, text.length * 6.6 + 18);
  const x = Math.max(4, Math.min(W - w - 4, p.x - w / 2));
  const y = Math.max(4, p.y - R - 52);
  const g = svgEl("g", { class: "bubble" }, layers.bubbles);
  svgEl("rect", { x, y, width: w, height: 24, rx: 8 }, g);
  svgEl("path", { d: `M ${p.x - 6} ${y + 24} L ${p.x} ${y + 32} L ${p.x + 6} ${y + 24} Z` }, g);
  const t = svgEl("text", { x: x + w / 2, y: y + 16 }, g);
  t.textContent = text;
  setTimeout(() => g.remove(), 4200);
}

// Make the node's face look worried for 6 seconds.
function worry(id) {
  state.worriedUntil[id] = Date.now() + 6000;
  updateNode(id);
}

// A random neighbour that can still talk (not dead, not a zombie), to react
// to something that happened next to it.
function aliveNeighbor(id) {
  const nbs = (state.neighbors[id] || []).filter((n) => !["DEAD", "OVERT"].includes(nodeState(n)));
  return nbs.length ? nbs[Math.floor(Math.random() * nbs.length)] : null;
}

// Only reacts to things a player could know, so it gives nothing away.
function eventQuip(ev) {
  switch (ev.type) {
    case "alert_raised": {
      const kind = ev.reason === "garbled" ? "garbled" : "unresponsive";
      worry(ev.node);
      say(ev.node, quipText(kind, ev.about));
      break;
    }
    case "neighbor_down":
      // a neighbour said goodbye because it was shot: the player saw that too
      if (ev.reason === "left") {
        worry(ev.node);
        say(ev.node, quipText("killed", ev.neighbor), { urgent: true });
      }
      break;
    case "state_change":
      if (ev.to === "OVERT") {
        const witness = aliveNeighbor(ev.node);
        if (witness) { worry(witness); say(witness, quipText("turned", ev.node), { urgent: true }); }
      }
      break;
    case "outbreak_detected":
      // the node has just noticed and starts sending cure couriers;
      // the first one of the game always gets to shout it
      say(ev.node, quipText("cureStart"), { urgent: !!ev._first });
      break;
    case "cure_run_result": {
      const path = Array.isArray(ev.path) ? ev.path : [];
      if (ev.success && path.length) say(path[path.length - 1], quipText("courierArrived", path[0]));
      else if (ev.died_at && path.length > 1) say(path[0], quipText("courierLost", ev.died_at));
      break;
    }
    case "player_action": {
      const witness = aliveNeighbor(ev.node);
      if (!witness) break;
      if (ev.action === "cure" && ev.correct) say(witness, quipText("cured", ev.node), { urgent: true });
      else if (!ev.correct) { worry(witness); say(witness, quipText("wrongShot", ev.node), { urgent: true }); }
      else say(witness, quipText("goodShot", ev.node), { urgent: true });
      break;
    }
  }
}

// Now and then somebody just says something.
function idleChatter() {
  const g = state.gameStatus;
  if (g.started && !g.over && !g.speed?.paused && state.topology) {
    const ids = state.topology.nodes.map((n) => n.id).filter((id) => nodeState(id) !== "DEAD");
    const id = ids[Math.floor(Math.random() * ids.length)];
    if (id) say(id, quipText(nodeState(id) === "OVERT" ? "zombieIdle" : "idle"));
  }
  setTimeout(idleChatter, 12000 + Math.random() * 18000);
}

// Decide which events draw something moving on the map.
function animate(ev) {
  switch (ev.type) {
    case "cure_run_started":
    case "cure_run_hop":
      spawnPacket(ev.node, ev.next_hop, "cure");
      break;
    case "cure_run_result":
      if (ev.success) highlightPath(ev.path || [], false);
      else if (ev.died_at) pulseNode(ev.died_at);
      break;
    case "alert_raised":
      for (const nb of state.neighbors[ev.node] || []) spawnPacket(ev.node, nb, "alert");
      break;
    case "alert_seen":
      // the gossip hopping onwards, one neighbor at a time
      if (ev.via) spawnPacket(ev.via, ev.node, "alert");
      break;
  }
}

// -- websocket -------------------------------------------------------------------

// Copy the aggregator's counters into state.debug (only the keys we know).
function applyDebug(debug) {
  if (!debug) return;
  for (const k of Object.keys(state.debug)) if (debug[k]) state.debug[k] = debug[k];
}

// Many messages arrive each second (25 nodes report every day). Instead of
// repainting on each one, ask for a repaint and do it once, 250 ms later.
function markDirty() {
  if (state.dirty) return;
  state.dirty = true;
  // coalesce the many messages per second into one repaint
  setTimeout(() => {
    state.dirty = false;
    renderStatus();
    if (state.topology) state.topology.nodes.forEach(({ id }) => updateNode(id));
    if (state.selected) renderInspector();
  }, 250);
}

// The only way data comes in. The aggregator sends three kinds of message:
//   snapshot: everything at once, on connect and on restart
//   status:   one node's periodic report (state, trust, tick)
//   event:    one thing that happened (an alert, a courier hop, a shot...)
// If the connection drops, try again every 1.5 s.
function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => { els.ws.textContent = "live"; };
  ws.onclose = () => {
    els.ws.textContent = "disconnected — retrying…";
    setTimeout(connect, 1500);
  };
  ws.onerror = () => ws.close();

  ws.onmessage = (msg) => {
    const data = JSON.parse(msg.data);
    if (data.type === "snapshot") {
      state.topology = data.topology;
      state.neighbors = {};
      for (const { id } of data.topology.nodes) state.neighbors[id] = [];
      // links are undirected, so add each one in both directions
      for (const [a, b] of data.topology.edges) { state.neighbors[a].push(b); state.neighbors[b].push(a); }
      state.nodeStates = data.node_states;
      state.gameStatus = data.game_status;
      state.status = data.debug?.node_status || {};
      applyDebug(data.debug);
      fitCanvas();
      state.positions = layout(data.topology);
      const anyStatus = Object.values(state.status)[0];
      if (anyStatus) {
        // the slider shows trust, the nodes store its opposite (see setThreshold)
        els.pvTrust.value = 1 - anyStatus.threshold;
        els.pvTrustValue.textContent = (1 - anyStatus.threshold).toFixed(2);
      }
      state.events = [];
      state.alertCounts = {};
      state.researchStarted = false;
      for (const ev of data.recent_events) pushEvent(ev);
      // a new game number means a restart: forget the pop-ups already shown
      if (state.gameStatus.game !== state.shownForGame) {
        state.shown = {};
        state.shownForGame = state.gameStatus.game;
        els.endScreen.hidden = true;
      }
      renderGraph();
      rebuildLog();
      markDirty();
      // e.g. http://localhost:8000/#node-04 opens with that node selected
      const fromHash = decodeURIComponent(location.hash.slice(1));
      if (fromHash && state.neighbors[fromHash] && state.selected !== fromHash) selectNode(fromHash);
      return;
    }
    if (data.type === "status") {
      const st = data.status;
      pingNeighbors(st);
      state.status[st.node] = st;
      if (st.state && nodeState(st.node) !== st.state) state.nodeStates[st.node] = { state: st.state, ts: st.ts };
      state.gameStatus = data.game_status;
      applyDebug(data.debug);
      markDirty();
      return;
    }
    if (data.type === "event") {
      const ev = data.event;
      if (ev.type === "state_change" && ev.node) state.nodeStates[ev.node] = { state: ev.to, ts: ev.ts };
      state.gameStatus = data.game_status;
      pushEvent(ev);
      animate(ev);
      eventPopup(ev);
      eventQuip(ev);
      markDirty();
    }
  };
}

// -- controls -----------------------------------------------------------------------

// The pause button text, which speed button is lit, and the start screen.
// A speed button is lit when 5000 / its multiplier matches the nodes' tick.
function renderSpeed() {
  const g = state.gameStatus;
  const speed = g.speed;
  if (!speed) return;
  els.pvPause.textContent = g.over ? "game over" : !g.started ? "▶ start" : speed.paused ? "▶ resume" : "⏸ pause";
  els.pvPause.disabled = !!g.over;
  els.speedButtons.forEach((b) =>
    b.classList.toggle("active", Math.round(BASE_TICK_MS / Number(b.dataset.mult)) === speed.tick_ms));

  els.startOverlay.hidden = !!g.started;
  els.startInfo.textContent = `Game ${g.game ?? 1} is set up and waiting.`
    + (state.admin ? ` Patient zero: ${g.patient_zero || "?"}` : " One node is already secretly infected.");
}

// Send the new trust threshold; the aggregator passes it on to every node.
async function setThreshold(value) {
  await fetch("/control/trust_threshold", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value }),
  });
  // the player sees trust (high = trusting); the nodes get a threshold (its opposite)
  els.pvTrust.value = 1 - value;
  els.pvTrustValue.textContent = (1 - value).toFixed(2);
}

async function startGame() {
  // the threshold picked on the start screen goes out before the clocks run
  await setThreshold(1 - Number(els.startTrustSlider.value));
  await setSpeed({ paused: false });
}

// Change speed or pause/resume. update is { tick_ms } or { paused }.
async function setSpeed(update) {
  const resp = await fetch("/control/speed", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(update),
  });
  const body = await resp.json().catch(() => null);
  if (body?.ok) {
    state.gameStatus.speed = { tick_ms: body.tick_ms, paused: body.paused };
    state.gameStatus.started = body.started;
    renderStatus();
  }
}

async function restartGame() {
  if (!confirm("Throw away this game and start a new one?")) return;
  await fetch("/control/restart", { method: "POST" });
  // the aggregator pushes a fresh snapshot over the websocket
}

els.pvPause.addEventListener("click", () =>
  state.gameStatus.started ? setSpeed({ paused: !state.gameStatus.speed?.paused }) : startGame());
els.btnStart.addEventListener("click", startGame);
// one line under the slider saying what the current choice means
function explainTrust(trust) {
  if (trust >= 0.7) return "Open network: the cure moves fast, but so do the zombies.";
  if (trust > 0.35) return "Balanced: trusted channels open up over the first days.";
  return "Lockdown: zombies spread slowly, but the cure will take a long time.";
}
function updateStartTrust() {
  const v = Number(els.startTrustSlider.value);
  els.startTrustValue.textContent = v.toFixed(2);
  els.startTrustExplain.textContent = explainTrust(v);
}
els.startTrustSlider.addEventListener("input", updateStartTrust);
updateStartTrust();
els.speedButtons.forEach((b) => b.addEventListener("click", () =>
  setSpeed({ tick_ms: Math.round(BASE_TICK_MS / Number(b.dataset.mult)) })));

// Re-fit the map when the window changes shape (after the resizing stops).
let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.topology) applyView(); }, 250);
});

// Switch between player and admin view (or re-fit after a resize): the
// body gets an "admin" class that the CSS uses to show or hide parts, and
// the map is redrawn because the admin view shows more.
function applyView() {
  state.admin = els.optAdmin.checked;
  if (!state.admin && state.selected) state.selected = null;
  document.body.classList.toggle("admin", state.admin);
  els.viewName.textContent = state.admin ? "admin view" : "player view";
  if (!state.topology) return;
  fitCanvas();
  state.positions = layout(state.topology);
  renderGraph();
  renderInspector();
  renderStatus();
  rebuildLog();
}

// Typing #node-04 at the end of the address selects that node.
window.addEventListener("hashchange", () => {
  const id = decodeURIComponent(location.hash.slice(1));
  if (state.neighbors[id] && state.selected !== id) selectNode(id);
});

els.optAdmin.addEventListener("change", applyView);

// -- toolbar ------------------------------------------------------------------

els.pvRestart.addEventListener("click", restartGame);
els.pvTrust.addEventListener("input", () => {
  els.pvTrustValue.textContent = Number(els.pvTrust.value).toFixed(2);
});
els.pvTrust.addEventListener("change", () => setThreshold(1 - Number(els.pvTrust.value)));

// -- drag-and-drop tools: drag SNIPE or CURE onto a node ------------------------

// While a tool is being aimed: { action: "snipe"|"cure", target, tool }.
// null when no tool is in hand.
let aim = null;

// Which live node is under the pointer, if any.
function aimTarget(x, y) {
  const id = document.elementFromPoint(x, y)?.closest?.(".node-dot")?.dataset.id;
  return id && nodeState(id) !== "DEAD" ? id : null;
}

// Move the highlight ring (red for snipe, the cure colour for cure) to the
// node now under the aim.
function markTarget(id) {
  if (aim.target === id) return;
  if (aim.target) nodeEls[aim.target]?.circle.classList.remove("target", "cure-target");
  aim.target = id;
  if (id) nodeEls[id]?.circle.classList.add("target", ...(aim.action === "cure" ? ["cure-target"] : []));
  els.reticle.classList.toggle("locked", !!id);
}

// The crosshair follows the pointer.
function onAimMove(e) {
  els.reticle.style.left = `${e.clientX}px`;
  els.reticle.style.top = `${e.clientY}px`;
  markTarget(aimTarget(e.clientX, e.clientY));
}

// Put the tool down. If fire is true and a node is under the aim, send the
// snipe or cure for it.
function stopAim(fire) {
  if (!aim) return;
  const { action, target } = aim;
  markTarget(null);
  aim = null;
  document.body.classList.remove("aiming");
  els.reticle.hidden = true;
  window.removeEventListener("pointermove", onAimMove);
  window.removeEventListener("pointerup", onAimRelease);
  window.removeEventListener("pointerdown", onArmedClick, true);
  if (fire && target) {
    pulseNode(target);
    doAction(action, target);
  }
}

// Pressing on a tool picks it up: the crosshair appears and follows the
// pointer until it is released.
function startAim(e) {
  const tool = e.currentTarget;
  if (e.button !== 0 || tool.disabled) return;
  e.preventDefault();
  aim = { action: tool.dataset.action, target: null };
  document.body.classList.add("aiming");
  els.reticle.className = aim.action;
  $("reticle-tip").textContent = aim.action === "cure"
    ? "CURE: saves the infected, kills the healthy" : "SNIPE: kills whoever you hit";
  els.reticle.hidden = false;
  aim.tool = tool;
  onAimMove(e);
  window.addEventListener("pointermove", onAimMove);
  window.addEventListener("pointerup", onAimRelease);
}

// Hold-and-release fires on the node under the pointer. Releasing on the
// tool itself (a plain click) keeps it armed: the next click fires on a
// node, or cancels anywhere else.
function onAimRelease(e) {
  if (!aim) return;
  window.removeEventListener("pointerup", onAimRelease);
  if (aim.target) return stopAim(true);
  if (aim.tool.contains(document.elementFromPoint(e.clientX, e.clientY))) {
    window.addEventListener("pointerdown", onArmedClick, true);
  } else {
    stopAim(false);
  }
}

// With the tool armed (after a plain click on it), the next click either
// fires on a node or cancels. It is caught in the capture phase (the `true`
// in addEventListener) so the click doesn't also reach what is under it.
function onArmedClick(e) {
  e.preventDefault();
  e.stopPropagation();
  const target = aimTarget(e.clientX, e.clientY);
  if (target) {
    markTarget(target);
    stopAim(true);
  } else {
    stopAim(false);
  }
}

els.toolSnipe.addEventListener("pointerdown", startAim);
els.toolCure.addEventListener("pointerdown", startAim);
window.addEventListener("keydown", (e) => { if (e.key === "Escape") stopAim(false); });

// -- bulletin: drag the red pin up or down to resize it -------------------------

// The height is a CSS variable, and it is saved in localStorage so the page
// remembers it after a reload.
const BULLETIN_MIN = 70;
function setBulletinHeight(h) {
  const clamped = Math.max(BULLETIN_MIN, Math.min(window.innerHeight * 0.75, h));
  els.logPanel.style.setProperty("--bulletin-h", `${clamped}px`);
  return clamped;
}
try {
  const saved = Number(localStorage.getItem("bulletinHeight"));
  if (saved) setBulletinHeight(saved);
} catch (_) { /* storage unavailable */ }

els.pin.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  const startY = e.clientY;
  const startH = els.logPanel.getBoundingClientRect().height;
  let height = startH;
  // dragging up makes it taller: the pin is on the top edge
  const move = (ev) => { height = setBulletinHeight(startH + (startY - ev.clientY)); };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", () => {
    window.removeEventListener("pointermove", move);
    try { localStorage.setItem("bulletinHeight", String(Math.round(height))); } catch (_) { /* ignore */ }
  }, { once: true });
});
applyView();
connect();
setTimeout(idleChatter, 6000);
