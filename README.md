# Clipper

A Windows & macOS desktop app that turns long videos and live streams into short, captioned, vertical (9:16) clips and posts or schedules them to YouTube Shorts, TikTok, Instagram Reels and Facebook Reels.

Powered by **Gemini 4** (`gemini-4-hydrogen` & `gemini-3.5-flash-lite`) native multimodal vision and structured JSON output, with **ffmpeg** (NVENC/AMF/QSV/VideoToolbox/x264), **yt-dlp**, and automatic **Gemini Speech-to-Text** (or optional local **whisper.cpp**).

---

## What it does

1. **Input**: a video link (YouTube or anything else yt-dlp supports), a local video file, a **live stream** (it records N minutes), or a **topic** such as "Valorant gameplay" (it searches for the most-viewed recent videos on that topic).
2. **Find moments**: Gemini 3.5 Flash-Lite / Gemini 4 scans time-stamped contact sheets directly via multimodal vision together with speech, loudness peaks, YouTube's "most replayed" heatmap, and timestamped viewer comments.
3. **Closer look**: for each strong candidate, Gemini 4 inspects 1-fps contact sheets and a full frame, verifies the moment is real, and returns a cut list with dead time removed or sped up, facecam bounding box, 4 title angles, hook, caption, hashtags, and an optional payoff teaser flash.
4. **Render**: segments are joined and framed for 9:16 (`split` facecam-on-top + gameplay below, `fit`, `zoom`, or `crop`) using GPU hardware encoding when available (`h264_nvenc`, `h264_amf`, `h264_qsv`, `h264_videotoolbox`, or `libx264`), with word-by-word highlighted ASS captions and hook/title banners.
5. **Edit**: built-in non-destructive editor with undo/redo for text layers, cuts & speed, crop/zoom, color looks, captions & Gemini AI translation, music mixing, and an A/V & caption **Sync** tab.
6. **AI Rewrite**: 1-click Gemini 4 viral rewrite on any clip card for fresh hooks, titles, captions, and hashtags.
7. **Post & Performance**: direct OAuth or Upload-Post scheduling, plus stats tracking and Gemini multimodal performance analysis & audience timing advice.

---

## Getting started (Windows)

### 1. Requirements

- **Node.js LTS** (v22+)
- **ffmpeg** and **yt-dlp** (can be installed with one click from the app or via `winget`):

```powershell
winget install Gyan.FFmpeg yt-dlp.yt-dlp
```

*(Optional)* **aria2** (`winget install aria2.aria2`) for multi-connection downloads, and **whisper-cli** (`whisper.cpp`) if you want offline local transcription instead of Gemini's built-in audio transcription.

### 2. Install and run

```powershell
cd Clipper
npm install
npm start
```

On first start in dev mode, Clipper imports `GEMINI_API_KEY` from `.env` (see `.env.example`) into your encrypted OS credential store (Windows DPAPI / macOS Keychain).

### 3. Checks & Build

```powershell
npm run check      # TypeScript + pipeline, publish, edit, and insights self-tests
npm run build      # Bundles dist/main.cjs, preload.cjs, pipeline.cjs, renderer.js
npm run dist       # Builds Windows unpacked app into release/
```

---

## Using the pipeline from the CLI

```powershell
node src/pipeline.ts <url|file> [options]
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--clips N` | 5 | How many clips to aim for |
| `--min / --max` | 20 / 60 | Clip length in seconds |
| `--focus gameplay\|talk` | gameplay | Judge by what is on screen, or by what is said |
| `--layout auto\|split\|fit\|zoom\|crop` | auto | 9:16 framing |
| `--on-video hook\|title\|none` | hook | Text banner burned into the clip |
| `--script roman\|native` | roman | Caption script (e.g. Roman Hindi/Urdu or native script) |
| `--lang auto` | auto | Speech language |
| `--model / --effort` | gemini-4-hydrogen / medium | Gemini model and thinking level for editing |
| `--scan-model` | gemini-3.5-flash-lite | Gemini model for the whole-video scan |
| `--brief brief.json` | | `{kinds, tone, subject, instructions, playbook, from, to}` |
| `--browser chrome\|edge\|brave\|firefox` | | Use browser cookies when YouTube asks to sign in |
| `--live-minutes N` | 10 | Recording length for a live stream |
| `--quality best\|2160\|1080\|720…` | best | Download quality |
| `--fill` | off | Fill the clip count with rejected moments |
| `--dir folder` | `out/<id>` | Job folder |
| `--remake` | | Re-render an earlier job's clips from `clips/clips.json` |
| `--json` | | Machine-readable JSON-lines progress |
