#!/usr/bin/env node
/**
 * Reproducible icon generator for Friday Desktop (星期五).
 *
 * Generates:
 * 1. Crisp 1x (24x24) and 2x (48x48) pixel Poké Ball tray icons for BOTH dark & light system bars
 *    across 4 states:
 *      - running       (upright pixel red-white Poké Ball + green status dot)
 *      - busy_1        (left-tilted wobbling Poké Ball + glowing yellow center button & yellow dot)
 *      - busy_2        (right-tilted wobbling Poké Ball + glowing yellow center button & yellow dot)
 *      - stopped       (muted monochrome gray stationary Poké Ball, no status dot)
 *    Rendered with a zero-antialiasing pure-Node PNG encoder directly from 16x16 pixel matrices
 *    so every pixel edge stays razor-sharp on 1x and Retina/HiDPI displays.
 *
 * 2. App icons from Version A (dark geek) and Version B (light classic) with centered crisp
 *    pixel red-white Poké Ball emblem:
 *      - Source SVG + 1024x1024 master PNGs in desktop/assets/
 *      - PNG set: 32x32, 128x128, 128x128@2x, icon.png (512), app-icon-dark.png, app-icon-light.png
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

// Load sharp from parent friday/node_modules if available.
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
// 2. Crisp 16x16 Pixel Poké Ball Matrices (upright + classic capture wobble)
//
// Legend:
//   '.' = transparent
//   'O' = dark outline & center equatorial belt
//   'R' = upper red dome
//   'H' = upper-left red specular highlight
//   'S' = right-edge crimson shade
//   'W' = lower pure white dome
//   'D' = lower-right cool shadow on white dome
//   'B' = center button core (white when idle/stopped, glowing yellow when busy)
// ---------------------------------------------------------------------------

const POKEBALL_SPRITES = {
  upright: [
    '.....OOOOOO.....', // 0
    '...OORRRRRROO...', // 1
    '..ORRHHRRRRRRO..', // 2
    '.ORHHRRRRRRRRSO.', // 3
    '.ORHRRRRRRRRRSO.', // 4
    'ORRRRRRRRRRRRRSO', // 5
    'ORRRRROOOORRRRSO', // 6
    'OOOOOOOBBOOOOOOO', // 7
    'OOOOOOOBBOOOOOOO', // 8
    'OWWWWWOOOOWWWWDO', // 9
    'OWWWWWWWWWWWWWDO', // 10
    '.OWWWWWWWWWWWDO.', // 11
    '.OWWWWWWWWWWDDO.', // 12
    '..OWWWWWWWDDDO..', // 13
    '...OODDDDDDOO...', // 14
    '.....OOOOOO.....', // 15
  ],
  // Capture wobble left: rocks counter-clockwise (belt dips left / rises right, button shifts left)
  busy_1: [
    '.....OOOOOO.....', // 0
    '...OORRRRRROO...', // 1
    '..ORHHRRRRRRRO..', // 2
    '.ORHRRRRRRRRRSO.', // 3
    '.ORRRRRRRRRRRSO.', // 4
    'ORRRRRRRRRRRRRSO', // 5
    'ORRRROOOOOOOOOOO', // 6
    'ORRRROBBOOOOOOOO', // 7
    'OOOOOOBBOWWWWWDO', // 8
    'OOOOOOOOOWWWWWDO', // 9
    'OWWWWWWWWWWWWWDO', // 10
    '.OWWWWWWWWWWWDO.', // 11
    '.OWWWWWWWWWWDDO.', // 12
    '..OWWWWWWWDDDO..', // 13
    '...OODDDDDDOO...', // 14
    '.....OOOOOO.....', // 15
  ],
  // Capture wobble right: rocks clockwise (belt rises left / dips right, button shifts right)
  busy_2: [
    '.....OOOOOO.....', // 0
    '...OORRRRRROO...', // 1
    '..ORRRRHHRRRRO..', // 2
    '.ORRRRHHRRRRRSO.', // 3
    '.ORRRHRRRRRRRSO.', // 4
    'ORRRRRRRRRRRRRSO', // 5
    'OOOOOOOOOOORRRSO', // 6
    'OOOOOOOOBBORRRSO', // 7
    'OWWWWWWOBBOOOOOO', // 8
    'OWWWWWWOOOOOOOOO', // 9
    'OWWWWWWWWWWWWWDO', // 10
    '.OWWWWWWWWWWWDO.', // 11
    '.OWWWWWWWWWWDDO.', // 12
    '..OWWWWWWWDDDO..', // 13
    '...OODDDDDDOO...', // 14
    '.....OOOOOO.....', // 15
  ],
};

// Sanity-check sprite dimensions at script load time.
for (const [name, rows] of Object.entries(POKEBALL_SPRITES)) {
  if (rows.length !== 16 || rows.some((row) => row.length !== 16)) {
    throw new Error(`POKEBALL_SPRITES.${name} must be strictly 16x16`);
  }
}

// 5x5 crisp rounded status dot mask (at 1x logical pixels -> 10x10 at 2x)
const DOT_MASK_5X5 = [
  '.###.',
  '#####',
  '#####',
  '#####',
  '.###.',
];

// Subtle 2-pixel wobble motion sparks flanking the rocking Poké Ball during busy frames
const WOBBLE_TICKS = {
  busy_1: [
    [0, 5],
    [1, 3],
  ],
  busy_2: [
    [21, 5],
    [20, 3],
  ],
};

function parseHexRgba(hex, alpha = 255) {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
    alpha,
  ];
}

function renderTrayIconPng({ pose, palette, offsetX, offsetY, dotHex, tickHex, scale }) {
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

  const rows = POKEBALL_SPRITES[pose];
  const colorCache = {};
  for (const [key, hex] of Object.entries(palette)) {
    colorCache[key] = parseHexRgba(hex);
  }

  for (let r = 0; r < rows.length; r += 1) {
    const line = rows[r];
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (ch !== '.' && colorCache[ch]) {
        setLogicalPixel(offsetX + c, offsetY + r, colorCache[ch]);
      }
    }
  }

  // Draw crisp capture-wobble motion ticks during busy states
  if (tickHex && WOBBLE_TICKS[pose]) {
    const tickColor = parseHexRgba(tickHex);
    for (const [tx, ty] of WOBBLE_TICKS[pose]) {
      setLogicalPixel(tx, ty, tickColor);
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

  // Vibrant classic red-white Poké Ball tuned for dark vs light system menu bars.
  const darkActivePalette = {
    O: '#1A1D28',
    R: '#F04444',
    H: '#FCA5A5',
    S: '#C52828',
    W: '#F8FAFC',
    D: '#CBD5E1',
    B: '#FFFFFF',
  };
  const darkBusyPalette = {
    ...darkActivePalette,
    B: '#FACC15', // glowing capture button
  };
  const darkStoppedPalette = {
    O: '#3F4457',
    R: '#7E859B',
    H: '#9CA3B8',
    S: '#666C80',
    W: '#B8BECD',
    D: '#979EB0',
    B: '#CFD4E0',
  };

  const lightActivePalette = {
    O: '#181A22',
    R: '#E53935',
    H: '#FCA5A5',
    S: '#B71C1C',
    W: '#FFFFFF',
    D: '#CBD5E1',
    B: '#FFFFFF',
  };
  const lightBusyPalette = {
    ...lightActivePalette,
    B: '#F59E0B', // warm amber-yellow glowing capture button for light bar contrast
  };
  const lightStoppedPalette = {
    O: '#5B6172',
    R: '#8C93A4',
    H: '#AAB0BF',
    S: '#757B8C',
    W: '#D5D9E2',
    D: '#B8BECB',
    B: '#E6E9F0',
  };

  const variants = [
    // Dark system bar
    {
      name: 'tray-dark-running',
      pose: 'upright',
      palette: darkActivePalette,
      offsetX: 3,
      offsetY: 4,
      dotHex: '#34D399',
      tickHex: null,
    },
    {
      name: 'tray-dark-busy-1',
      pose: 'busy_1',
      palette: darkBusyPalette,
      offsetX: 2,
      offsetY: 4,
      dotHex: '#FACC15',
      tickHex: '#FDE047',
    },
    {
      name: 'tray-dark-busy-2',
      pose: 'busy_2',
      palette: darkBusyPalette,
      offsetX: 4,
      offsetY: 4,
      dotHex: '#FACC15',
      tickHex: '#FDE047',
    },
    {
      name: 'tray-dark-stopped',
      pose: 'upright',
      palette: darkStoppedPalette,
      offsetX: 4,
      offsetY: 4,
      dotHex: null,
      tickHex: null,
    },
    // Light system bar
    {
      name: 'tray-light-running',
      pose: 'upright',
      palette: lightActivePalette,
      offsetX: 3,
      offsetY: 4,
      dotHex: '#16A34A',
      tickHex: null,
    },
    {
      name: 'tray-light-busy-1',
      pose: 'busy_1',
      palette: lightBusyPalette,
      offsetX: 2,
      offsetY: 4,
      dotHex: '#D97706',
      tickHex: '#D97706',
    },
    {
      name: 'tray-light-busy-2',
      pose: 'busy_2',
      palette: lightBusyPalette,
      offsetX: 4,
      offsetY: 4,
      dotHex: '#D97706',
      tickHex: '#D97706',
    },
    {
      name: 'tray-light-stopped',
      pose: 'upright',
      palette: lightStoppedPalette,
      offsetX: 4,
      offsetY: 4,
      dotHex: null,
      tickHex: null,
    },
  ];

  for (const v of variants) {
    const png1x = renderTrayIconPng({ ...v, scale: 1 });
    const png2x = renderTrayIconPng({ ...v, scale: 2 });
    await fsp.writeFile(path.join(trayOutDir, `${v.name}.png`), png1x);
    await fsp.writeFile(path.join(trayOutDir, `${v.name}@2x.png`), png2x);
  }
  console.log(`[icons] Generated ${variants.length * 2} Poké Ball tray PNG icons (1x 24x24 & 2x 48x48) in src-tauri/icons/tray/`);
}

// ---------------------------------------------------------------------------
// 3. App Icon SVG + Master 1024x1024 PNG Generator (Dark Geek & Light Classic)
// ---------------------------------------------------------------------------

function buildPokeballAppIconSvg({ theme }) {
  const isDark = theme === 'dark';

  const palette = isDark
    ? {
        O: '#141720',
        R: '#EF4444',
        H: '#FCA5A5',
        S: '#B91C1C',
        W: '#F8FAFC',
        D: '#CBD5E1',
        B: '#FFFFFF',
      }
    : {
        O: '#181A22',
        R: '#EF4444',
        H: '#FCA5A5',
        S: '#C81E1E',
        W: '#FFFFFF',
        D: '#D1D9E6',
        B: '#FFFFFF',
      };

  // 16x16 pixel Poké Ball scaled by 20px per cell => 320x320 centered at (96, 94) on 512x512 canvas.
  // Rendering SVG at 1024x1024 yields exact 40x40 physical pixels per cell (zero antialiasing blur).
  const cell = 20;
  const startX = 96;
  const startY = 92;

  const rects = [];
  const rows = POKEBALL_SPRITES.upright;
  for (let r = 0; r < rows.length; r += 1) {
    const line = rows[r];
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (ch === '.' || !palette[ch]) continue;
      rects.push(
        `    <rect x="${startX + c * cell}" y="${startY + r * cell}" width="${cell}" height="${cell}" fill="${palette[ch]}"/>`,
      );
    }
  }

  // Crisp subtle pixel center sheen dot inside the 2x2 button core + grounding pixel shadow strip
  const groundBarFill = isDark ? '#545B76' : '#B4BAC8';
  const defs = isDark
    ? `    <linearGradient id="bgDark" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2E3140"/>
      <stop offset="100%" stop-color="#171922"/>
    </linearGradient>
    <radialGradient id="ballGlow" cx="50%" cy="46%" r="44%">
      <stop offset="0%" stop-color="#EF4444" stop-opacity="0.22"/>
      <stop offset="65%" stop-color="#EF4444" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#EF4444" stop-opacity="0"/>
    </radialGradient>`
    : `    <linearGradient id="bgLight" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#FAFAFC"/>
      <stop offset="100%" stop-color="#E5E7EE"/>
    </linearGradient>
    <radialGradient id="ballGlowLight" cx="50%" cy="48%" r="44%">
      <stop offset="0%" stop-color="#EF4444" stop-opacity="0.10"/>
      <stop offset="100%" stop-color="#EF4444" stop-opacity="0"/>
    </radialGradient>`;

  const bgFill = isDark ? 'url(#bgDark)' : 'url(#bgLight)';
  const bgStroke = isDark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.08)';
  const glowFill = isDark ? 'url(#ballGlow)' : 'url(#ballGlowLight)';

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="1024" height="1024">
  <defs>
${defs}
  </defs>
  <rect x="16" y="16" width="480" height="480" rx="110" fill="${bgFill}" stroke="${bgStroke}" stroke-width="4"/>
  <circle cx="256" cy="252" r="200" fill="${glowFill}"/>
  <g shape-rendering="crispEdges">
    <rect x="156" y="424" width="200" height="8" fill="${groundBarFill}" opacity="0.55"/>
    <rect x="196" y="436" width="120" height="6" fill="${groundBarFill}" opacity="0.32"/>
${rects.join('\n')}
  </g>
</svg>
`;
}

async function renderSvgToMasterPng(svgContent, outPngPath, size = 1024) {
  if (sharp) {
    await sharp(Buffer.from(svgContent, 'utf8'))
      .resize(size, size, { fit: 'contain', kernel: sharp.kernel.lanczos3 })
      .png()
      .toFile(outPngPath);
    return;
  }
  throw new Error('`sharp` is required to rasterize Poké Ball master app icon SVGs.');
}

// ---------------------------------------------------------------------------
// 4. App Icons (Version A Dark + Version B Light, .icns, .ico, PNGs, Assets.xcassets)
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
  await fsp.mkdir(assetsDir, { recursive: true });
  await fsp.mkdir(iconsOutDir, { recursive: true });

  const darkSvg = buildPokeballAppIconSvg({ theme: 'dark' });
  const lightSvg = buildPokeballAppIconSvg({ theme: 'light' });

  const darkSvgPath = path.join(assetsDir, 'pokeball_app_icon_dark.svg');
  const lightSvgPath = path.join(assetsDir, 'pokeball_app_icon_classic.svg');
  const darkSrc = path.join(assetsDir, 'pokeball_app_icon_dark.png');
  const lightSrc = path.join(assetsDir, 'pokeball_app_icon_classic.png');

  await fsp.writeFile(darkSvgPath, darkSvg, 'utf8');
  await fsp.writeFile(lightSvgPath, lightSvg, 'utf8');
  await renderSvgToMasterPng(darkSvg, darkSrc, 1024);
  await renderSvgToMasterPng(lightSvg, lightSrc, 1024);

  if (!fs.existsSync(darkSrc) || !fs.existsSync(lightSrc)) {
    throw new Error(`Failed to generate master Poké Ball icon PNGs in ${assetsDir}`);
  }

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

  console.log('[icons] Generated Version A (dark) & Version B (light) Poké Ball app icons in src-tauri/icons/');
}

async function main() {
  await generateTrayIcons();
  await generateAppIcons();
}

main().catch((err) => {
  console.error('[icons] Failed:', err);
  process.exit(1);
});
