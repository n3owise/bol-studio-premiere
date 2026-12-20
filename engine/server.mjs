#!/usr/bin/env node
/**
 * Local Bol Studio Engine HTTP + SSE server (127.0.0.1 only).
 * Shared by the CEP panel today and any future UXP (.ccx) panel unchanged.
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  PLUGIN_ROOT,
  getModelsDir,
  getModelSpec,
  getTempDir,
  getUserThumbsDir,
  loadModelsConfig,
  loadMogrtManifest,
} from './config.mjs';
import { checkForUpdate, syncRemoteStyles } from './updater.mjs';
import { deleteModel, downloadModel, inspectModelOnDisk } from './downloader.mjs';
import { extractAudioSlice, findFfmpeg, readWavMono } from './audio.mjs';
import { clearRecognizerCache, transcribeSamples } from './transcriber.mjs';
import { groupCaptionPages, toSrt } from './postprocess.mjs';
import {
  BUILTIN_OVERLAY_TEMPLATES,
  ensureWhitePillThumbnail,
  renderWhitePillClip,
} from './overlay-renderer.mjs';

const jobs = new Map();
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = Number(process.env.BOL_IDLE_TIMEOUT_MS || 10 * 60 * 1000);
const DEFAULT_HEARTBEAT_TTL_MS = Number(process.env.BOL_HEARTBEAT_TTL_MS || 35 * 1000);
const DEFAULT_DISCONNECT_GRACE_MS = Number(process.env.BOL_DISCONNECT_GRACE_MS || 5 * 1000);

function isAllowedOrigin(origin) {
  if (!origin || origin === 'null' || origin.startsWith('file://')) return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

function setCors(req, res) {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        rejectBody(new Error('Request body too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', rejectBody);
    req.on('end', () => {
      if (!chunks.length) return resolveBody({});
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        rejectBody(new Error('Invalid JSON payload.'));
      }
    });
  });
}

function createJob(type, meta = {}) {
  const id = randomUUID();
  const abortController = new AbortController();
  const listeners = new Set();
  const job = {
    id,
    type,
    meta,
    status: 'queued',
    percent: 0,
    stage: 'Queued…',
    result: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    abortController,
    listeners,
  };
  jobs.set(id, job);
  // Keep job table bounded in long editing sessions.
  if (jobs.size > 40) {
    const oldest = [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    if (oldest && oldest.status !== 'running') jobs.delete(oldest.id);
  }
  return job;
}

function emitJob(job, patch) {
  Object.assign(job, patch, { updatedAt: Date.now() });
  const payload = serializeJob(job);
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of job.listeners) {
    try { res.write(frame); } catch { job.listeners.delete(res); }
  }
}

function serializeJob(job) {
  return {
    id: job.id,
    type: job.type,
    meta: job.meta,
    status: job.status,
    percent: job.percent,
    stage: job.stage,
    result: job.result,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

export function createEngineServer(options = {}) {
  const idleTimeoutMs = Number(options.idleTimeoutMs) > 0 ? Number(options.idleTimeoutMs) : DEFAULT_IDLE_TIMEOUT_MS;
  const heartbeatTtlMs = Number(options.heartbeatTtlMs) > 0 ? Number(options.heartbeatTtlMs) : DEFAULT_HEARTBEAT_TTL_MS;
  const disconnectGraceMs = Number(options.disconnectGraceMs) >= 0 ? Number(options.disconnectGraceMs) : DEFAULT_DISCONNECT_GRACE_MS;
  const exitOnAutoShutdown = options.exitOnAutoShutdown !== false;
  const onAutoShutdown = typeof options.onAutoShutdown === 'function' ? options.onAutoShutdown : null;

  const clients = new Map(); // clientId -> lastSeenMs
  let everHadClient = false;
  let lastActivityAt = Date.now();
  let disconnectTimer = null;
  let shuttingDown = false;

  const hasActiveJobs = () => {
    for (const j of jobs.values()) {
      if (j.status === 'running' || j.status === 'queued') return true;
    }
    return false;
  };

  const touchActivity = () => {
    lastActivityAt = Date.now();
  };

  const triggerShutdown = reason => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
    clearInterval(watchdog);
    clearRecognizerCache();
    console.log(JSON.stringify({ ok: true, event: 'auto_shutdown', reason }));
    if (onAutoShutdown) onAutoShutdown(reason);
    server.close(() => {
      if (exitOnAutoShutdown) process.exit(0);
    });
    // Force exit if a keep-alive HTTP socket lingers.
    if (exitOnAutoShutdown) {
      setTimeout(() => process.exit(0), 500).unref();
    }
  };

  const scheduleDisconnectCheck = () => {
    if (shuttingDown || !everHadClient) return;
    if (clients.size > 0) {
      if (disconnectTimer) {
        clearTimeout(disconnectTimer);
        disconnectTimer = null;
      }
      return;
    }
    if (disconnectTimer) return;
    disconnectTimer = setTimeout(() => {
      disconnectTimer = null;
      if (clients.size === 0 && !hasActiveJobs()) {
        triggerShutdown('panel_closed');
      }
    }, disconnectGraceMs);
    disconnectTimer.unref?.();
  };

  const watchdog = setInterval(() => {
    if (shuttingDown) return;
    const now = Date.now();
    // Prune panels that vanished without sending /leave (e.g. Premiere force-quit/crash).
    for (const [cid, lastSeen] of clients.entries()) {
      if (now - lastSeen > heartbeatTtlMs) {
        clients.delete(cid);
      }
    }
    if (everHadClient && clients.size === 0 && !hasActiveJobs()) {
      scheduleDisconnectCheck();
      return;
    }
    if (!hasActiveJobs() && now - lastActivityAt >= idleTimeoutMs) {
      triggerShutdown('idle_timeout');
    }
  }, Math.min(5000, Math.max(50, Math.floor(Math.min(idleTimeoutMs, heartbeatTtlMs) / 3))));
  watchdog.unref?.();

  const server = createServer(async (req, res) => {
    setCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${DEFAULT_HOST}`);
    const pathname = url.pathname;

    try {
      // Panel lifecycle endpoints (do NOT reset idle inactivity timer).
      if (req.method === 'POST' && pathname === '/api/client/heartbeat') {
        const body = await readJsonBody(req);
        const clientId = String(body.clientId || '').trim();
        if (!clientId) return sendJson(res, 400, { error: 'clientId required.' });
        everHadClient = true;
        clients.set(clientId, Date.now());
        if (disconnectTimer) {
          clearTimeout(disconnectTimer);
          disconnectTimer = null;
        }
        sendJson(res, 200, {
          ok: true,
          activeClients: clients.size,
          idleRemainingMs: Math.max(0, idleTimeoutMs - (Date.now() - lastActivityAt)),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/client/leave') {
        const body = await readJsonBody(req);
        const clientId = String(body.clientId || '').trim();
        if (clientId) clients.delete(clientId);
        scheduleDisconnectCheck();
        sendJson(res, 200, { ok: true, activeClients: clients.size });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        const ffmpegPath = findFfmpeg();
        const cfg = loadModelsConfig();
        const models = cfg.models.map(inspectModelOnDisk);
        sendJson(res, 200, {
          ok: true,
          service: 'bol-engine',
          version: '0.1.0',
          platform: platform(),
          arch: arch(),
          nodeVersion: process.version,
          modelsDir: getModelsDir(),
          ffmpegAvailable: Boolean(ffmpegPath),
          ffmpegPath: ffmpegPath || null,
          readyModels: models.filter(m => m.ready).map(m => m.id),
          idleTimeoutMs,
          idleRemainingMs: Math.max(0, idleTimeoutMs - (Date.now() - lastActivityAt)),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/models') {
        const cfg = loadModelsConfig();
        sendJson(res, 200, {
          modelsDir: getModelsDir(),
          models: cfg.models.map(inspectModelOnDisk),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/templates') {
        try { ensureWhitePillThumbnail(); } catch { /* non-fatal */ }
        const manifest = loadMogrtManifest();
        const combined = [...BUILTIN_OVERLAY_TEMPLATES.map(t => ({ ...t })), ...(manifest.templates || [])];
        sendJson(res, 200, { ...manifest, count: combined.length, templates: combined });
        return;
      }

      const thumbMatch = pathname.match(/^\/api\/thumbs\/([a-z0-9._-]+\.png)$/i);
      if (req.method === 'GET' && thumbMatch) {
        if (thumbMatch[1] === 'builtin-white-pill.png') {
          try { ensureWhitePillThumbnail(); } catch { /* fall through */ }
        }
        const bundledRoot = resolve(PLUGIN_ROOT, 'mogrts', 'thumbs');
        const userRoot = resolve(getUserThumbsDir());
        const bundledPath = resolve(bundledRoot, thumbMatch[1]);
        const userPath = resolve(userRoot, thumbMatch[1]);
        const thumbPath = bundledPath.startsWith(bundledRoot) && existsSync(bundledPath)
          ? bundledPath
          : userPath.startsWith(userRoot) && existsSync(userPath)
            ? userPath
            : null;
        if (!thumbPath) {
          sendJson(res, 404, { error: 'Thumbnail not found.' });
          return;
        }
        const buf = readFileSync(thumbPath);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=3600' });
        res.end(buf);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/update/check') {
        try {
          sendJson(res, 200, await checkForUpdate());
        } catch (err) {
          sendJson(res, 200, { configured: true, updateAvailable: false, error: err.message || String(err) });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/styles/sync') {
        touchActivity();
        const result = await syncRemoteStyles();
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/render/overlay') {
        touchActivity();
        const body = await readJsonBody(req);
        const templateId = String(body.templateId || 'bol-white-pill').trim();
        if (templateId !== 'bol-white-pill') {
          return sendJson(res, 400, { error: `Unknown overlay template: ${templateId}` });
        }
        const pages = Array.isArray(body.pages) ? body.pages : [];
        if (!pages.length) return sendJson(res, 400, { error: 'Select at least 1 caption to render.' });

        const width = Number(body.width) || 1080;
        const height = Number(body.height) || 1920;
        const fps = Number(body.fps) || 30;
        const fontPostScriptName = String(body.fontPostScriptName || '').trim();
        const timelineStart = Number(body.timelineStart) || 0;

        const job = createJob('render-overlay', { templateId, count: pages.length });
        sendJson(res, 202, { jobId: job.id });

        (async () => {
          const clips = [];
          for (let i = 0; i < pages.length; i++) {
            if (job.abortController.signal.aborted) throw new Error('Overlay render cancelled.');
            emitJob(job, {
              status: 'running',
              percent: Math.round((i / pages.length) * 95),
              stage: `Rendering White Pill ${i + 1}/${pages.length}…`,
            });
            const rendered = await renderWhitePillClip({
              page: pages[i],
              width,
              height,
              fps,
              fontPostScriptName,
              signal: job.abortController.signal,
            });
            clips.push({
              ...rendered,
              text: String(pages[i].text || ''),
              pageId: pages[i].id || null,
            });
          }
          emitJob(job, {
            status: 'done',
            percent: 100,
            stage: `Rendered ${clips.length} transparent overlay clip${clips.length === 1 ? '' : 's'}.`,
            result: { templateId, timelineStart, clips },
          });
        })().catch(err => {
          emitJob(job, {
            status: job.abortController.signal.aborted ? 'cancelled' : 'error',
            error: err.message || String(err),
            stage: job.abortController.signal.aborted ? 'Render cancelled.' : 'Overlay render failed.',
          });
        });
        return;
      }

      const modelDownloadMatch = pathname.match(/^\/api\/models\/([a-z0-9._-]+)\/download$/i);
      if (req.method === 'POST' && modelDownloadMatch) {
        touchActivity();
        const spec = getModelSpec(modelDownloadMatch[1]);
        if (!spec) return sendJson(res, 404, { error: `Unknown model: ${modelDownloadMatch[1]}` });

        const existing = [...jobs.values()].find(
          j => j.type === 'download' && j.meta.modelId === spec.id && j.status === 'running',
        );
        if (existing) return sendJson(res, 202, { jobId: existing.id, alreadyRunning: true });

        const job = createJob('download', { modelId: spec.id });
        sendJson(res, 202, { jobId: job.id });

        emitJob(job, { status: 'running', percent: 1, stage: `Preparing ${spec.name}…` });
        downloadModel(spec, {
          signal: job.abortController.signal,
          onProgress: info => emitJob(job, {
            status: 'running',
            percent: info.percent,
            stage: info.stage,
            meta: { ...job.meta, downloadedBytes: info.downloadedBytes, totalBytes: info.totalBytes },
          }),
        })
          .then(result => emitJob(job, { status: 'done', percent: 100, stage: `${spec.name} ready.`, result }))
          .catch(err => emitJob(job, {
            status: job.abortController.signal.aborted ? 'cancelled' : 'error',
            error: err.message || String(err),
            stage: job.abortController.signal.aborted ? 'Download cancelled.' : 'Download failed.',
          }));
        return;
      }

      const modelDeleteMatch = pathname.match(/^\/api\/models\/([a-z0-9._-]+)$/i);
      if (req.method === 'DELETE' && modelDeleteMatch) {
        const spec = getModelSpec(modelDeleteMatch[1]);
        if (!spec) return sendJson(res, 404, { error: `Unknown model: ${modelDeleteMatch[1]}` });
        clearRecognizerCache();
        sendJson(res, 200, deleteModel(spec));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/transcribe') {
        touchActivity();
        const body = await readJsonBody(req);
        const mediaPath = String(body.mediaPath || '').trim();
        const modelId = String(body.modelId || 'hi-hinglish-swift').trim();
        const spec = getModelSpec(modelId);
        if (!spec) return sendJson(res, 400, { error: `Unknown model: ${modelId}` });
        if (!mediaPath || !existsSync(mediaPath)) {
          return sendJson(res, 400, { error: `Source media file not found: ${mediaPath || '(empty)'}` });
        }
        const status = inspectModelOnDisk(spec);
        if (!status.ready) {
          return sendJson(res, 409, { error: `Model "${spec.name}" is not downloaded yet.` });
        }

        const inPoint = Number(body.inPoint) || 0;
        const outPoint = body.outPoint !== undefined && body.outPoint !== null ? Number(body.outPoint) : null;
        const timelineStart = Number(body.timelineStart) || 0;
        const wordsPerPage = Number(body.wordsPerPage) || 3;
        const glossary = Array.isArray(body.glossary) ? body.glossary : [];

        const job = createJob('transcribe', { modelId, mediaPath, timelineStart });
        sendJson(res, 202, { jobId: job.id });

        let wavPath = null;
        (async () => {
          emitJob(job, { status: 'running', percent: 5, stage: 'Extracting audio slice with FFmpeg…' });
          wavPath = await extractAudioSlice({ mediaPath, inPoint, outPoint, signal: job.abortController.signal });
          emitJob(job, { status: 'running', percent: 14, stage: 'Reading waveform…' });
          const { samples, sampleRate, duration } = readWavMono(wavPath);
          const result = await transcribeSamples({
            samples,
            sampleRate,
            duration,
            modelId,
            glossary,
            wordsPerPage,
            signal: job.abortController.signal,
            onProgress: info => emitJob(job, { status: 'running', percent: info.percent, stage: info.stage }),
          });
          emitJob(job, {
            status: 'done',
            percent: 100,
            stage: `Done — ${result.words.length} words in ${result.pages.length} captions.`,
            result: { ...result, timelineStart },
          });
        })()
          .catch(err => {
            emitJob(job, {
              status: job.abortController.signal.aborted ? 'cancelled' : 'error',
              error: err.message || String(err),
              stage: job.abortController.signal.aborted ? 'Transcription cancelled.' : 'Transcription failed.',
            });
          })
          .finally(() => {
            if (wavPath) rmSync(wavPath, { force: true });
          });
        return;
      }

      const jobEventsMatch = pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/events$/i);
      if (req.method === 'GET' && jobEventsMatch) {
        const job = jobs.get(jobEventsMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'Job not found.' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify(serializeJob(job))}\n\n`);
        if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
          res.end();
          return;
        }
        job.listeners.add(res);
        req.on('close', () => job.listeners.delete(res));
        return;
      }

      const jobCancelMatch = pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/cancel$/i);
      if (req.method === 'POST' && jobCancelMatch) {
        const job = jobs.get(jobCancelMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'Job not found.' });
        job.abortController.abort();
        emitJob(job, { status: 'cancelled', stage: 'Cancelling…' });
        sendJson(res, 200, serializeJob(job));
        return;
      }

      const jobGetMatch = pathname.match(/^\/api\/jobs\/([0-9a-f-]+)$/i);
      if (req.method === 'GET' && jobGetMatch) {
        const job = jobs.get(jobGetMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'Job not found.' });
        sendJson(res, 200, serializeJob(job));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/regroup') {
        touchActivity();
        const body = await readJsonBody(req);
        const words = Array.isArray(body.words) ? body.words : [];
        const pages = groupCaptionPages(words, Number(body.wordsPerPage) || 3);
        sendJson(res, 200, { pages });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/export/srt') {
        touchActivity();
        const body = await readJsonBody(req);
        const pages = Array.isArray(body.pages) ? body.pages : [];
        const timelineStart = Number(body.timelineStart) || 0;
        const srtContent = toSrt(pages, timelineStart);
        const outPath = body.outputPath
          ? resolve(String(body.outputPath))
          : join(getTempDir(), `bol-captions-${Date.now()}.srt`);
        writeFileSync(outPath, srtContent, 'utf8');
        sendJson(res, 200, { path: outPath, content: srtContent, count: pages.length });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/shutdown') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => triggerShutdown('manual'), 80);
        return;
      }

      sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err.message || String(err) });
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = DEFAULT_PORT;
  const server = createEngineServer();
  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.log(JSON.stringify({ ok: true, alreadyRunning: true, host: DEFAULT_HOST, port }));
      process.exit(0);
    }
    console.error(err);
    process.exit(1);
  });
  server.listen(port, DEFAULT_HOST, () => {
    console.log(JSON.stringify({ ok: true, service: 'bol-engine', host: DEFAULT_HOST, port, modelsDir: getModelsDir() }));
  });
}
