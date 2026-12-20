#!/usr/bin/env node
/**
 * Prepares (and optionally uploads) the Cloudflare R2 CDN layout for Bol Studio:
 *   dist/r2/
 *     models/hi-hinglish-swift/{encoder.int8.onnx, decoder.int8.onnx, tokens.txt}
 *     models/hi-hinglish-apex/{encoder.int8.onnx, decoder.int8.onnx, tokens.txt}
 *     models/models.config.json
 *     styles/styles.json
 *     releases/latest.json
 *
 * Flags:
 *   --prepare-only   Generate JSON manifests in dist/r2/ (no uploads, no network)
 *   --set-urls       Write publicBaseUrl URLs into cdn.config.json & models.config.json
 *   --upload         Upload dist/r2/ files via `npx wrangler r2 object put` (requires Cloudflare auth)
 *
 * Usage after creating your R2 bucket & custom domain:
 *   BOL_CDN_BASE_URL=https://cdn.yourdomain.com node premiere-plugin/scripts/publish-r2.mjs --set-urls
 *   npx wrangler login
 *   node premiere-plugin/scripts/publish-r2.mjs --upload
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST_R2 = join(PLUGIN_ROOT, 'dist', 'r2');

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function getLocalModelsDir() {
  if (process.env.BOL_DATA_DIR) return join(resolve(process.env.BOL_DATA_DIR), 'models');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'BolStudio', 'models');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'BolStudio', 'models');
  return join(homedir(), '.local', 'share', 'BolStudio', 'models');
}

function main() {
  const args = new Set(process.argv.slice(2));
  const setUrls = args.has('--set-urls');
  const upload = args.has('--upload');

  const cdnPath = join(PLUGIN_ROOT, 'cdn.config.json');
  const cdnCfg = JSON.parse(readFileSync(cdnPath, 'utf8'));
  const bucket = process.env.BOL_R2_BUCKET || cdnCfg.r2?.bucketName || 'bol-studio-premiere';
  const baseUrl = String(process.env.BOL_CDN_BASE_URL || cdnCfg.r2?.publicBaseUrl || '').replace(/\/+$/, '');
  const version = cdnCfg.currentVersion || '0.1.0';

  if (setUrls) {
    if (!baseUrl) {
      throw new Error('Set BOL_CDN_BASE_URL=https://cdn.yourdomain.com (or fill r2.publicBaseUrl in cdn.config.json) before --set-urls.');
    }
    cdnCfg.r2 = { ...(cdnCfg.r2 || {}), bucketName: bucket, publicBaseUrl: baseUrl };
    cdnCfg.urls = {
      latestManifest: `${baseUrl}/releases/latest.json`,
      stylesManifest: `${baseUrl}/styles/styles.json`,
      modelsConfig: `${baseUrl}/models/models.config.json`,
    };
    writeFileSync(cdnPath, JSON.stringify(cdnCfg, null, 2) + '\n', 'utf8');

    const modelsPath = join(PLUGIN_ROOT, 'models.config.json');
    const modelsCfg = JSON.parse(readFileSync(modelsPath, 'utf8'));
    modelsCfg.models = modelsCfg.models.map(m => ({ ...m, baseUrl: `${baseUrl}/models/${m.id}` }));
    writeFileSync(modelsPath, JSON.stringify(modelsCfg, null, 2) + '\n', 'utf8');
    console.log(`Updated cdn.config.json and models.config.json -> ${baseUrl}`);
  }

  mkdirSync(join(DIST_R2, 'models'), { recursive: true });
  mkdirSync(join(DIST_R2, 'styles'), { recursive: true });
  mkdirSync(join(DIST_R2, 'releases'), { recursive: true });

  const modelsCfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'models.config.json'), 'utf8'));
  writeFileSync(join(DIST_R2, 'models', 'models.config.json'), JSON.stringify(modelsCfg, null, 2) + '\n', 'utf8');

  const mogrtManifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'mogrts', 'manifest.json'), 'utf8'));
  const stylesOut = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    templates: (mogrtManifest.templates || []).map(t => {
      const fileAbs = join(PLUGIN_ROOT, 'mogrts', t.file);
      return {
        ...t,
        sha256: existsSync(fileAbs) ? sha256File(fileAbs) : null,
        url: baseUrl ? `${baseUrl}/styles/${encodeURIComponent(t.id)}.mogrt` : '',
        thumbUrl: baseUrl && t.thumb ? `${baseUrl}/styles/thumbs/${encodeURIComponent(t.id)}.png` : '',
      };
    }),
  };
  writeFileSync(join(DIST_R2, 'styles', 'styles.json'), JSON.stringify(stylesOut, null, 2) + '\n', 'utf8');

  // Build latest.json from any generated *.sha256.json files in dist/.
  const distDir = join(PLUGIN_ROOT, 'dist');
  const assets = {};
  const macMeta = join(distDir, `BolStudio-Premiere-${version}-mac-arm64.dmg.sha256.json`);
  if (existsSync(macMeta)) {
    const m = JSON.parse(readFileSync(macMeta, 'utf8'));
    assets.macArm64 = {
      file: m.file,
      sizeBytes: m.sizeBytes,
      sha256: m.sha256,
      url: baseUrl ? `${baseUrl}/releases/${m.file}` : `https://github.com/${cdnCfg.githubRepo}/releases/download/v${version}/${m.file}`,
    };
  }
  const winMeta = join(distDir, `BolStudio-Premiere-${version}-win-x64-Setup.exe.sha256.json`);
  if (existsSync(winMeta)) {
    const w = JSON.parse(readFileSync(winMeta, 'utf8'));
    assets.winX64 = {
      file: w.file,
      sizeBytes: w.sizeBytes,
      sha256: w.sha256,
      url: baseUrl ? `${baseUrl}/releases/${w.file}` : `https://github.com/${cdnCfg.githubRepo}/releases/download/v${version}/${w.file}`,
    };
  }

  const latest = {
    schemaVersion: 1,
    version,
    publishedAt: new Date().toISOString(),
    notes: `Bol Studio Premiere Pro 26+ v${version}`,
    releaseUrl: `https://github.com/${cdnCfg.githubRepo}/releases/tag/v${version}`,
    assets,
  };
  writeFileSync(join(DIST_R2, 'releases', 'latest.json'), JSON.stringify(latest, null, 2) + '\n', 'utf8');
  console.log(`Prepared R2 manifests in ${DIST_R2}`);

  if (!upload) {
    console.log('Dry run complete. Pass --upload after `npx wrangler login` to push objects to R2.');
    return;
  }

  const put = (key, filePath, contentType) => {
    console.log(`Uploading r2://${bucket}/${key} (${(statSync(filePath).size / 1e6).toFixed(2)} MB)…`);
    const cmdArgs = ['wrangler', 'r2', 'object', 'put', `${bucket}/${key}`, '--file', filePath];
    if (contentType) cmdArgs.push('--content-type', contentType);
    cmdArgs.push('--remote');
    execFileSync('npx', cmdArgs, { stdio: 'inherit' });
  };

  put('releases/latest.json', join(DIST_R2, 'releases', 'latest.json'), 'application/json');
  put('styles/styles.json', join(DIST_R2, 'styles', 'styles.json'), 'application/json');
  put('models/models.config.json', join(DIST_R2, 'models', 'models.config.json'), 'application/json');

  for (const t of mogrtManifest.templates || []) {
    const mogrtFile = join(PLUGIN_ROOT, 'mogrts', t.file);
    if (existsSync(mogrtFile)) put(`styles/${t.id}.mogrt`, mogrtFile, 'application/octet-stream');
    if (t.thumb) {
      const thumbFile = join(PLUGIN_ROOT, 'mogrts', t.thumb);
      if (existsSync(thumbFile)) put(`styles/thumbs/${t.id}.png`, thumbFile, 'image/png');
    }
  }

  const dmgPath = join(distDir, `BolStudio-Premiere-${version}-mac-arm64.dmg`);
  if (existsSync(dmgPath)) put(`releases/BolStudio-Premiere-${version}-mac-arm64.dmg`, dmgPath, 'application/x-apple-diskimage');

  const winZipPath = join(distDir, `BolStudio-Premiere-${version}-win-x64.zip`);
  if (existsSync(winZipPath)) put(`releases/BolStudio-Premiere-${version}-win-x64.zip`, winZipPath, 'application/zip');

  const localModels = getLocalModelsDir();
  for (const m of modelsCfg.models || []) {
    for (const f of m.files || []) {
      const fp = join(localModels, m.id, f.name);
      if (existsSync(fp)) {
        put(`models/${m.id}/${f.name}`, fp, f.name.endsWith('.txt') ? 'text/plain' : 'application/octet-stream');
      } else {
        console.log(`Skipping uncached model file: ${fp}`);
      }
    }
  }
  console.log('\nR2 upload complete.');
}

main();
