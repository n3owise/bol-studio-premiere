# Bol Studio — Premiere Pro 26+ Local Plugin

Local-first Hinglish subtitle & locked-MOGRT plugin for **Adobe Premiere Pro 26+** on **macOS Apple Silicon (`arm64`)** and **Windows (`x64`)**.

- **Zero cloud inference** — runs `sherpa-onnx-node` (`hi-hinglish-swift` ~160 MB or `hi-hinglish-apex` ~1.04 GB) locally on CPU. No Python, no PyTorch, no Hugging Face Spaces required.
- **Zero After Effects required** — ships directly with your 11 inspected AE `.mogrt` files.
- **Only Text & Font editable** — motion, smoothness, glow, color ramp, and easing stay locked inside each `.mogrt`.
- **Two timeline outputs** — editable locked `.mogrt` clips (Properties panel) **or** native `.srt` Caption Track (Text panel).

## Folder Structure

```text
premiere-plugin/
├── models.config.json   # Single config file: pinned HF URLs + sizes + SHA-256 (swap to R2 here!)
├── mogrts/              # 11 copied .mogrt files + extracted thumbs/ + generated manifest.json
├── engine/              # Local 127.0.0.1 HTTP+SSE server (sherpa-onnx-node + FFmpeg + DSP)
├── panel/               # CEP dark UI (Bol Studio DESIGN.md tokens) + ExtendScript host.jsx
├── scripts/
│   ├── sync-mogrts.mjs  # Re-sync .mogrt folders -> copy + thumbs + manifest.json
│   ├── install-dev.mjs  # Install into Adobe CEP extensions + enable PlayerDebugMode
│   └── build-zxp.mjs    # Stage & sign .zxp with ZXPSignCmd
└── docs/
    └── PREMIERE_26_TEST_CHECKLIST.md
```

## Quick Start (Dev on macOS Apple Silicon)

1. Install engine dependency (already installed if cloned with `node_modules`):
   ```sh
   cd premiere-plugin/engine && npm install
   ```
2. Install the plugin into Premiere Pro (creates symlinks + enables `PlayerDebugMode`):
   ```sh
   node premiere-plugin/scripts/install-dev.mjs
   ```
3. Restart **Premiere Pro 26**, then open **Window → Extensions → Bol Studio Captions**.
   - The panel auto-starts `engine/server.mjs` on `127.0.0.1:47891` (or run `node premiere-plugin/engine/server.mjs` manually to view logs).
4. Open the **Models** tab and download **Hinglish Swift (~160 MB)** (or **Apex ~1.04 GB**).
   - Cached in `~/Library/Application Support/BolStudio/models` (macOS) or `%LOCALAPPDATA%\BolStudio\models` (Windows).
5. Select a video/audio clip in your sequence → **Refresh** → **Generate Captions** → pick a template & font → **Add MOGRTs** (or **Add SRT Track**).

## Switching from Hugging Face to Cloudflare R2

Upload the exact 3 files per model (`encoder.int8.onnx`, `decoder.int8.onnx`, `tokens.txt`) preserving folder names (`hi-hinglish-swift/`, `hi-hinglish-apex/`) to your R2 bucket, then either:
- Replace `baseUrl` in `premiere-plugin/models.config.json`, **or**
- Set `BOL_MODEL_BASE_URL=https://cdn.yourdomain.com/models`.

Keep every `sha256` identical so integrity checks remain enforced.

## Building a `.zxp` File (and Website Installers)

```sh
# Clean staging (works without ZXPSignCmd)
node premiere-plugin/scripts/build-zxp.mjs --stage-only

# Signed .zxp (requires Adobe's ZXPSignCmd on PATH or BOL_ZXP_SIGN_CMD)
node premiere-plugin/scripts/build-zxp.mjs
```

For end-users on your website, wrap the staged bundle (or `.zxp`) together with:
- A bundled Node.js runtime (`mac-arm64` / `win-x64`) + stripped `ffmpeg` inside `engine/bin/<os>-<arch>/`
- Free **SIL/OFL fonts only** (`Poppins`, `Montserrat`, `Roboto`, `DM Sans`, `Space Grotesk`, `Oswald`, `Anton`, `Bebas Neue`, `Playfair Display`, `Lora`, `STIX Two Text`, `Mukta`, `Noto Sans Devanagari`) — do **not** redistribute proprietary MOGRT default fonts (`AppleGaramond`, `Coolvetica`, `EdwardianScriptITC`, `Vivaldii`).

## Run Engine Unit Tests

```sh
cd premiere-plugin/engine && npm test
```
