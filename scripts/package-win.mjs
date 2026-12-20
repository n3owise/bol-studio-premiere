#!/usr/bin/env node
/**
 * Builds a self-contained Windows x64 Setup EXE installer via Inno Setup (iscc):
 *   dist/BolStudio-Premiere-<version>-win-x64-Setup.exe
 *
 * Designed to run on Windows (or GitHub Actions `windows-latest` runner) so
 * win-x64 native addons (sherpa-onnx-win-x64, @napi-rs/canvas-win32-x64-msvc),
 * node.exe, and static ffmpeg.exe are bundled cleanly.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST_DIR = join(PLUGIN_ROOT, 'dist');
const STAGE_ROOT = join(DIST_DIR, 'win-stage');
const EXT_ID = 'studio.bol.premiere';
const EXT_STAGE = join(STAGE_ROOT, EXT_ID);

const cdnCfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'cdn.config.json'), 'utf8'));
const VERSION = cdnCfg.currentVersion || '0.1.0';
const EXE_NAME = `BolStudio-Premiere-${VERSION}-win-x64-Setup.exe`;
const EXE_PATH = join(DIST_DIR, EXE_NAME);

function findIscc() {
  const candidates = [
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  try {
    const out = execFileSync('where', ['iscc'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    if (out && existsSync(out)) return out;
  } catch {
    // Not found
  }
  return null;
}

function writeInnoScript(issPath) {
  const srcEsc = EXT_STAGE.replace(/\//g, '\\');
  const outEsc = DIST_DIR.replace(/\//g, '\\');
  const baseName = EXE_NAME.replace(/\.exe$/i, '');

  const iss = `; Bol Studio Captions Installer (Inno Setup 6)
[Setup]
AppId={{8D6B5E2A-4D7E-4D1C-9B2B-B01570D10001}
AppName=Bol Studio Captions
AppVersion=${VERSION}
AppPublisher=Bol Studio
DefaultDirName={userappdata}\\Adobe\\CEP\\extensions\\${EXT_ID}
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=${outEsc}
OutputBaseFilename=${baseName}
Compression=lzma2/normal
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayName=Bol Studio Captions (Premiere Pro 26+)

[Files]
Source: "${srcEsc}\\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Registry]
Root: HKCU; Subkey: "Software\\Adobe\\CSXS.11"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\\Adobe\\CSXS.12"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\\Adobe\\CSXS.13"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue

[Run]
Filename: "curl.exe"; Parameters: "-s -X POST http://127.0.0.1:47891/api/shutdown"; Flags: runhidden waituntilterminated skipifsilent

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    if not WizardSilent then
      MsgBox('Bol Studio Captions v${VERSION} is installed!' + #13#10 + #13#10 +
             'Next steps:' + #13#10 +
             '1. Restart Adobe Premiere Pro 26+' + #13#10 +
             '2. Open Window -> Extensions -> Bol Studio Captions' + #13#10 +
             '3. Open the Models tab and download Hinglish Swift (~160 MB)',
             mbInformation, MB_OK);
  end;
end;
`;
  writeFileSync(issPath, iss.replace(/\n/g, '\r\n'), 'utf8');
}

function main() {
  if (process.platform !== 'win32') {
    throw new Error('package-win.mjs must run on Windows (or via GitHub Actions windows-latest).');
  }
  const iscc = findIscc();
  if (!iscc) {
    throw new Error('Inno Setup compiler (ISCC.exe) not found. Install Inno Setup 6 first.');
  }

  mkdirSync(DIST_DIR, { recursive: true });
  rmSync(STAGE_ROOT, { recursive: true, force: true });
  mkdirSync(EXT_STAGE, { recursive: true });

  cpSync(join(PLUGIN_ROOT, 'panel'), EXT_STAGE, { recursive: true });
  rmSync(join(EXT_STAGE, '.debug'), { force: true });
  cpSync(join(PLUGIN_ROOT, 'engine'), join(EXT_STAGE, 'engine'), {
    recursive: true,
    filter: src => !src.includes('\\test'),
  });
  cpSync(join(PLUGIN_ROOT, 'mogrts'), join(EXT_STAGE, 'mogrts'), { recursive: true });
  cpSync(join(PLUGIN_ROOT, 'models.config.json'), join(EXT_STAGE, 'models.config.json'));
  cpSync(join(PLUGIN_ROOT, 'cdn.config.json'), join(EXT_STAGE, 'cdn.config.json'));

  const binDir = join(EXT_STAGE, 'engine', 'bin', 'win32-x64');
  mkdirSync(binDir, { recursive: true });
  cpSync(process.execPath, join(binDir, 'node.exe'));

  const tmp = mkdtempSync(join(tmpdir(), 'bol-ff-win-'));
  try {
    // Node 22+ on Windows requires shell: true for .cmd wrappers.
    execFileSync('npm.cmd', ['init', '-y'], { cwd: tmp, shell: true, stdio: 'ignore' });
    execFileSync('npm.cmd', ['install', '--no-audit', '--no-fund', 'ffmpeg-static@5.3.0'], { cwd: tmp, shell: true, stdio: 'inherit' });
    const ffPath = execFileSync(process.execPath, ['-e', 'console.log(require("ffmpeg-static"))'], { cwd: tmp, encoding: 'utf8' }).trim();
    if (!ffPath || !existsSync(ffPath)) throw new Error('ffmpeg-static failed on Windows.');
    cpSync(ffPath, join(binDir, 'ffmpeg.exe'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const issPath = join(STAGE_ROOT, 'bol-studio.iss');
  writeInnoScript(issPath);
  rmSync(EXE_PATH, { force: true });
  execFileSync(iscc, [issPath], { stdio: 'inherit' });

  const sizeBytes = statSync(EXE_PATH).size;
  const sha = createHash('sha256').update(readFileSync(EXE_PATH)).digest('hex');
  writeFileSync(`${EXE_PATH}.sha256.json`, JSON.stringify({
    file: EXE_NAME,
    version: VERSION,
    platform: 'win32-x64',
    sizeBytes,
    sha256: sha,
    builtAt: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');
  console.log(`\nWindows EXE installer ready: ${EXE_PATH} (${(sizeBytes / 1e6).toFixed(1)} MB)`);
}

main();
