import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
import { ENGINE_DIR, getTempDir } from './config.mjs';

let cachedFfmpeg = null;

/**
 * Resolves FFmpeg from env, bundled engine/bin/<os>-<arch>, PATH, or Homebrew.
 */
export function findFfmpeg() {
  if (cachedFfmpeg && existsSync(cachedFfmpeg)) return cachedFfmpeg;
  const binName = platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    process.env.BOL_FFMPEG_PATH,
    join(ENGINE_DIR, 'bin', `${platform()}-${arch()}`, binName),
    join(ENGINE_DIR, 'bin', binName),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedFfmpeg = candidate;
      return candidate;
    }
  }

  try {
    const cmd = platform() === 'win32' ? 'where' : 'which';
    const found = execFileSync(cmd, ['ffmpeg'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim()
      .split(/\r?\n/)[0];
    if (found && existsSync(found)) {
      cachedFfmpeg = found;
      return found;
    }
  } catch {
    // Fall through to common macOS/Windows install locations.
  }

  const fallbacks = platform() === 'darwin'
    ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']
    : ['C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe'];
  for (const fb of fallbacks) {
    if (existsSync(fb)) {
      cachedFfmpeg = fb;
      return fb;
    }
  }
  return null;
}

/**
 * Extracts only the trimmed [inPoint, outPoint] slice of a source media file
 * into a 16 kHz mono 16-bit PCM WAV for local ASR. Never copies video frames.
 */
export function extractAudioSlice({ mediaPath, inPoint = 0, outPoint = null, signal }) {
  return new Promise((resolve, reject) => {
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) {
      return reject(new Error('FFmpeg not found. Bundle ffmpeg in engine/bin or install FFmpeg on PATH.'));
    }
    if (!mediaPath || !existsSync(mediaPath)) {
      return reject(new Error(`Source media not found on disk: ${mediaPath}`));
    }
    const outPath = join(getTempDir(), `bol-slice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
    const startSec = Number.isFinite(Number(inPoint)) ? Math.max(0, Number(inPoint)) : 0;
    if (startSec > 0.001) {
      args.push('-ss', startSec.toFixed(3));
    }
    if (outPoint !== null && outPoint !== undefined && Number.isFinite(Number(outPoint))) {
      const endSec = Number(outPoint);
      if (endSec > startSec + 0.01) {
        args.push('-t', (endSec - startSec).toFixed(3));
      }
    }
    args.push('-i', mediaPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outPath);

    const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
    const onAbort = () => proc.kill('SIGTERM');
    signal?.addEventListener('abort', onAbort, { once: true });

    proc.once('error', err => {
      signal?.removeEventListener('abort', onAbort);
      rmSync(outPath, { force: true });
      reject(err);
    });
    proc.once('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        rmSync(outPath, { force: true });
        return reject(new Error('Transcription cancelled.'));
      }
      if (code !== 0) {
        rmSync(outPath, { force: true });
        return reject(new Error(`FFmpeg failed (code ${code}): ${stderr.trim() || 'Could not decode audio track.'}`));
      }
      resolve(outPath);
    });
  });
}

/**
 * Pure-JS RIFF/WAV reader for 16-bit PCM or 32-bit float WAV files.
 * Returns normalized mono Float32Array samples, sampleRate, and duration (sec).
 */
export function readWavMono(wavPath) {
  const buf = readFileSync(wavPath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAV header.');
  }
  let offset = 12;
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataLength = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkData = offset + 8;
    if (chunkId === 'fmt ') {
      audioFormat = buf.readUInt16LE(chunkData);
      channels = buf.readUInt16LE(chunkData + 2);
      sampleRate = buf.readUInt32LE(chunkData + 4);
      bitsPerSample = buf.readUInt16LE(chunkData + 14);
    } else if (chunkId === 'data') {
      dataStart = chunkData;
      dataLength = Math.min(chunkSize, buf.length - chunkData);
      break;
    }
    offset = chunkData + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || channels <= 0 || sampleRate <= 0) {
    throw new Error('WAV file missing audio data chunk.');
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameCount = Math.floor(dataLength / (bytesPerSample * channels));
  const samples = new Float32Array(frameCount);

  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      const pos = dataStart + (i * channels + ch) * bytesPerSample;
      if (audioFormat === 3 && bitsPerSample === 32) {
        sum += buf.readFloatLE(pos);
      } else if (audioFormat === 1 && bitsPerSample === 16) {
        sum += buf.readInt16LE(pos) / 32768;
      } else {
        throw new Error(`Unsupported WAV format: format=${audioFormat}, bits=${bitsPerSample}`);
      }
    }
    samples[i] = sum / channels;
  }

  return { samples, sampleRate, duration: frameCount / sampleRate };
}

export function rmsOf(samples) {
  if (!samples || !samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}
