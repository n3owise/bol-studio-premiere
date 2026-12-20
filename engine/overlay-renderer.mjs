/**
 * Renders built-in transparent ProRes 4444 (.mov) caption overlays locally
 * using @napi-rs/canvas + FFmpeg (zero After Effects, zero Python, zero Chromium).
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { findFfmpeg } from './audio.mjs';
import { getDataDir, PLUGIN_ROOT } from './config.mjs';

export const BUILTIN_OVERLAY_TEMPLATES = [
  {
    id: 'bol-white-pill',
    name: 'White Pill',
    category: 'Built-in',
    kind: 'overlay',
    file: null,
    thumb: 'thumbs/builtin-white-pill.png',
    sizeBytes: 0,
    engine: 'canvas-prores',
    apiVersion: '1.0',
    width: 1080,
    height: 1920,
    aspect: 'Any',
    fps: 30,
    durationSec: 0,
    responsiveTime: true,
    devanagariReady: true,
    textFieldCount: 1,
    splitMode: 'single',
    textFields: [
      {
        index: 0,
        id: 'text',
        uiName: 'Caption Text',
        defaultText: 'White Pill',
        fontEdit: true,
        fontSizeEdit: false,
        fauxStyleEdit: false,
        defaultFont: 'DM Sans',
        defaultFontSize: 54,
      },
    ],
    usedFonts: [],
  },
];

export function getRendersDir() {
  const dir = join(getDataDir(), 'renders');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function easeOutCubic(t) {
  const c = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - c, 3);
}

/**
 * Resolves an optional PostScript font name (e.g. "Poppins-Bold") into a CSS
 * font-family + weight that @napi-rs/canvas can match against installed OS fonts.
 */
function resolveCanvasFont(postScriptName) {
  const raw = String(postScriptName || '').trim();
  const families = new Set((GlobalFonts.families || []).map(f => f.family));
  const fallbackChain = ['Poppins', 'DM Sans', 'Montserrat', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'];

  if (raw) {
    const parts = raw.split('-');
    const stylePart = (parts[1] || '').toLowerCase();
    const weight = stylePart.includes('black') || stylePart.includes('heavy')
      ? 900
      : stylePart.includes('extrabold')
        ? 800
        : stylePart.includes('semibold')
          ? 600
          : stylePart.includes('medium')
            ? 500
            : stylePart.includes('regular')
              ? 400
              : stylePart.includes('light')
                ? 300
                : 700;
    const italic = stylePart.includes('italic');
    // Match exact PostScript base ("Poppins", "DMSans" -> "DM Sans", etc.)
    const spaced = parts[0].replace(/([a-z])([A-Z])/g, '$1 $2').trim();
    const candidates = [raw, parts[0], spaced].filter(Boolean);
    const hit = candidates.find(c => families.has(c));
    if (hit) {
      return {
        fontFamily: `"${hit}", ${fallbackChain.map(f => (f.includes(' ') ? `"${f}"` : f)).join(', ')}`,
        weight,
        italic,
      };
    }
  }

  return {
    fontFamily: fallbackChain
      .filter(f => f === 'sans-serif' || families.has(f))
      .map(f => (f.includes(' ') ? `"${f}"` : f))
      .join(', ') || 'sans-serif',
    weight: 700,
    italic: false,
  };
}

/**
 * Ensures every word has a reveal offset (seconds relative to page start).
 */
function resolveWordTimings(page, duration) {
  const textTokens = String(page.text || '').trim().split(/\s+/).filter(Boolean);
  if (!textTokens.length) return [];

  const pageStart = Number(page.start) || 0;
  const pageWords = Array.isArray(page.words) ? page.words : [];

  // Use exact spoken word timings when token count matches.
  if (pageWords.length === textTokens.length) {
    return textTokens.map((text, i) => ({
      text,
      revealAt: Math.max(0, Math.min(Math.max(0, duration - 0.12), (Number(pageWords[i].start) || pageStart) - pageStart)),
    }));
  }

  // Fallback for edited word counts: evenly stagger across the first 68% of the caption.
  const usableSpan = Math.max(0.1, duration * 0.68);
  const step = textTokens.length > 1 ? Math.min(0.32, usableSpan / textTokens.length) : 0;
  return textTokens.map((text, i) => ({
    text,
    revealAt: i * step,
  }));
}

function layoutPillLines(ctx, words, maxTextWidth, fontSpec) {
  const fontSize = fontSpec.size;
  ctx.font = `${fontSpec.italic ? 'italic ' : ''}${fontSpec.weight} ${fontSize}px ${fontSpec.fontFamily}`;
  const spaceW = ctx.measureText(' ').width;
  const measured = words.map(w => ({ ...w, width: ctx.measureText(w.text).width }));

  const lines = [];
  let cur = [];
  let curW = 0;
  for (const item of measured) {
    const nextW = cur.length ? curW + spaceW + item.width : item.width;
    if (cur.length && nextW > maxTextWidth) {
      lines.push({ words: cur, width: curW });
      cur = [item];
      curW = item.width;
    } else {
      cur.push(item);
      curW = nextW;
    }
  }
  if (cur.length) lines.push({ words: cur, width: curW });

  const lineHeight = fontSize * 1.24;
  const maxLineW = Math.max(...lines.map(l => l.width), 0);
  const padX = fontSize * 0.62;
  const padY = fontSize * 0.34;
  const pillW = maxLineW + padX * 2;
  const pillH = lines.length * lineHeight + padY * 2 - (lineHeight - fontSize) * 0.28;
  const radius = Math.min(pillH / 2, fontSize * 0.42);

  return { lines, spaceW, lineHeight, pillW, pillH, radius, padX, padY, fontSize };
}

function drawWhitePillFrame(ctx, layout, fontSpec, width, height, t, duration, options = {}) {
  ctx.clearRect(0, 0, width, height);
  if (!layout.lines.length) return;

  const posYRatio = Number.isFinite(options.positionY) ? options.positionY : 0.74;
  const pillIn = easeOutCubic(t / 0.18);
  const fadeOut = duration > 0.22 ? easeOutCubic((duration - t) / 0.14) : 1;
  const masterAlpha = Math.max(0, Math.min(1, pillIn * fadeOut));
  if (masterAlpha <= 0.002) return;

  const cx = width / 2;
  const cy = height * posYRatio;
  const pillX = cx - layout.pillW / 2;
  const pillY = cy - layout.pillH / 2;

  ctx.save();
  ctx.globalAlpha = masterAlpha;

  // Plain pure white rounded rectangle.
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.roundRect(pillX, pillY, layout.pillW, layout.pillH, layout.radius);
  ctx.fill();

  // Words appear slowly one by one in their final centered positions (zero jitter).
  ctx.font = `${fontSpec.italic ? 'italic ' : ''}${fontSpec.weight} ${layout.fontSize}px ${fontSpec.fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  const wordRevealDur = 0.38;
  const lineCount = layout.lines.length;

  for (let li = 0; li < lineCount; li++) {
    const line = layout.lines[li];
    let x = cx - line.width / 2;
    const midY = cy + (li - (lineCount - 1) / 2) * layout.lineHeight + layout.fontSize * 0.03;

    for (const w of line.words) {
      const localT = (t - w.revealAt) / wordRevealDur;
      if (localT > 0) {
        const p = easeOutCubic(localT);
        const yOffset = (1 - p) * (layout.fontSize * 0.14);
        ctx.save();
        ctx.globalAlpha = masterAlpha * p;
        ctx.fillStyle = '#0B0C0E';
        ctx.fillText(w.text, x, midY + yOffset);
        ctx.restore();
      }
      x += w.width + layout.spaceW;
    }
  }

  ctx.restore();
}

/**
 * Generates the static preview thumbnail for the Style & Font tab.
 */
export function ensureWhitePillThumbnail() {
  const thumbPath = join(PLUGIN_ROOT, 'mogrts', 'thumbs', 'builtin-white-pill.png');
  const w = 480;
  const h = 300;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');

  const fontSpec = { ...resolveCanvasFont(''), size: 34 };
  const words = [
    { text: 'aaj', revealAt: 0 },
    { text: 'kamaal', revealAt: 0.2 },
    { text: 'trick', revealAt: 0.4 },
  ];
  const layout = layoutPillLines(ctx, words, w * 0.84, fontSpec);
  drawWhitePillFrame(ctx, layout, fontSpec, w, h, 0.95, 2.0, { positionY: 0.5 });
  // Paint the dark preview stage behind the transparent canvas after clearing/drawing.
  ctx.save();
  ctx.globalCompositeOperation = 'destination-over';
  ctx.fillStyle = '#050507';
  ctx.fillRect(0, 0, w, h);
  ctx.restore();

  mkdirSync(join(PLUGIN_ROOT, 'mogrts', 'thumbs'), { recursive: true });
  writeFileSync(thumbPath, canvas.toBuffer('image/png'));
  return thumbPath;
}

/**
 * Renders one caption page as a transparent ProRes 4444 .mov clip.
 */
export function renderWhitePillClip({
  page,
  width = 1080,
  height = 1920,
  fps = 30,
  fontPostScriptName = '',
  outputPath,
  signal,
}) {
  return new Promise((resolve, reject) => {
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) {
      return reject(new Error('FFmpeg is required to render White Pill overlay clips.'));
    }

    const safeW = Math.max(64, Math.round(Number(width) / 2) * 2);
    const safeH = Math.max(64, Math.round(Number(height) / 2) * 2);
    const safeFps = Math.max(15, Math.min(60, Math.round(Number(fps) || 30)));
    const startSec = Number(page.start) || 0;
    const endSec = Math.max(startSec + 0.35, Number(page.end) || startSec + 1.0);
    // Keep a short tail so the last word finishes its slow reveal smoothly.
    const duration = Math.max(0.45, endSec - startSec + 0.16);
    const frameCount = Math.max(2, Math.ceil(duration * safeFps));

    const canvas = createCanvas(safeW, safeH);
    const ctx = canvas.getContext('2d');
    const shortSide = Math.min(safeW, safeH);
    const fontBase = resolveCanvasFont(fontPostScriptName);
    let fontSize = Math.round(shortSide * 0.056);
    const words = resolveWordTimings(page, duration);
    if (!words.length) {
      return reject(new Error('Cannot render an empty caption.'));
    }

    const maxTextWidth = safeW * 0.80;
    let layout = layoutPillLines(ctx, words, maxTextWidth, { ...fontBase, size: fontSize });
    while (layout.lines.length > 2 && fontSize > 20) {
      fontSize = Math.max(20, Math.round(fontSize * 0.88));
      layout = layoutPillLines(ctx, words, maxTextWidth, { ...fontBase, size: fontSize });
    }
    const fontSpec = { ...fontBase, size: fontSize };

    const outFile = outputPath || join(
      getRendersDir(),
      `bol-white-pill-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mov`,
    );

    const ff = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'rawvideo', '-pixel_format', 'rgba',
      '-video_size', `${safeW}x${safeH}`,
      '-framerate', String(safeFps),
      '-i', 'pipe:0',
      '-c:v', 'prores_ks',
      '-profile:v', '4444',
      '-pix_fmt', 'yuva444p10le',
      '-vendor', 'apl0',
      '-an',
      '-r', String(safeFps),
      outFile,
    ], { stdio: ['pipe', 'ignore', 'pipe'] });

    let stderr = '';
    let aborted = false;
    ff.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
    const onAbort = () => {
      aborted = true;
      ff.stdin.destroy();
      ff.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let settled = false;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        rmSync(outFile, { force: true });
        reject(err);
      } else {
        resolve(res);
      }
    };

    ff.on('error', err => finish(err));
    ff.on('close', code => {
      if (aborted) return finish(new Error('Overlay render cancelled.'));
      if (code !== 0) return finish(new Error(`FFmpeg ProRes render failed (code ${code}): ${stderr.trim()}`));
      finish(null, { path: outFile, width: safeW, height: safeH, fps: safeFps, duration, start: startSec, end: endSec });
    });

    (async () => {
      for (let f = 0; f < frameCount; f++) {
        if (aborted) return;
        const t = f / safeFps;
        drawWhitePillFrame(ctx, layout, fontSpec, safeW, safeH, t, duration);
        const frameBuf = canvas.data();
        if (!ff.stdin.write(frameBuf)) {
          await new Promise(resDrain => ff.stdin.once('drain', resDrain));
        }
      }
      ff.stdin.end();
    })().catch(err => finish(err));
  });
}
