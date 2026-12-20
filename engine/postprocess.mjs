/**
 * JS port of Bol Studio's transcription post-processing pipeline
 * (mirrors server/transcription.py + server/glossary.py + src/lib/pages.ts).
 */

export const BREATH_GAP = 0.22;

const HOOK_KEYWORDS = new Set([
  'step', 'rule', 'secret', 'trick', 'hack', 'point', 'formula', 'part', 'tip', 'lesson', 'method',
  'best', 'worst', 'free', 'viral', 'huge', 'biggest', 'never', 'always', 'stop', 'wait',
  'easy', 'fast', 'simple', 'crazy', 'insane', 'magic', 'important', 'great', 'bold',
  'sabse', 'bada', 'badi', 'bade', 'asli', 'kamaal', 'bawal', 'sach', 'pakka', 'bilkul',
  'shandaar', 'shaandaar', 'dhyaan', 'zaruri', 'zaroori', 'sahi', 'khatarnak', 'ekdam',
]);

const STOP_PARTICLES = new Set([
  'ke', 'ki', 'ka', 'ko', 'se', 'mein', 'par', 'pe', 'ne', 'aur', 'ya', 'bhi', 'hi', 'to', 'toh',
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'is', 'are', 'was',
]);

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function cleanKey(text) {
  return String(text || '').replace(/\W/g, '').toLowerCase();
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, (p / 100) * (sorted.length - 1)));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/** Groups sherpa-onnx Whisper subword tokens back into spoken words. */
export function tokensToWords(result, chunkDuration) {
  const tokens = Array.isArray(result?.tokens) ? result.tokens : [];
  const timestamps = Array.isArray(result?.timestamps) ? result.timestamps : [];
  const durations = Array.isArray(result?.durations) ? result.durations : [];
  if (!tokens.length || !timestamps.length) return [];

  const words = [];
  let currentText = '';
  let currentStart = 0;
  let currentEnd = 0;

  const flush = () => {
    const text = currentText.trim();
    if (text) {
      words.push({
        word: text,
        start: currentStart,
        end: currentEnd,
        probability: null,
        confidenceApproximate: true,
      });
    }
    currentText = '';
    currentStart = 0;
    currentEnd = 0;
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = String(tokens[i] ?? '');
    const start = i < timestamps.length ? Number(timestamps[i]) : currentEnd;
    const dur = i < durations.length ? Math.max(0, Number(durations[i])) : 0;
    const end = start + dur;
    if (currentText && /^\s/.test(token)) {
      flush();
    }
    if (!currentText) currentStart = start;
    currentText += token;
    currentEnd = Math.max(currentEnd, end, start);
  }
  flush();

  return words
    .map(w => ({
      ...w,
      start: Math.max(0, Math.min(chunkDuration, w.start)),
      end: Math.max(0, Math.min(chunkDuration, w.end)),
    }))
    .filter(w => w.end > w.start);
}

/** Merges window-decoded word candidates while deduplicating overlapping boundaries. */
export function mergeWindowWords(existingWords, chunkWords, chunkStart) {
  const out = [...existingWords];
  for (const w of chunkWords) {
    const candidate = {
      ...w,
      start: w.start + chunkStart,
      end: w.end + chunkStart,
    };
    const key = cleanKey(candidate.word);
    let duplicate = null;
    for (let i = out.length - 1; i >= 0; i--) {
      const ex = out[i];
      if (ex.end + 0.12 < candidate.start) break;
      if (candidate.start < ex.end + 0.12 && ex.start < candidate.end + 0.12 && cleanKey(ex.word) === key) {
        duplicate = ex;
        break;
      }
    }
    if (duplicate) {
      duplicate.start = Math.min(duplicate.start, candidate.start);
      duplicate.end = Math.max(duplicate.end, candidate.end);
    } else {
      out.push(candidate);
    }
  }
  return out;
}

export function normalizeWords(rawWords, duration) {
  const words = [];
  let prevEnd = 0;
  for (const raw of rawWords) {
    const original = String(raw?.word ?? raw?.text ?? '').trim();
    if (!original) continue;
    const rawStart = Number(raw.start);
    const rawEnd = Number(raw.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd < rawStart) continue;
    const start = round3(Math.min(duration, Math.max(prevEnd, 0, rawStart)));
    const end = round3(Math.min(duration, Math.max(start, rawEnd)));
    if (start >= duration || end <= start) continue;
    const prob = typeof raw.probability === 'number' && Number.isFinite(raw.probability) ? raw.probability : 1.0;
    words.push({
      id: `w${words.length + 1}`,
      original,
      text: original,
      start,
      end,
      confidence: round3(Math.min(1, Math.max(0, prob))),
      emphasis: Boolean(raw.emphasis),
      spotlight: Boolean(raw.spotlight),
      emphasisScore: typeof raw.emphasisScore === 'number' ? raw.emphasisScore : 0.5,
      confidenceApproximate: Boolean(raw.confidenceApproximate),
      timingApproximate: Math.abs(start - rawStart) > 0.005 || Math.abs(end - rawEnd) > 0.005 || original.split(/\s+/).length > 1,
    });
    prevEnd = end;
  }
  return words;
}

function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  // Simple Levenshtein ratio for brand-name fuzzy matching.
  const m = a.length;
  const n = b.length;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return 1 - dp[n] / Math.max(m, n);
}

/** Applies creator-supplied brand/glossary spellings across 1–4 word spans. */
export function applyGlossary(words, glossary) {
  const terms = (glossary || [])
    .map(t => String(t || '').trim())
    .filter(Boolean)
    .sort((a, b) => b.split(/\s+/).length - a.split(/\s+/).length);
  if (!terms.length || !words.length) return words;

  const out = [];
  let i = 0;
  while (i < words.length) {
    let matched = null;
    for (const term of terms) {
      const tokenCount = term.split(/\s+/).length;
      if (i + tokenCount > words.length) continue;
      const span = words.slice(i, i + tokenCount);
      const spanRaw = span.map(w => w.text).join(' ');
      const trailingPunct = (span[span.length - 1].text.match(/[.,!?]+$/) || [''])[0];
      const score = similarity(cleanKey(spanRaw), cleanKey(term));
      if (score >= 0.8) {
        matched = { term: term + trailingPunct, span, count: tokenCount };
        break;
      }
    }
    if (matched) {
      const first = matched.span[0];
      const last = matched.span[matched.span.length - 1];
      out.push({
        ...first,
        text: matched.term,
        original: matched.span.map(w => w.original).join(' '),
        start: first.start,
        end: last.end,
      });
      i += matched.count;
    } else {
      out.push(words[i]);
      i += 1;
    }
  }
  return out;
}

/** Trims leading/trailing silence and splits internal pauses via RMS envelope. */
export function refineWordBoundariesWithVad(words, samples, sampleRate, duration) {
  if (!words.length || !samples?.length || sampleRate <= 0) return words;
  const hopMs = 10;
  const hop = Math.floor((sampleRate * hopMs) / 1000);
  const win = Math.floor(sampleRate * 0.025);
  if (win <= 0 || hop <= 0 || samples.length < win) return words;

  const rms = [];
  for (let i = 0; i < samples.length - win; i += hop) {
    let sum = 0;
    for (let j = i; j < i + win; j++) sum += samples[j] * samples[j];
    rms.push(Math.sqrt(sum / win));
  }
  if (!rms.length) return words;

  const p15 = percentile(rms, 15);
  const p90 = percentile(rms, 90);
  const threshold = Math.max(0.012, p15 + (p90 - p15) * 0.08);

  const refined = [];
  let prevEnd = 0;
  for (const w of words) {
    const sSec = Math.max(prevEnd, Number(w.start) || 0);
    const eSec = Math.min(duration, Number(w.end) || 0);
    if (eSec <= sSec) {
      const end = round3(Math.min(duration, prevEnd + 0.08));
      refined.push({ ...w, start: prevEnd, end });
      prevEnd = end;
      continue;
    }
    const sF = Math.floor((sSec * 1000) / hopMs);
    const eF = Math.min(rms.length, Math.floor((eSec * 1000) / hopMs));

    let curS = sF;
    while (curS < eF && rms[curS] < threshold) curS++;
    const newSF = Math.max(sF, curS - Math.floor(30 / hopMs));

    let curE = eF;
    while (curE > newSF && rms[curE - 1] < threshold) curE--;

    let silenceRun = 0;
    let speechEnd = eF;
    for (let f = newSF + Math.floor(80 / hopMs); f < eF; f++) {
      if (rms[f] < threshold) {
        silenceRun++;
        if (silenceRun >= Math.floor(120 / hopMs)) {
          speechEnd = f - silenceRun + Math.floor(30 / hopMs);
          break;
        }
      } else {
        silenceRun = 0;
      }
    }

    let finalEF = Math.min(curE + Math.floor(40 / hopMs), speechEnd);
    finalEF = Math.max(finalEF, newSF + Math.floor(80 / hopMs));
    finalEF = Math.min(finalEF, eF);

    const newS = round3(Math.max(prevEnd, (newSF * hopMs) / 1000));
    const newE = round3(Math.min(duration, Math.max(newS + 0.08, (finalEF * hopMs) / 1000)));
    refined.push({ ...w, start: newS, end: newE });
    prevEnd = newE;
  }
  return refined;
}

function estimatePitch(slice, sampleRate) {
  if (!slice || slice.length < sampleRate * 0.03) return 0;
  const decimation = Math.max(1, Math.floor(sampleRate / 4000));
  const dec = [];
  for (let i = 0; i < slice.length; i += decimation) dec.push(slice[i]);
  const sr = sampleRate / decimation;
  const win = Math.floor(sr * 0.05);
  if (dec.length < win) return 0;

  const pitches = [];
  for (let k = 0; k < 4; k++) {
    const center = Math.floor(win / 2 + ((dec.length - win) * k) / 3);
    const start = Math.max(0, center - Math.floor(win / 2));
    const frame = dec.slice(start, start + win);
    if (frame.length < win * 0.8) continue;
    let mean = 0;
    for (const v of frame) mean += v;
    mean /= frame.length;
    let energy = 0;
    const wFrame = frame.map((v, i) => {
      const c = v - mean;
      energy += c * c;
      const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (frame.length - 1)));
      return c * hann;
    });
    if (energy / frame.length < 1e-6) continue;
    let r0 = 0;
    for (let i = 0; i < wFrame.length; i++) r0 += wFrame[i] * wFrame[i];
    if (r0 <= 0) continue;

    const low = Math.max(1, Math.floor(sr / 400));
    const high = Math.min(wFrame.length - 1, Math.floor(sr / 65));
    if (high <= low) continue;
    let bestLag = low;
    let bestVal = -Infinity;
    for (let lag = low; lag < high; lag++) {
      let acc = 0;
      for (let i = 0; i + lag < wFrame.length; i++) acc += wFrame[i] * wFrame[i + lag];
      if (acc > bestVal) {
        bestVal = acc;
        bestLag = lag;
      }
    }
    if (bestVal / r0 > 0.35) pitches.push(sr / bestLag);
  }
  return pitches.length ? median(pitches) : 0;
}

/** Suggests one hero/emphasis word per breath group using loudness, pitch, duration, pause & lexical cues. */
export function suggestEmphasis(words, samples, sampleRate) {
  if (!words.length) return words;
  const features = [];
  let prevEnd = 0;
  for (const w of words) {
    const sIdx = Math.max(0, Math.floor(w.start * sampleRate));
    const eIdx = Math.min(samples.length, Math.floor(w.end * sampleRate));
    const clip = samples.subarray(sIdx, eIdx);
    let sq = 0;
    for (let i = 0; i < clip.length; i++) sq += clip[i] * clip[i];
    const rms = clip.length ? Math.sqrt(sq / clip.length) : 0;
    const pitch = rms > 0.001 ? estimatePitch(clip, sampleRate) : 0;
    const len = Math.max(2, cleanKey(w.text).length);
    const gapBefore = Math.max(0, w.start - prevEnd);
    prevEnd = w.end;
    features.push({ rms, pitch, durPerChar: (w.end - w.start) / len, gapBefore });
  }

  for (let i = 0; i < words.length; i++) {
    const nb = features.slice(Math.max(0, i - 5), Math.min(words.length, i + 6));
    const f = features[i];
    const medRms = Math.max(median(nb.map(x => x.rms)), 0.001);
    const voiced = nb.map(x => x.pitch).filter(p => p > 0);
    const medPitch = voiced.length ? median(voiced) : 0;
    const medDur = Math.max(median(nb.map(x => x.durPerChar)), 0.001);

    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const eSig = clamp(Math.log2(Math.max(f.rms, 1e-5) / medRms), -2, 2);
    const pSig = f.pitch && medPitch ? clamp(Math.log2(f.pitch / medPitch) * 2, -1, 1) : 0;
    const dSig = clamp(Math.log2(Math.max(f.durPerChar, 0.001) / medDur), -1, 1);
    const pauseSig = clamp(f.gapBefore / 0.4, 0, 1);

    const key = cleanKey(words[i].text);
    const isHook = HOOK_KEYWORDS.has(key) || /\d/.test(words[i].text);
    const isStop = STOP_PARTICLES.has(key);
    const lexSig = isHook ? 0.45 : isStop ? -0.4 : 0;

    const score = 1 / (1 + Math.exp(-(1.7 * eSig + 0.8 * pSig + 0.35 * dSig + 0.6 * pauseSig + 1.8 * lexSig)));
    words[i].emphasisScore = round3(score);
    words[i].emphasis = Boolean(
      words.length >= 3 && f.rms > 0.003 && ((score >= 0.73 && !isStop) || (isHook && score >= 0.62)),
    );
    words[i].spotlight = false;
  }

  // Cap emphasis to at most one word per breath group.
  const runs = [];
  let run = [];
  for (const w of words) {
    if (run.length && w.start - run[run.length - 1].end > BREATH_GAP) {
      runs.push(run);
      run = [];
    }
    run.push(w);
  }
  if (run.length) runs.push(run);
  for (const group of runs) {
    const flagged = group.filter(w => w.emphasis);
    if (flagged.length <= 1) continue;
    const keeper = flagged.reduce((best, cur) => (cur.emphasisScore > best.emphasisScore ? cur : best));
    for (const w of flagged) {
      if (w !== keeper) w.emphasis = false;
    }
  }
  return words;
}

/**
 * Splits a list of words into two balanced lines for 2-text-field MOGRTs.
 * Prefers isolating an emphasized/hero word on line 2 when it makes visual sense.
 */
export function splitIntoTwoLines(words) {
  const clean = (words || []).map(w => String(w.text || '').trim()).filter(Boolean);
  if (!clean.length) return ['', ''];
  if (clean.length === 1) return [clean[0], ''];
  if (clean.length === 2) return [clean[0], clean[1]];

  const heroIdx = words.findIndex(w => w.spotlight || w.emphasis);
  if (heroIdx > 0 && heroIdx < clean.length) {
    return [clean.slice(0, heroIdx).join(' '), clean.slice(heroIdx).join(' ')];
  }
  const mid = Math.ceil(clean.length / 2);
  return [clean.slice(0, mid).join(' '), clean.slice(mid).join(' ')];
}

/** Groups words into caption pages respecting the 7-word ceiling and breath pauses. */
export function groupCaptionPages(words, wordsPerPage = 3) {
  const limit = Math.max(1, Math.min(7, Math.floor(Number(wordsPerPage) || 3)));
  const pages = [];
  let current = [];

  const pushPage = () => {
    if (!current.length) return;
    const [line1, line2] = splitIntoTwoLines(current);
    pages.push({
      id: `p${pages.length + 1}`,
      start: current[0].start,
      end: current[current.length - 1].end,
      text: current.map(w => w.text).join(' '),
      lines: [line1, line2],
      words: current,
    });
    current = [];
  };

  for (const w of words) {
    if (current.length) {
      const prev = current[current.length - 1];
      const gap = w.start - prev.end;
      const endsSentence = /[.!?]$/.test(prev.text);
      if (current.length >= limit || gap > BREATH_GAP * 1.4 || endsSentence) {
        pushPage();
      }
    }
    current.push(w);
  }
  pushPage();
  return pages;
}

function formatSrtTime(sec) {
  const msTotal = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(msTotal / 3600000);
  const m = Math.floor((msTotal % 3600000) / 60000);
  const s = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

export function toSrt(pages, timelineOffset = 0) {
  return pages
    .map((p, i) => {
      const start = formatSrtTime((Number(p.start) || 0) + timelineOffset);
      const end = formatSrtTime(Math.max((Number(p.end) || 0) + timelineOffset, (Number(p.start) || 0) + timelineOffset + 0.08));
      const text = String(p.text || '').trim();
      return `${i + 1}\n${start} --> ${end}\n${text}\n`;
    })
    .join('\n');
}
