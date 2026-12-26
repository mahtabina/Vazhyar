// Generates crisp, high-contrast RGBA PNG icons for PWA manifest and iOS apple-touch-icon.
// Uses only Node built-in modules (fs, path, zlib) — zero extra dependencies.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const publicDir = path.resolve('public');
fs.mkdirSync(publicDir, { recursive: true });

// CRC32 table for valid PNG chunks
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter type None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function blend(dst, r, g, b, a, idx) {
  const sa = Math.max(0, Math.min(1, a));
  const inv = 1 - sa;
  dst[idx] = Math.round(r * sa + dst[idx] * inv);
  dst[idx + 1] = Math.round(g * sa + dst[idx + 1] * inv);
  dst[idx + 2] = Math.round(b * sa + dst[idx + 2] * inv);
  dst[idx + 3] = 255;
}

// Signed distance to a rounded square centered at (0,0)
function sdRoundBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - r;
}

// Minimalist Persian editorial emblem:
// Deep lapis background with an ivory open diamond-arch framing a warm gold dot (inspired by Persian "نوشته / نقطه").
function renderIcon(size, { maskable = false } = {}) {
  const buf = Buffer.alloc(size * size * 4);
  const scale = maskable ? 0.64 : 0.78;
  const half = size / 2;
  const aa = 1.25 / size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const nx = (x + 0.5 - half) / half; // -1..1
      const ny = (y + 0.5 - half) / half; // -1..1

      // Deep lapis vertical gradient (#1B435D -> #122E42)
      const t = (y / size) * 0.8 + (x / size) * 0.2;
      const bgR = Math.round(28 - 11 * t);
      const bgG = Math.round(72 - 26 * t);
      const bgB = Math.round(99 - 33 * t);
      buf[idx] = bgR;
      buf[idx + 1] = bgG;
      buf[idx + 2] = bgB;
      buf[idx + 3] = 255;

      // Subtle inner tile frame
      const sx = nx / scale;
      const sy = ny / scale;

      // Rotated 45deg diamond ring (shamseh-inspired minimal mark)
      const rx = (sx + sy) * Math.SQRT1_2;
      const ry = (sy - sx) * Math.SQRT1_2;
      const dOuterDiamond = sdRoundBox(rx, ry, 0.56, 0.56, 0.08);
      const dInnerDiamond = sdRoundBox(rx, ry, 0.42, 0.42, 0.05);
      const dRing = Math.max(dOuterDiamond, -dInnerDiamond);

      // Upright square ring intersecting to form subtle 8-point geometry
      const dOuterSq = sdRoundBox(sx, sy, 0.56, 0.56, 0.12);
      const dInnerSq = sdRoundBox(sx, sy, 0.43, 0.43, 0.08);
      const dSqRing = Math.max(dOuterSq, -dInnerSq);

      const alphaDiamond = Math.max(0, Math.min(1, 0.5 - dRing / (aa * 2)));
      const alphaSq = Math.max(0, Math.min(1, 0.5 - dSqRing / (aa * 2)));
      const starAlpha = Math.max(alphaDiamond * 0.92, alphaSq * 0.55);

      if (starAlpha > 0) {
        blend(buf, 247, 244, 236, starAlpha, idx);
      }

      // Central warm ochre/gold diamond dot (نقطه‌ی واژه)
      const dCenter = sdRoundBox(rx, ry, 0.17, 0.17, 0.035);
      const dotAlpha = Math.max(0, Math.min(1, 0.5 - dCenter / (aa * 2)));
      if (dotAlpha > 0) {
        blend(buf, 224, 179, 92, dotAlpha, idx);
      }
    }
  }

  return encodePng(size, size, buf);
}

const outputs = [
  { file: 'apple-touch-icon.png', size: 180, maskable: false },
  { file: 'icon-192.png', size: 192, maskable: false },
  { file: 'icon-512.png', size: 512, maskable: false },
  { file: 'icon-maskable-512.png', size: 512, maskable: true },
];

for (const out of outputs) {
  const png = renderIcon(out.size, { maskable: out.maskable });
  fs.writeFileSync(path.join(publicDir, out.file), png);
  console.log(`Generated public/${out.file} (${png.length} bytes)`);
}
