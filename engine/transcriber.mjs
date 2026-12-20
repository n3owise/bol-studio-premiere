import { existsSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import sherpa from 'sherpa-onnx-node';
import { getModelFolder } from './config.mjs';
import {
  applyGlossary,
  groupCaptionPages,
  mergeWindowWords,
  normalizeWords,
  refineWordBoundariesWithVad,
  suggestEmphasis,
  tokensToWords,
} from './postprocess.mjs';
import { rmsOf } from './audio.mjs';

const WINDOW_SECONDS = 24.0;
const OVERLAP_SECONDS = 2.5;

const recognizerCache = new Map();

function modelPaths(modelId) {
  const folder = getModelFolder(modelId);
  const encoder = join(folder, 'encoder.int8.onnx');
  const decoder = join(folder, 'decoder.int8.onnx');
  const tokens = join(folder, 'tokens.txt');
  if (!existsSync(encoder) || !existsSync(decoder) || !existsSync(tokens)) {
    throw new Error(`Model "${modelId}" is not downloaded yet. Download it first in the Models tab.`);
  }
  return { encoder, decoder, tokens };
}

function getRecognizer(modelId) {
  if (recognizerCache.has(modelId)) {
    return recognizerCache.get(modelId);
  }
  const { encoder, decoder, tokens } = modelPaths(modelId);
  const numThreads = Math.max(1, Math.min(8, Number(process.env.BOL_THREADS) || Math.floor(cpus().length / 2) || 2));
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      whisper: {
        encoder,
        decoder,
        language: 'hi',
        task: 'transcribe',
        // sherpa-onnx-node v2.0.4 binds this field as an int (1/0); boolean `true` silently maps to false.
        enableTokenTimestamps: 1,
        tailPaddings: -1,
      },
      tokens,
      numThreads,
      provider: process.env.BOL_ONNX_PROVIDER || 'cpu',
      debug: 0,
    },
    decodingMethod: 'greedy_search',
  });
  recognizerCache.set(modelId, recognizer);
  return recognizer;
}

export function clearRecognizerCache() {
  recognizerCache.clear();
}

/**
 * Transcribes mono 16 kHz Float32 samples locally via sherpa-onnx-node using
 * Bol Studio's 24s / 2.5s overlapping window strategy + full post-processing.
 */
export async function transcribeSamples({
  samples,
  sampleRate,
  duration,
  modelId,
  glossary = [],
  wordsPerPage = 3,
  onProgress,
  signal,
}) {
  if (!samples?.length || rmsOf(samples) < 0.0003) {
    return { modelId, duration, words: [], pages: [], detectedLanguage: null };
  }
  if (signal?.aborted) throw new Error('Transcription cancelled.');

  onProgress?.({ percent: 18, stage: `Loading local model (${modelId})…` });
  const recognizer = getRecognizer(modelId);

  const step = WINDOW_SECONDS - OVERLAP_SECONDS;
  const totalChunks = Math.max(1, Math.ceil(Math.max(duration, 0.001) / step));
  let allWords = [];
  let detectedLanguage = 'hi';

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    if (signal?.aborted) throw new Error('Transcription cancelled.');
    const chunkStart = chunkIndex * step;
    if (chunkStart >= duration - 0.001) break;
    const chunkEnd = Math.min(duration, chunkStart + WINDOW_SECONDS);
    const startIdx = Math.floor(chunkStart * sampleRate);
    const endIdx = Math.min(samples.length, Math.floor(chunkEnd * sampleRate));
    const slice = samples.subarray(startIdx, endIdx);

    if (slice.length > 0) {
      const stream = recognizer.createStream();
      // Copy slice into a standalone Float32Array so the native addon receives a clean zero-offset buffer.
      stream.acceptWaveform({ sampleRate, samples: new Float32Array(slice) });
      const result = await recognizer.decodeAsync(stream);
      if (result?.lang) detectedLanguage = result.lang;
      const chunkWords = tokensToWords(result, chunkEnd - chunkStart);
      allWords = mergeWindowWords(allWords, chunkWords, chunkStart);
    }

    const pct = 24 + Math.round(((chunkIndex + 1) / totalChunks) * 56);
    onProgress?.({
      percent: pct,
      stage: `Transcribing locally (chunk ${chunkIndex + 1}/${totalChunks})…`,
    });
    if (chunkEnd >= duration) break;
  }

  allWords.sort((a, b) => (a.start - b.start) || (a.end - b.end));
  if (signal?.aborted) throw new Error('Transcription cancelled.');

  onProgress?.({ percent: 84, stage: 'Normalizing timings and applying glossary…' });
  let words = normalizeWords(allWords, duration);
  if (glossary?.length) {
    words = applyGlossary(words, glossary);
  }

  onProgress?.({ percent: 90, stage: 'Refining word pauses with audio energy…' });
  words = refineWordBoundariesWithVad(words, samples, sampleRate, duration);

  onProgress?.({ percent: 95, stage: 'Scoring emphasis words…' });
  words = suggestEmphasis(words, samples, sampleRate);

  const pages = groupCaptionPages(words, wordsPerPage);
  onProgress?.({ percent: 100, stage: `Done — ${words.length} words in ${pages.length} captions.` });
  return {
    modelId,
    duration,
    detectedLanguage,
    words,
    pages,
  };
}
