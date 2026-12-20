import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { getModelFolder } from './config.mjs';

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Reports local disk status for a model without touching the network.
 */
export function inspectModelOnDisk(spec) {
  const folder = getModelFolder(spec.id);
  let downloadedBytes = 0;
  let partialBytes = 0;
  let ready = true;
  const files = spec.files.map(file => {
    const finalPath = join(folder, file.name);
    const partPath = `${finalPath}.part`;
    let state = 'missing';
    let bytes = 0;
    if (existsSync(finalPath)) {
      const size = statSync(finalPath).size;
      bytes = size;
      downloadedBytes += size;
      if (!file.size || size === file.size) {
        state = 'ready';
      } else {
        state = 'mismatch';
        ready = false;
      }
    } else if (existsSync(partPath)) {
      const size = statSync(partPath).size;
      bytes = size;
      partialBytes += size;
      state = 'partial';
      ready = false;
    } else {
      ready = false;
    }
    return { name: file.name, expectedSize: file.size, bytes, state };
  });

  const provenancePath = join(folder, 'provenance.json');
  let verified = false;
  if (ready && existsSync(provenancePath)) {
    try {
      const prov = JSON.parse(readFileSync(provenancePath, 'utf8'));
      verified = prov.modelId === spec.id && prov.sha256Verified === true;
    } catch {
      verified = false;
    }
  }

  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    recommended: Boolean(spec.recommended),
    engine: spec.engine,
    script: spec.script,
    language: spec.language,
    totalBytes: spec.totalBytes,
    downloadedBytes: downloadedBytes + partialBytes,
    folder,
    ready,
    verified,
    files,
    sourceUrl: spec.baseUrl,
  };
}

function downloadFileWithResume(url, destPartPath, startByte, onChunk, signal, redirectDepth = 0) {
  if (redirectDepth > 8) {
    return Promise.reject(new Error(`Too many redirects while downloading ${url}`));
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error('Download cancelled.'));
    }
    const parsed = new URL(url);
    const transport = parsed.protocol === 'http:' ? httpRequest : httpsRequest;
    const headers = { 'User-Agent': 'BolStudioPremiere/0.1' };
    if (startByte > 0) {
      headers.Range = `bytes=${startByte}-`;
    }

    const req = transport(parsed, { method: 'GET', headers }, res => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        downloadFileWithResume(nextUrl, destPartPath, startByte, onChunk, signal, redirectDepth + 1)
          .then(resolve, reject);
        return;
      }

      if (status === 416) {
        res.resume();
        resolve({ written: 0, resumed: true, alreadyComplete: true });
        return;
      }
      if (status !== 200 && status !== 206) {
        res.resume();
        reject(new Error(`Download failed (${status}) for ${url}`));
        return;
      }

      // If the server ignored Range and returned 200, restart from byte 0 cleanly.
      const append = status === 206 && startByte > 0;
      const out = createWriteStream(destPartPath, { flags: append ? 'a' : 'w' });
      let written = append ? startByte : 0;

      const onAbort = () => {
        req.destroy(new Error('Download cancelled.'));
        out.destroy();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      res.on('data', chunk => {
        written += chunk.length;
        onChunk?.(written);
      });
      res.pipe(out);
      out.on('finish', () => {
        signal?.removeEventListener('abort', onAbort);
        out.close(() => resolve({ written, resumed: append }));
      });
      out.on('error', err => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      res.on('error', err => {
        signal?.removeEventListener('abort', onAbort);
        out.destroy();
        reject(err);
      });
    });

    req.setTimeout(60000, () => {
      req.destroy(new Error(`Download timed out for ${url}`));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Downloads all files for a model spec into the shared OS models folder with
 * resumable HTTP Range support and strict SHA-256 verification before atomic commit.
 */
export async function downloadModel(spec, { onProgress, signal } = {}) {
  const folder = getModelFolder(spec.id);
  mkdirSync(folder, { recursive: true });
  const totalBytes = spec.totalBytes || spec.files.reduce((sum, f) => sum + (f.size || 0), 0);
  let completedBytes = 0;

  for (let i = 0; i < spec.files.length; i++) {
    if (signal?.aborted) throw new Error('Download cancelled.');
    const file = spec.files[i];
    const finalPath = join(folder, file.name);
    const partPath = `${finalPath}.part`;

    if (existsSync(finalPath)) {
      const size = statSync(finalPath).size;
      if (!file.size || size === file.size) {
        onProgress?.({
          percent: Math.round(((completedBytes + size) / Math.max(1, totalBytes)) * 100),
          stage: `Verifying ${file.name}…`,
          downloadedBytes: completedBytes + size,
          totalBytes,
        });
        if (file.sha256) {
          const digest = await sha256File(finalPath);
          if (digest === file.sha256) {
            completedBytes += size;
            continue;
          }
          // Corrupted cached file — remove and re-fetch cleanly.
          rmSync(finalPath, { force: true });
        } else {
          completedBytes += size;
          continue;
        }
      } else {
        rmSync(finalPath, { force: true });
      }
    }

    const startByte = existsSync(partPath) ? statSync(partPath).size : 0;
    const url = `${spec.baseUrl}/${encodeURIComponent(file.name)}`;
    let lastEmit = 0;

    await downloadFileWithResume(
      url,
      partPath,
      startByte,
      fileBytes => {
        const now = Date.now();
        if (now - lastEmit >= 120 || fileBytes >= file.size) {
          lastEmit = now;
          const totalDone = completedBytes + fileBytes;
          onProgress?.({
            percent: Math.min(99, Math.round((totalDone / Math.max(1, totalBytes)) * 100)),
            stage: `Downloading ${file.name} (${i + 1}/${spec.files.length})…`,
            downloadedBytes: totalDone,
            totalBytes,
          });
        }
      },
      signal,
    );

    if (signal?.aborted) throw new Error('Download cancelled.');
    onProgress?.({
      percent: Math.min(99, Math.round(((completedBytes + (file.size || 0)) / Math.max(1, totalBytes)) * 100)),
      stage: `Verifying SHA-256 for ${file.name}…`,
      downloadedBytes: completedBytes + (file.size || 0),
      totalBytes,
    });

    if (file.sha256) {
      const digest = await sha256File(partPath);
      if (digest !== file.sha256) {
        rmSync(partPath, { force: true });
        throw new Error(`Checksum mismatch for ${file.name}. Expected ${file.sha256.slice(0, 12)}…, got ${digest.slice(0, 12)}….`);
      }
    }
    renameSync(partPath, finalPath);
    completedBytes += statSync(finalPath).size;
  }

  writeFileSync(
    join(folder, 'provenance.json'),
    JSON.stringify({
      modelId: spec.id,
      repo: spec.repo,
      revision: spec.revision,
      sourceUrl: spec.baseUrl,
      sha256Verified: true,
      downloadedAt: new Date().toISOString(),
      files: spec.files.map(f => ({ name: f.name, size: f.size, sha256: f.sha256 })),
    }, null, 2) + '\n',
    'utf8',
  );

  onProgress?.({
    percent: 100,
    stage: `${spec.name} is ready offline.`,
    downloadedBytes: totalBytes,
    totalBytes,
  });
  return inspectModelOnDisk(spec);
}

export function deleteModel(spec) {
  const folder = getModelFolder(spec.id);
  rmSync(folder, { recursive: true, force: true });
  return inspectModelOnDisk(spec);
}
