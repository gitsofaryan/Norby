/**
 * Generates the PWA icon set without any image dependencies.
 *
 * The previous icons were 644 KB each, 682x1024, and declared as 192/512.
 * These are real square PNGs with correct sizes, a maskable variant, and an
 * apple-touch icon.
 *
 * Run: node scripts/generate-icons.mjs
 */
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const OUT = join(process.cwd(), "public");

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const start = [245, 158, 11]; // amber-500
const end = [244, 63, 94]; // rose-500

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function inTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/**
 * A white map pin with a gradient dot, on a warm gradient field.
 * `maskable` fills the whole square and keeps the pin inside the safe zone.
 */
function renderIcon(size, { maskable = false } = {}) {
  const SS = 4;
  const W = size * SS;
  const out = Buffer.alloc(size * size * 4);

  const radius = maskable ? 0 : size * 0.22 * SS;
  const scale = maskable ? 0.66 : 0.92;
  const cx = W / 2;
  const cy = W * 0.44;
  const head = W * 0.16 * scale;
  const tail = W * 0.32 * scale;
  const hole = head * 0.44;

  const acc = new Float64Array(size * size * 3);
  const alpha = new Float64Array(size * size);

  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const t = (x / W) * 0.45 + (y / W) * 0.55;
      let color = mix(start, end, Math.min(1, Math.max(0, t)));
      let a = 1;

      if (!maskable) {
        const r = radius;
        const dx = Math.max(r - x, 0, x - (W - r));
        const dy = Math.max(r - y, 0, y - (W - r));
        if (dx * dx + dy * dy > r * r) a = 0;
      }

      if (a > 0) {
        const inHead = Math.hypot(x - cx, y - cy) <= head;
        const inTail = inTriangle(cx - head * 0.78, cy, cx + head * 0.78, cy, cx, cy + tail);
        if (inHead || inTail) {
          color = [255, 255, 255];
          if (Math.hypot(x - cx, y - cy) <= hole) color = mix(start, end, 0.35);
        }
      }

      const ox = Math.floor(x / SS);
      const oy = Math.floor(y / SS);
      const idx = oy * size + ox;
      acc[idx * 3] += color[0] * a;
      acc[idx * 3 + 1] += color[1] * a;
      acc[idx * 3 + 2] += color[2] * a;
      alpha[idx] += a;
    }
  }

  const samples = SS * SS;
  for (let i = 0; i < size * size; i++) {
    const a = alpha[i] / samples;
    out[i * 4] = Math.round(acc[i * 3] / samples);
    out[i * 4 + 1] = Math.round(acc[i * 3 + 1] / samples);
    out[i * 4 + 2] = Math.round(acc[i * 3 + 2] / samples);
    out[i * 4 + 3] = Math.round(a * 255);
  }

  return encodePng(size, size, out);
}

mkdirSync(join(OUT, "icons"), { recursive: true });

const targets = [
  ["icon-192x192.png", 192, {}],
  ["icon-512x512.png", 512, {}],
  ["icon-maskable-512.png", 512, { maskable: true }],
  ["apple-touch-icon.png", 180, {}],
];

for (const [name, size, options] of targets) {
  const file = join(OUT, name);
  mkdirSync(dirname(file), { recursive: true });
  const png = renderIcon(size, options);
  writeFileSync(file, png);
  console.log(`${name.padEnd(28)} ${size}x${size}  ${(png.length / 1024).toFixed(1)} KB`);
}
