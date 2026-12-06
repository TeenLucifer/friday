#!/usr/bin/env node
/**
 * Reproducible icon generator for Friday Desktop (星期五).
 *
 * Generates:
 * 1. Crisp 1x (24x24) and 2x (48x48) pixel-dino tray icons for BOTH dark & light system bars
 *    across 4 states:
 *      - running       (standing dino + green status dot)
 *      - busy_1        (right-leg-lifted running dino + yellow status dot)
 *      - busy_2        (left-leg-lifted running dino + yellow status dot)
 *      - stopped       (muted gray standing dino, no status dot)
 *    Rendered with a zero-antialiasing pure-Node PNG encoder directly from the 20x21 Chrome dino
 *    pixel matrix so every pixel edge stays razor-sharp on 1x and Retina/HiDPI displays.
 *
 * 2. App icons from Version A (dark geek) and Version B (light classic):
 *      - PNG set: 32x32, 128x128, 128x128@2x, 256x256, 512x512, 1024x1024 (dark + light)
 *      - macOS .icns: icon.icns (dark fallback) & icon-light.icns (light)
 *      - macOS Assets.xcassets/AppIcon.appiconset (light=Version B, dark=Version A)
 *        + compiled Assets.car automatically when full Xcode `actool` is available
 *      - Windows .ico: icon.ico (dark fallback) & icon-light.ico (light)
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..');
const assetsDir = path.join(desktopDir, 'assets');
const iconsOutDir = path.join(desktopDir, 'src-tauri', 'icons');
const trayOutDir = path.join(iconsOutDir, 'tray');

// Load sharp from parent claudecodeui/node_modules if available.
const require = createRequire(import.meta.url);
let sharp = null;
try {
  sharp = require(path.join(repoRoot, 'node_modules', 'sharp'));
} catch {
  try {
    sharp = require('sharp');
  } catch {
    sharp = null;
  }
}

// ---------------------------------------------------------------------------
// 1. Pure-Node CRC32 + PNG + ICO encoder (pixel-exact, zero external deps)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIcoFromPngs(entries) {
  // entries: Array<{ size: number, png: Buffer }>
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(count, 4);

  const dir = Buffer.alloc(count * 16);
  let offset = 6 + count * 16;
  const chunks = [header, dir];

  for (let i = 0; i < count; i += 1) {
    const { size, png } = entries[i];
    const base = i * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(png.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    chunks.push(png);
    offset += png.length;
  }

  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// 2. Chrome 8-bit Pixel Dino Matrix (20 cols x 21 rows, faithful to assets/dino_tray_template.svg)
// ---------------------------------------------------------------------------

const DINO_UPPER = [
  '..........########..', // y=0  (svg y=1:  x=11..18 -> shifted left by 1 => 10..17)
  '.........##########.', // y=1  (svg y=2:  x=10..19 -> 9..18)
  '.........##.#######.', // y=2  (svg y=3:  eye cutout at x=11)
  '.........##########.', // y=3  (svg y=4)
  '.........##########.', // y=4  (svg y=5)
  '.........#####......', // y=5  (svg y=6:  mouth)
  '.........#########..', // y=6  (svg y=7:  lower jaw)
  '#.......######......', // y=7  (svg y=8:  tail tip + neck)
  '#......########.....', // y=8  (svg y=9)
  '##....###########...', // y=9  (svg y=10: arm)
  '###..##########.#...', // y=10 (svg y=11: hand hook)
  '###############.....', // y=11 (svg y=12)
  '###############.....', // y=12 (svg y=13)
  '.#############......', // y=13 (svg y=14)
  '..###########.......', // y=14 (svg y=15)
  '...#########........', // y=15 (svg y=16)
  '....#######.........', // y=16 (svg y=17)
];

const DINO_LEGS = {
  standing: [
    '.....##..##.........', // y=17 (svg y=18)
    '.....##...#.........', // y=18 (svg y=19)
    '.....#....#.........', // y=19 (svg y=20)
    '.....##...##........', // y=20 (svg y=21)
  ],
  // Running pose 1: right leg lifted & bent forward (matches assets/dino_icon_preview.svg)
  busy_1: [
    '.....##..###........', // y=17
    '.....##.............', // y=18
    '.....###............', // y=19
    '....................', // y=20
  ],
  // Running pose 2: left leg lifted, right leg planted
  busy_2: [
    '.....###.##.........', // y=17
    '.........##.........', // y=18
    '.........###........', // y=19
    '....................', // y=20
  ],
};

// 5x5 crisp rounded status dot mask (at 1x logical pixels -> 10x10 at 2x)
const DOT_MASK_5X5 = [
  '.###.',
  '#####',
  '#####',
  '#####',
  '.###.',
];

function parseHexRgba(hex, alpha = 255) {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
    alpha,
  ];
}

function renderTrayIconPng({ pose, dinoHex, dotHex, scale }) {
  const logicalW = 24;
  const logicalH = 24;
  const width = logicalW * scale;
  const height = logicalH * scale;
  const rgba = Buffer.alloc(width * height * 4, 0);

  const setLogicalPixel = (lx, ly, color) => {
    if (lx < 0 || lx >= logicalW || ly < 0 || ly >= logicalH) return;
    for (let sy = 0; sy < scale; sy += 1) {
      for (let sx = 0; sx < scale; sx += 1) {
        const px = lx * scale + sx;
        const py = ly * scale + sy;
        const idx = (py * width + px) * 4;
        rgba[idx] = color[0];
        rgba[idx + 1] = color[1];
        rgba[idx + 2] = color[2];
        rgba[idx + 3] = color[3];
      }
    }
  };

  const rows = [...DINO_UPPER, ...DINO_LEGS[pose]];
  const dinoColor = parseHexRgba(dinoHex);
  const offsetX = 1;
  const offsetY = 2;

  for (let r = 0; r < rows.length; r += 1) {
    const line = rows[r];
    for (let c = 0; c < line.length; c += 1) {
      if (line[c] === '#') {
        setLogicalPixel(offsetX + c, offsetY + r, dinoColor);
      }
    }
  }

  if (dotHex) {
    const dotColor = parseHexRgba(dotHex);
    const dotX = 18;
    const dotY = 17;
    for (let r = 0; r < DOT_MASK_5X5.length; r += 1) {
      const line = DOT_MASK_5X5[r];
      for (let c = 0; c < line.length; c += 1) {
        if (line[c] === '#') {
          setLogicalPixel(dotX + c, dotY + r, dotColor);
        }
      }
    }
  }

  return encodePngRgba(width, height, rgba);
}

async function generateTrayIcons() {
  await fsp.mkdir(trayOutDir, { recursive: true });

  // dark = dark system menu bar / taskbar (light white dino)
  // light = light system menu bar / taskbar (dark charcoal dino)
  const variants = [
    // Dark system bar
    { name: 'tray-dark-running', pose: 'standing', dinoHex: '#F5F7FA', dotHex: '#34D399' },
    { name: 'tray-dark-busy-1', pose: 'busy_1', dinoHex: '#F5F7FA', dotHex: '#FACC15' },
    { name: 'tray-dark-busy-2', pose: 'busy_2', dinoHex: '#F5F7FA', dotHex: '#FACC15' },
    { name: 'tray-dark-stopped', pose: 'standing', dinoHex: '#8A90A4', dotHex: null },
    // Light system bar
    { name: 'tray-light-running', pose: 'standing', dinoHex: '#24262C', dotHex: '#16A34A' },
    { name: 'tray-light-busy-1', pose: 'busy_1', dinoHex: '#24262C', dotHex: '#D97706' },
    { name: 'tray-light-busy-2', pose: 'busy_2', dinoHex: '#24262C', dotHex: '#D97706' },
    { name: 'tray-light-stopped', pose: 'standing', dinoHex: '#9FA4B2', dotHex: null },
  ];

  for (const v of variants) {
    const png1x = renderTrayIconPng({ ...v, scale: 1 });
    const png2x = renderTrayIconPng({ ...v, scale: 2 });
    await fsp.writeFile(path.join(trayOutDir, `${v.name}.png`), png1x);
    await fsp.writeFile(path.join(trayOutDir, `${v.name}@2x.png`), png2x);
  }
  console.log(`[icons] Generated ${variants.length * 2} tray PNG icons (1x 24x24 & 2x 48x48) in src-tauri/icons/tray/`);
}

// ---------------------------------------------------------------------------
// 3. App Icons (Version A Dark + Version B Light, .icns, .ico, PNGs, Assets.xcassets)
// ---------------------------------------------------------------------------

async function resizePng(srcPath, destPath, size) {
  if (sharp) {
    await sharp(srcPath)
      .resize(size, size, { fit: 'contain', kernel: sharp.kernel.lanczos3 })
      .png()
      .toFile(destPath);
    return;
  }
  if (process.platform === 'darwin') {
    execFileSync('sips', ['-z', String(size), String(size), srcPath, '--out', destPath], {
      stdio: 'ignore',
    });
    return;
  }
  throw new Error('Neither `sharp` nor macOS `sips` is available to resize app icons.');
}

async function resizePngToBuffer(srcPath, size) {
  if (sharp) {
    return sharp(srcPath)
      .resize(size, size, { fit: 'contain', kernel: sharp.kernel.lanczos3 })
      .png()
      .toBuffer();
  }
  const tmpFile = path.join(iconsOutDir, `.tmp-${size}-${Date.now()}.png`);
  await resizePng(srcPath, tmpFile, size);
  const buf = await fsp.readFile(tmpFile);
  await fsp.rm(tmpFile, { force: true });
  return buf;
}

async function buildIcns(srcPng, outIcnsPath) {
  if (process.platform !== 'darwin') {
    console.log(`[icons] Skipping .icns generation on ${process.platform} (${path.basename(outIcnsPath)})`);
    return;
  }
  const iconsetDir = `${outIcnsPath}.iconset`;
  await fsp.rm(iconsetDir, { recursive: true, force: true });
  await fsp.mkdir(iconsetDir, { recursive: true });

  const specs = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ];

  for (const [filename, size] of specs) {
    await resizePng(srcPng, path.join(iconsetDir, filename), size);
  }

  execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', outIcnsPath], { stdio: 'inherit' });
  await fsp.rm(iconsetDir, { recursive: true, force: true });
}

async function buildIco(srcPng, outIcoPath) {
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const entries = [];
  for (const size of sizes) {
    const png = await resizePngToBuffer(srcPng, size);
    entries.push({ size, png });
  }
  const ico = encodeIcoFromPngs(entries);
  await fsp.writeFile(outIcoPath, ico);
}

async function buildMacAdaptiveAssetCatalog(darkSrcPng, lightSrcPng) {
  const xcassetsDir = path.join(iconsOutDir, 'Assets.xcassets');
  const appIconSetDir = path.join(xcassetsDir, 'AppIcon.appiconset');
  await fsp.rm(xcassetsDir, { recursive: true, force: true });
  await fsp.mkdir(appIconSetDir, { recursive: true });

  await fsp.writeFile(
    path.join(xcassetsDir, 'Contents.json'),
    `${JSON.stringify({ info: { author: 'xcode', version: 1 } }, null, 2)}\n`,
  );

  const slots = [
    { size: '16x16', scale: '1x', px: 16 },
    { size: '16x16', scale: '2x', px: 32 },
    { size: '32x32', scale: '1x', px: 32 },
    { size: '32x32', scale: '2x', px: 64 },
    { size: '128x128', scale: '1x', px: 128 },
    { size: '128x128', scale: '2x', px: 256 },
    { size: '256x256', scale: '1x', px: 256 },
    { size: '256x256', scale: '2x', px: 512 },
    { size: '512x512', scale: '1x', px: 512 },
    { size: '512x512', scale: '2x', px: 1024 },
  ];

  const images = [];
  for (const slot of slots) {
    const lightFile = `icon-light-${slot.size}@${slot.scale}.png`;
    const darkFile = `icon-dark-${slot.size}@${slot.scale}.png`;
    await resizePng(lightSrcPng, path.join(appIconSetDir, lightFile), slot.px);
    await resizePng(darkSrcPng, path.join(appIconSetDir, darkFile), slot.px);

    images.push({
      filename: lightFile,
      idiom: 'mac',
      scale: slot.scale,
      size: slot.size,
    });
    images.push({
      appearances: [{ appearance: 'luminosity', value: 'dark' }],
      filename: darkFile,
      idiom: 'mac',
      scale: slot.scale,
      size: slot.size,
    });
  }

  await fsp.writeFile(
    path.join(appIconSetDir, 'Contents.json'),
    `${JSON.stringify({ images, info: { author: 'xcode', version: 1 } }, null, 2)}\n`,
  );

  // Compile Assets.car when full Xcode actool is available (CLT-only systems skip cleanly).
  if (process.platform === 'darwin') {
    try {
      execFileSync('actool', ['--version'], { stdio: 'ignore' });
      const plistOut = path.join(iconsOutDir, '.actool-partial-info.plist');
      execFileSync(
        'actool',
        [
          xcassetsDir,
          '--compile',
          iconsOutDir,
          '--platform',
          'macosx',
          '--minimum-deployment-target',
          '12.0',
          '--app-icon',
          'AppIcon',
          '--output-partial-info-plist',
          plistOut,
        ],
        { stdio: 'inherit' },
      );
      await fsp.rm(plistOut, { force: true });
      console.log('[icons] Compiled macOS adaptive Assets.car via actool');
    } catch {
      console.log('[icons] actool (full Xcode) not available; generated Assets.xcassets source + runtime dark/light icon fallback');
    }
  }
}

async function generateAppIcons() {
  const darkSrc = path.join(assetsDir, 'dino_app_icon_dark.png');
  const lightSrc = path.join(assetsDir, 'dino_app_icon_classic.png');
  if (!fs.existsSync(darkSrc) || !fs.existsSync(lightSrc)) {
    throw new Error(`Missing source icon PNGs in ${assetsDir}`);
  }

  await fsp.mkdir(iconsOutDir, { recursive: true });

  // Static fallback = Version A (Dark Geek)
  await resizePng(darkSrc, path.join(iconsOutDir, '32x32.png'), 32);
  await resizePng(darkSrc, path.join(iconsOutDir, '128x128.png'), 128);
  await resizePng(darkSrc, path.join(iconsOutDir, '128x128@2x.png'), 256);
  await resizePng(darkSrc, path.join(iconsOutDir, 'icon.png'), 512);
  await resizePng(darkSrc, path.join(iconsOutDir, 'app-icon-dark.png'), 512);
  await resizePng(lightSrc, path.join(iconsOutDir, 'app-icon-light.png'), 512);

  await buildIcns(darkSrc, path.join(iconsOutDir, 'icon.icns'));
  await buildIcns(lightSrc, path.join(iconsOutDir, 'icon-light.icns'));

  await buildIco(darkSrc, path.join(iconsOutDir, 'icon.ico'));
  await buildIco(lightSrc, path.join(iconsOutDir, 'icon-light.ico'));

  await buildMacAdaptiveAssetCatalog(darkSrc, lightSrc);

  console.log('[icons] Generated Version A (dark) & Version B (light) app icons in src-tauri/icons/');
}

async function main() {
  await generateTrayIcons();
  await generateAppIcons();
}

main().catch((err) => {
  console.error('[icons] Failed:', err);
  process.exit(1);
});
