// Generates the PNG icons (no dependencies): node tools/make-icons.mjs
// Draws the same design as icons/icon.svg. Maskable variant shrinks the glyph into the safe zone.
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'icons');
mkdirSync(out, { recursive: true });

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, c]);
}
const png = (size, rgb) => {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 3 + 1)] = 0; rgb.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
};

// Glyph in a 512 design space (matches icon.svg). Returns true if (x,y) is white.
const segDist = (px, py, ax, ay, bx, by) => { const dx = bx - ax, dy = by - ay; const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))); return Math.hypot(px - ax - t * dx, py - ay - t * dy); };
function glyph(x, y) {
  if (segDist(x, y, 256, 150, 256, 240) <= 50) return true;                       // capsule body
  const r = Math.hypot(x - 256, y - 250); if (y >= 250 && r >= 97 && r <= 119) return true; // U arc
  if (Math.abs(x - 256) <= 11 && y >= 352 && y <= 416) return true;               // stem
  if (y >= 410 && y <= 432 && Math.abs(x - 256) <= 60) return true;               // base
  return false;
}

function render(size, scale) {
  const buf = Buffer.alloc(size * size * 3), SS = 3;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let w = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const gx = ((x + (sx + 0.5) / SS) / size * 512 - 256) / scale + 256, gy = ((y + (sy + 0.5) / SS) / size * 512 - 256) / scale + 256;
      if (glyph(gx, gy)) w++;
    }
    const k = w / (SS * SS), i = (y * size + x) * 3;
    buf[i] = Math.round(198 + (255 - 198) * k); buf[i + 1] = Math.round(40 + (255 - 40) * k); buf[i + 2] = Math.round(40 + (255 - 40) * k);
  }
  return buf;
}

writeFileSync(join(out, 'icon-192.png'), png(192, render(192, 1)));
writeFileSync(join(out, 'icon-512.png'), png(512, render(512, 1)));
writeFileSync(join(out, 'icon-maskable-512.png'), png(512, render(512, 0.72))); // glyph inside the 80% safe zone
console.log('icons written to', out);
