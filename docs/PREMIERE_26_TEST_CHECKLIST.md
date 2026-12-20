# Premiere Pro 26+ Manual Verification Checklist

Run these checks once inside **Premiere Pro 26.3 (macOS Apple Silicon)** (and again on Windows x64 before shipping):

## 1. Panel Launch & Engine Connection
- [ ] Run `node premiere-plugin/scripts/install-dev.mjs` and restart Premiere Pro 26.
- [ ] Open **Window → Extensions → Bol Studio Captions**.
- [ ] Status pill turns green (`Local Ready`). If red, inspect DevTools at `http://localhost:8094` or run `node premiere-plugin/engine/server.mjs` in Terminal.

## 2. Model Download & Offline Execution
- [ ] Open **Models** tab → click **Download** on **Hinglish Swift (~160.7 MB)**.
- [ ] Verify progress bar advances, cancels/resumes cleanly, and finishes with **Verified Offline**.
- [ ] Confirm files exist in `~/Library/Application Support/BolStudio/models/hi-hinglish-swift/` with `provenance.json`.
- [ ] Disconnect Wi-Fi and confirm transcription still runs locally.

## 3. Clip Selection & Transcription
- [ ] Select a trimmed talking-head Hinglish clip (e.g., `inPoint = 00:12`, `outPoint = 00:42`).
- [ ] Click **Refresh** → verify trim range, sequence resolution, and duration match Premiere.
- [ ] Click **Generate Captions** → verify word timings align with speech (not offset to `00:00` of source file!).
- [ ] Test a speed-changed clip (e.g. 150%) and a nested sequence → verify warnings display.

## 4. MOGRT Placement, Auto-Scale, Text & Font (All 11)
- [ ] Place a **9:16 4K** MOGRT (`Sliding Bottom To Up` — note trailing space `'Editing '`) on a `1080×1920` sequence → confirm Motion Scale is `50%` and text updates cleanly.
- [ ] Place a **16:9 1080p** 2-line MOGRT (`Rock Solidance`, `Slide Collide`, `Spinning Butter`, `Coovetica Waving of`) → confirm both lines populate independently and no leftover placeholder text remains.
- [ ] Place `Ocean Waves` (`1080×1920` 2-line) on a vertical reel → confirm clean fit & Responsive Time duration trimming.
- [ ] Pick `Poppins-Bold` in **Style & Font** → place MOGRTs → confirm `fontEditValue` updated the entire phrase (not just the first 7 chars!).
- [ ] Click a placed MOGRT and edit **Text** and **Font** in Premiere's **Properties** panel → click **Read Selected** in Bol Studio → confirm edited text & PostScript font name read back.
- [ ] Select 2–3 placed MOGRTs → **Apply Font to Selected Timeline MOGRTs** → confirm font updates in place without resetting text or motion.

## 5. Native Caption Track (.srt)
- [ ] Click **Add SRT Track** → verify a native Subtitle Caption Track appears at the exact clip start time and is editable in Premiere's **Text panel → Captions tab**.

## 6. Devanagari Warning Check
- [ ] Paste one Hindi Devanagari caption (`नमस्ते दोस्तों`) into `Sliding Bottom To Up` → verify rendering and confirm our `enableMenaIndic: false` notice matches actual behavior.
