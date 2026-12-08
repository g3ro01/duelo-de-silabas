// Mundo de Bloques: mundos compartidos por código. El servidor recibe cada bloque puesto o quitado,
// mueve a los animalitos y al lobo, y guarda cada mundo (Postgres si hay DATABASE_URL; si no, archivo o memoria).
const fs = require("fs");
const crypto = require("crypto");
const BW = require("./bloques/world.js");

const ROOM_RE = /^[a-z]+-\d{2,3}$/;
const WORDS = ["sol", "luna", "rio", "nube", "pino", "roca", "isla", "lago", "flor", "nido", "monte", "playa", "bosque", "cueva", "estrella"];
const MAX_PLAYERS = 8, MAX_WORLDS_LOADED = 100, MAX_EDITS = 150000, MAX_SETS_PER_SEC = 25;
// Cada mundo tiene un dibujo propio para que los niños que apenas leen lo reconozcan
const ICONS = ["🐶", "🐱", "🐰", "🦊", "🐻", "🐼", "🐸", "🐵", "🦁", "🐯", "🐮", "🐷", "🐔", "🐧", "🦄", "🐙", "🦋", "🐢", "🐬", "🍎", "🍓", "🍕", "🚀", "⚽", "🎈", "⭐", "🌈", "🌻", "🍄", "🐞"];
// Límites para no llenar la base de datos
const MAX_CREATES_PER_IP_PER_DAY = 10, MAX_WORLDS_TOTAL = 1000;
const iconFor = (code, icon) => ICONS.includes(icon) ? icon : ICONS[BW.hash32(code) % ICONS.length];
const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const COLORS = ["#e2574c", "#2f6fd6", "#23894b", "#f5b700", "#9b5de5", "#ff6fb5", "#00bbf9", "#ff8a3d"];

// ---------- almacenamiento ----------
function makeStore() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require("pg");
    // La dirección interna de Render (sin dominio) no usa SSL; la externa (…render.com) sí.
    let host = ""; try { host = new URL(process.env.DATABASE_URL).hostname; } catch {}
    const ssl = process.env.PGSSL === "0" ? false : process.env.PGSSL === "1" || host.includes(".") ? { rejectUnauthorized: false } : false;
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl, max: 3 });
    pool.on("error", e => console.log("Base de datos: " + e.message));
    let ready = null;
    const init = () => ready || (ready = pool.query("CREATE TABLE IF NOT EXISTS mundos (code text PRIMARY KEY, seed bigint NOT NULL, edits jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())").then(() => pool.query("ALTER TABLE mundos ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'natural', ADD COLUMN IF NOT EXISTS icon text, ADD COLUMN IF NOT EXISTS owner_hash text, ADD COLUMN IF NOT EXISTS wolf boolean NOT NULL DEFAULT true")).catch(e => { ready = null; throw e; }));
    init().then(() => console.log("Base de datos lista"), e => console.log("Base de datos no disponible todavía: " + e.message));
    return {
      kind: "postgres",
      async get(code) { await init(); const r = await pool.query("SELECT seed, edits, kind, icon, owner_hash, wolf FROM mundos WHERE code = $1", [code]); const x = r.rows[0]; return x ? { seed: Number(x.seed), edits: x.edits, kind: x.kind, icon: x.icon, ownerHash: x.owner_hash, wolf: x.wolf } : null; },
      async create(code, seed, kind, icon, ownerHash) { await init(); const r = await pool.query("INSERT INTO mundos (code, seed, kind, icon, owner_hash) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [code, seed, kind, icon, ownerHash]); return r.rowCount === 1; },
      async remove(code, ownerHash) { await init(); const r = await pool.query("DELETE FROM mundos WHERE code = $1 AND owner_hash = $2", [code, ownerHash]); return r.rowCount === 1; },
      async count() { await init(); const r = await pool.query("SELECT count(*)::int AS n FROM mundos"); return r.rows[0].n; },
      async save(code, edits) { await init(); await pool.query("UPDATE mundos SET edits = $2, updated_at = now() WHERE code = $1", [code, JSON.stringify(edits)]); },
      async setWolf(code, on) { await init(); await pool.query("UPDATE mundos SET wolf = $2 WHERE code = $1", [code, !!on]); }
    };
  }
  const file = process.env.DATA_FILE;
  let data = {};
  if (file) { try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch {} }
  const flush = () => { if (file) fs.writeFileSync(file, JSON.stringify(data)); };
  return {
    kind: file ? "archivo" : "memoria",
    async get(code) { return data[code] || null; },
    async create(code, seed, kind, icon, ownerHash) { if (data[code]) return false; data[code] = { seed, kind, icon, ownerHash, edits: {} }; flush(); return true; },
    async remove(code, ownerHash) { if (!data[code] || data[code].ownerHash !== ownerHash) return false; delete data[code]; flush(); return true; },
    async count() { return Object.keys(data).length; },
    async save(code, edits) { if (data[code]) { data[code].edits = edits; flush(); } },
    async setWolf(code, on) { if (data[code]) { data[code].wolf = !!on; flush(); } }
  };
}

// ---------- el lobo feroz ----------
// Pasea, huele a los niños cercanos y los persigue. Si una pared de madera, tronco, hojas, vidrio o colores le estorba,
// sopla y la tumba; los bloques regresan solos a los 20 s (lo guardado del mundo no cambia). No se acerca a los
// ladrillos: un niño junto a ladrillos o dentro de una casa de ladrillos está a salvo. Si lo alcanza, lo sopla lejos.
const AIR = BW.B.AIR, BRICK = BW.B.BRICK;
const WOLF = { SMELL: 13, LOSE: 24, WALK: 1.2, RUN: 3, WINDOW: 22, MAX_NODES: 7000, REBUILD_MS: 20000, MAX_BLOW: 150, CATCH: 1.1 };
const BLOWABLE = id => id === BW.B.WOOD || id === BW.B.PLANK || id === BW.B.LEAVES || id === BW.B.GLASS || (id >= BW.B.WHITE && id <= BW.B.BLACK);
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const N6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const at = (w, x, y, z) => BW.inside(x, y, z) ? w.blocks[BW.idx(x, y, z)] : AIR;
const firm = id => id !== AIR && id !== BW.B.WATER;
// Una celda donde el lobo (un bloque de alto) puede pararse: suelo firme abajo y aire en la celda
const standable = (w, x, y, z) => BW.inside(x, y, z) && y >= 1 && firm(at(w, x, y - 1, z)) && at(w, x, y, z) === AIR;
function nearBrick(w, x, y, z, r) {
  for (let dy = -1; dy <= 3; dy++) for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) if (at(w, x + dx, y + dy, z + dz) === BRICK) return true;
  return false;
}
const cellOf = p => [Math.floor(p.x), Math.floor(p.y + .05), Math.floor(p.z)];
const playerSafe = (w, p) => nearBrick(w, ...cellOf(p), 1);

// Camino más corto (Dijkstra) en una ventana alrededor del lobo. Pasar por un bloque que se puede soplar cuesta más.
// Devuelve el camino a la meta o, si no se puede llegar, al punto más cercano a ella.
function plan(w, f, gx, gy, gz, goalR, allowBlow) {
  const sx = Math.floor(f.x), sy = Math.round(f.y), sz = Math.floor(f.z), start = BW.idx(sx, sy, sz);
  const memo = new Map(), near1 = (x, y, z) => { const k = BW.idx(x, y, z); if (!memo.has(k)) memo.set(k, nearBrick(w, x, y, z, 1)); return memo.get(k); };
  const trapped = near1(sx, sy, sz); // si alguien construyó ladrillos junto a él, lo dejamos salir
  const dist = new Map([[start, 0]]), prev = new Map(), heap = [[0, start]];
  const push = (c, k) => { heap.push([c, k]); for (let i = heap.length - 1; i > 0;) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], end = heap.pop(); if (heap.length) { heap[0] = end; for (let i = 0; ;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  const flat = (x, z) => Math.hypot(x + .5 - gx, z + .5 - gz), score = (x, y, z) => flat(x, z) + Math.abs(y - gy) * .5;
  let best = start, bestS = score(sx, sy, sz), reached = false;
  for (let n = 0; heap.length && n < WOLF.MAX_NODES; n++) {
    const [c, k] = pop(); if (c > dist.get(k)) continue;
    const x = k % BW.W, z = Math.floor(k / BW.W) % BW.D, y = Math.floor(k / (BW.W * BW.D));
    if (flat(x, z) <= goalR && Math.abs(y - gy) <= 1.5) { best = k; reached = true; break; }
    const s = score(x, y, z); if (s < bestS) { best = k; bestS = s; }
    for (const [dx, dz] of DIRS) {
      const nx = x + dx, nz = z + dz;
      if (Math.abs(nx - sx) > WOLF.WINDOW || Math.abs(nz - sz) > WOLF.WINDOW || !BW.inside(nx, 0, nz)) continue;
      let ny = -1, cost = 1, blowStep = false;
      if (standable(w, nx, y + 1, nz) && at(w, x, y + 1, z) === AIR) ny = y + 1;       // sube un escalón
      else if (standable(w, nx, y, nz)) ny = y;
      else if (at(w, nx, y, nz) === AIR) for (let d = 1; d <= 3; d++) { if (standable(w, nx, y - d, nz)) { ny = y - d; break; } if (at(w, nx, y - d, nz) !== AIR) break; } // baja hasta 3
      if (ny < 0) {
        // pared que se puede soplar (y que no está cerca de ladrillos)
        if (!allowBlow || !BLOWABLE(at(w, nx, y, nz)) || !firm(at(w, nx, y - 1, nz)) || nearBrick(w, nx, y, nz, 2)) continue;
        ny = y; cost = 8; blowStep = true;
      }
      if (!trapped && near1(nx, ny, nz)) continue; // a los ladrillos no se acerca
      const nk = BW.idx(nx, ny, nz), nc = c + cost + (ny !== y ? .4 : 0);
      if (nc < (dist.has(nk) ? dist.get(nk) : Infinity)) { dist.set(nk, nc); prev.set(nk, [k, blowStep]); push(nc, nk); }
    }
  }
  const path = [];
  for (let k = best; k !== start;) { const [p, b] = prev.get(k); path.push({ x: k % BW.W, z: Math.floor(k / BW.W) % BW.D, y: Math.floor(k / (BW.W * BW.D)), blow: b }); k = p; }
  return { path: path.reverse(), reached };
}
// Avanza por el camino; se detiene antes de una pared que hay que soplar
function follow(w, f, dt, speed) {
  let left = speed * dt;
  while (f.path.length && left > 1e-6) {
    const n = f.path[0];
    if (n.blow) return "blow";
    if (!standable(w, n.x, n.y, n.z)) { f.path = []; f.replan = 0; return "blocked"; }
    const tx = n.x + .5, tz = n.z + .5, dx = tx - f.x, dz = tz - f.z, d = Math.hypot(dx, dz);
    if (d > .05) f.yaw = Math.atan2(dx, dz);
    if (n.y > f.y) f.y = n.y; // sube antes de avanzar
    if (d <= left) { f.x = tx; f.z = tz; f.y = n.y; f.path.shift(); left -= d; }
    else { f.x += dx / d * left; f.z += dz / d * left; left = 0; }
  }
  if (f.path.length && f.path[0].blow) return "blow";
  return f.path.length ? "moving" : "arrived";
}
// Si le pusieron un bloque encima o le quitaron el piso, se acomoda en el lugar libre más cercano
function settle(w, f) {
  const x = Math.floor(f.x), z = Math.floor(f.z), y = Math.round(f.y);
  if (standable(w, x, y, z) || (f.path.length && !firm(at(w, x, y, z)))) return;
  for (let d = 1; d < BW.H; d++) for (const yy of [y + d, y - d]) if (standable(w, x, yy, z)) { f.y = yy; f.path = []; return; }
}
function spawnWolf(w) {
  const cx = BW.W / 2, cz = BW.D / 2, players = [...w.players.values()];
  let pick = null;
  for (let t = 0; t < 400; t++) {
    const x = 2 + Math.floor(Math.random() * (BW.W - 4)), z = 2 + Math.floor(Math.random() * (BW.D - 4)), y = BW.surface(w.blocks, x, z);
    if (!standable(w, x, y, z) || nearBrick(w, x, y, z, 1)) continue;
    pick = [x, y, z];
    if (Math.hypot(x - cx, z - cz) >= 18 && players.every(p => Math.hypot(x - p.x, z - p.z) >= 18)) break; // lejos de los niños
  }
  return pick && { x: pick[0] + .5, y: pick[1], z: pick[2] + .5, yaw: Math.random() * 6.28, st: "wander", t: 0, target: 0, path: [], replan: 0, wait: 0, cool: new Map(), blowAt: null, reached: false };
}
// ¡Soplaré y soplaré! Tumba la pared y lo que esté pegado a ella (hasta 150 bloques); regresan en orden, de abajo hacia arriba
function blow(w, f, c, toAll) {
  const out = [], seen = new Set([BW.idx(c.x, c.y, c.z)]), q = [[c.x, c.y, c.z]], now = Date.now();
  while (q.length && out.length < WOLF.MAX_BLOW) {
    const [x, y, z] = q.shift(), id = at(w, x, y, z);
    if (!BLOWABLE(id)) continue;
    out.push([x, y, z, id]);
    for (const [dx, dy, dz] of N6) {
      const nx = x + dx, ny = y + dy, nz = z + dz, k = BW.idx(nx, ny, nz);
      if (!BW.inside(nx, ny, nz) || ny < 1 || seen.has(k) || Math.max(Math.abs(nx - c.x), Math.abs(ny - c.y), Math.abs(nz - c.z)) > 5) continue;
      seen.add(k); q.push([nx, ny, nz]);
    }
  }
  const minY = Math.min(...out.map(b => b[1]));
  for (const [x, y, z, id] of out) { const i = BW.idx(x, y, z); w.blocks[i] = AIR; w.blown.set(i, { x, y, z, id, at: now + WOLF.REBUILD_MS + (y - minY) * 400 }); }
  if (out.length) toAll(w, { t: "sopla", from: [+f.x.toFixed(2), +f.z.toFixed(2)], cells: out });
}
const occupied = (w, x, y, z) => [...w.players.values()].some(p => x + 1 > p.x - .3 && x < p.x + .3 && z + 1 > p.z - .3 && z < p.z + .3 && y + 1 > p.y && y < p.y + 1.7)
  || (!!w.wolf && Math.floor(w.wolf.x) === x && Math.floor(w.wolf.z) === z && (y === Math.round(w.wolf.y) || y === Math.round(w.wolf.y) + 1));
function rebuild(w, toAll) {
  if (!w.blown.size) return;
  const now = Date.now(), done = [];
  for (const [i, b] of w.blown) {
    if (done.length >= 12) break;
    if (b.at > now) continue;
    if (w.blocks[i] !== AIR) { w.blown.delete(i); continue; }
    if (occupied(w, b.x, b.y, b.z)) { b.at = now + 1000; continue; } // no aparece un bloque encima de nadie
    w.blocks[i] = b.id; w.blown.delete(i); done.push([b.x, b.y, b.z, b.id]);
  }
  if (done.length) toAll(w, { t: "rearma", cells: done });
}
function tickWolf(w, dt, toAll) {
  if (!w.wolfOn) return;
  if (!w.wolf) { w.wolf = spawnWolf(w); return; }
  const f = w.wolf, now = Date.now(), players = [...w.players.values()];
  settle(w, f); f.t -= dt;
  const tgt = f.target ? players.find(p => p.id === f.target) : null;
  const go = (st, t) => { f.st = st; f.t = t || 0; };
  const giveUp = secs => { if (f.target) f.cool.set(f.target, now + secs * 1000); f.target = 0; f.path = []; f.wait = 0; go("sniff", 1); };
  const smell = () => {
    let best = null, bd = WOLF.SMELL;
    for (const p of players) { if (p.reading || (f.cool.get(p.id) || 0) > now) continue; const d = Math.hypot(p.x - f.x, p.y - f.y, p.z - f.z); if (d < bd) { bd = d; best = p; } }
    if (!best) return false;
    f.target = best.id; f.path = []; f.wait = 0; f.yaw = Math.atan2(best.x - f.x, best.z - f.z); go("smell", 1.2); return true;
  };
  switch (f.st) {
    case "wander":
      if (smell()) break;
      if (!f.path.length) {
        const a = Math.random() * 6.28, r = 4 + Math.random() * 6;
        f.path = plan(w, f, f.x + Math.sin(a) * r, f.y, f.z + Math.cos(a) * r, 1.5, false).path.slice(0, 12);
        if (!f.path.length) { go("sniff", 1 + Math.random()); break; }
      }
      if (follow(w, f, dt, WOLF.WALK) === "arrived") go("sniff", 1 + Math.random() * 1.5);
      break;
    case "sniff": if (!smell() && f.t <= 0) go("wander"); break;
    case "smell": if (!tgt) giveUp(0); else if (f.t <= 0) { go("chase"); f.replan = 0; } break;
    case "chase": {
      if (!tgt || tgt.reading || Math.hypot(tgt.x - f.x, tgt.z - f.z) > WOLF.LOSE) { giveUp(5); break; }
      const safe = playerSafe(w, tgt), dx = tgt.x - f.x, dz = tgt.z - f.z, d = Math.hypot(dx, dz);
      if (!safe && d <= WOLF.CATCH && Math.abs(tgt.y - f.y) <= 1.6) { // ¡FUUU! lo sopla lejos
        f.yaw = Math.atan2(dx, dz);
        toAll(w, { t: "lobo-ev", e: "fuu", id: tgt.id, d: [+(dx / (d || 1)).toFixed(2), +(dz / (d || 1)).toFixed(2)] });
        giveUp(20); go("fuu", 1.5); break;
      }
      f.replan -= dt;
      if (f.replan <= 0) { const r = plan(w, f, tgt.x, tgt.y, tgt.z, 1, true); f.path = r.path; f.reached = r.reached && !safe; f.replan = 1; }
      const res = follow(w, f, dt, WOLF.RUN);
      if (res === "blow") { f.blowAt = f.path[0]; f.yaw = Math.atan2(f.blowAt.x + .5 - f.x, f.blowAt.z + .5 - f.z); go("huff", 2.5); }
      else if (res === "arrived" && !f.reached) {
        // no puede llegar: si el niño está con los ladrillos, sopla de todos modos y se rinde
        if ((f.wait += dt) > 1.5) { f.wait = 0; f.yaw = Math.atan2(dx, dz); go(nearBrick(w, ...cellOf(tgt), 3) ? "huffFail" : "hmm", 2.5); }
      } else f.wait = 0;
      break;
    }
    case "huff":
      if (f.t <= 0) {
        const c = f.blowAt; f.blowAt = null;
        if (c && BLOWABLE(at(w, c.x, c.y, c.z)) && !nearBrick(w, c.x, c.y, c.z, 2)) blow(w, f, c, toAll);
        f.path = []; f.replan = 0; go("chase");
      }
      break;
    case "huffFail": if (f.t <= 0) go("fail", 2.5); break;
    case "fail": if (f.t <= 0) giveUp(30); break;
    case "hmm": if (f.t <= 0) giveUp(12); break;
    case "fuu": if (f.t <= 0) go("rest", 5); break;
    default: if (f.t <= 0) go("wander"); // rest
  }
}
const wolfInfo = w => w.wolf ? [+w.wolf.x.toFixed(2), w.wolf.y, +w.wolf.z.toFixed(2), +w.wolf.yaw.toFixed(2), w.wolf.st, w.wolf.target || 0] : null;

// ---------- mundos cargados en memoria ----------
function attach(wss) {
  const store = makeStore();
  const worlds = new Map(); // code → mundo cargado
  let nextId = 1;
  console.log("Mundo de Bloques: guardando en " + store.kind);

  const send = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
  const toAll = (w, m) => { const s = JSON.stringify(m); w.players.forEach((p, ws) => { if (ws.readyState === 1) ws.send(s); }); };

  async function load(code) {
    if (worlds.has(code)) return worlds.get(code);
    const rec = await store.get(code); if (!rec) return null;
    if (worlds.size >= MAX_WORLDS_LOADED) return null;
    const kind = BW.KINDS.includes(rec.kind) ? rec.kind : "natural";
    const blocks = BW.generate(rec.seed, kind), edits = {};
    for (const [k, v] of Object.entries(rec.edits || {})) { const i = +k, id = +v; if (i >= 0 && i < blocks.length && id >= 0 && id <= BW.MAX_ID) { blocks[i] = id; edits[i] = id; } }
    const w = { code, seed: rec.seed, kind, icon: iconFor(code, rec.icon), blocks, edits, dirty: false, players: new Map(), animals: spawnAnimals(blocks, rec.seed),
      ownerHash: rec.ownerHash || null, wolfOn: rec.wolf !== false, wolf: null, blown: new Map() };
    worlds.set(code, w); return w;
  }
  function spawnAnimals(blocks, seed) {
    const r = BW.rng(seed ^ 0x5eed), list = [], types = ["cerdo", "oveja", "pollo", "cerdo", "oveja", "pollo", "vaca"];
    for (let tries = 0; list.length < types.length && tries < 500; tries++) {
      const x = 4 + Math.floor(r() * (BW.W - 8)), z = 4 + Math.floor(r() * (BW.D - 8)), y = BW.surface(blocks, x, z);
      if (blocks[BW.idx(x, y - 1, z)] !== BW.B.GRASS) continue;
      list.push({ id: list.length + 1, type: types[list.length], x: x + .5, y, z: z + .5, yaw: r() * 6.28, turnIn: 1 + r() * 3, walk: true });
    }
    return list;
  }
  // Punto de inicio: el pasto más cercano al centro, para no aparecer en un hoyo o en el agua
  function spawnPoint(w) {
    const cx = BW.W / 2, cz = BW.D / 2;
    for (let r = 0; r < BW.W / 2; r++) for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
      const x = cx + dx, z = cz + dz, y = BW.surface(w.blocks, x, z);
      if (w.blocks[BW.idx(x, y - 1, z)] === BW.B.GRASS && y + 2 < BW.H && w.blocks[BW.idx(x, y + 1, z)] === BW.B.AIR) return [x + .2 + Math.random() * .6, z + .2 + Math.random() * .6];
    }
    return [cx + .5, cz + .5];
  }
  const groundY = (w, x, z) => { const xi = Math.floor(x), zi = Math.floor(z); if (!BW.inside(xi, 0, zi)) return null; return BW.surface(w.blocks, xi, zi); };
  function tickAnimals(w, dt) {
    for (const a of w.animals) {
      a.turnIn -= dt;
      if (a.turnIn <= 0) { a.yaw += (Math.random() - .5) * 2.5; a.walk = Math.random() < .7; a.turnIn = 1.5 + Math.random() * 3; }
      if (!a.walk) continue;
      const speed = a.type === "pollo" ? 1.4 : 1;
      const nx = a.x + Math.sin(a.yaw) * speed * dt, nz = a.z + Math.cos(a.yaw) * speed * dt, ny = groundY(w, nx, nz);
      const below = ny == null ? -1 : w.blocks[BW.idx(Math.floor(nx), ny - 1, Math.floor(nz))];
      // no se meten al agua, no se salen del mundo y solo suben o bajan un bloque
      if (ny == null || nx < 1 || nz < 1 || nx > BW.W - 1 || nz > BW.D - 1 || below === BW.B.WATER || Math.abs(ny - a.y) > 1) { a.yaw += Math.PI * (.5 + Math.random()); continue; }
      a.x = nx; a.z = nz; a.y = ny;
    }
  }

  // Bucles: jugadores 10 veces por segundo, animales 4, guardado cada 15 s.
  setInterval(() => worlds.forEach(w => {
    if (!w.players.size) return;
    toAll(w, { t: "players", list: [...w.players.values()].map(p => [p.id, p.name, p.color, +p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2), +p.yaw.toFixed(2), p.reading ? 1 : 0]) });
  }), 100).unref();
  setInterval(() => worlds.forEach(w => {
    if (!w.players.size) return;
    tickAnimals(w, .25); tickWolf(w, .25, toAll); rebuild(w, toAll);
    toAll(w, { t: "animals", list: w.animals.map(a => [a.id, a.type, +a.x.toFixed(2), a.y, +a.z.toFixed(2), +a.yaw.toFixed(2)]), wolf: wolfInfo(w) });
  }), 250).unref();
  async function saveWorld(w) { if (!w.dirty) return; w.dirty = false; try { await store.save(w.code, w.edits); } catch (e) { w.dirty = true; console.log("No se pudo guardar un mundo: " + e.message); } }
  setInterval(() => worlds.forEach(w => {
    saveWorld(w);
    if (!w.players.size && !w.dirty) worlds.delete(w.code); // se descarga cuando ya nadie juega y está guardado
  }), 15000).unref();

  async function newCode(kind, icon, ownerHash) {
    for (let i = 0; i < 30; i++) {
      const code = WORDS[Math.floor(Math.random() * WORDS.length)] + "-" + (10 + Math.floor(Math.random() * 90));
      if (await store.create(code, BW.hash32(code + ":" + Date.now()), kind, icon, ownerHash)) return code;
    }
    return null;
  }
  // Cuántos mundos se crearon desde cada conexión en las últimas 24 h (en memoria)
  const createdBy = new Map();
  function canCreate(ip) {
    const now = Date.now(), list = (createdBy.get(ip) || []).filter(t => now - t < 864e5);
    createdBy.set(ip, list); return list.length < MAX_CREATES_PER_IP_PER_DAY;
  }
  const cleanName = s => (typeof s === "string" ? s.replace(/[\u0000-\u001f​-‏‪-‮<>]/g, "").trim().slice(0, 14) : "") || "Amigo";

  wss.on("connection", (ws, req) => {
    let w = null, me = null, budget = { t: Date.now(), n: 0 }, ownerKey = null;
    const ip = String((req && req.headers["x-forwarded-for"]) || (req && req.socket.remoteAddress) || "?").split(",")[0].trim();
    ws.alive = true; ws.on("pong", () => { ws.alive = true; });
    ws.on("message", raw => handle(raw).catch(e => { console.log("Error atendiendo un mensaje: " + e.message); send(ws, { t: "error", msg: "El servidor tuvo un problema. Intenta otra vez en un momento." }); }));
    async function handle(raw) {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m !== "object") return;
      if (m.t === "delete") {
        const code = String(m.code || "").toLowerCase().trim();
        if (!ROOM_RE.test(code) || typeof m.key !== "string") return send(ws, { t: "error", msg: "No se pudo borrar ese mundo." });
        const loaded = worlds.get(code);
        if (loaded && loaded.players.size) return send(ws, { t: "error", msg: "Hay amigos jugando en ese mundo ahora. Bórralo más tarde." });
        if (!(await store.remove(code, sha(m.key)))) return send(ws, { t: "error", msg: "Solo quien creó el mundo lo puede borrar." });
        worlds.delete(code); console.log("Mundo borrado por su creador");
        return send(ws, { t: "deleted", code });
      }
      if (m.t === "create" || m.t === "join") {
        if (w) return;
        let code;
        if (m.t === "create") {
          if (!canCreate(ip)) return send(ws, { t: "error", msg: "Ya se crearon muchos mundos hoy desde aquí. Entra a uno de tus mundos o intenta mañana." });
          if ((await store.count()) >= MAX_WORLDS_TOTAL) return send(ws, { t: "error", msg: "El servidor ya tiene demasiados mundos. Entra a uno que ya exista." });
          const avoid = Array.isArray(m.avoid) ? m.avoid : [], free = ICONS.filter(i => !avoid.includes(i)), pool = free.length ? free : ICONS;
          const icon = pool[Math.floor(Math.random() * pool.length)];
          ownerKey = crypto.randomBytes(16).toString("hex");
          code = await newCode(BW.KINDS.includes(m.kind) ? m.kind : "natural", icon, sha(ownerKey));
          if (code) createdBy.get(ip).push(Date.now());
        } else code = String(m.code || "").toLowerCase().trim();
        if (!code) return send(ws, { t: "error", msg: "No se pudo crear el mundo. Intenta otra vez." });
        if (!ROOM_RE.test(code)) return send(ws, { t: "error", msg: "Ese código no es válido. Se ve así: luna-27" });
        let world; try { world = await load(code); } catch (e) { return send(ws, { t: "error", msg: "El servidor no pudo abrir el mundo. Intenta en un momento." }); }
        if (!world) return send(ws, { t: "error", msg: "No existe un mundo con ese código." });
        if (world.players.size >= MAX_PLAYERS) return send(ws, { t: "error", msg: "Ese mundo ya tiene " + MAX_PLAYERS + " jugadores." });
        w = world;
        const used = new Set([...w.players.values()].map(p => p.color));
        const color = COLORS.includes(m.color) && !used.has(m.color) ? m.color : (COLORS.find(c => !used.has(c)) || COLORS[0]);
        const [sx, sz] = spawnPoint(w);
        me = { id: nextId++, name: cleanName(m.name), color, x: sx, y: BW.surface(w.blocks, Math.floor(sx), Math.floor(sz)) + .1, z: sz, yaw: 0 };
        w.players.set(ws, me);
        send(ws, { t: "world", code: w.code, icon: w.icon, ownerKey: m.t === "create" ? ownerKey : undefined, seed: w.seed, kind: w.kind, edits: Object.entries(w.edits), you: me.id, color, spawn: [me.x, me.y, me.z],
          lobo: w.wolfOn, sinDueno: !w.ownerHash, blown: [...w.blown.keys()] });
        return;
      }
      if (!w) return;
      if (m.t === "pos" && Array.isArray(m.p)) {
        const [x, y, z] = m.p.map(Number);
        if ([x, y, z].every(Number.isFinite)) { me.x = Math.min(Math.max(x, -5), BW.W + 5); me.y = Math.min(Math.max(y, -5), BW.H + 10); me.z = Math.min(Math.max(z, -5), BW.D + 5); }
        if (Number.isFinite(+m.r)) me.yaw = +m.r;
      } else if (m.t === "status") {
        me.reading = !!m.reading; // está en su pausa de lectura: los demás ven 📖 sobre su muñeco (y el lobo no lo busca)
      } else if (m.t === "lobo") {
        // Prender o dormir al lobo: solo quien creó el mundo (en mundos viejos sin dueño, cualquiera)
        const now = Date.now(); if (now - (w.wolfToggled || 0) < 1500) return;
        if (w.ownerHash && !(typeof m.key === "string" && sha(m.key) === w.ownerHash)) return send(ws, { t: "aviso", msg: "Solo quien creó este mundo puede cambiar al lobo." });
        w.wolfToggled = now; w.wolfOn = !!m.on; if (!w.wolfOn) w.wolf = null;
        store.setWolf(w.code, w.wolfOn).catch(e => console.log("No se pudo guardar el lobo: " + e.message));
        toAll(w, { t: "lobo", on: w.wolfOn });
      } else if (m.t === "test-lobo" && process.env.BLOQUES_TEST === "1") {
        // solo en pruebas locales: pone al lobo en un lugar
        if (!w.wolf) w.wolf = spawnWolf(w);
        if (w.wolf) { Object.assign(w.wolf, { x: +m.x, y: +m.y, z: +m.z, st: "wander", t: 0, path: [], target: 0, wait: 0 }); w.wolf.cool.clear(); }
      } else if (m.t === "set") {
        const now = Date.now(); if (now - budget.t > 1000) budget = { t: now, n: 0 }; if (++budget.n > MAX_SETS_PER_SEC) return;
        const x = m.x | 0, y = m.y | 0, z = m.z | 0, id = m.id | 0;
        if (!BW.inside(x, y, z) || y === 0 || id < 0 || id > BW.MAX_ID || id === BW.B.WATER) return; // el piso de abajo no se rompe
        const i = BW.idx(x, y, z);
        if (w.blocks[i] === id) return;
        if (Object.keys(w.edits).length >= MAX_EDITS && !(i in w.edits)) return;
        w.blown.delete(i); // si el lobo lo había tumbado, manda lo que puso el niño
        w.blocks[i] = id; w.edits[i] = id; w.dirty = true;
        toAll(w, { t: "set", x, y, z, id, by: me.id });
      }
    }
    ws.on("close", () => { if (w) { w.players.delete(ws); toAll(w, { t: "left", id: me.id }); saveWorld(w); } });
  });
  setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 25000).unref();
}

module.exports = { attach };
