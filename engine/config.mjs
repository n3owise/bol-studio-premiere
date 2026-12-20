import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENGINE_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)));
export const PLUGIN_ROOT = resolve(ENGINE_DIR, '..');
export const DEFAULT_PORT = Number(process.env.BOL_ENGINE_PORT || 47891);
export const DEFAULT_HOST = '127.0.0.1';

/** Shared per-user models directory so plugin updates never re-download weights. */
export function getDataDir() {
  if (process.env.BOL_DATA_DIR) {
    return resolve(process.env.BOL_DATA_DIR);
  }
  const os = platform();
  if (os === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'BolStudio');
  }
  if (os === 'win32') {
    return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'BolStudio');
  }
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'BolStudio');
}

export function getModelsDir() {
  const dir = join(getDataDir(), 'models');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function getUserMogrtsDir() {
  const dir = join(getDataDir(), 'mogrts');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function getUserThumbsDir() {
  const dir = join(getUserMogrtsDir(), 'thumbs');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadCdnConfig() {
  const cfgPath = process.env.BOL_CDN_CONFIG
    ? resolve(process.env.BOL_CDN_CONFIG)
    : join(PLUGIN_ROOT, 'cdn.config.json');
  if (!existsSync(cfgPath)) {
    return { currentVersion: '0.1.0', githubRepo: 'n3owise/bol-studio-premiere', r2: {}, urls: {} };
  }
  const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
  const base = String(process.env.BOL_CDN_BASE_URL || raw.r2?.publicBaseUrl || '').replace(/\/+$/, '');
  return {
    ...raw,
    currentVersion: raw.currentVersion || '0.1.0',
    r2: { ...(raw.r2 || {}), publicBaseUrl: base },
    urls: {
      latestManifest: raw.urls?.latestManifest || (base ? `${base}/releases/latest.json` : ''),
      stylesManifest: raw.urls?.stylesManifest || (base ? `${base}/styles/styles.json` : ''),
      modelsConfig: raw.urls?.modelsConfig || (base ? `${base}/models/models.config.json` : ''),
    },
  };
}

export function getTempDir() {
  const dir = join(getDataDir(), 'tmp');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadModelsConfig() {
  const configPath = process.env.BOL_MODELS_CONFIG
    ? resolve(process.env.BOL_MODELS_CONFIG)
    : join(PLUGIN_ROOT, 'models.config.json');
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  const overrideBase = process.env.BOL_MODEL_BASE_URL?.replace(/\/+$/, '');
  const models = (raw.models || []).map(model => ({
    ...model,
    baseUrl: overrideBase ? `${overrideBase}/${model.id}` : String(model.baseUrl || '').replace(/\/+$/, ''),
  }));
  return { ...raw, models };
}

export function getModelSpec(modelId) {
  const cfg = loadModelsConfig();
  return cfg.models.find(m => m.id === modelId) || null;
}

export function getModelFolder(modelId) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(String(modelId || ''))) {
    throw new Error(`Invalid model id: ${modelId}`);
  }
  return join(getModelsDir(), modelId);
}

export function isModelFilesPresent(spec) {
  const folder = getModelFolder(spec.id);
  return spec.files.every(f => {
    const p = join(folder, f.name);
    return existsSync(p);
  });
}

export function loadMogrtManifest() {
  const manifestPath = join(PLUGIN_ROOT, 'mogrts', 'manifest.json');
  const bundled = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : { schemaVersion: 1, count: 0, templates: [] };
  const mogrtsRoot = dirname(manifestPath);
  const bundledTemplates = (bundled.templates || []).map(t => ({
    ...t,
    source: 'bundled',
    absolutePath: resolve(mogrtsRoot, t.file),
    thumbAbsolutePath: t.thumb ? resolve(mogrtsRoot, t.thumb) : null,
  }));

  // Merge any additional MOGRTs downloaded from R2 into shared user app-data.
  const userDir = getUserMogrtsDir();
  const userManifestPath = join(userDir, 'manifest.json');
  let remoteTemplates = [];
  if (existsSync(userManifestPath)) {
    try {
      const userRaw = JSON.parse(readFileSync(userManifestPath, 'utf8'));
      const seen = new Set(bundledTemplates.map(t => t.id));
      remoteTemplates = (userRaw.templates || [])
        .filter(t => t && t.id && !seen.has(t.id) && t.file && existsSync(resolve(userDir, t.file)))
        .map(t => ({
          ...t,
          source: 'remote',
          absolutePath: resolve(userDir, t.file),
          thumbAbsolutePath: t.thumb && existsSync(resolve(userDir, t.thumb)) ? resolve(userDir, t.thumb) : null,
        }));
    } catch {
      remoteTemplates = [];
    }
  }

  const all = [...bundledTemplates, ...remoteTemplates];
  return {
    ...bundled,
    count: all.length,
    templates: all,
  };
}
