#!/usr/bin/env node
/**
 * Builds a self-contained macOS Apple Silicon (arm64) standalone .dmg installer:
 *   premiere-plugin/dist/BolStudio-Premiere-<version>-mac-arm64.dmg
 *
 * Includes:
 *   - studio.bol.premiere/ (CEP panel + ExtendScript + 8 AE MOGRTs + White Pill renderer)
 *   - engine/bin/darwin-arm64/node   (arm64-only thin binary, no user Node install needed)
 *   - engine/bin/darwin-arm64/ffmpeg (static single-file binary with prores_ks, no Homebrew needed)
 *   - Install Bol Studio.command / Uninstall Bol Studio.command / README.txt
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST_DIR = join(PLUGIN_ROOT, 'dist');
const STAGE_ROOT = join(DIST_DIR, 'dmg-stage');
const EXT_ID = 'studio.bol.premiere';
const EXT_STAGE = join(STAGE_ROOT, EXT_ID);

const cdnCfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'cdn.config.json'), 'utf8'));
const VERSION = cdnCfg.currentVersion || '0.1.0';
const DMG_PATH = join(DIST_DIR, `BolStudio-Premiere-${VERSION}-mac-arm64.dmg`);

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function bundleNodeArm64(binDir) {
  const dest = join(binDir, 'node');
  const srcNode = process.env.BOL_NODE_BIN || process.execPath;
  console.log(`Bundling arm64 Node binary from ${srcNode}…`);
  try {
    const info = execFileSync('lipo', ['-info', srcNode], { encoding: 'utf8' });
    if (info.includes('x86_64') && info.includes('arm64')) {
      execFileSync('lipo', ['-thin', 'arm64', srcNode, '-output', dest], { stdio: 'inherit' });
    } else {
      cpSync(srcNode, dest);
    }
  } catch {
    cpSync(srcNode, dest);
  }
  chmodSync(dest, 0o755);
  execFileSync('codesign', ['-f', '-s', '-', dest], { stdio: 'ignore' });
  console.log(`  node arm64 size: ${(statSync(dest).size / 1e6).toFixed(1)} MB`);
}

function bundleStaticFfmpegArm64(binDir) {
  const dest = join(binDir, 'ffmpeg');
  if (process.env.BOL_STATIC_FFMPEG_PATH && existsSync(process.env.BOL_STATIC_FFMPEG_PATH)) {
    cpSync(process.env.BOL_STATIC_FFMPEG_PATH, dest);
  } else {
    console.log('Fetching static arm64 FFmpeg via ffmpeg-static (temp dir)…');
    const tmp = mkdtempSync(join(tmpdir(), 'bol-ff-'));
    try {
      execFileSync('npm', ['init', '-y'], { cwd: tmp, stdio: 'ignore' });
      execFileSync('npm', ['install', '--no-audit', '--no-fund', 'ffmpeg-static@5.3.0'], { cwd: tmp, stdio: 'inherit' });
      const ffPath = execFileSync(
        process.execPath,
        ['-e', 'console.log(require("ffmpeg-static"))'],
        { cwd: tmp, encoding: 'utf8' },
      ).trim();
      if (!ffPath || !existsSync(ffPath)) {
        throw new Error('ffmpeg-static did not return a valid binary path.');
      }
      cpSync(ffPath, dest);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  chmodSync(dest, 0o755);
  execFileSync('codesign', ['-f', '-s', '-', dest], { stdio: 'ignore' });

  // Verify the static binary includes prores_ks (required for White Pill overlay).
  const enc = execFileSync(dest, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  if (!enc.includes('prores_ks')) {
    console.warn('WARNING: bundled static ffmpeg does not list prores_ks encoder.');
  }
  console.log(`  ffmpeg static arm64 size: ${(statSync(dest).size / 1e6).toFixed(1)} MB`);
}

function adHocSignNativeAddons(engineDir) {
  const nm = join(engineDir, 'node_modules');
  if (!existsSync(nm)) return;
  const output = execFileSync('find', [nm, '-type', 'f', '(', '-name', '*.dylib', '-o', '-name', '*.node', ')'], { encoding: 'utf8' }).trim();
  if (!output) return;
  for (const file of output.split(/\r?\n/)) {
    if (!file) continue;
    try { execFileSync('codesign', ['-f', '-s', '-', file], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

function writeInstallerFiles() {
  const installScript = `#!/bin/bash
set -e
SRC_DIR="$(cd "$(dirname "$0")" && pwd)/${EXT_ID}"
DEST_ROOT="$HOME/Library/Application Support/Adobe/CEP/extensions"
DEST_DIR="$DEST_ROOT/${EXT_ID}"

echo ""
echo "=============================================="
echo "  Bol Studio Captions v${VERSION} Installer"
echo "  Premiere Pro 26+ (Apple Silicon macOS)"
echo "=============================================="
echo ""

if [ ! -d "$SRC_DIR" ]; then
  echo "ERROR: Extension folder not found next to this installer."
  exit 1
fi

# Stop any running local engine cleanly before replacing files.
curl -sS -X POST http://127.0.0.1:47891/api/shutdown >/dev/null 2>&1 || true

mkdir -p "$DEST_ROOT"
rm -rf "$DEST_DIR"
echo "Installing extension to:"
echo "  $DEST_DIR"
cp -R "$SRC_DIR" "$DEST_DIR"

echo "Clearing macOS quarantine attributes…"
xattr -cr "$DEST_DIR" 2>/dev/null || true

echo "Enabling Adobe CEP extension mode (CSXS 11, 12, 13)…"
defaults write com.adobe.CSXS.11 PlayerDebugMode 1
defaults write com.adobe.CSXS.12 PlayerDebugMode 1
defaults write com.adobe.CSXS.13 PlayerDebugMode 1

echo ""
echo "DONE! Next steps:"
echo "  1. Fully quit (Cmd+Q) and reopen Premiere Pro 26+"
echo "  2. Open Window -> Extensions -> Bol Studio Captions"
echo "  3. Open the Models tab and download Hinglish Swift (~160 MB)"
echo ""
read -r -p "Press Enter to close this window…" _
`;

  const uninstallScript = `#!/bin/bash
set -e
DEST_DIR="$HOME/Library/Application Support/Adobe/CEP/extensions/${EXT_ID}"
DATA_DIR="$HOME/Library/Application Support/BolStudio"

curl -sS -X POST http://127.0.0.1:47891/api/shutdown >/dev/null 2>&1 || true
rm -rf "$DEST_DIR"
echo "Removed Bol Studio extension from Premiere Pro."

if [ -d "$DATA_DIR" ]; then
  echo ""
  read -r -p "Also delete downloaded AI models in $DATA_DIR? (y/N): " REPLY
  if [[ "$REPLY" =~ ^[Yy]$ ]]; then
    rm -rf "$DATA_DIR"
    echo "Deleted $DATA_DIR."
  else
    echo "Kept downloaded models in $DATA_DIR."
  fi
fi
echo ""
read -r -p "Press Enter to close…" _
`;

  const readme = `Bol Studio Captions v${VERSION} — Premiere Pro 26+ (Apple Silicon Mac)
================================================================

HOW TO INSTALL:
1. Drag the "Install Bol Studio.command" (or just double-click it right here)
   If macOS says it is from an unidentified developer:
   Right-click "Install Bol Studio.command" -> Open -> Open.
2. Wait until Terminal prints "DONE!".
3. Fully quit (Cmd+Q) and reopen Adobe Premiere Pro 26+.
4. Go to Window -> Extensions -> Bol Studio Captions.
5. Open the "Models" tab and download Hinglish Swift (~160 MB) once.
   After that, transcription runs 100% locally offline on your Mac.

WHAT IS INCLUDED:
- Bundled arm64 Node.js + static FFmpeg (no Homebrew or Python needed)
- Native sherpa-onnx-node & @napi-rs/canvas engines
- 8 locked After Effects MOGRT templates (Text & Font editable)
- Built-in White Pill word-by-word transparent overlay style

TO UNINSTALL:
Double-click "Uninstall Bol Studio.command".
`;

  const installPath = join(STAGE_ROOT, 'Install Bol Studio.command');
  const uninstallPath = join(STAGE_ROOT, 'Uninstall Bol Studio.command');
  writeFileSync(installPath, installScript, 'utf8');
  writeFileSync(uninstallPath, uninstallScript, 'utf8');
  writeFileSync(join(STAGE_ROOT, 'README.txt'), readme, 'utf8');
  chmodSync(installPath, 0o755);
  chmodSync(uninstallPath, 0o755);
}

function main() {
  if (process.platform !== 'darwin') {
    throw new Error('package-dmg.mjs must run on macOS.');
  }
  mkdirSync(DIST_DIR, { recursive: true });
  rmSync(STAGE_ROOT, { recursive: true, force: true });
  mkdirSync(EXT_STAGE, { recursive: true });

  console.log('Staging extension bundle…');
  cpSync(join(PLUGIN_ROOT, 'panel'), EXT_STAGE, {
    recursive: true,
    filter: src => !src.endsWith('.DS_Store'),
  });
  rmSync(join(EXT_STAGE, '.debug'), { force: true });

  cpSync(join(PLUGIN_ROOT, 'engine'), join(EXT_STAGE, 'engine'), {
    recursive: true,
    filter: src => !src.endsWith('.DS_Store') && !src.includes('/test'),
  });
  cpSync(join(PLUGIN_ROOT, 'mogrts'), join(EXT_STAGE, 'mogrts'), {
    recursive: true,
    filter: src => !src.endsWith('.DS_Store'),
  });
  cpSync(join(PLUGIN_ROOT, 'models.config.json'), join(EXT_STAGE, 'models.config.json'));
  cpSync(join(PLUGIN_ROOT, 'cdn.config.json'), join(EXT_STAGE, 'cdn.config.json'));

  const binDir = join(EXT_STAGE, 'engine', 'bin', 'darwin-arm64');
  mkdirSync(binDir, { recursive: true });
  bundleNodeArm64(binDir);
  bundleStaticFfmpegArm64(binDir);
  adHocSignNativeAddons(join(EXT_STAGE, 'engine'));
  writeInstallerFiles();

  console.log(`Creating compressed DMG -> ${DMG_PATH}…`);
  rmSync(DMG_PATH, { force: true });
  execFileSync('hdiutil', [
    'create',
    '-volname', `Bol Studio v${VERSION}`,
    '-srcfolder', STAGE_ROOT,
    '-ov',
    '-format', 'UDZO',
    '-imagekey', 'zlib-level=6',
    DMG_PATH,
  ], { stdio: 'inherit' });

  const sizeBytes = statSync(DMG_PATH).size;
  const sha = sha256File(DMG_PATH);
  const metaPath = `${DMG_PATH}.sha256.json`;
  writeFileSync(metaPath, JSON.stringify({
    file: DMG_PATH.split('/').pop(),
    version: VERSION,
    platform: 'darwin-arm64',
    sizeBytes,
    sha256: sha,
    builtAt: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');

  console.log(`\nStandalone DMG ready: ${DMG_PATH}`);
  console.log(`Size: ${(sizeBytes / 1e6).toFixed(1)} MB | SHA-256: ${sha}`);
}

main();
