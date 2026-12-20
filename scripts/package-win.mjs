#!/usr/bin/env node
/**
 * Builds a self-contained Windows x64 zip bundle (designed to run on Windows /
 * GitHub Actions `windows-latest` runner so win-x64 native addons are installed):
 *   premiere-plugin/dist/BolStudio-Premiere-<version>-win-x64.zip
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
const ZIP_PATH = join(DIST_DIR, `BolStudio-Premiere-${VERSION}-win-x64.zip`);

function writeWindowsScripts() {
  const installBat = `@echo off
setlocal
set "SRC=%~dp0${EXT_ID}"
set "DEST=%APPDATA%\\Adobe\\CEP\\extensions\\${EXT_ID}"

echo.
echo ==============================================
echo   Bol Studio Captions v${VERSION} Installer
echo   Premiere Pro 26+ (Windows x64)
echo ==============================================
echo.

curl -s -X POST http://127.0.0.1:47891/api/shutdown >nul 2>&1
if exist "%DEST%" rmdir /s /q "%DEST%"
mkdir "%APPDATA%\\Adobe\\CEP\\extensions" 2>nul
xcopy "%SRC%" "%DEST%" /E /I /H /Y >nul

reg add HKCU\\Software\\Adobe\\CSXS.11 /v PlayerDebugMode /t REG_SZ /d 1 /f >nul
reg add HKCU\\Software\\Adobe\\CSXS.12 /v PlayerDebugMode /t REG_SZ /d 1 /f >nul
reg add HKCU\\Software\\Adobe\\CSXS.13 /v PlayerDebugMode /t REG_SZ /d 1 /f >nul

echo DONE!
echo   1. Restart Premiere Pro 26+
echo   2. Open Window -^> Extensions -^> Bol Studio Captions
echo   3. Open the Models tab and download Hinglish Swift (~160 MB)
echo.
pause
`;

  const uninstallBat = `@echo off
setlocal
set "DEST=%APPDATA%\\Adobe\\CEP\\extensions\\${EXT_ID}"
curl -s -X POST http://127.0.0.1:47891/api/shutdown >nul 2>&1
if exist "%DEST%" rmdir /s /q "%DEST%"
echo Removed Bol Studio extension from Premiere Pro.
echo Downloaded models remain in %%LOCALAPPDATA%%\\BolStudio\\models
pause
`;

  writeFileSync(join(STAGE_ROOT, 'Install Bol Studio.bat'), installBat.replace(/\n/g, '\r\n'), 'utf8');
  writeFileSync(join(STAGE_ROOT, 'Uninstall Bol Studio.bat'), uninstallBat.replace(/\n/g, '\r\n'), 'utf8');
}

function main() {
  if (process.platform !== 'win32') {
    throw new Error('package-win.mjs must run on Windows (or via GitHub Actions windows-latest) so win-x64 native addons are included.');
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
    execFileSync('npm.cmd', ['init', '-y'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('npm.cmd', ['install', '--no-audit', '--no-fund', 'ffmpeg-static@5.3.0'], { cwd: tmp, stdio: 'inherit' });
    const ffPath = execFileSync(process.execPath, ['-e', 'console.log(require("ffmpeg-static"))'], { cwd: tmp, encoding: 'utf8' }).trim();
    if (!ffPath || !existsSync(ffPath)) throw new Error('ffmpeg-static failed on Windows.');
    cpSync(ffPath, join(binDir, 'ffmpeg.exe'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  writeWindowsScripts();
  rmSync(ZIP_PATH, { force: true });
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${STAGE_ROOT}\\*' -DestinationPath '${ZIP_PATH}' -Force`,
  ], { stdio: 'inherit' });

  const sizeBytes = statSync(ZIP_PATH).size;
  const sha = createHash('sha256').update(readFileSync(ZIP_PATH)).digest('hex');
  writeFileSync(`${ZIP_PATH}.sha256.json`, JSON.stringify({
    file: ZIP_PATH.split(/[\\/]/).pop(),
    version: VERSION,
    platform: 'win32-x64',
    sizeBytes,
    sha256: sha,
    builtAt: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');
  console.log(`\nWindows bundle ready: ${ZIP_PATH} (${(sizeBytes / 1e6).toFixed(1)} MB)`);
}

main();
