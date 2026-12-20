#!/usr/bin/env node
/**
 * Installs the Bol Studio CEP extension in dev mode on macOS or Windows:
 *  - Copies/symlinks panel/, engine/, mogrts/, models.config.json into the
 *    Adobe CEP extensions directory under `studio.bol.premiere`
 *  - Enables PlayerDebugMode on CSXS 11, 12, and 13 for local testing
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, cpSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const EXT_ID = 'studio.bol.premiere';

function getCepExtensionsDir() {
  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Adobe', 'CEP', 'extensions');
  }
  if (platform() === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Adobe', 'CEP', 'extensions');
  }
  throw new Error(`Unsupported platform: ${platform()}`);
}

function enablePlayerDebugMode() {
  const versions = ['11', '12', '13'];
  if (platform() === 'darwin') {
    for (const v of versions) {
      execFileSync('defaults', ['write', `com.adobe.CSXS.${v}`, 'PlayerDebugMode', '1']);
    }
    console.log('Enabled PlayerDebugMode=1 for CSXS 11, 12, 13 (macOS).');
  } else if (platform() === 'win32') {
    for (const v of versions) {
      execFileSync('reg', [
        'add', `HKCU\\Software\\Adobe\\CSXS.${v}`,
        '/v', 'PlayerDebugMode', '/t', 'REG_SZ', '/d', '1', '/f',
      ]);
    }
    console.log('Enabled PlayerDebugMode=1 for CSXS 11, 12, 13 (Windows).');
  }
}

function main() {
  const useCopy = process.argv.includes('--copy');
  const extDir = getCepExtensionsDir();
  mkdirSync(extDir, { recursive: true });
  const targetDir = join(extDir, EXT_ID);

  if (existsSync(targetDir) || (() => { try { return lstatSync(targetDir).isSymbolicLink(); } catch { return false; } })()) {
    rmSync(targetDir, { recursive: true, force: true });
  }

  if (useCopy || platform() === 'win32') {
    mkdirSync(targetDir, { recursive: true });
    // Stage panel contents at extension root so CSXS/manifest.xml sits directly inside targetDir.
    cpSync(join(PLUGIN_ROOT, 'panel'), targetDir, { recursive: true });
    cpSync(join(PLUGIN_ROOT, 'engine'), join(targetDir, 'engine'), { recursive: true });
    cpSync(join(PLUGIN_ROOT, 'mogrts'), join(targetDir, 'mogrts'), { recursive: true });
    cpSync(join(PLUGIN_ROOT, 'models.config.json'), join(targetDir, 'models.config.json'));
    console.log(`Copied extension bundle -> ${targetDir}`);
  } else {
    // Dev symlink layout: panel root at targetDir, sibling engine/mogrts/models.config.json linked inside.
    mkdirSync(targetDir, { recursive: true });
    const panelEntries = ['CSXS', '.debug', 'index.html', 'styles.css', 'lib', 'js', 'jsx'];
    for (const entry of panelEntries) {
      symlinkSync(join(PLUGIN_ROOT, 'panel', entry), join(targetDir, entry));
    }
    symlinkSync(join(PLUGIN_ROOT, 'engine'), join(targetDir, 'engine'));
    symlinkSync(join(PLUGIN_ROOT, 'mogrts'), join(targetDir, 'mogrts'));
    symlinkSync(join(PLUGIN_ROOT, 'models.config.json'), join(targetDir, 'models.config.json'));
    console.log(`Symlinked dev extension -> ${targetDir}`);
  }

  enablePlayerDebugMode();
  console.log('\nNext: Restart Premiere Pro 26+, then open Window -> Extensions -> Bol Studio Captions.');
}

main();
