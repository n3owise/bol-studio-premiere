## Bol Studio Captions v0.1.0 — Premiere Pro 26+

Local-first Hinglish subtitle & locked-MOGRT plugin for **Adobe Premiere Pro 26+**. Runs completely offline on your computer after a one-time model download — no Python, no Homebrew, no cloud upload.

### Downloads
- **macOS (Apple Silicon — M1/M2/M3/M4):** `BolStudio-Premiere-0.1.0-mac-arm64.dmg`
- **Windows (x64):** `BolStudio-Premiere-0.1.0-win-x64-Setup.exe`
- Checksums: `*.sha256.json` · Auto-update manifest: `latest.json` · Style pack manifest: `styles.json`

### Installation
- **macOS:** Open the `.dmg` → right-click **`Install Bol Studio.command` → Open → Open** *(first time only, since it isn’t Apple-notarized)* → restart Premiere Pro 26+.
- **Windows:** Run `BolStudio-Premiere-0.1.0-win-x64-Setup.exe` → if SmartScreen appears, click **More info → Run anyway** → restart Premiere Pro 26+.
- Inside Premiere Pro: **Window → Extensions → Bol Studio Captions** → open the **Models** tab → download **Hinglish Swift (~160 MB)** (or **Hinglish Apex ~1.04 GB**).

### What’s Included
- Local `sherpa-onnx-node` Hinglish ASR engine (bundled `node` + static `ffmpeg`, zero external installs)
- Word-level timestamps (`enableTokenTimestamps: 1`), VAD pause trimming, glossary, and emphasis scoring
- **8 locked After Effects MOGRTs** (only **Text** and **Font** editable; dual-field smart splitting with `◀` `▶` `⇄` `Auto` controls + independent Field 1 / Field 2 fonts)
- **White Pill** built-in transparent ProRes 4444 `.mov` overlay (rounded white pill, black text, smooth word-by-word reveal)
- Per-caption selection (mix different styles on the same timeline) + native `.srt` Caption Track export
- Automatic engine shutdown on panel close, Premiere quit/crash (missed heartbeat), or 10 min inactivity to free RAM
- Remote update check (`latest.json`) & remote MOGRT style pack sync (`styles.json`) ready for Cloudflare R2
