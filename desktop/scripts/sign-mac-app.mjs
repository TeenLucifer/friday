#!/usr/bin/env node
/**
 * Standard ad-hoc codesigning & verification script for macOS FRIDAY.app.
 *
 * Ensures macOS binds `Info.plist` and `Identifier=com.friday.workbench` (required for
 * UNUserNotificationCenter registration in macOS Notification Center / com.apple.ncprefs)
 * instead of leaving the binary as linker-signed adhoc with `Info.plist=not bound`.
 *
 * Usage:
 *   node scripts/sign-mac-app.mjs [--app <path/to/FRIDAY.app>] [--rebuild-dmg]
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const tauriConf = JSON.parse(
  fs.readFileSync(path.join(desktopDir, 'src-tauri', 'tauri.conf.json'), 'utf8'),
);

const BUNDLE_ID = tauriConf.identifier || 'com.friday.workbench';
const PRODUCT_NAME = tauriConf.productName || 'FRIDAY';
const VERSION = tauriConf.version || '2.0.0';
const DEFAULT_APP_PATH = path.join(
  desktopDir,
  'src-tauri',
  'target',
  'release',
  'bundle',
  'macos',
  `${PRODUCT_NAME}.app`,
);

function parseArgs() {
  const args = process.argv.slice(2);
  let appPath = DEFAULT_APP_PATH;
  let rebuildDmg = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--app' && args[i + 1]) {
      appPath = path.resolve(args[i + 1]);
      i += 1;
    } else if (args[i] === '--rebuild-dmg') {
      rebuildDmg = true;
    }
  }
  return { appPath, rebuildDmg };
}

function log(msg) {
  console.log(`[sign-mac] ${msg}`);
}

function collectNestedMachOBinaries(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectNestedMachOBinaries(full, results);
    } else if (entry.isFile()) {
      const name = entry.name;
      if (
        name === 'node' ||
        name === 'spawn-helper' ||
        name === 'rg' ||
        name.endsWith('.node') ||
        name.endsWith('.dylib')
      ) {
        results.push(full);
      }
    }
  }
  return results;
}

function signBundle(appPath) {
  if (process.platform !== 'darwin') {
    log('Non-macOS host detected; skipping macOS codesign.');
    return;
  }
  if (!fs.existsSync(appPath)) {
    throw new Error(`macOS app bundle not found: ${appPath}`);
  }

  const runtimeDir = path.join(appPath, 'Contents', 'Resources', 'runtime');
  const nestedBinaries = collectNestedMachOBinaries(runtimeDir);
  if (nestedBinaries.length > 0) {
    log(`Ad-hoc signing ${nestedBinaries.length} nested Mach-O binary/addon(s) inside runtime/...`);
    for (const bin of nestedBinaries) {
      execFileSync('codesign', ['--force', '--sign', '-', bin], { stdio: 'inherit' });
    }
  }

  log(`Ad-hoc signing ${appPath} with Identifier=${BUNDLE_ID} (binding Info.plist)...`);
  execFileSync(
    'codesign',
    ['--force', '--deep', '--sign', '-', '--identifier', BUNDLE_ID, appPath],
    { stdio: 'inherit' },
  );

  // Verify signature details: Identifier must equal BUNDLE_ID and Info.plist MUST be bound!
  const dv = spawnSync('codesign', ['-dv', '--verbose=4', appPath], { encoding: 'utf8' });
  const dvOutput = `${dv.stdout || ''}\n${dv.stderr || ''}`;
  if (dv.status !== 0) {
    throw new Error(`codesign -dv failed:\n${dvOutput}`);
  }
  if (!dvOutput.includes(`Identifier=${BUNDLE_ID}`)) {
    throw new Error(
      `Expected Identifier=${BUNDLE_ID} in codesign -dv output, got:\n${dvOutput}`,
    );
  }
  if (dvOutput.includes('Info.plist=not bound') || !dvOutput.includes('Info.plist entries=')) {
    throw new Error(
      `Expected bound Info.plist in codesign -dv output, got:\n${dvOutput}`,
    );
  }

  // Strict deep signature verification
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], {
    stdio: 'inherit',
  });

  log(`Verified ad-hoc signature OK: Identifier=${BUNDLE_ID}, Info.plist bound.`);
}

function rebuildDmgFromSignedApp(appPath) {
  if (process.platform !== 'darwin') return;
  const dmgDir = path.join(desktopDir, 'src-tauri', 'target', 'release', 'bundle', 'dmg');
  const archTag = process.arch === 'arm64' ? 'aarch64' : process.arch;
  const dmgName = `${PRODUCT_NAME}_${VERSION}_${archTag}.dmg`;
  const dmgPath = path.join(dmgDir, dmgName);
  const stagingDir = path.join(dmgDir, `.staging-${Date.now()}`);

  fs.mkdirSync(dmgDir, { recursive: true });
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    execFileSync('cp', ['-R', appPath, path.join(stagingDir, path.basename(appPath))], {
      stdio: 'inherit',
    });
    fs.symlinkSync('/Applications', path.join(stagingDir, 'Applications'));
    fs.rmSync(dmgPath, { force: true });
    log(`Building ${dmgName} from signed ${path.basename(appPath)}...`);
    execFileSync(
      'hdiutil',
      [
        'create',
        '-volname',
        PRODUCT_NAME,
        '-srcfolder',
        stagingDir,
        '-ov',
        '-format',
        'UDZO',
        dmgPath,
      ],
      { stdio: 'inherit' },
    );
    const mib = (fs.statSync(dmgPath).size / (1024 * 1024)).toFixed(2);
    log(`Created signed DMG: ${dmgPath} (${mib} MiB)`);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function main() {
  const { appPath, rebuildDmg } = parseArgs();
  signBundle(appPath);
  if (rebuildDmg) {
    rebuildDmgFromSignedApp(appPath);
  }
}

try {
  main();
} catch (err) {
  console.error('[sign-mac] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
}
