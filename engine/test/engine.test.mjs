import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readWavMono, findFfmpeg } from '../audio.mjs';
import { loadModelsConfig, loadMogrtManifest } from '../config.mjs';
import { downloadModel, inspectModelOnDisk } from '../downloader.mjs';
import {
  applyGlossary,
  groupCaptionPages,
  mergeWindowWords,
  normalizeWords,
  refineWordBoundariesWithVad,
  splitIntoTwoLines,
  suggestEmphasis,
  tokensToWords,
  toSrt,
} from '../postprocess.mjs';
import { createEngineServer } from '../server.mjs';

test('models.config.json has pinned SHA-256 and supports R2 baseUrl override', () => {
  const cfg = loadModelsConfig();
  assert.equal(cfg.models.length, 2);
  for (const m of cfg.models) {
    assert.ok(m.files.length === 3);
    for (const f of m.files) {
      assert.match(f.sha256, /^[0-9a-f]{64}$/);
      assert.ok(f.size > 0);
    }
  }
  const prev = process.env.BOL_MODEL_BASE_URL;
  process.env.BOL_MODEL_BASE_URL = 'https://cdn.example.com/bol/';
  try {
    const overridden = loadModelsConfig();
    assert.equal(overridden.models[0].baseUrl, 'https://cdn.example.com/bol/hi-hinglish-swift');
  } finally {
    if (prev === undefined) delete process.env.BOL_MODEL_BASE_URL;
    else process.env.BOL_MODEL_BASE_URL = prev;
  }
});

test('MOGRT manifest contains all 9 verified AE MOGRTs including White Pill', () => {
  const manifest = loadMogrtManifest();
  assert.equal(manifest.count, 9);
  assert.equal(manifest.templates.length, 9);
  for (const t of manifest.templates) {
    assert.equal(t.engine, 'ae', `${t.name} must be AE`);
    assert.ok(existsSync(t.absolutePath), `Missing MOGRT file: ${t.absolutePath}`);
    assert.ok(t.thumbAbsolutePath && existsSync(t.thumbAbsolutePath), `Missing thumb for ${t.name}`);
    assert.ok(t.textFields.length >= 1 && t.textFields.length <= 2);
    for (const f of t.textFields) {
      assert.equal(f.fontEdit, true, `${t.name}:${f.uiName} must allow font editing`);
    }
  }
  const rock = manifest.templates.find(t => t.id === 'premium-text-rock-solidance');
  assert.equal(rock.splitMode, 'contrast');
  assert.equal(rock.textFieldCount, 2);
  const wp = manifest.templates.find(t => t.id === 'premium-text-white-pill');
  assert.ok(wp, 'White Pill MOGRT must be present');
  assert.equal(wp.engine, 'ae');
  assert.equal(wp.textFields[0].uiName, 'Caption Text');
});

test('tokensToWords groups Whisper subwords and preserves punctuation', () => {
  const words = tokensToWords({
    tokens: [' Hello', ',', ' Bol', ' Stu', 'dio', '!'],
    timestamps: [0.1, 0.35, 0.5, 0.8, 0.95, 1.15],
    durations: [0.25, 0.05, 0.25, 0.15, 0.2, 0.05],
  }, 2.0);
  assert.equal(words.length, 3);
  assert.equal(words[0].word, 'Hello,');
  assert.equal(words[1].word, 'Bol');
  assert.equal(words[2].word, 'Studio!');
  assert.ok(words[2].end > words[2].start);
});

test('mergeWindowWords deduplicates identical words across 24s/2.5s overlap seam', () => {
  const first = [
    { word: 'aaj', start: 22.0, end: 22.4 },
    { word: 'hum', start: 22.5, end: 22.9 },
  ];
  const merged = mergeWindowWords(first, [
    { word: 'hum', start: 1.02, end: 1.45 },
    { word: 'seekhenge', start: 1.5, end: 2.1 },
  ], 21.5);
  assert.equal(merged.length, 3);
  assert.equal(merged[1].word, 'hum');
  assert.ok(Math.abs(merged[1].end - 22.95) < 0.001);
  assert.equal(merged[2].word, 'seekhenge');
});

test('normalizeWords and applyGlossary handle brand spellings', () => {
  let words = normalizeWords([
    { word: 'hello', start: 0.0, end: 0.4 },
    { word: 'ball', start: 0.45, end: 0.7 },
    { word: 'studio,', start: 0.72, end: 1.2 },
    { word: 'doston', start: 1.3, end: 1.7 },
  ], 3.0);
  words = applyGlossary(words, ['Bol Studio']);
  assert.equal(words.length, 3);
  assert.equal(words[1].text, 'Bol Studio,');
  assert.equal(words[1].start, 0.45);
  assert.equal(words[1].end, 1.2);
});

test('refineWordBoundariesWithVad trims leading and trailing silence', () => {
  const sr = 16000;
  const dur = 2.0;
  const samples = new Float32Array(sr * dur);
  // Speech burst only between 0.50s and 0.90s.
  for (let i = Math.floor(0.5 * sr); i < Math.floor(0.9 * sr); i++) {
    samples[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / sr);
  }
  const refined = refineWordBoundariesWithVad(
    [{ id: 'w1', text: 'hello', start: 0.0, end: 1.6 }],
    samples,
    sr,
    dur,
  );
  assert.ok(refined[0].start > 0.35 && refined[0].start <= 0.52, `unexpected start ${refined[0].start}`);
  assert.ok(refined[0].end >= 0.88 && refined[0].end < 1.1, `unexpected end ${refined[0].end}`);
});

test('suggestEmphasis caps to at most one emphasis word per breath group', () => {
  const sr = 16000;
  const samples = new Float32Array(sr * 2);
  for (let i = 0; i < samples.length; i++) samples[i] = 0.1 * Math.sin((2 * Math.PI * 180 * i) / sr);
  // Boost two hook words inside the same breath group.
  for (let i = Math.floor(0.4 * sr); i < Math.floor(0.8 * sr); i++) samples[i] *= 4;
  for (let i = Math.floor(0.85 * sr); i < Math.floor(1.2 * sr); i++) samples[i] *= 3;

  const words = [
    { id: 'w1', text: 'ye', start: 0.1, end: 0.35 },
    { id: 'w2', text: 'viral', start: 0.4, end: 0.8 },
    { id: 'w3', text: 'secret', start: 0.85, end: 1.2 },
    { id: 'w4', text: 'hai', start: 1.22, end: 1.5 },
  ];
  suggestEmphasis(words, samples, sr);
  const count = words.filter(w => w.emphasis).length;
  assert.ok(count <= 1, `expected <= 1 emphasized word in single breath group, got ${count}`);
});

test('splitIntoTwoLines, groupCaptionPages, and toSrt produce valid outputs', () => {
  const words = [
    { id: 'w1', text: 'aaj', start: 0.1, end: 0.4, emphasis: false },
    { id: 'w2', text: 'kamaal', start: 0.45, end: 0.9, emphasis: true },
    { id: 'w3', text: 'trick', start: 0.95, end: 1.3, emphasis: false },
    { id: 'w4', text: 'dekho', start: 2.2, end: 2.6, emphasis: false },
  ];
  const lines = splitIntoTwoLines(words.slice(0, 3));
  assert.deepEqual(lines, ['aaj', 'kamaal trick']);

  const pages = groupCaptionPages(words, 3);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].text, 'aaj kamaal trick');
  assert.equal(pages[1].text, 'dekho');

  const srt = toSrt(pages, 10);
  assert.match(srt, /1\n00:00:10,100 --> 00:00:11,300\naaj kamaal trick/);
  assert.match(srt, /2\n00:00:12,200 --> 00:00:12,600\ndekho/);
});

test('readWavMono decodes a 16-bit PCM WAV accurately', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bol-wav-'));
  try {
    const sr = 16000;
    const count = 160;
    const dataBytes = count * 2;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sr, 24);
    buf.writeUInt32LE(sr * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataBytes, 40);
    buf.writeInt16LE(16384, 44);
    const wavPath = join(tmp, 'test.wav');
    writeFileSync(wavPath, buf);
    const decoded = readWavMono(wavPath);
    assert.equal(decoded.sampleRate, sr);
    assert.equal(decoded.samples.length, count);
    assert.ok(Math.abs(decoded.samples[0] - 0.5) < 0.001);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('downloadModel supports HTTP Range resume and SHA-256 verification', async () => {
  const payload = Buffer.from('bol-studio-test-model-weights-payload-0123456789');
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  const tmpData = mkdtempSync(join(tmpdir(), 'bol-dl-'));
  const prevData = process.env.BOL_DATA_DIR;
  process.env.BOL_DATA_DIR = tmpData;

  const fileServer = createServer((req, res) => {
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d+)-/);
      const start = Number(m[1]);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        'Content-Length': payload.length - start,
      });
      res.end(payload.subarray(start));
      return;
    }
    res.writeHead(200, { 'Content-Length': payload.length });
    res.end(payload);
  });

  await new Promise(r => fileServer.listen(0, '127.0.0.1', r));
  const { port } = fileServer.address();
  try {
    const spec = {
      id: 'test-model',
      name: 'Test Model',
      description: 'Test',
      engine: 'sherpa-whisper',
      script: 'roman',
      language: 'hi',
      repo: 'local/test',
      revision: 'rev1',
      baseUrl: `http://127.0.0.1:${port}`,
      totalBytes: payload.length,
      files: [{ name: 'encoder.int8.onnx', size: payload.length, sha256: expectedSha }],
    };

    // Pre-seed a partial file to prove resume works.
    const statusBefore = inspectModelOnDisk(spec);
    assert.equal(statusBefore.ready, false);
    const { mkdirSync } = await import('node:fs');
    mkdirSync(statusBefore.folder, { recursive: true });
    writeFileSync(join(statusBefore.folder, 'encoder.int8.onnx.part'), payload.subarray(0, 12));

    const done = await downloadModel(spec);
    assert.equal(done.ready, true);
    assert.equal(done.verified, true);
    assert.deepEqual(readFileSync(join(done.folder, 'encoder.int8.onnx')), payload);

    // Confirm corrupted checksum rejects cleanly.
    const badSpec = {
      ...spec,
      id: 'bad-model',
      files: [{ name: 'encoder.int8.onnx', size: payload.length, sha256: '0'.repeat(64) }],
    };
    await assert.rejects(() => downloadModel(badSpec), /Checksum mismatch/);
  } finally {
    fileServer.close();
    if (prevData === undefined) delete process.env.BOL_DATA_DIR;
    else process.env.BOL_DATA_DIR = prevData;
    rmSync(tmpData, { recursive: true, force: true });
  }
});

test('local engine HTTP API serves health, templates, thumbs, regroup, srt and blocks traversal', async () => {
  const server = createEngineServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'bol-engine');

    const tpl = await (await fetch(`${base}/api/templates`)).json();
    assert.equal(tpl.count, 9);
    const wp = tpl.templates.find(t => t.id === 'premium-text-white-pill');
    assert.ok(wp, 'White Pill MOGRT should be returned by /api/templates');
    assert.equal(wp.engine, 'ae');
    const pillThumb = await fetch(`${base}/api/thumbs/premium-text-white-pill.png`);
    assert.equal(pillThumb.status, 200);
    assert.equal(pillThumb.headers.get('content-type'), 'image/png');

    const thumbRes = await fetch(`${base}/api/thumbs/premium-text-ocean-waves.png`);
    assert.equal(thumbRes.status, 200);
    assert.equal(thumbRes.headers.get('content-type'), 'image/png');

    const travRes = await fetch(`${base}/api/thumbs/..%2Fmanifest.json`);
    assert.equal(travRes.status, 404);

    const regroup = await (await fetch(`${base}/api/regroup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        wordsPerPage: 2,
        words: [
          { id: 'w1', text: 'ek', start: 0, end: 0.2 },
          { id: 'w2', text: 'do', start: 0.25, end: 0.5 },
          { id: 'w3', text: 'teen', start: 0.55, end: 0.8 },
        ],
      }),
    })).json();
    assert.equal(regroup.pages.length, 2);

    const tmpSrt = mkdtempSync(join(tmpdir(), 'bol-srt-'));
    try {
      const srtPath = join(tmpSrt, 'out.srt');
      const srtRes = await (await fetch(`${base}/api/export/srt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pages: regroup.pages, timelineStart: 2, outputPath: srtPath }),
      })).json();
      assert.equal(srtRes.count, 2);
      assert.match(readFileSync(srtPath, 'utf8'), /00:00:02,000 --> 00:00:02,500/);
    } finally {
      rmSync(tmpSrt, { recursive: true, force: true });
    }
  } finally {
    server.close();
  }
});

test('sherpa-onnx-node native module loads cleanly and FFmpeg is detected', async () => {
  const sherpa = (await import('sherpa-onnx-node')).default;
  assert.equal(typeof sherpa.OfflineRecognizer, 'function');
  assert.ok(findFfmpeg(), 'FFmpeg should be detected on this machine');
});

test('renderWhitePillClip outputs a transparent ProRes 4444 .mov clip', async () => {
  const { execFileSync } = await import('node:child_process');
  const { ensureWhitePillThumbnail, renderWhitePillClip } = await import('../overlay-renderer.mjs');
  const thumb = ensureWhitePillThumbnail();
  assert.ok(existsSync(thumb));

  const tmp = mkdtempSync(join(tmpdir(), 'bol-pill-'));
  try {
    const outMov = join(tmp, 'pill.mov');
    const t0 = Date.now();
    const res = await renderWhitePillClip({
      page: {
        id: 'p1',
        start: 0,
        end: 1.2,
        text: 'aaj kamaal trick',
        words: [
          { text: 'aaj', start: 0.0, end: 0.3 },
          { text: 'kamaal', start: 0.38, end: 0.78 },
          { text: 'trick', start: 0.85, end: 1.2 },
        ],
      },
      width: 540,
      height: 960,
      fps: 30,
      outputPath: outMov,
    });
    const elapsed = Date.now() - t0;
    assert.ok(existsSync(res.path));
    const probe = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,pix_fmt,width,height',
      '-of', 'json', outMov,
    ], { encoding: 'utf8' }));
    const stream = probe.streams[0];
    assert.equal(stream.codec_name, 'prores');
    assert.match(stream.pix_fmt, /^yuva444p/);
    console.log(`  rendered ${res.duration.toFixed(2)}s ProRes 4444 in ${elapsed}ms (${stream.pix_fmt})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('auto-shutdown fires on panel close, missed heartbeat, and idle timeout', async () => {
  // 1. Explicit panel leave
  let reason1 = null;
  const s1 = createEngineServer({
    idleTimeoutMs: 60000,
    heartbeatTtlMs: 5000,
    disconnectGraceMs: 60,
    exitOnAutoShutdown: false,
    onAutoShutdown: r => { reason1 = r; },
  });
  await new Promise(r => s1.listen(0, '127.0.0.1', r));
  const b1 = `http://127.0.0.1:${s1.address().port}`;
  await fetch(`${b1}/api/client/heartbeat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: 'c1' }),
  });
  await fetch(`${b1}/api/client/leave`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: 'c1' }),
  });
  await new Promise(r => setTimeout(r, 180));
  assert.equal(reason1, 'panel_closed');

  // 2. Heartbeat timeout (e.g. Premiere force-quit)
  let reason2 = null;
  const s2 = createEngineServer({
    idleTimeoutMs: 60000,
    heartbeatTtlMs: 120,
    disconnectGraceMs: 40,
    exitOnAutoShutdown: false,
    onAutoShutdown: r => { reason2 = r; },
  });
  await new Promise(r => s2.listen(0, '127.0.0.1', r));
  const b2 = `http://127.0.0.1:${s2.address().port}`;
  await fetch(`${b2}/api/client/heartbeat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: 'c2' }),
  });
  await new Promise(r => setTimeout(r, 340));
  assert.equal(reason2, 'panel_closed');

  // 3. Idle timeout even while panel keeps sending heartbeats
  let reason3 = null;
  const s3 = createEngineServer({
    idleTimeoutMs: 180,
    heartbeatTtlMs: 5000,
    disconnectGraceMs: 500,
    exitOnAutoShutdown: false,
    onAutoShutdown: r => { reason3 = r; },
  });
  await new Promise(r => s3.listen(0, '127.0.0.1', r));
  const b3 = `http://127.0.0.1:${s3.address().port}`;
  const hb = setInterval(() => {
    fetch(`${b3}/api/client/heartbeat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: 'c3' }),
    }).catch(() => {});
  }, 70);
  try {
    await new Promise(r => setTimeout(r, 380));
  } finally {
    clearInterval(hb);
  }
  assert.equal(reason3, 'idle_timeout');
});

test('updater compares semver, detects available release, and syncs remote styles', async () => {
  const { compareSemver, checkForUpdate, syncRemoteStyles } = await import('../updater.mjs');
  assert.equal(compareSemver('0.2.0', '0.1.0'), 1);
  assert.equal(compareSemver('0.1.0', '0.1.0'), 0);
  assert.equal(compareSemver('0.1.0', '0.2.0'), -1);

  const tmpData = mkdtempSync(join(tmpdir(), 'bol-upd-'));
  const prevData = process.env.BOL_DATA_DIR;
  process.env.BOL_DATA_DIR = tmpData;
  const fakeMogrt = Buffer.from('PK-fake-mogrt-content');
  const fakeSha = createHash('sha256').update(fakeMogrt).digest('hex');

  const srv = createServer((req, res) => {
    if (req.url === '/latest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: '0.2.0',
        notes: 'New styles',
        assets: { macArm64: { url: 'https://cdn.example.com/bol.dmg', sha256: 'abc' } },
      }));
      return;
    }
    if (req.url === '/styles.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        templates: [{
          id: 'remote-test-style',
          name: 'Remote Test',
          file: 'RemoteTest.mogrt',
          url: `http://127.0.0.1:${srv.address().port}/RemoteTest.mogrt`,
          sha256: fakeSha,
          engine: 'ae',
          textFieldCount: 1,
          textFields: [{ index: 0, id: 't1', uiName: 'Text', fontEdit: true }],
        }],
      }));
      return;
    }
    if (req.url === '/RemoteTest.mogrt') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(fakeMogrt);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const upd = await checkForUpdate(`${base}/latest.json`);
    assert.equal(upd.updateAvailable, true);
    assert.equal(upd.latestVersion, '0.2.0');

    const synced = await syncRemoteStyles(`${base}/styles.json`);
    assert.equal(synced.addedCount, 1);
    const merged = loadMogrtManifest();
    assert.equal(merged.count, 10);
    assert.ok(merged.templates.some(t => t.id === 'remote-test-style' && t.source === 'remote'));
  } finally {
    srv.close();
    if (prevData === undefined) delete process.env.BOL_DATA_DIR;
    else process.env.BOL_DATA_DIR = prevData;
    rmSync(tmpData, { recursive: true, force: true });
  }
});
