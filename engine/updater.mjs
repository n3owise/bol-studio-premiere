/**
 * Checks Cloudflare R2 (or GitHub Releases) for:
 *  1. Newer plugin installer releases (latest.json)
 *  2. Newly published MOGRT style packs (styles.json) installed into the
 *     shared user BolStudio/mogrts/ folder without requiring a reinstall.
 *
 * Gracefully no-ops when cdn.config.json URLs are empty.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getUserMogrtsDir, getUserThumbsDir, loadCdnConfig } from './config.mjs';

export function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

async function fetchJsonWithTimeout(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'Cache-Control': 'no-cache' } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBufferWithTimeout(url, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

export async function checkForUpdate(overrideUrl) {
  const cfg = loadCdnConfig();
  const url = overrideUrl || cfg.urls?.latestManifest;
  const currentVersion = cfg.currentVersion || '0.1.0';
  if (!url) {
    return { configured: false, currentVersion, updateAvailable: false };
  }
  const latest = await fetchJsonWithTimeout(url);
  const latestVersion = String(latest.version || currentVersion);
  const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
  const key = platform() === 'darwin' && arch() === 'arm64'
    ? 'macArm64'
    : platform() === 'win32'
      ? 'winX64'
      : null;
  const asset = key && latest.assets?.[key] ? latest.assets[key] : null;
  return {
    configured: true,
    currentVersion,
    latestVersion,
    updateAvailable,
    notes: String(latest.notes || ''),
    downloadUrl: asset?.url || latest.releaseUrl || '',
    sha256: asset?.sha256 || null,
    sizeBytes: asset?.sizeBytes || null,
  };
}

export async function syncRemoteStyles(overrideUrl) {
  const cfg = loadCdnConfig();
  const url = overrideUrl || cfg.urls?.stylesManifest;
  if (!url) {
    return { configured: false, addedCount: 0, totalRemote: 0 };
  }
  const remote = await fetchJsonWithTimeout(url);
  const items = Array.isArray(remote.templates) ? remote.templates : [];
  const userDir = getUserMogrtsDir();
  const thumbsDir = getUserThumbsDir();
  const manifestPath = join(userDir, 'manifest.json');
  const existing = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8')).templates || []
    : [];
  const byId = new Map(existing.map(t => [t.id, t]));
  let addedCount = 0;

  for (const item of items) {
    if (!item || !item.id || !item.url || !item.file) continue;
    const safeFile = String(item.file).replace(/^\/+/, '').replace(/\.\./g, '');
    const destPath = resolve(userDir, safeFile);
    if (!destPath.startsWith(userDir)) continue;

    if (!existsSync(destPath)) {
      const buf = await fetchBufferWithTimeout(item.url);
      if (item.sha256) {
        const digest = createHash('sha256').update(buf).digest('hex');
        if (digest !== item.sha256) {
          throw new Error(`Style checksum mismatch for ${item.id}`);
        }
      }
      mkdirSync(dirname(destPath), { recursive: true });
      writeFileSync(destPath, buf);
      addedCount++;
    }

    let thumbRel = null;
    if (item.thumbUrl) {
      const thumbName = `${String(item.id).replace(/[^a-z0-9._-]/gi, '-')}.png`;
      const thumbDest = join(thumbsDir, thumbName);
      if (!existsSync(thumbDest)) {
        try {
          const tb = await fetchBufferWithTimeout(item.thumbUrl, 15000);
          writeFileSync(thumbDest, tb);
        } catch {
          // Thumbnail failure should not block the MOGRT style itself.
        }
      }
      if (existsSync(thumbDest)) thumbRel = `thumbs/${thumbName}`;
    }

    byId.set(item.id, {
      ...item,
      file: safeFile,
      thumb: thumbRel,
      source: 'remote',
    });
  }

  const templates = [...byId.values()];
  writeFileSync(
    manifestPath,
    JSON.stringify({ schemaVersion: 1, syncedAt: new Date().toISOString(), count: templates.length, templates }, null, 2) + '\n',
    'utf8',
  );
  return { configured: true, addedCount, totalRemote: templates.length };
}
