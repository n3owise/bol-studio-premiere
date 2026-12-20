#!/usr/bin/env node
/**
 * Copies user-supplied .mogrt files into premiere-plugin/mogrts/, extracts
 * thumb.png previews, and generates mogrts/manifest.json straight from each
 * archive's definition.json so exact uiName strings (including trailing spaces)
 * never drift.
 *
 * Originals in the source folders are never modified.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MOGRTS_DIR = join(ROOT, 'mogrts');
const THUMBS_DIR = join(MOGRTS_DIR, 'thumbs');

const DEFAULT_SOURCES = [
  '/Users/av/Documents/Premiere Assets/Premium text',
];

function slugify(input) {
  return input
    .toLowerCase()
    .replace(/\.mogrt$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function inspectMogrt(mogrtPath, thumbOut) {
  const py = `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    names = zf.namelist()
    if 'definition.json' not in names:
        raise RuntimeError('Missing definition.json')
    d = json.loads(zf.read('definition.json').decode('utf-8'))
    has_thumb = 'thumb.png' in names
    if has_thumb:
        with open(sys.argv[2], 'wb') as out:
            out.write(zf.read('thumb.png'))
    print(json.dumps({"names": names, "hasThumb": has_thumb, "def": d}))
`;
  const out = execFileSync('python3', ['-c', py, mogrtPath, thumbOut], { maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(out.toString('utf8'));
}

function localizedName(field) {
  if (!field) return '';
  if (typeof field === 'string') return field;
  const first = field.strDB?.[0]?.str;
  return typeof first === 'string' ? first : '';
}

function collectMogrts(dir) {
  const found = [];
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectMogrts(full));
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.mogrt') {
      found.push(full);
    }
  }
  return found.sort();
}

function main() {
  const args = process.argv.slice(2);
  const sources = args.length ? args : DEFAULT_SOURCES;
  mkdirSync(THUMBS_DIR, { recursive: true });

  const templates = [];
  const usedIds = new Set();

  for (const sourceRoot of sources) {
    const category = basename(sourceRoot);
    const destDir = join(MOGRTS_DIR, category);
    mkdirSync(destDir, { recursive: true });

    const files = collectMogrts(sourceRoot);
    for (const srcPath of files) {
      const fileName = basename(srcPath);
      const destPath = join(destDir, fileName);
      if (resolve(srcPath) !== resolve(destPath)) {
        copyFileSync(srcPath, destPath);
      }

      let id = slugify(`${category}-${fileName}`);
      if (usedIds.has(id)) {
        let n = 2;
        while (usedIds.has(`${id}-${n}`)) n++;
        id = `${id}-${n}`;
      }
      usedIds.add(id);

      const thumbPath = join(THUMBS_DIR, `${id}.png`);
      const { names, hasThumb, def } = inspectMogrt(destPath, thumbPath);

      const srcInfo = def.sourceInfoLocalized?.en_US ?? {};
      let appInfo = {};
      if (typeof srcInfo.appspecificsourceinfo === 'string') {
        try { appInfo = JSON.parse(srcInfo.appspecificsourceinfo); } catch { appInfo = {}; }
      }
      const frame = srcInfo.framesize?.size ?? { x: 1920, y: 1080 };
      const width = Number(frame.x) || 1920;
      const height = Number(frame.y) || 1080;
      const tpf = srcInfo.framerate?.ticksperframe;
      const fps = tpf ? Math.round((254016000000 / tpf) * 1000) / 1000 : 30;
      const dur = srcInfo.duration;
      const durationSec = dur ? Math.round((dur.value / Math.max(dur.scale || 1, 1)) * 1000) / 1000 : 5;
      const aspectLabel = Math.abs(width / height - 9 / 16) < 0.08
        ? '9:16'
        : Math.abs(width / height - 16 / 9) < 0.08
          ? '16:9'
          : `${width}x${height}`;

      const textFields = (def.clientControls || [])
        .filter(c => c.type === 6)
        .map((c, index) => {
          const uiName = localizedName(c.uiName);
          const defaultText = localizedName(c.value);
          const fe = c.fonteditinfo || {};
          return {
            index,
            id: c.id,
            uiName,
            defaultText,
            fontEdit: Boolean(fe.capPropFontEdit),
            fontSizeEdit: Boolean(fe.capPropFontSizeEdit),
            fauxStyleEdit: Boolean(fe.capPropFontFauxStyleEdit),
            defaultFont: fe.fontEditValue || null,
            defaultFontSize: typeof fe.fontSizeEditValue === 'number' ? fe.fontSizeEditValue : null,
          };
        });

      const label = fileName
        .replace(/\.mogrt$/i, '')
        .replace(/[_]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      const distinctFonts = new Set(textFields.map(f => String(f.defaultFont || '').toLowerCase()).filter(Boolean));
      const splitMode = textFields.length === 2
        ? (distinctFonts.size > 1 ? 'contrast' : 'balanced')
        : 'single';

      templates.push({
        id,
        name: label,
        category,
        file: relative(MOGRTS_DIR, destPath).split('\\').join('/'),
        thumb: hasThumb ? `thumbs/${id}.png` : null,
        sizeBytes: statSync(destPath).size,
        engine: names.includes('project.aegraphic') ? 'ae' : names.includes('project.prgraphic') ? 'pr' : 'unknown',
        apiVersion: String(def.apiVersion || ''),
        width,
        height,
        aspect: aspectLabel,
        fps,
        durationSec,
        responsiveTime: Boolean(srcInfo.hasFrozenUnstretchableRegions),
        devanagariReady: Boolean(appInfo.enableMenaIndic),
        textFieldCount: textFields.length,
        splitMode,
        textFields,
        usedFonts: def.usedFontsLocalized?.en_US || [],
      });
    }
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    count: templates.length,
    templates,
  };
  const outPath = join(MOGRTS_DIR, 'manifest.json');
  writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`Synced ${templates.length} MOGRT templates -> ${outPath}`);
}

main();
