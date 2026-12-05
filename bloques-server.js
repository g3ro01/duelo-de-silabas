// Mundo de Bloques: mundos compartidos por código. El servidor recibe cada bloque puesto o quitado,
// mueve a los animalitos y guarda cada mundo (Postgres si hay DATABASE_URL; si no, archivo o memoria).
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
    const init = () => ready || (ready = pool.query("CREATE TABLE IF NOT EXISTS mundos (code text PRIMARY KEY, seed bigint NOT NULL, edits jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())").then(() => pool.query("ALTER TABLE mundos ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'natural', ADD COLUMN IF NOT EXISTS icon text, ADD COLUMN IF NOT EXISTS owner_hash text")).catch(e => { ready = null; throw e; }));
    init().then(() => console.log("Base de datos lista"), e => console.log("Base de datos no disponible todavía: " + e.message));
    return {
      kind: "postgres",
      async get(code) { await init(); const r = await pool.query("SELECT seed, edits, kind, icon FROM mundos WHERE code = $1", [code]); return r.rows[0] ? { seed: Number(r.rows[0].seed), edits: r.rows[0].edits, kind: r.rows[0].kind, icon: r.rows[0].icon } : null; },
      async create(code, seed, kind, icon, ownerHash) { await init(); const r = await pool.query("INSERT INTO mundos (code, seed, kind, icon, owner_hash) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [code, seed, kind, icon, ownerHash]); return r.rowCount === 1; },
      async remove(code, ownerHash) { await init(); const r = await pool.query("DELETE FROM mundos WHERE code = $1 AND owner_hash = $2", [code, ownerHash]); return r.rowCount === 1; },
      async count() { await init(); const r = await pool.query("SELECT count(*)::int AS n FROM mundos"); return r.rows[0].n; },
      async save(code, edits) { await init(); await pool.query("UPDATE mundos SET edits = $2, updated_at = now() WHERE code = $1", [code, JSON.stringify(edits)]); }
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
    async save(code, edits) { if (data[code]) { data[code].edits = edits; flush(); } }
  };
}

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
    const w = { code, seed: rec.seed, kind, icon: iconFor(code, rec.icon), blocks, edits, dirty: false, players: new Map(), animals: spawnAnimals(blocks, rec.seed) };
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
    tickAnimals(w, .25);
    toAll(w, { t: "animals", list: w.animals.map(a => [a.id, a.type, +a.x.toFixed(2), a.y, +a.z.toFixed(2), +a.yaw.toFixed(2)]) });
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
        send(ws, { t: "world", code: w.code, icon: w.icon, ownerKey: m.t === "create" ? ownerKey : undefined, seed: w.seed, kind: w.kind, edits: Object.entries(w.edits), you: me.id, color, spawn: [me.x, me.y, me.z] });
        return;
      }
      if (!w) return;
      if (m.t === "pos" && Array.isArray(m.p)) {
        const [x, y, z] = m.p.map(Number);
        if ([x, y, z].every(Number.isFinite)) { me.x = Math.min(Math.max(x, -5), BW.W + 5); me.y = Math.min(Math.max(y, -5), BW.H + 10); me.z = Math.min(Math.max(z, -5), BW.D + 5); }
        if (Number.isFinite(+m.r)) me.yaw = +m.r;
      } else if (m.t === "status") {
        me.reading = !!m.reading; // está en su pausa de lectura: los demás ven 📖 sobre su muñeco
      } else if (m.t === "set") {
        const now = Date.now(); if (now - budget.t > 1000) budget = { t: now, n: 0 }; if (++budget.n > MAX_SETS_PER_SEC) return;
        const x = m.x | 0, y = m.y | 0, z = m.z | 0, id = m.id | 0;
        if (!BW.inside(x, y, z) || y === 0 || id < 0 || id > BW.MAX_ID || id === BW.B.WATER) return; // el piso de abajo no se rompe
        const i = BW.idx(x, y, z);
        if (w.blocks[i] === id) return;
        if (Object.keys(w.edits).length >= MAX_EDITS && !(i in w.edits)) return;
        w.blocks[i] = id; w.edits[i] = id; w.dirty = true;
        toAll(w, { t: "set", x, y, z, id, by: me.id });
      }
    }
    ws.on("close", () => { if (w) { w.players.delete(ws); toAll(w, { t: "left", id: me.id }); saveWorld(w); } });
  });
  setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 25000).unref();
}

module.exports = { attach };
