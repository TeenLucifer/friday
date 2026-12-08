#!/usr/bin/env node
/**
 * Zero-dependency runtime bundler for Friday Desktop (星期五).
 *
 * Stages a completely self-contained runtime into `desktop/src-tauri/resources/runtime/`:
 *   runtime/
 *     bin/node(.exe)          # Official standalone portable Node.js binary (zero Homebrew dylib deps)
 *     app/
 *       package.json          # Minimal runtime metadata
 *       dist/                 # Built frontend assets
 *       dist-server/          # Built backend JS
 *       public/               # Static assets
 *       shared/               # Shared runtime helpers
 *       node_modules/         # Minimal server production dependencies (including native node-pty, better-sqlite3)
 *
 * Cross-platform: works on macOS (arm64/x64) and Windows (x64/arm64).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..');
const cacheDir = path.join(desktopDir, '.cache', 'node');
const runtimeOutDir = path.join(desktopDir, 'src-tauri', 'resources', 'runtime');
const binOutDir = path.join(runtimeOutDir, 'bin');
const appOutDir = path.join(runtimeOutDir, 'app');

const INCLUDE_EMBEDDED_AGENT_BINARIES = process.argv.includes('--include-agent-binaries');
const SKIP_NODE_DOWNLOAD = process.argv.includes('--use-local-node');

const PLATFORM = process.platform; // 'darwin' | 'win32' | 'linux'
const ARCH = process.arch;         // 'arm64' | 'x64'
const NODE_VERSION = process.version; // e.g. 'v26.4.0' — matches native addon ABI!

// Huge optional CLI binary packages that aren't required for server startup (users bring their own CLI on PATH).
const EXCLUDED_OPTIONAL_PREFIXES = INCLUDE_EMBEDDED_AGENT_BINARIES
  ? []
  : [
      '@openai/codex-darwin-',
      '@openai/codex-linux-',
      '@openai/codex-win32-',
    ];

function pathExists(p) {
  return fs.existsSync(p);
}

function log(msg) {
  console.log(`[bundle] ${msg}`);
}

// ---------------------------------------------------------------------------
// 1. Standalone Portable Node.js Binary
// ---------------------------------------------------------------------------

async function downloadFile(urls, destPath) {
  let lastErr = null;
  for (const url of urls) {
    log(`Downloading standalone Node.js from ${url} ...`);
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const arrayBuf = await res.arrayBuffer();
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      const tmp = `${destPath}.tmp`;
      await fsp.writeFile(tmp, Buffer.from(arrayBuf));
      await fsp.rename(tmp, destPath);
      return;
    } catch (err) {
      lastErr = err;
      log(`Download failed (${err.message}), trying next mirror...`);
    }
  }
  throw new Error(`Failed to download standalone Node.js ${NODE_VERSION}: ${lastErr?.message}`);
}

async function downloadText(urls, label) {
  let lastErr = null;
  for (const url of urls) {
    log(`Downloading ${label} from ${url} ...`);
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      return await res.text();
    } catch (err) {
      lastErr = err;
      log(`Download failed (${err.message}), trying next mirror...`);
    }
  }
  throw new Error(`Failed to download ${label} for Node.js ${NODE_VERSION}: ${lastErr?.message}`);
}

function parseExpectedSha256(shasumsText, archiveName) {
  for (const rawLine of shasumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match && match[2].trim() === archiveName) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

async function computeFileSha256(filePath) {
  const data = await fsp.readFile(filePath);
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function verifyNodeArchiveChecksum(archivePath, archiveName) {
  const shasumsPath = path.join(cacheDir, `SHASUMS256-${NODE_VERSION}.txt`);
  let shasumsText;
  if (pathExists(shasumsPath)) {
    shasumsText = await fsp.readFile(shasumsPath, 'utf8');
  } else {
    const shasumUrls = [
      `https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt`,
      `https://npmmirror.com/mirrors/node/${NODE_VERSION}/SHASUMS256.txt`,
    ];
    shasumsText = await downloadText(shasumUrls, 'SHASUMS256.txt');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(shasumsPath, shasumsText, 'utf8');
  }

  const expected = parseExpectedSha256(shasumsText, archiveName);
  if (!expected) {
    throw new Error(`Entry "${archiveName}" not found in SHASUMS256.txt for Node.js ${NODE_VERSION}`);
  }

  const actual = await computeFileSha256(archivePath);
  if (actual !== expected) {
    await fsp.rm(archivePath, { force: true });
    throw new Error(
      `SHA-256 checksum mismatch for ${archiveName}: expected ${expected}, got ${actual}`,
    );
  }

  log(`Verified SHA-256 checksum for ${archiveName} (${actual.slice(0, 12)}...)`);
}

async function prepareNodeBinary() {
  await fsp.mkdir(binOutDir, { recursive: true });
  const targetBin = path.join(binOutDir, PLATFORM === 'win32' ? 'node.exe' : 'node');

  if (PLATFORM === 'win32') {
    // Official Windows node.exe is already a self-contained single executable.
    if (SKIP_NODE_DOWNLOAD || pathExists(process.execPath)) {
      await fsp.copyFile(process.execPath, targetBin);
      const verCheck = execFileSync(targetBin, ['-v'], { encoding: 'utf8' }).trim();
      log(`Copied local Windows node.exe (${verCheck}) -> ${path.relative(desktopDir, targetBin)}`);
      return;
    }
  }

  if (PLATFORM === 'darwin' && !SKIP_NODE_DOWNLOAD) {
    const archiveName = `node-${NODE_VERSION}-darwin-${ARCH}.tar.gz`;
    const cachedArchive = path.join(cacheDir, archiveName);
    const cachedBin = path.join(cacheDir, `node-${NODE_VERSION}-darwin-${ARCH}`);

    if (!pathExists(cachedBin)) {
      if (!pathExists(cachedArchive)) {
        const urls = [
          `https://npmmirror.com/mirrors/node/${NODE_VERSION}/${archiveName}`,
          `https://nodejs.org/dist/${NODE_VERSION}/${archiveName}`,
        ];
        await downloadFile(urls, cachedArchive);
      }

      await verifyNodeArchiveChecksum(cachedArchive, archiveName);

      const extractTmp = path.join(cacheDir, `.extract-${Date.now()}`);
      await fsp.mkdir(extractTmp, { recursive: true });
      const entryPath = `node-${NODE_VERSION}-darwin-${ARCH}/bin/node`;
      execFileSync('tar', ['-xzf', cachedArchive, '-C', extractTmp, entryPath], { stdio: 'inherit' });
      await fsp.rename(path.join(extractTmp, entryPath), cachedBin);
      await fsp.rm(extractTmp, { recursive: true, force: true });
    }

    await fsp.copyFile(cachedBin, targetBin);
    await fsp.chmod(targetBin, 0o755);

    // Verify zero Homebrew / non-system dylib dependencies!
    const otoolOut = execFileSync('otool', ['-L', targetBin], { encoding: 'utf8' });
    const badDeps = otoolOut
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('/usr/lib/') && !line.startsWith('/System/Library/'));
    if (badDeps.length > 0) {
      throw new Error(`Bundled node binary has non-system dylib dependencies:\n${badDeps.join('\n')}`);
    }

    // Ad-hoc sign so macOS Gatekeeper/AMFI accepts the bundled executable cleanly.
    try {
      execFileSync('codesign', ['--force', '--sign', '-', targetBin], { stdio: 'ignore' });
    } catch {
      log('Warning: ad-hoc codesign on bundled node skipped');
    }

    const verCheck = execFileSync(targetBin, ['-v'], { encoding: 'utf8' }).trim();
    log(`Prepared standalone macOS Node binary (${verCheck}, zero Homebrew dylibs)`);
    return;
  }

  // Fallback for Linux or explicit --use-local-node
  await fsp.copyFile(process.execPath, targetBin);
  if (PLATFORM !== 'win32') {
    await fsp.chmod(targetBin, 0o755);
  }
  log(`Copied local Node binary (${NODE_VERSION}) -> ${path.relative(desktopDir, targetBin)}`);
}

// ---------------------------------------------------------------------------
// 2. Scan Server Imports & Copy Minimal Transitive Production node_modules
// ---------------------------------------------------------------------------

function scanServerRootPackages() {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const declaredDeps = new Set([
    ...Object.keys(pkgJson.dependencies || {}),
    ...Object.keys(pkgJson.optionalDependencies || {}),
  ]);

  const imported = new Set();
  const walk = (dir) => {
    if (!pathExists(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) {
        const src = fs.readFileSync(full, 'utf8');
        for (const m of src.matchAll(/(?:from\s+['"]|import\(\s*['"]|require\(\s*['"])([^'"]+)['"]/g)) {
          const spec = m[1];
          if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) continue;
          const pkgName = spec.startsWith('@')
            ? spec.split('/').slice(0, 2).join('/')
            : spec.split('/')[0];
          if (declaredDeps.has(pkgName)) {
            imported.add(pkgName);
          }
        }
      }
    }
  };

  walk(path.join(repoRoot, 'dist-server'));
  walk(path.join(repoRoot, 'shared'));

  // Ensure core native/runtime packages are always included even if resolved dynamically.
  for (const guaranteed of ['better-sqlite3', 'node-pty', 'ws', 'express']) {
    if (declaredDeps.has(guaranteed)) imported.add(guaranteed);
  }

  return [...imported].sort();
}

function shouldSkipOptionalPackage(name, pkgMeta) {
  if (EXCLUDED_OPTIONAL_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return true;
  }
  if (Array.isArray(pkgMeta?.os) && pkgMeta.os.length > 0) {
    const allowed = pkgMeta.os.some((o) => (o.startsWith('!') ? o.slice(1) !== PLATFORM : o === PLATFORM));
    if (!allowed) return true;
  }
  if (Array.isArray(pkgMeta?.cpu) && pkgMeta.cpu.length > 0) {
    const allowed = pkgMeta.cpu.some((c) => (c.startsWith('!') ? c.slice(1) !== ARCH : c === ARCH));
    if (!allowed) return true;
  }
  return false;
}

function resolvePackageDir(pkgName, searchFromDir) {
  let cur = searchFromDir;
  while (true) {
    const candidate = path.join(cur, 'node_modules', ...pkgName.split('/'));
    if (pathExists(path.join(candidate, 'package.json'))) {
      return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur || !cur.startsWith(repoRoot)) {
      break;
    }
    cur = parent;
  }
  const topCandidate = path.join(repoRoot, 'node_modules', ...pkgName.split('/'));
  if (pathExists(path.join(topCandidate, 'package.json'))) {
    return topCandidate;
  }
  return null;
}

function collectTransitivePackages(rootNames) {
  // Map of real source directory -> relative path under repoRoot/node_modules
  const visitedDirs = new Map();
  const queue = rootNames.map((name) => ({ name, fromDir: repoRoot, optional: false }));

  while (queue.length > 0) {
    const { name, fromDir, optional } = queue.shift();
    if (optional && EXCLUDED_OPTIONAL_PREFIXES.some((p) => name.startsWith(p))) {
      continue;
    }

    const pkgDir = resolvePackageDir(name, fromDir);
    if (!pkgDir) {
      if (!optional) {
        log(`Warning: could not resolve dependency "${name}" from ${fromDir}`);
      }
      continue;
    }

    const relFromRoot = path.relative(repoRoot, pkgDir);
    if (visitedDirs.has(relFromRoot)) continue;

    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    } catch {
      continue;
    }

    if (optional && shouldSkipOptionalPackage(name, meta)) {
      continue;
    }

    visitedDirs.set(relFromRoot, pkgDir);

    const deps = meta.dependencies || {};
    for (const depName of Object.keys(deps)) {
      queue.push({ name: depName, fromDir: pkgDir, optional: false });
    }

    const optDeps = meta.optionalDependencies || {};
    for (const depName of Object.keys(optDeps)) {
      queue.push({ name: depName, fromDir: pkgDir, optional: true });
    }
  }

  return visitedDirs;
}

function shouldCopyPackageFile(relativeToPkg) {
  const rel = relativeToPkg.replace(/\\/g, '/');
  // Skip nested node_modules subdirectories (handled as separate entries in visitedDirs)
  if (rel === 'node_modules' || rel.startsWith('node_modules/')) {
    return false;
  }
  // Skip giant C/C++ build intermediates, Windows MSVC debug symbols & source maps
  if (
    rel.includes('build/Release/obj.target') ||
    rel.includes('build/Release/obj/') ||
    rel.includes('build/Release/.deps') ||
    rel.endsWith('.map') ||
    rel.endsWith('.pdb') ||
    rel.endsWith('.iobj') ||
    rel.endsWith('.ipdb') ||
    rel.endsWith('.lib') ||
    rel.endsWith('.exp')
  ) {
    return false;
  }
  // Inside prebuilds/, keep only the current platform-arch directory!
  const prebuildMatch = rel.match(/(?:^|\/)prebuilds\/([^/]+)(?:\/|$)/);
  if (prebuildMatch) {
    const targetTag = `${PLATFORM}-${ARCH}`;
    if (prebuildMatch[1] !== targetTag) {
      return false;
    }
  }
  return true;
}

async function copyNodeModules(visitedDirs) {
  // Sort shallowest paths first so nested node_modules are copied cleanly after parent packages.
  const entries = [...visitedDirs.entries()].sort((a, b) => a[0].length - b[0].length);
  for (const [relFromRoot, srcDir] of entries) {
    const destDir = path.join(appOutDir, relFromRoot);
    await fsp.mkdir(path.dirname(destDir), { recursive: true });
    await fsp.cp(srcDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        if (src === srcDir) return true;
        const sub = path.relative(srcDir, src);
        return shouldCopyPackageFile(sub);
      },
    });
  }

  // Prune unneeded C++ sources & duplicate build-time third_party blobs inside better-sqlite3 & node-pty
  for (const prunePath of [
    path.join(appOutDir, 'node_modules', 'better-sqlite3', 'deps'),
    path.join(appOutDir, 'node_modules', 'better-sqlite3', 'src'),
    path.join(appOutDir, 'node_modules', 'node-pty', 'deps'),
    path.join(appOutDir, 'node_modules', 'node-pty', 'src'),
    path.join(appOutDir, 'node_modules', 'node-pty', 'third_party'),
  ]) {
    await fsp.rm(prunePath, { recursive: true, force: true });
  }

  // Ensure native helper binaries have +x on macOS/Linux
  if (PLATFORM !== 'win32') {
    const execCandidates = [
      path.join(appOutDir, 'node_modules', 'node-pty', 'prebuilds', `${PLATFORM}-${ARCH}`, 'spawn-helper'),
      path.join(appOutDir, 'node_modules', 'node-pty', 'build', 'Release', 'spawn-helper'),
      path.join(appOutDir, 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg'),
    ];
    for (const binPath of execCandidates) {
      if (pathExists(binPath)) {
        await fsp.chmod(binPath, 0o755);
      }
    }
  }
}

async function copyAppAssets() {
  for (const required of ['dist', 'dist-server']) {
    const src = path.join(repoRoot, required);
    if (!pathExists(src)) {
      throw new Error(
        `Missing required build directory: ${src}. Run 'npm run build' in the FRIDAY repository root first.`,
      );
    }
    await fsp.cp(src, path.join(appOutDir, required), {
      recursive: true,
      filter: (p) => !p.endsWith('.map'),
    });
  }

  for (const optionalDir of ['public', 'shared']) {
    const src = path.join(repoRoot, optionalDir);
    if (pathExists(src)) {
      await fsp.cp(src, path.join(appOutDir, optionalDir), { recursive: true });
    }
  }

  // Write minimal runtime package.json (type: module + version)
  const rootPkg = JSON.parse(await fsp.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const minimalPkg = {
    name: rootPkg.name,
    version: rootPkg.version,
    type: 'module',
    main: 'dist-server/server/index.js',
  };
  await fsp.writeFile(
    path.join(appOutDir, 'package.json'),
    `${JSON.stringify(minimalPkg, null, 2)}\n`,
    'utf8',
  );
}

async function computeDirSizeMb(dir) {
  let total = 0;
  const walk = async (d) => {
    const entries = await fsp.readdir(d, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else {
        const st = await fsp.lstat(full);
        total += st.size;
      }
    }
  };
  await walk(dir);
  return total / (1024 * 1024);
}

async function verifyBundledNativeAddons() {
  const nodeBin = path.join(binOutDir, PLATFORM === 'win32' ? 'node.exe' : 'node');
  const checkScript = `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (x INT); INSERT INTO t VALUES (42);');
    const row = db.prepare('SELECT x FROM t').get();
    db.close();
    const pty = require('node-pty');
    const matter = require('gray-matter');
    const parsed = matter('---\\ntitle: ok\\n---\\nhello');
    if (row.x !== 42 || typeof pty.spawn !== 'function' || parsed.data.title !== 'ok') process.exit(1);
    console.log('OK better-sqlite3 + node-pty + gray-matter verified on', process.version);
  `;
  const res = spawnSync(nodeBin, ['--input-type=module', '-e', checkScript], {
    cwd: appOutDir,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(
      `Bundled Node native addon verification failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
    );
  }
  log(res.stdout.trim());
}

async function main() {
  log(`Preparing zero-dependency runtime for ${PLATFORM}-${ARCH} (Node ${NODE_VERSION})...`);
  await fsp.rm(runtimeOutDir, { recursive: true, force: true });
  await fsp.mkdir(appOutDir, { recursive: true });

  await prepareNodeBinary();
  await copyAppAssets();

  const rootPackages = scanServerRootPackages();
  log(`Detected ${rootPackages.length} server root dependencies: ${rootPackages.join(', ')}`);
  const transitive = collectTransitivePackages(rootPackages);
  log(`Copying ${transitive.size} transitive production packages into runtime/app/node_modules...`);
  await copyNodeModules(transitive);

  await verifyBundledNativeAddons();

  const sizeMb = await computeDirSizeMb(runtimeOutDir);
  log(`Staged self-contained runtime at ${path.relative(desktopDir, runtimeOutDir)} (${sizeMb.toFixed(1)} MB)`);
}

main().catch((err) => {
  console.error('[bundle] Failed:', err);
  process.exit(1);
});
