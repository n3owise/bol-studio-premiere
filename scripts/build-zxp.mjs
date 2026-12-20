#!/usr/bin/env node
/**
 * Packages the Bol Studio CEP plugin into a signed .zxp archive using Adobe's
 * ZXPSignCmd (self-signed cert for direct website distribution).
 *
 * Requires ZXPSignCmd on PATH (or BOL_ZXP_SIGN_CMD env var).
 * Download official binary from Adobe's CEP-Resources repo:
 *   https://github.com/Adobe-CEP/CEP-Resources/tree/master/ZXPSignCMD
 *
 * Note: For end-users who shouldn't touch Terminal/Registry or install Node.js,
 * wrap this .zxp + a bundled Node/FFmpeg binary + OFL fonts inside a macOS .pkg
 * and Windows .exe installer.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST_DIR = join(PLUGIN_ROOT, 'dist');
const STAGE_DIR = join(DIST_DIR, 'stage');
const CERT_PATH = join(DIST_DIR, 'bol-studio-selfsigned.p12');
const ZXP_OUT = join(DIST_DIR, 'bol-studio-premiere-0.1.0.zxp');
const CERT_PASSWORD = process.env.BOL_CERT_PASSWORD || 'bol-studio-dev-cert';

function findZxpSignCmd() {
  if (process.env.BOL_ZXP_SIGN_CMD && existsSync(process.env.BOL_ZXP_SIGN_CMD)) {
    return process.env.BOL_ZXP_SIGN_CMD;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const found = execFileSync(cmd, ['ZXPSignCmd'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    if (found && existsSync(found)) return found;
  } catch {
    return null;
  }
  return null;
}

function stageBundle() {
  rmSync(STAGE_DIR, { recursive: true, force: true });
  mkdirSync(STAGE_DIR, { recursive: true });
  // Place CSXS/manifest.xml directly at stage root (required by ZXP spec).
  cpSync(join(PLUGIN_ROOT, 'panel'), STAGE_DIR, { recursive: true });
  cpSync(join(PLUGIN_ROOT, 'engine'), join(STAGE_DIR, 'engine'), {
    recursive: true,
    filter: src => !src.includes('.DS_Store') && !src.includes('/test'),
  });
  cpSync(join(PLUGIN_ROOT, 'mogrts'), join(STAGE_DIR, 'mogrts'), {
    recursive: true,
    filter: src => !src.includes('.DS_Store'),
  });
  cpSync(join(PLUGIN_ROOT, 'models.config.json'), join(STAGE_DIR, 'models.config.json'));
  // Drop .debug from release package.
  rmSync(join(STAGE_DIR, '.debug'), { force: true });
}

function main() {
  const stageOnly = process.argv.includes('--stage-only');
  mkdirSync(DIST_DIR, { recursive: true });
  stageBundle();
  console.log(`Staged clean CEP bundle -> ${STAGE_DIR}`);

  if (stageOnly) return;

  const signCmd = findZxpSignCmd();
  if (!signCmd) {
    console.log('\nZXPSignCmd is not installed yet.');
    console.log('1. Grab ZXPSignCmd from https://github.com/Adobe-CEP/CEP-Resources/tree/master/ZXPSignCMD');
    console.log('2. Put it on PATH (or set BOL_ZXP_SIGN_CMD=/path/to/ZXPSignCmd)');
    console.log('3. Re-run: node premiere-plugin/scripts/build-zxp.mjs');
    console.log(`\nUntil then, the clean staged extension is ready at: ${STAGE_DIR}`);
    process.exitCode = 0;
    return;
  }

  if (!existsSync(CERT_PATH)) {
    execFileSync(signCmd, [
      '-selfSignedCert', 'IN', 'MH', 'BolStudio', 'Bol Studio', CERT_PASSWORD, CERT_PATH,
    ], { stdio: 'inherit' });
  }

  rmSync(ZXP_OUT, { force: true });
  execFileSync(signCmd, ['-sign', STAGE_DIR, ZXP_OUT, CERT_PATH, CERT_PASSWORD], { stdio: 'inherit' });
  console.log(`\nSigned ZXP created -> ${ZXP_OUT}`);
}

main();
