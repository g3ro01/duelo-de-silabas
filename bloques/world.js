// Mundo de Bloques: generación del terreno compartida por el navegador y el servidor.
// El mismo código (semilla) produce siempre el mismo terreno; lo que construyen los niños se guarda aparte.
(function (root) {
  const W = 64, H = 32, D = 64;   // ancho (x), alto (y), fondo (z)
  const SEA = 8;                  // nivel del agua
  const B = {
    AIR: 0, GRASS: 1, DIRT: 2, STONE: 3, SAND: 4, WOOD: 5, LEAVES: 6, WATER: 7, BRICK: 8, PLANK: 9,
    WHITE: 10, RED: 11, YELLOW: 12, BLUE: 13, GREEN: 14, ORANGE: 15, PINK: 16, PURPLE: 17, BLACK: 18, GLASS: 19
  };
  const NAMES = ["Aire", "Pasto", "Tierra", "Piedra", "Arena", "Tronco", "Hojas", "Agua", "Ladrillo", "Madera",
    "Blanco", "Rojo", "Amarillo", "Azul", "Verde", "Naranja", "Rosa", "Morado", "Negro", "Vidrio"];
  const MAX_ID = 19;

  function hash32(str) { let h = 2166136261; for (const c of String(str)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
  function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  const idx = (x, y, z) => (y * D + z) * W + x;
  const inside = (x, y, z) => x >= 0 && y >= 0 && z >= 0 && x < W && y < H && z < D;
  const solid = id => id !== B.AIR && id !== B.WATER;

  // Ruido suave por valores en rejilla (dos capas): colinas bajas, fáciles de recorrer.
  function noise2(r, cell) {
    const gw = Math.ceil(W / cell) + 2, gd = Math.ceil(D / cell) + 2, g = new Float32Array(gw * gd);
    for (let i = 0; i < g.length; i++) g[i] = r();
    const s = t => t * t * (3 - 2 * t);
    return (x, z) => {
      const fx = x / cell, fz = z / cell, ix = Math.floor(fx), iz = Math.floor(fz), tx = s(fx - ix), tz = s(fz - iz);
      const a = g[iz * gw + ix], b = g[iz * gw + ix + 1], c = g[(iz + 1) * gw + ix], d = g[(iz + 1) * gw + ix + 1];
      return (a + (b - a) * tx) + ((c + (d - c) * tx) - (a + (b - a) * tx)) * tz;
    };
  }

  // Mundo plano para empezar desde cero: piedra, tierra y pasto parejo, sin agua ni árboles.
  const FLAT = 4;
  function generateFlat() {
    const blocks = new Uint8Array(W * H * D);
    for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) for (let y = 0; y <= FLAT; y++)
      blocks[idx(x, y, z)] = y === 0 ? B.STONE : y < FLAT ? B.DIRT : B.GRASS;
    return blocks;
  }

  function generate(seed, kind) {
    if (kind === "plano") return generateFlat();
    const r = rng(seed), big = noise2(r, 16), small = noise2(r, 6);
    const blocks = new Uint8Array(W * H * D), height = new Int16Array(W * D);
    for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
      // bordes un poco más altos para que el mundo se sienta como una isla con orilla
      const h = Math.round(5 + big(x, z) * 11 + small(x, z) * 3);
      height[z * W + x] = h;
      for (let y = 0; y <= h; y++) {
        let id = y < h - 3 ? B.STONE : y < h ? B.DIRT : (h <= SEA + 1 ? B.SAND : B.GRASS);
        if (y === 0) id = B.STONE;
        blocks[idx(x, y, z)] = id;
      }
      for (let y = h + 1; y <= SEA; y++) blocks[idx(x, y, z)] = B.WATER;
    }
    // Árboles
    for (let z = 3; z < D - 3; z++) for (let x = 3; x < W - 3; x++) {
      const h = height[z * W + x];
      if (blocks[idx(x, h, z)] !== B.GRASS || r() > 0.018) continue;
      let clear = true;
      for (let dz = -2; dz <= 2 && clear; dz++) for (let dx = -2; dx <= 2; dx++) if (blocks[idx(x + dx, h + 1, z + dz)] === B.WOOD) { clear = false; break; }
      if (!clear || h + 7 >= H) continue;
      for (let y = 1; y <= 4; y++) blocks[idx(x, h + y, z)] = B.WOOD;
      for (let y = 3; y <= 6; y++) {
        const rad = y >= 6 ? 0 : y === 5 ? 1 : 2;
        for (let dz = -rad; dz <= rad; dz++) for (let dx = -rad; dx <= rad; dx++) {
          if (Math.abs(dx) === 2 && Math.abs(dz) === 2) continue;
          const i = idx(x + dx, h + y, z + dz);
          if (blocks[i] === B.AIR) blocks[i] = B.LEAVES;
        }
      }
    }
    return blocks;
  }

  // Altura del primer espacio libre sobre el suelo en (x, z)
  function surface(blocks, x, z) {
    for (let y = H - 1; y >= 0; y--) if (blocks[idx(x, y, z)] !== B.AIR) return y + 1;
    return 1;
  }

  const KINDS = ["natural", "plano"];
  const api = { W, H, D, SEA, B, NAMES, MAX_ID, KINDS, hash32, rng, idx, inside, solid, generate, surface };
  if (typeof module === "object" && module.exports) module.exports = api; else root.BlockWorld = api;
})(typeof self !== "undefined" ? self : this);
