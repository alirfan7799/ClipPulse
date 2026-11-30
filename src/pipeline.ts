#!/usr/bin/env node
// Clipper pipeline: video link or file in, captioned 9:16 clips out.
// Usage: node src/pipeline.ts <url|file> [--clips 5] [--focus gameplay|talk] [--brief <brief.json>] [--on-video hook|title|none] [--layout auto|split|fit|zoom|crop]
//          [--model opus] [--effort medium] [--scan-model sonnet] [--browser brave|chrome|safari|firefox|edge] [--fill] [--lang auto] [--min 20] [--max 60]
//          [--dir <job folder>] [--live-minutes 10] [--script roman|native] [--json]
// Check: node src/pipeline.ts --selftest
//
// How moments are found (gameplay focus):
//   1. scan   Gemini looks at frames from the WHOLE video (one every few seconds, on time-stamped sheets) next to the clues:
//             speech, loud seconds, what viewers replayed, and viewer comments that point at a time. It lists moments.
//   2. edit   for each of the strongest moments Gemini looks closer (a frame a second), decides whether it is real,
//             and cuts it: one or more segments, with dead time removed or sped up.
//   3. render the segments are joined, framed for a tall screen and captioned.
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { ask, DEFAULT_MODEL, DEFAULT_SCAN_MODEL, pool, transcribeAudio } from './gemini.ts'
import { buildAss, clipWords, DEFAULT_CODEC, defaultDoc, exportArgs, MAX_DELAY, newText, outLength, TEXT_STYLES, wrapText, type Seg, type Word, type Words } from './edit.ts'

type Moment = { start: number; end: number; kind: string; what: string; strength: number }
type Box = { x: number; y: number; w: number; h: number } // fractions of the frame
type Cut = Seg & { focus?: number } // focus: where the action sits across the frame in this stretch, 0 (left) to 1 (right)
type Clip = { keep: boolean; start: number; end: number; segments: Cut[]; teaser: Cut | null // teaser: a flash of the payoff shown before the clip starts
  length: number; kind: string; title: string; titles: string[]; hook: string; caption: string; hashtags: string[]
  score: number; reason: string; focus: number; cam: Box | null; words: Word[] } // words: what is said in the stretch the editor looked at
// What the owner asked for with this video. It outranks the general guidance.
type Brief = { kinds: string[]; tone: string; subject: string; instructions: string; playbook: string; from: number; to: number } // from, to: only look between these seconds (0 = no limit)
type Input = { pre: string[]; target: string } // ffmpeg input: options that go before -i, then the file or stream URL
type Source = {
  title: string; duration: number; lang: string; captions: Word[] | null
  video: Input   // full-quality picture, for the finished clips
  preview: Input // medium picture, for the close look at a candidate
  scout: Input   // small picture, for scanning the whole video
  fps: number
  about: string  // channel, description, tags and chapters: tells Claude which game this is
  replayed: number[] // YouTube "most replayed" moments, when known
  comments: { at: number; text: string; likes: number }[] // viewer comments that name a time
  audio: string // local file with the full audio track
  wav: string   // the same audio as 16 kHz mono, for transcription and loudness
}

const HOME = process.env.CLIPPER_HOME ?? process.cwd() // holds models/, out/ and usage.jsonl
process.env.CLIPPER_USAGE ??= path.join(HOME, 'out', 'usage.jsonl')
const WIN = process.platform === 'win32'
const EXTRA_PATHS = WIN ? [
  path.join(HOME, 'bin'),
  path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links'),
  path.join(os.homedir(), 'scoop', 'shims'),
  'C:\\ProgramData\\chocolatey\\bin',
  'C:\\ffmpeg\\bin',
] : ['/opt/homebrew/opt/ffmpeg-full/bin', '/usr/local/opt/ffmpeg-full/bin', '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')]
process.env.PATH = [...EXTRA_PATHS, process.env.PATH ?? ''].filter(Boolean).join(path.delimiter)

const pathExists = (p: string): boolean => !!lstatSync(p, { throwIfNoEntry: false })
function hasBin(bin: string): boolean {
  const exts = WIN ? ['', '.exe', '.cmd', '.bat'] : ['']
  return (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).some(d => exts.some(ext => pathExists(path.join(d, bin + ext))))
}

let cachedCodec: string[] | null = null
function h264Codec(bitrate = '8M'): string[] {
  if (cachedCodec) return cachedCodec.map(x => x === 'BITRATE' ? bitrate : x)
  const candidates: [string, string[]][] = WIN
    ? [['h264_nvenc', ['-c:v', 'h264_nvenc', '-preset', 'p4', '-b:v', 'BITRATE']],
       ['h264_amf', ['-c:v', 'h264_amf', '-b:v', 'BITRATE']],
       ['h264_qsv', ['-c:v', 'h264_qsv', '-b:v', 'BITRATE']]]
    : process.platform === 'darwin'
      ? [['h264_videotoolbox', ['-c:v', 'h264_videotoolbox', '-profile:v', 'high', '-level:v', '4.2', '-b:v', 'BITRATE']]]
      : []
  for (const [, args] of candidates) {
    const r = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=64x64:d=0.1', '-frames:v', '1', ...args.map(x => x === 'BITRATE' ? '2M' : x), '-f', 'null', '-'], { windowsHide: true, timeout: 8000 })
    if (r.status === 0) { cachedCodec = args; return args.map(x => x === 'BITRATE' ? bitrate : x) }
  }
  cachedCodec = [...DEFAULT_CODEC, '-pix_fmt', 'yuv420p']
  return cachedCodec
}

const MODEL = path.join(HOME, 'models', 'ggml-large-v3-turbo-q5_0.bin')
const Q = ['-nostdin', '-v', 'error', '-y']

let jsonOut = false
// Events go to stdout (one JSON object per line with --json); every tool's own chatter goes to stderr.
function emit(e: Record<string, unknown>): void {
  if (jsonOut) process.stdout.write(JSON.stringify(e) + '\n')
  else if (e.t === 'step' || e.t === 'done' || e.t === 'warn') console.log(e.label)
  else if (e.t === 'clip') console.log(`  ${e.file}  ${e.start}-${e.end}s  ${e.kind}  score ${e.score}  ${e.layout}  ${(e.segments as Seg[]).length} segment(s)`)
}

function run(cmd: string, args: string[], opts: { cwd?: string; capture?: boolean } = {}): string {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, encoding: 'utf8', maxBuffer: 1 << 29, windowsHide: true, stdio: ['ignore', opts.capture ? 'pipe' : 2, 2] })
  if (r.error) throw new Error(`${cmd} could not start: ${r.error.message}`)
  if (r.status !== 0) throw new Error(`${cmd} exited with code ${r.status}`)
  return r.stdout ?? ''
}
// The same without blocking, so several can run side by side.
const runAsync = (cmd: string, args: string[]): Promise<void> => new Promise((resolve, reject) =>
  spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 2, 2] }).on('error', e => reject(new Error(`${cmd} could not start: ${e.message}`)))
    .on('close', code => code === 0 ? resolve() : reject(new Error(`${cmd} exited with code ${code}`))))

// Like a download manager: when YouTube refuses one way of fetching ("confirm you're not a bot", HTTP 403, a player it
// has switched off), try the next. A download carries on from where the last try stopped (yt-dlp keeps its .part files).
// extra: YouTube options of the caller's own. ponytail: four fixed ways; when YouTube breaks them all, update yt-dlp.
function ytdlp(args: string[], cookies: string[], o: { capture?: boolean; extra?: string; download?: boolean } = {}): string {
  const ex = (client: string) => { const e = [o.extra, client].filter(Boolean).join(';'); return e ? ['--extractor-args', `youtube:${e}`] : [] }
  const aria = hasBin('aria2c')
  const ways = ([
    cookies.length > 0 && { label: 'signed in', args: [...cookies, ...ex('')] },
    { label: 'without signing in', args: ex('') },
    { label: "through YouTube's embedded player", args: [...cookies, ...ex('player_client=default,web_embedded')] }, // tested 2026-11-20: gives HD where the TV and Safari players did not
    o.download && aria && { label: 'over many connections at once', args: [...cookies, ...ex('player_client=default,web_embedded'),
      '--downloader', 'aria2c', '--downloader-args', 'aria2c:-x 16 -s 16 -k 1M --summary-interval=0 --console-log-level=warn'] },
  ].filter(Boolean)) as { label: string; args: string[] }[]
  for (let i = 0; ; i++) {
    try { return run('yt-dlp', [...ways[i].args, ...args], { capture: o.capture }) } catch (e) {
      if (i === ways.length - 1) throw e
      emit({ t: 'step', step: o.download ? 'download' : 'info', label: `YouTube refused that; trying again ${ways[i + 1].label}` })
    }
  }
}
// yt-dlp format for a quality: 'best', or the tallest picture allowed ('2160', '1440', '1080', '720', '480').
const formatFor = (q: string): string => /^\d+$/.test(q) ? `bv*[height<=${q}]+ba/b[height<=${q}]/b` : 'bv*+ba/b'

// ---------- 1. open the source ----------
const wavSeconds = (wav: string): number => (statSync(wav).size - 44) / 32000

// YouTube json3 captions -> words. Auto captions carry a time per word; manual ones a time per line.
function parseJson3(j: any): Word[] {
  const out: Word[] = []
  for (const e of j.events ?? []) {
    const segs = ((e.segs ?? []) as any[]).filter(s => s.utf8?.trim())
    segs.forEach((s, i) => {
      const start = (e.tStartMs + (s.tOffsetMs ?? 0)) / 1000
      const end = (e.tStartMs + (i < segs.length - 1 ? segs[i + 1].tOffsetMs ?? 0 : e.dDurationMs ?? 0)) / 1000
      out.push({ start, end: Math.max(end, start), text: s.utf8.trim().replace(/\s+/g, ' ') })
    })
  }
  return out
}

async function fetchCaptions(info: any): Promise<Word[] | null> {
  const subs = info.subtitles ?? {}, auto = info.automatic_captions ?? {}
  const lang: string | undefined = info.language ?? Object.keys(auto).find(k => k.endsWith('-orig'))?.slice(0, -5)
  if (!lang) return null
  const tracks = subs[lang] ?? subs[Object.keys(subs).find(k => k.startsWith(lang + '-')) ?? ''] ?? auto[`${lang}-orig`] ?? auto[lang]
  const url = tracks?.find((t: any) => t.ext === 'json3')?.url
  if (!url) return null
  try {
    const r = await fetch(url)
    const words = r.ok ? parseJson3(await r.json()) : []
    return words.length > 20 ? words : null
  } catch { return null } // no captions is fine: the caller transcribes instead
}

// Times a viewer wrote in a comment ("8:20", "1:02:05"), in seconds.
const stamps = (text: string): number[] => [...text.matchAll(/(?<![\d:])(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?![\d:])/g)]
  .map(m => Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]))

// cookies: yt-dlp options that make it fetch as a signed-in user (YouTube sometimes refuses anonymous downloads from a busy network)
async function openSource(input: string, dir: string, liveMinutes: number, cookies: string[] = [], quality = 'best'): Promise<Source> {
  const wav = path.join(dir, 'audio.wav')
  const local = (file: string, title: string, lang = 'auto'): Source => {
    // async padding: when the sound starts after the picture (a live recording), the WAV still starts at the file's time 0
    if (!existsSync(wav)) run('ffmpeg', [...Q, '-i', file, '-vn', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav])
    const video = { pre: [], target: file }
    const [a, b] = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=avg_frame_rate', '-of', 'csv=p=0', file], { capture: true }).trim().split('/').map(Number)
    return { title, duration: wavSeconds(wav), lang, captions: null, video, preview: video, scout: video, fps: Math.min(60, Math.round(a / (b || 1)) || 30),
      about: '', replayed: [], comments: [], audio: file, wav }
  }
  if (existsSync(input)) return local(path.resolve(input), path.basename(input))
  if (!/^https?:\/\//.test(input)) throw new Error(`Not a file or an http(s) link: ${input}`)
  const rec = path.join(dir, 'live.mp4'), recLang = path.join(dir, 'live.lang') // a live stream recorded by an earlier run: its clips come from that recording, not the stream as it is now
  if (existsSync(rec)) return local(rec, input, existsSync(recLang) ? readFileSync(recLang, 'utf8').trim() || 'auto' : 'auto')
  // A video is downloaded whole, once, and worked on from the file: seeks are exact, nothing streams from YouTube, and it
  // can be scanned and clipped again later without YouTube. video.json keeps what was read about it (captions, comments).
  const file = path.join(dir, 'video.mp4'), saved = path.join(dir, 'video.json')
  const had = existsSync(file) && existsSync(saved) ? JSON.parse(readFileSync(saved, 'utf8')) : null
  if (had?.quality === quality) return { ...local(file, had.title, had.lang), ...had.src }

  emit({ t: 'step', step: 'info', label: 'Reading video details and viewer comments' })
  const info = JSON.parse(ytdlp(['-J', '--no-playlist', '--write-comments', '-f', formatFor(quality), '--', input], cookies, { capture: true, extra: 'max_comments=60,60,0,0;comment_sort=top' }))
  const lang = /^[a-z]{2,3}(-|$)/.test(info.language ?? '') ? info.language.split('-')[0] : 'auto'
  const fmts: any[] = info.requested_formats ?? [info]
  const v = fmts.find(f => f.vcodec && f.vcodec !== 'none') ?? fmts[0]
  const a = fmts.find(f => f !== v) ?? v // the other requested stream is the sound; live streams do not label its codec
  emit({ t: 'meta', title: info.title, duration: info.duration, channel: info.channel, thumbnail: info.thumbnail, live: !!info.is_live })

  if (info.is_live) { // record the next N minutes of the stream, then treat it as a local file
    const file = path.join(dir, 'live.mp4')
    emit({ t: 'step', step: 'download', label: `Recording ${liveMinutes} minutes of the live stream` })
    // Prefer one stream that carries picture and sound together; otherwise record the two side by side.
    const both = ((info.formats ?? []) as any[]).filter(f => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && (quality === 'best' || (f.height ?? 0) <= Number(quality)))
      .sort((x, y) => (y.height ?? 0) - (x.height ?? 0) || (y.tbr ?? 0) - (x.tbr ?? 0))[0]
    const urls: string[] = both ? [both.url] : v !== a ? [v.url, a.url] : [v.url]
    const ua = v.http_headers?.['User-Agent'] ?? 'Mozilla/5.0'
    if (!existsSync(file)) {
      // A stream can stall or end mid-recording; stop a minute past the asked length and use what was captured.
      // -copyts: the picture and sound playlists start at different segments; keeping their shared timestamps keeps them in sync
      // (without it each input starts at 0 and the sound came out about 2 s early, 2026-11-20).
      // -t per input: with -copyts an output -t is measured against the stream's own clock and would record nothing.
      spawnSync('ffmpeg', [...Q, '-copyts', ...urls.flatMap(u => ['-user_agent', ua, '-t', String(liveMinutes * 60), '-i', u]), '-c', 'copy', file],
        { windowsHide: true, stdio: ['ignore', 2, 2], timeout: (liveMinutes * 60 + 60) * 1000 })
      if (!existsSync(file) || statSync(file).size < 200_000) throw new Error('Could not record the live stream; it may have ended.')
    }
    writeFileSync(recLang, lang) // so a later run on this recording transcribes in the same language
    return { ...local(file, info.title, lang), about: `Channel: ${info.channel ?? ''} (recorded from a live stream)` }
  }

  emit({ t: 'step', step: 'download', label: `Downloading the video (${quality === 'best' ? 'best quality' : quality + 'p'})` })
  const part = path.join(dir, 'video.download.mp4') // renamed when whole, so a stopped download is never taken for a finished one
  ytdlp(['-f', formatFor(quality), '--merge-output-format', 'mp4', '--no-playlist', '--newline', '-o', part, '--', input], cookies, { download: true })
  renameSync(part, file)
  rmSync(path.join(dir, 'audio.src'), { force: true }) // the sound-only download of older versions; the video carries the sound
  const src = local(file, info.title, lang)
  src.duration = info.duration ?? src.duration
  src.captions = await fetchCaptions(info)
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s) % 60).padStart(2, '0')}`
  src.about = [
    info.channel && `Channel: ${info.channel}`,
    info.categories?.length && `Category: ${info.categories.join(', ')}`,
    info.tags?.length && `Tags: ${info.tags.slice(0, 15).join(', ')}`,
    info.description && `Description: ${String(info.description).replace(/\s+/g, ' ').slice(0, 500)}`,
    info.chapters?.length && `Chapters: ${(info.chapters as any[]).map(c => `${Math.round(c.start_time)}s ${c.title}`).join('; ')}`,
  ].filter(Boolean).join('\n')
  src.replayed = ((info.heatmap ?? []) as any[]).sort((x, y) => y.value - x.value).slice(0, 12).map(h => Math.round(h.start_time)).sort((x, y) => x - y)
  src.comments = ((info.comments ?? []) as any[]).flatMap(c => stamps(String(c.text ?? '')).filter(t => t < src.duration)
    .map(at => ({ at, likes: Number(c.like_count ?? 0), text: `(${clock(at)}) ${String(c.text).replace(/\s+/g, ' ').slice(0, 140)}` })))
  const { duration, captions, about, replayed, comments } = src
  writeFileSync(saved, JSON.stringify({ quality, title: src.title, lang, src: { duration, captions, about, replayed, comments } }))
  return src
}

// ---------- 2. transcript ----------
// Words from whisper's full JSON. A token that starts with a space starts a word; the word's time is that token's DTW time,
// which is aligned to the sound (the plain token times start each phrase's words together, early, and stretch the last one).
// The text comes from the segment, split at spaces, because single tokens can be half a letter in some scripts.
const WHISPER = ['-ojf', '-nfa', '-dtw', 'large.v3.turbo'] // DTW needs flash attention off; the preset matches MODEL
const parseWhisper = (j: any): Word[] => (j.transcription as any[]).flatMap(seg => {
  const texts = String(seg.text).trim().split(/\s+/).filter(Boolean), from = seg.offsets.from / 1000, to = seg.offsets.to / 1000
  const toks = ((seg.tokens ?? []) as any[]).filter(t => !/^\[_/.test(t.text)) // [_BEG_], [_TT_150]: timing marks, not speech
  let starts = toks.filter((t, i) => i === 0 || /^\s/.test(t.text)).map(t => t.t_dtw >= 0 ? t.t_dtw / 100 : t.offsets.from / 1000)
  if (starts.length !== texts.length) starts = texts.map((_, i) => from + (to - from) * i / texts.length) // no usable tokens: spread evenly
  starts = starts.map((t, i) => Math.min(to, Math.max(t, from)))
  for (let i = 1; i < starts.length; i++) starts[i] = Math.max(starts[i], starts[i - 1] + 0.05)
  return texts.map((text, i) => ({ text, start: starts[i], end: Math.max(starts[i] + 0.1, Math.min(starts[i + 1] ?? to, starts[i] + 1.2)) }))
}).filter(w => /[\p{L}\p{N}]/u.test(w.text) && !/^[[(].*[\])]$/.test(w.text)) // drop [MUSIC], (laughs), [BLANK_AUDIO] and lone dashes

// full = a whole video: show progress and skip silence. Otherwise a short slice.
// Uses local whisper-cli + model when present, otherwise falls back seamlessly to Gemini multimodal audio transcription.
async function whisper(wav: string, lang: string, full: boolean): Promise<Word[]> {
  if (hasBin('whisper-cli') && existsSync(MODEL)) {
    const out = wav.replace(/\.wav$/, '')
    const args = (l: string) => ['-m', MODEL, '-f', wav, '-l', l, ...WHISPER, '-of', out,
      ...(full ? ['-pp'] : ['-np'])] // no --vad: it leaves the DTW word times on a clock with the silence cut out
    if (!full) rmSync(out + '.json', { force: true }) // slices change between runs; a full transcript is reused
    if (!existsSync(out + '.json')) {
      try { run('whisper-cli', args(lang)) }
      catch (e) { if (lang === 'auto') throw e; run('whisper-cli', args('auto')) } // language code the model does not know
    }
    return parseWhisper(JSON.parse(readFileSync(out + '.json', 'utf8')))
  }
  const cache = wav.replace(/\.wav$/, '.gemini-words.json')
  if (full && existsSync(cache)) return JSON.parse(readFileSync(cache, 'utf8'))
  const dur = wavSeconds(wav)
  const chunkSec = 180
  if (!full || dur <= chunkSec) {
    const words = await transcribeAudio(wav, lang)
    if (full) writeFileSync(cache, JSON.stringify(words))
    return words
  }
  const outWords: Word[] = []
  for (let start = 0; start < dur; start += chunkSec) {
    const chunk = wav.replace(/\.wav$/, `.part${Math.round(start)}.wav`)
    await runAsync('ffmpeg', [...Q, '-ss', String(start), '-t', String(chunkSec), '-i', wav, '-c', 'copy', chunk])
    const part = await transcribeAudio(chunk, lang)
    rmSync(chunk, { force: true })
    for (const w of part) outWords.push({ ...w, start: w.start + start, end: w.end + start })
  }
  writeFileSync(cache, JSON.stringify(outWords))
  return outWords
}

// Accurate words for one stretch: transcribe just that audio (plus a margin).
// Local whisper-cli runs one at a time so processes don't fight over the GPU; cloud Gemini runs concurrently.
let whisperLine: Promise<unknown> = Promise.resolve()
async function sliceWords(src: Source, lo: number, hi: number, dir: string, name: string): Promise<Word[]> {
  if (src.captions?.length) return src.captions.filter(w => w.end >= lo - 1.5 && w.start <= hi + 1.5)
  const s = Math.max(0, lo - 1.5), d = Math.min(src.duration, hi + 1.5) - s, slice = path.join(dir, `${name}.wav`), out = slice.replace(/\.wav$/, '')
  await runAsync('ffmpeg', [...Q, '-ss', String(s), '-t', String(d), '-i', src.wav, '-c', 'copy', slice])
  if (hasBin('whisper-cli') && existsSync(MODEL)) {
    const job = whisperLine.then(async () => {
      rmSync(out + '.json', { force: true })
      const args = (l: string) => ['-m', MODEL, '-f', slice, '-l', l, ...WHISPER, '-of', out, '-np']
      await runAsync('whisper-cli', args(src.lang)).catch(e => { if (src.lang === 'auto') throw e; return runAsync('whisper-cli', args('auto')) })
      return parseWhisper(JSON.parse(readFileSync(out + '.json', 'utf8'))).map(w => ({ ...w, start: w.start + s, end: w.end + s }))
    })
    whisperLine = job.catch(() => {})
    return job
  }
  return (await transcribeAudio(slice, src.lang)).map(w => ({ ...w, start: w.start + s, end: w.end + s }))
}

// ---------- 3. clues ----------
// Loudness (RMS) of each second of the 16 kHz mono 16-bit WAV.
// The first second also reads the few header bytes as samples; that is noise-level.
function loudness(wav: string): number[] {
  const fd = openSync(wav, 'r'), buf = Buffer.alloc(32000), rms: number[] = []
  for (let n; (n = readSync(fd, buf, 0, buf.length, 44 + rms.length * buf.length)) > 1;) {
    const s = new Int16Array(buf.buffer, buf.byteOffset, n >> 1)
    let sum = 0
    for (const v of s) sum += v * v
    rms.push(Math.sqrt(sum / s.length))
  }
  closeSync(fd)
  return rms
}

// The loudest seconds between from and to (the top 8% of the whole video), written as ranges: "312-315, 340".
function loudSpans(rms: number[], from: number, to: number, top = 0.08): string {
  const limit = [...rms].sort((a, b) => b - a)[Math.floor(rms.length * top)] ?? Infinity
  const out: string[] = []
  for (let i = Math.max(0, Math.floor(from)); i < Math.min(rms.length, to); i++) {
    if (rms[i] <= limit) continue
    let j = i
    while (j + 1 < Math.min(rms.length, to) && rms[j + 1] > limit) j++
    out.push(j > i ? `${i}-${j}` : String(i))
    i = j
  }
  return out.join(', ')
}

// One line per sentence (or per 6 s), each prefixed with its start second.
function transcriptLines(words: Word[]): string {
  const lines: string[] = []
  let cur: Word[] = []
  const flush = () => { if (cur.length) lines.push(`[${cur[0].start.toFixed(1)}] ${cur.map(w => w.text).join(' ')}`); cur = [] }
  for (const w of words) {
    cur.push(w)
    if (/[.?!…।]$/.test(w.text) || w.end - cur[0].start >= 6) flush()
  }
  flush()
  return lines.join('\n')
}

// Sheets of time-stamped frames: every `step` seconds from `from`, cols x rows frames per sheet, written as <name>_01.jpg, _02 ...
async function sheets(inp: Input, from: number, len: number, step: number, tile: [number, number, number, number], dir: string, name: string): Promise<string[]> {
  const [cols, rows, w, h] = tile
  const fit = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:-1:-1`
  const box = `x=5:y=5:fontsize=${Math.round(h / 9)}:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=4`
  if (step < 6) {
    await runAsync('ffmpeg', [...Q, ...inp.pre, '-ss', String(from), '-t', String(len), '-i', inp.target, '-an',
      '-vf', `fps=1/${step},${fit},drawtext=text='%{eif\\:t+${Math.round(from)}\\:d}s':${box},tile=${cols}x${rows}`, '-q:v', '4', path.join(dir, `${name}_%02d.jpg`)])
  } else {
    // Frames far apart: jump to each one instead of decoding everything between them. On a 24 h 1440p VP9 download, decoding
    // to keep one frame in 48 s took hours per part (stuck at 0%, 2026-11-22); a jump costs about a second, mostly opening the file.
    // ponytail: the 6 s switch-over is a guess near YouTube's keyframe gap; tune it if mid-length videos scan slowly.
    const frame = (i: number) => path.join(dir, `${name}_f${String(i).padStart(4, '0')}.jpg`)
    const times = Array.from({ length: Math.ceil(len / step) }, (_, i) => Math.round(from + i * step))
    await pool(times, 4, (t, i) => runAsync('ffmpeg', [...Q, ...inp.pre, '-ss', String(t), '-i', inp.target, '-an', '-frames:v', '1',
      '-vf', `${fit},drawtext=text='${t}s':${box}`, '-q:v', '2', frame(i)]))
    times.map((_, i) => frame(i)).filter(f => existsSync(f)).forEach((f, i) => renameSync(f, frame(i))) // close any gap: the tiler stops at a missing number
    await runAsync('ffmpeg', [...Q, '-i', frame(0).replace(/f0000\.jpg$/, 'f%04d.jpg'), '-vf', `tile=${cols}x${rows}`, '-q:v', '4', path.join(dir, `${name}_%02d.jpg`)])
    times.forEach((_, i) => rmSync(frame(i), { force: true }))
  }
  const n = Math.ceil(Math.ceil(len / step) / (cols * rows))
  return Array.from({ length: n }, (_, i) => `${name}_${String(i + 1).padStart(2, '0')}.jpg`).filter(f => existsSync(path.join(dir, f)))
}

// ---------- 4. find the moments (Claude) ----------
const KINDS = ['clutch', 'comeback', 'multi_kill', 'skill', 'glitch', 'funny', 'fail', 'surprise', 'reaction', 'stunt', 'new_detail', 'story', 'tip', 'talk', 'other']

const GUIDE = `What counts as a moment depends on the game and its audience. Work out which game this is first, then look for what its players would clip and share:
- Tactical shooters (Valorant, CS2, Rainbow Six): an ace, a 1-versus-many clutch, three or more kills in a row, a flick, wallbang or no-scope, a knife kill, a last-second defuse or plant.
- Battle royale (PUBG, Fortnite, Warzone, Free Fire, Apex): a squad wipe, 1 versus 3 or 4, a long-range or moving-vehicle kill, a final-circle win, a narrow escape.
- Open world and story games (GTA, Red Dead and similar): stunts, crashes and chases, physics going wrong, strange NPC behaviour, a detail, animation or mechanic people have not seen before. For a newly released game, anything that is new compared with the earlier game in the series is itself a moment.
- Sports and racing games (EA FC, eFootball, NBA 2K, F1, Forza): a long-range or last-minute goal, a skill move that beats several players, a comeback from behind, a save on the line, a last-corner overtake, a big crash.
- MOBA and strategy (League of Legends, Dota 2, Mobile Legends): a pentakill, an objective steal, a base race, a 1-versus-many outplay, a comeback from far behind.
- Sandbox, survival and horror (Minecraft, Roblox, Rust, horror games): a last-moment save, a build or trap working or failing spectacularly, a jump scare with a real reaction, a rare find.
- Real sport, tech and talk videos: the goal, the save, the knockout, the record; or the one claim, reveal, demo or comparison a viewer would send to a friend.
- Any game: glitches and bugs, spectacular fails, something extremely unlikely happening, and a real shock reaction from the player ("wait, what", "no way", "hell no", or the same in any language) when the screen shows what caused it.
Ordinary play is not a moment: single routine kills, walking, looting, buying, menus, lobbies, loading and scoreboards.`

const FOCUS: Record<string, string> = {
  gameplay: 'What happens on screen decides. Speech, loudness, replays and viewer comments are clues about where to look and how the player reacted; a line that is only funny or loud to hear, with ordinary play on screen, is not a moment.',
  talk: 'This video is mostly about what is said. A moment here opens on a strong line, is understandable without the rest of the video, and ends on a payoff or a finished thought. What is on screen matters less, but skip menus and dead screens.',
}

// The owner's chosen kinds of clip, in words the model can act on.
const WANT: Record<string, string> = {
  funny: 'funny moments', story: 'a small story with a beginning and an end', difference: 'something different or interesting: what is unlike the usual, or unlike the earlier game',
  surprise: 'surprises: something nobody saw coming', detail: 'small details most people would miss', clutch: 'clutch moments: winning against the odds',
  comeback: 'comebacks from a losing position', skill: 'skill plays', fight: 'fights and kill streaks', glitch: 'glitches and bugs', fail: 'fails', reaction: 'strong reactions with their cause on screen',
  tip: 'useful tips and tricks',
}
// Order matters to the owner: the kinds they chose, then their own instructions, then what was learned from past posts; the general guidance comes after all of it.
function briefText(b: Brief): string {
  const lines = [
    b.subject && `The video, in the owner's words: ${b.subject}`,
    b.kinds.length && `Kinds of clip wanted, above all others: ${b.kinds.map(k => WANT[k] ?? k).join('; ')}. Look for these first and rank them highest. A moment of another kind belongs in your answer only when it is outstanding (85 or more).`,
    b.instructions && `The owner's instructions for this video:\n${b.instructions}`,
    b.tone && `Tone for everything you write (hook, titles, caption): ${b.tone}.`,
    b.playbook && `What has worked with this audience before (it gives way to the instructions above):\n${b.playbook}`,
  ].filter(Boolean)
  return lines.length ? `The owner's brief for this video. It comes first: where it disagrees with the general guidance further down, follow the brief.\n${lines.join('\n')}\n` : ''
}

const scanSystem = (focus: string, notes: string): string => `You scan one part of a long video for moments worth cutting into vertical short clips (TikTok, Reels, Shorts).
You get contact sheets as image files. Each sheet holds frames in time order (left to right, top row first) and every frame carries its time in seconds in its top-left corner. Read every sheet listed before you answer. You also get clues for this part: what is said (each line prefixed with its start second), the loud seconds, what viewers replayed most, and viewer comments that point at a time.
${notes}${GUIDE}
${FOCUS[focus]}
Report every real moment in this part, strongest first; report none if there is none. For each:
- start and end, in seconds of the video. Start a few seconds before the action begins (the setup a viewer needs) and end after the payoff and the reaction. A fight that pauses while the player hides, heals or moves and then continues is ONE moment: cover all of it, even when it runs for minutes.
- kind: the closest of the listed kinds.
- what: one sentence saying what is seen, concrete enough to check ("kills four enemies alone on B site with a pistol, the last one through smoke").
- strength 0-100: how rare and shareable it is. 90 and up is a one-in-a-million moment, 75 and up a clear highlight, 60 and up decent, lower is filler.
The frames are seconds apart, so use the clues to place the boundaries; a later pass looks closer.
Also say in one line what the video is: the game and the type of content.`

const SCAN_SCHEMA = JSON.stringify({
  type: 'object', required: ['video', 'moments'], additionalProperties: false,
  properties: { video: { type: 'string' }, moments: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['start', 'end', 'kind', 'what', 'strength'],
    properties: { start: { type: 'number' }, end: { type: 'number' }, kind: { type: 'string', enum: KINDS }, what: { type: 'string' }, strength: { type: 'number' } },
  } } },
})

const LONGEST_MOMENT = 240 // seconds of source one clip may be cut from

// Keep sane, non-duplicate moments, strongest first. Two reports of the same moment (neighbouring parts overlap) keep the stronger.
function mergeMoments(all: Moment[], duration: number): Moment[] {
  const kept: Moment[] = []
  for (const m of [...all].sort((a, b) => b.strength - a.strength)) {
    const start = Math.max(0, m.start), end = Math.min(duration, m.end, start + LONGEST_MOMENT)
    if (!(end - start >= 3)) continue // also rejects NaN
    if (kept.some(k => Math.min(k.end, end) - Math.max(k.start, start) > 0.5 * Math.min(k.end - k.start, end - start))) continue
    kept.push({ ...m, start, end })
  }
  return kept
}

type Opts = { n: number; min: number; max: number; focus: string; model: string; effort: string; scanModel: string; script: string; notes: string; from: number; to: number; onVideo: string }

// Scan the whole video in parts of 8 sheets, several parts at a time.
async function scan(src: Source, words: Word[], rms: number[], dir: string, o: Opts): Promise<{ video: string; moments: Moment[] }> {
  const fdir = path.join(dir, 'scan')
  mkdirSync(fdir, { recursive: true })
  const lo = Math.min(Math.max(0, o.from), src.duration), hi = o.to > lo ? Math.min(o.to, src.duration) : src.duration // the stretch the owner asked for, or all of it
  const step = Math.max(3, Math.ceil((hi - lo) / 1800)) // a frame every 3 s; longer than 90 minutes, spread 1800 frames
  const span = step * 20 * 8, overlap = Math.min(20, span / 4) // 20 frames a sheet; parts overlap so a moment on a boundary is seen whole
  const parts = Array.from({ length: Math.max(1, Math.ceil((hi - lo) / span)) }, (_, i) => ({ from: Math.max(lo, lo + i * span - overlap), to: Math.min(hi, lo + (i + 1) * span) }))
  let done = 0, video = ''
  const found = await pool(parts, 4, async (p, i) => {
    const files = await sheets(src.scout, p.from, p.to - p.from, step, [5, 4, 312, 176], fdir, `p${i + 1}`)
    const near = (t: number) => t >= p.from && t <= p.to
    const prompt = [
      `Video: ${src.title} (${Math.round(src.duration)} seconds in all)`, src.about,
      `This part runs from ${Math.round(p.from)} to ${Math.round(p.to)} seconds. Sheets, with a frame every ${step} seconds: ${files.join(', ')}`,
      `Loud seconds: ${loudSpans(rms, p.from, p.to) || 'none'}`,
      src.replayed.some(near) ? `Most replayed by viewers (seconds): ${src.replayed.filter(near).join(', ')}` : '',
      src.comments.some(c => near(c.at)) ? `Viewer comments pointing here:\n${src.comments.filter(c => near(c.at)).sort((a, b) => b.likes - a.likes).slice(0, 12).map(c => `[${c.at}] ${c.text} (${c.likes} likes)`).join('\n')}` : '',
      `What is said:\n${transcriptLines(words.filter(w => w.start >= p.from && w.end <= p.to)) || (words.length ? '(no speech)' : '(not transcribed for this pass: go by the frames and the loud seconds)')}`,
    ].filter(Boolean).join('\n\n')
    let a: any = { moments: [] }
    try { a = await ask(scanSystem(o.focus, o.notes), prompt, SCAN_SCHEMA, { model: o.scanModel, effort: 'medium', files, cwd: fdir }) }
    catch (e: any) { emit({ t: 'warn', label: `Could not scan ${Math.round(p.from)}-${Math.round(p.to)} s (${e?.message ?? e}); carrying on with the rest.` }) }
    if (String(a.video ?? '').length > video.length) video = a.video // the fullest description any part gave
    emit({ t: 'step', step: 'scan', pct: Math.round(++done / parts.length * 100), label: `Scanning the video for moments (${done} of ${parts.length} parts)` })
    return (a.moments as Moment[]).filter(m => m.end > p.from && m.start < p.to)
  })
  return { video, moments: mergeMoments(found.flat(), src.duration) }
}

// Talk focus: the transcript alone points at the moments; the editor still looks at the frames.
const TALK_SYSTEM = `You pick the moments of a long video that work best as standalone vertical short clips (TikTok, Reels, Shorts).
You get a transcript with one line per sentence, each prefixed with its start time in seconds, and when available the loudest and most-replayed moments of the video.
${FOCUS.talk}
A moment starts at the timestamp of its first line and ends at the timestamp of the line after its last line. Moments must not overlap.
For each give: start, end, kind (usually talk, story, funny or reaction), what (one sentence on what is said and why it works) and strength 0-100 for how likely it is to hold a viewer to the end.
Also say in one line what the video is.`

// ---------- 4b. the editor: look closer, decide, cut ----------
const editSystem = (focus: string, notes: string, script: string): string => `You are the editor making one vertical short clip (TikTok, Reels, Shorts) out of a candidate moment from a long video.
You get image files: sheets of frames in time order (left to right, top row first), every frame stamped with its time in seconds, and one full frame. Read every file listed before you answer. You also get what is said (lines prefixed with their start second), the loud seconds, and what the first pass believed happens.
${notes}${GUIDE}
${FOCUS[focus]}
First decide whether the moment is real: go by what the frames actually show. If nothing notable is visible, set keep to false and still fill in the other fields briefly.
Then cut it. Viewers decide in the first one to three seconds whether to stay, and a clip that runs longer than its moment loses them, so:
- Open on the action or within two seconds of it. No slow lead-in.
- Make it the shortest clip that still feels complete. Most strong gameplay clips run 12 to 35 seconds; use more only when the story needs it, and never pad to reach a length.
- Every kill, hit, crash, glitch and the reaction to it plays at speed 1.
- Dead time inside the moment (hiding, healing, reloading behind cover, running across the map, looting, waiting, menus) is either cut out, by ending one segment and starting the next one later, or kept as its own segment at speed 2 to 4 when the viewer needs to see how the player got from one place to the next. Prefer cutting; speed up at most one or two bridges.
- When the moment is continuous, one segment is right. Do not cut for the sake of cutting, and never cut inside a sentence that matters.
- End one or two seconds after the payoff or the reaction to it.
- The finished clip (each segment's length divided by its speed, added up) must fit the length asked for. At most 6 segments, none shorter than 1.5 seconds, all inside the time range you were shown.
Return the segments in order, each with start and end in seconds of the video, a speed, and focus_x: where the main action sits horizontally in that segment, from 0 (left edge) to 1 (right edge). The clip is cropped to a tall 9:16 window centred there, so pick the place that keeps the subject in view for that segment; use 0.5 when the action is centred or moves around.
teaser: when the moment needs build-up before anything happens, open with a flash of the payoff: 1 to 2.5 seconds taken from inside one of your later segments. It is shown first, then the clip starts from its beginning. Give its start and end; set both to 0 when the clip already opens on action, and never use it where it would give away a surprise.
Score it 0-100 for how likely a stranger scrolling past is to stop and watch to the end: 90 and up is a one-in-a-million moment, 75 and up a clear highlight, 60 and up decent, below 50 is not worth posting. Give one sentence saying what happens and why it holds attention.
facecam: whether a streamer's camera picture is overlaid on the gameplay. If it is, give its box in the full frame as fractions of the frame: x and y of its top-left corner, then width w and height h, tight around the camera picture. If not, set found to false and the numbers to 0. Also give focus_x for the clip as a whole.
Write for the post:
- hook: at most 6 words, shown on screen for the first seconds (many people watch without sound). It names what is about to happen without giving the ending away.
- titles: four titles for the owner to choose from, best first. Each 20 to 60 characters, says what happened and names the game, and is true to the clip. Make them four different angles: a plain statement, a question or curiosity, the stakes or a number, and a lighter or funnier one.
- caption: one or two sentences for the post, and 3 to 6 hashtags without the # sign.
${script === 'roman'
  ? "Write all of these in the language spoken in the video but always in Roman (Latin) letters: for Hindi or Urdu write Roman Hindi/Urdu the way people type it (for example 'gaadi pe RPG maar di'), never Devanagari, Arabic or any other non-Latin script."
  : 'Write all of these in the language and script spoken in the video.'}`

const EDIT_SCHEMA = JSON.stringify({
  type: 'object', additionalProperties: false,
  required: ['keep', 'score', 'kind', 'reason', 'segments', 'teaser', 'focus_x', 'facecam', 'hook', 'titles', 'caption', 'hashtags'],
  properties: {
    keep: { type: 'boolean' }, score: { type: 'number' }, kind: { type: 'string', enum: KINDS }, reason: { type: 'string' },
    segments: { type: 'array', items: { type: 'object', required: ['start', 'end', 'speed', 'focus_x'], additionalProperties: false,
      properties: { start: { type: 'number' }, end: { type: 'number' }, speed: { type: 'number' }, focus_x: { type: 'number' } } } },
    teaser: { type: 'object', required: ['start', 'end'], additionalProperties: false, properties: { start: { type: 'number' }, end: { type: 'number' } } },
    focus_x: { type: 'number' },
    facecam: { type: 'object', required: ['found', 'x', 'y', 'w', 'h'], additionalProperties: false,
      properties: { found: { type: 'boolean' }, x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } } },
    hook: { type: 'string' }, titles: { type: 'array', items: { type: 'string' } }, caption: { type: 'string' }, hashtags: { type: 'array', items: { type: 'string' } },
  },
})

// A facecam box is usable only if it is a sane part of the frame.
const saneBox = (f: any): Box | null =>
  f?.found && f.w > 0.05 && f.h > 0.05 && f.w < 0.6 && f.h < 0.6 && f.x >= 0 && f.y >= 0 && f.x + f.w <= 1.001 && f.y + f.h <= 1.001
    ? { x: f.x, y: f.y, w: f.w, h: f.h } : null

// Make the editor's cut list safe: inside [lo, hi], in order, not overlapping, speeds of 1 or 2-4.
function cleanSegments(raw: any[], lo: number, hi: number): Cut[] {
  const unit = (x: unknown) => typeof x === 'number' && x >= 0 && x <= 1 ? { focus: x } : {}
  const segs: Cut[] = (raw ?? []).map(s => ({ start: Math.max(lo, Number(s.start)), end: Math.min(hi, Number(s.end)), speed: Number(s.speed) >= 1.5 ? Math.min(4, Number(s.speed)) : 1, ...unit(s.focus ?? s.focus_x) }))
    .filter(s => s.end - s.start >= 0.5).sort((a, b) => a.start - b.start) // a NaN time fails the test
  const out: Cut[] = []
  for (const s of segs) {
    const p = out.at(-1)
    if (!p || s.start >= p.end + 0.3) out.push(s)
    else if (s.speed === p.speed) p.end = Math.max(p.end, s.end) // touching at the same speed: one segment
    else if (s.end - p.end >= 0.5) out.push({ ...s, start: p.end })
  }
  return out.slice(0, 8)
}

// Bring the finished length into [min, max]: too long loses its tail, too short grows at both ends as far as [lo, hi] allows.
function fitLength(segs: Cut[], lo: number, hi: number, min: number, max: number): Cut[] {
  const out = segs.map(s => ({ ...s }))
  while (out.length && outLength(out) > max) {
    const last = out.at(-1)!, extra = (outLength(out) - max) * last.speed
    if (last.end - last.start - extra >= 1.5) { last.end -= extra; break }
    out.pop()
  }
  if (out.length && outLength(out) < min) {
    const need = min - outLength(out), first = out[0], last = out.at(-1)!
    const after = Math.min(need / 2, (hi - last.end) / last.speed)
    last.end += after * last.speed
    first.start -= Math.min(need - after, (first.start - lo) / first.speed) * first.speed
  }
  return out
}

// A flash of the payoff is worth showing first only if it comes from a kept, normal-speed stretch well after the clip's start.
function teaserOf(segs: Cut[], start: number, end: number): Cut | null {
  const home = segs.find(s => s.speed === 1 && start >= s.start - 0.3 && end <= s.end + 0.3)
  return home && start >= segs[0].start + 4 ? { start: Math.max(start, home.start), end: Math.min(end, home.end), speed: 1, ...(home.focus === undefined ? {} : { focus: home.focus }) } : null
}

let warnedSpeech = false
// Look closely at one moment and cut it. keep is false when the editor says there is nothing worth posting there.
async function edit(src: Source, m: Moment, i: number, words: Word[], exact: boolean, rms: number[], dir: string, o: Opts): Promise<Clip | null> {
  const fdir = path.join(dir, 'edit')
  mkdirSync(fdir, { recursive: true })
  const lo = Math.max(0, Math.floor(m.start - 8)), hi = Math.min(src.duration, Math.ceil(m.end + 5))
  const step = Math.max(1, Math.ceil((hi - lo) / 72)) // a frame a second, up to 8 sheets
  const [files, said] = await Promise.all([
    sheets(src.preview, lo, hi - lo, step, [3, 3, 512, 288], fdir, `m${i}`),
    exact ? Promise.resolve(words) : sliceWords(src, lo, hi, dir, `slice${i}`).catch(e => { if (!warnedSpeech) emit({ t: 'warn', label: `Could not transcribe (${e?.message ?? e}); captions may be missing or late.` }); warnedSpeech = true; return words }),
    runAsync('ffmpeg', [...Q, ...src.preview.pre, '-ss', String((m.start + m.end) / 2), '-i', src.preview.target, '-frames:v', '1', '-q:v', '3', path.join(fdir, `m${i}_full.jpg`)]),
  ])
  const prompt = [
    `Video: ${src.title}`, src.about,
    `Candidate: ${m.start.toFixed(0)}-${m.end.toFixed(0)} s. The first pass called it "${m.kind}": ${m.what}`,
    `You are shown ${lo}-${hi} s, a frame every ${step} second${step > 1 ? 's' : ''}: ${files.join(', ')}. Full frame: m${i}_full.jpg`,
    `The finished clip must be ${o.min} to ${o.max} seconds long.`,
    `Loud seconds: ${loudSpans(rms, lo, hi) || 'none'}`,
    `What is said:\n${transcriptLines(said.filter(w => w.start >= lo && w.end <= hi)) || '(no speech)'}`,
  ].filter(Boolean).join('\n\n')
  const a = await ask(editSystem(o.focus, o.notes, o.script), prompt, EDIT_SCHEMA, { model: o.model, effort: o.effort, files: [...files, `m${i}_full.jpg`], cwd: fdir })
  const t0 = Number(a.teaser?.start), t1 = Number(a.teaser?.end), flash = t1 - t0 >= 1 && t1 - t0 <= 3 ? t1 - t0 : 0
  const segments = fitLength(cleanSegments(a.segments, lo, hi), lo, hi, o.min - flash, o.max - flash)
  if (!segments.length) return null
  const f = Number(a.focus_x), focus = f >= 0 && f <= 1 ? f : 0.5
  const titles = ((a.titles ?? []) as unknown[]).map(t => String(t).trim()).filter(Boolean).slice(0, 5)
  return { keep: !!a.keep, start: segments[0].start, end: segments.at(-1)!.end, segments, teaser: flash ? teaserOf(segments, t0, t1) : null, length: outLength(segments) + flash, kind: a.kind,
    title: titles[0] ?? '', titles, hook: a.hook, caption: a.caption, hashtags: a.hashtags, score: a.score, reason: a.reason, focus, cam: saneBox(a.facecam), words: said }
}

// Best first, and no two clips made from the same stretch of video.
function pickClips(clips: Clip[], n: number): Clip[] {
  const kept: Clip[] = []
  for (const c of [...clips].sort((a, b) => b.score - a.score)) if (!kept.some(k => c.start < k.end && k.start < c.end)) kept.push(c)
  return kept.slice(0, n)
}

const NON_LATIN = /[^\u0000-ɏ -⁯]/ // any letter outside Latin and general punctuation

const ROMAN_SYSTEM = `You convert caption words into Roman (Latin) letters.
You get JSON: a list of clips, each a list of words in order. For every word return its index i and the romanized text t.
Write Hindi and Urdu the way people type them casually (Roman Hindi/Urdu). English loanwords get their normal English spelling (फैमिली -> family, गेम -> game).
Keep punctuation and digits. Words already in Latin letters stay unchanged. Never translate, merge, split or drop words.`

const ROMAN_SCHEMA = JSON.stringify({
  type: 'object', required: ['clips'], additionalProperties: false,
  properties: { clips: { type: 'array', items: { type: 'array', items: {
    type: 'object', required: ['i', 't'], additionalProperties: false, properties: { i: { type: 'integer' }, t: { type: 'string' } },
  } } } },
})

// Apply romanized text by index; a word the answer skipped keeps its original text.
function applyRoman(clips: Word[][], answer: { i: number; t: string }[][]): Word[][] {
  return clips.map((ws, c) => {
    const byIndex = new Map((answer[c] ?? []).map(x => [x.i, x.t]))
    return ws.map((w, i) => ({ ...w, text: byIndex.get(i)?.trim() || w.text }))
  })
}

async function romanize(clips: Word[][]): Promise<Word[][]> {
  if (!clips.some(ws => ws.some(w => NON_LATIN.test(w.text)))) return clips
  const answer = await ask(ROMAN_SYSTEM, JSON.stringify(clips.map(ws => ws.map(w => w.text))), ROMAN_SCHEMA, { model: DEFAULT_SCAN_MODEL, effort: 'low' }) // letter-for-letter work: the fast model is enough
  return applyRoman(clips, answer.clips)
}

// Move a boundary that lands inside a spoken word to that word's edge.
function snap(words: Word[], start: number, end: number): { start: number; end: number } {
  const s = words.find(w => w.start < start && start < w.end)
  const e = words.find(w => w.start < end && end < w.end)
  const r2 = (x: number) => Math.round(x * 100) / 100
  return { start: r2(s ? Math.max(0, s.start - 0.15) : start), end: r2(e ? e.end + 0.25 : end) }
}

// ---------- 5. render ----------
// x offset that centres a crop on the focus point without leaving the frame (ow = crop width)
const atFocus = (f: number): string => `'min(max(iw*${f.toFixed(3)}-ow/2,0),iw-ow)'`
// Each stretch is framed before the join, so labels carry the stretch's number k.
const blurBg = (k: number) => `split[la${k}][lb${k}];[la${k}]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=24:4[bg${k}];`
const LAYOUTS: Record<string, (f: number, k: number) => string> = {
  // the action fills the whole screen; the sides are cut
  crop: f => `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920:${atFocus(f)}:'(ih-oh)/2'`,
  // a square around the action, full width, over a blurred copy
  zoom: (f, k) => blurBg(k) + `[lb${k}]crop='min(iw,ih)':'min(iw,ih)':${atFocus(f)}:'(ih-oh)/2',scale=1080:1080[fg${k}];[bg${k}][fg${k}]overlay=(W-w)/2:(H-h)/2`,
  // the whole frame, small, over a blurred copy
  fit: (_f, k) => blurBg(k) + `[lb${k}]scale=1080:1920:force_original_aspect_ratio=decrease[fg${k}];[bg${k}][fg${k}]overlay=(W-w)/2:(H-h)/2`,
}
// Streamer's camera across the top, the gameplay around the action filling the rest.
const splitLayout = (b: Box, f: number, k: number): string =>
  `split[la${k}][lb${k}];[la${k}]crop=iw*${b.w.toFixed(4)}:ih*${b.h.toFixed(4)}:iw*${b.x.toFixed(4)}:ih*${b.y.toFixed(4)},scale=1080:608:force_original_aspect_ratio=increase,crop=1080:608[cam${k}];` +
  `[lb${k}]crop='min(iw,ih*1080/1312)':ih:${atFocus(f)}:0,scale=1080:1312[game${k}];[cam${k}][game${k}]vstack`

// auto: camera on top when one is visible in this clip, otherwise a full-screen crop on the action.
const pickLayout = (want: string, c: { cam: Box | null }): string =>
  want === 'auto' || (want === 'split' && !c.cam) ? (c.cam ? 'split' : 'crop') : want

// Emoji have no outline font, so the caption renderer draws them as empty boxes: keep them off the picture.
const plainText = (t: string): string => t.replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, '').replace(/\s+/g, ' ').trim()

// The stretches of the source the base video holds: each segment with MAX_DELAY seconds of spare video around it (so the editor
// can move the voice or the camera), overlapping ones joined at the midpoint between segments. at: where the part starts in the base.
type Part = { start: number; end: number; focus: number; at: number }
function baseParts(segs: Cut[], duration: number, focus: number): Part[] {
  const gap = 2 * MAX_DELAY, parts: Part[] = []
  let at = 0
  segs.forEach((s, i) => {
    const prev = segs[i - 1], next = segs[i + 1]
    const start = prev && s.start - prev.end <= gap ? (prev.end + s.start) / 2 : Math.max(0, s.start - MAX_DELAY)
    const end = next && next.start - s.end <= gap ? (s.end + next.start) / 2 : Math.min(duration, s.end + MAX_DELAY)
    parts.push({ start, end, focus: s.focus ?? focus, at }); at += end - start
  })
  return parts
}
// A source time -> the base video's clock (null when the base does not hold it).
const toBaseClock = (parts: Part[], t: number): number | null => { const p = parts.find(p => t >= p.start && t <= p.end); return p ? p.at + t - p.start : null }

// Two steps. The base: the parts read one by one, framed, joined, no text. Then the finish: the edit document picks the
// clip's pieces out of the base and adds captions, hook or title, and fast-forward marks; the in-app editor can change it later.
function render(src: Source, clip: Clip, words: Words, lang: string, dir: string, name: string, want: string, onVideo: string): string {
  const segs: Cut[] = clip.teaser ? [clip.teaser, ...clip.segments] : clip.segments, len = outLength(segs)
  const layout = pickLayout(want, clip), split = layout === 'split' && !!clip.cam
  const parts = baseParts(clip.segments, src.duration, clip.focus), n = parts.length
  const cut = (p: Part) => ['-ss', String(p.start), '-t', String(p.end - p.start)]
  const frame = (p: Part, k: number) => split ? splitLayout(clip.cam!, p.focus, k) : LAYOUTS[layout](p.focus, k)
  const chains = parts.map((p, i) => `[${i}:v]setpts=PTS-STARTPTS,fps=${src.fps},${frame(p, i)},setsar=1[v${i}];[${n + i}:a]aresample=48000[a${i}]`)
  run('ffmpeg', [...Q, ...parts.flatMap(p => [...src.video.pre, ...cut(p), '-i', src.video.target]), ...parts.flatMap(p => [...cut(p), '-i', src.audio]),
    '-filter_complex', `${chains.join(';')};${parts.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${n}:v=1:a=1[vo][ca];[ca]loudnorm=I=-14:TP=-1.5:LRA=11[ao]`,
    '-map', '[vo]', '-map', '[ao]', ...h264Codec('14M'), '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', `${name}.base.mp4`], { cwd: dir })

  const r3 = (x: number) => Math.round(x * 1000) / 1000
  const doc = { ...defaultDoc(len, lang), camBand: split ? 608 / 1920 : 0,
    pieces: segs.map(s => { const b = toBaseClock(parts, s.start)!; return { start: r3(b), end: r3(b + s.end - s.start), speed: s.speed } }) }
  const top = split ? 0.35 : 0.16 // in split, text sits just under the camera
  if (onVideo === 'title' && plainText(clip.title)) doc.texts.push(newText(0, len, { id: 'title', text: wrapText(plainText(clip.title).toUpperCase(), 22), end: len, y: top, size: 54,
    ...TEXT_STYLES['Black on white plate'], animIn: 'none', animOut: 'none' }))
  else if (onVideo !== 'none' && plainText(clip.hook)) doc.texts.push(newText(0, len, { id: 'hook', text: wrapText(plainText(clip.hook).toUpperCase(), 20), end: Math.min(3, len), y: top, size: 60,
    ...TEXT_STYLES['Black on white plate'], animIn: 'none', animOut: 'fade', animDur: 0.25 }))
  let t = 0
  for (const s of segs) {
    const d = (s.end - s.start) / s.speed
    if (s.speed > 1) doc.texts.push(newText(t, len, { text: `>> ${+s.speed.toFixed(1)}X`, end: t + d, x: 0.84, y: split ? 0.36 : 0.1, size: 54, outlineW: 5, animIn: 'none', animOut: 'none' }))
    t += d
  }
  // words on the base video's clock, like the pieces
  const onBase: Words = Object.fromEntries(Object.entries(words).map(([k, ws]) => [k, ws.flatMap(w => { const b = toBaseClock(parts, w.start); return b === null ? [] : [{ ...w, start: r3(b), end: r3(b + w.end - w.start) }] })]))
  writeFileSync(path.join(dir, `${name}.words.json`), JSON.stringify(onBase))
  writeFileSync(path.join(dir, `${name}.edit.json`), JSON.stringify(doc, null, 2))
  writeFileSync(path.join(dir, `${name}.ass`), buildAss(doc, clipWords(onBase[lang] ?? [], doc)))
  run('ffmpeg', exportArgs(`${name}.base.mp4`, doc, `${name}.ass`, `${name}.mp4`, src.fps, h264Codec('8M')), { cwd: dir }) // cwd = dir: bare file names need no escaping
  run('ffmpeg', [...Q, '-ss', '1', '-i', `${name}.mp4`, '-frames:v', '1', '-vf', 'scale=540:-2', '-q:v', '4', `${name}.jpg`], { cwd: dir }) // the still shown before the clip is played
  return layout
}

// --remake: make an earlier run's clips again from their saved choices (clips/clips.json: cuts, framing, titles), with this
// version's rendering and captions. Edits made in the editor are replaced.
async function remake(src: Source, dir: string, clipsDir: string, o: Opts): Promise<void> {
  const clips = (JSON.parse(readFileSync(path.join(clipsDir, 'clips.json'), 'utf8')) as (Clip & { file: string; layout: string; onVideo?: string })[])
    .filter(c => c.segments?.length) // records from before clips kept their cuts cannot be made again
    .map(c => ({ ...c, focus: c.focus ?? 0.5, hook: c.hook ?? '', title: c.title ?? '', cam: c.cam ?? null, teaser: c.teaser ?? null }))
  emit({ t: 'step', step: 'captions', label: 'Transcribing the clips again' })
  const native: Word[][] = []
  for (const [i, c] of clips.entries()) native.push(await sliceWords(src, c.start, c.end, dir, `remake${i + 1}`)
    .catch(() => (src.captions ?? []).filter(w => w.start >= c.start - 2 && w.end <= c.end + 2)))
  const roman = o.script === 'roman' ? await romanize(native) : null
  clips.forEach((c, i) => {
    emit({ t: 'step', step: 'render', index: i + 1, total: clips.length, label: `Making clip ${i + 1} of ${clips.length} again` })
    const name = c.file.replace(/\.mp4$/, '')
    rmSync(path.join(clipsDir, `${name}.orig.json`), { force: true }) // "Back to Clipper's version" now means this version
    const layout = render(src, { ...c, words: [] }, { native: native[i], ...(roman ? { roman: roman[i] } : {}) }, roman ? 'roman' : 'native', clipsDir, name, c.layout, c.onVideo ?? o.onVideo)
    emit({ t: 'clip', index: i + 1, total: clips.length, ...c, layout })
  })
  emit({ t: 'done', dir: clipsDir, label: `Done: ${clipsDir}` })
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || 'clip'

// ---------- main ----------
async function main(): Promise<void> {
  const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
    clips: { type: 'string', default: '5' }, layout: { type: 'string', default: 'auto' }, focus: { type: 'string', default: 'gameplay' },
    model: { type: 'string', default: DEFAULT_MODEL }, effort: { type: 'string', default: 'medium' }, 'scan-model': { type: 'string', default: DEFAULT_SCAN_MODEL },
    brief: { type: 'string' }, 'on-video': { type: 'string', default: 'hook' }, browser: { type: 'string', default: '' }, lang: { type: 'string', default: 'auto' }, min: { type: 'string', default: '20' }, max: { type: 'string', default: '60' }, dir: { type: 'string' },
    'live-minutes': { type: 'string', default: '10' }, quality: { type: 'string', default: 'best' }, script: { type: 'string', default: 'roman' }, fill: { type: 'boolean', default: false }, json: { type: 'boolean', default: false }, selftest: { type: 'boolean', default: false },
    remake: { type: 'boolean', default: false }, again: { type: 'boolean', default: false }, 'skip-old': { type: 'boolean', default: false },
  } })
  if (v.selftest) return selftest()
  jsonOut = v.json
  const input = positionals[0]
  if (!input || !['auto', 'split', ...Object.keys(LAYOUTS)].includes(v.layout) || !(v.focus in FOCUS)) {
    console.error('Usage: node src/pipeline.ts <url|file> [--clips 5] [--focus gameplay|talk] [--brief <brief.json>] [--on-video hook|title|none] [--layout auto|split|fit|zoom|crop] [--model opus] [--effort medium] [--scan-model sonnet] [--browser brave] [--fill] [--lang auto] [--min 20] [--max 60] [--dir <folder>] [--live-minutes 10] [--script roman|native] [--json]')
    process.exit(2)
  }
  const b: Brief = { kinds: [], tone: '', subject: '', instructions: '', playbook: '', from: 0, to: 0, ...(v.brief && existsSync(v.brief) ? JSON.parse(readFileSync(v.brief, 'utf8')) : {}) }
  const o: Opts = { n: Number(v.clips), min: Number(v.min), max: Number(v.max), focus: v.focus, model: v.model, effort: v.effort, scanModel: v['scan-model'], script: v.script,
    notes: briefText(b), from: Number(b.from) || 0, to: Number(b.to) || 0, onVideo: v['on-video'] }
  const dir = path.resolve(v.dir ?? path.join(HOME, 'out', createHash('sha1').update(input).digest('hex').slice(0, 10)))
  const clipsDir = path.join(dir, 'clips')
  mkdirSync(clipsDir, { recursive: true })

  const src = await openSource(input, dir, Number(v['live-minutes']), v.browser ? ['--cookies-from-browser', v.browser] : [], /^(best|\d+)$/.test(v.quality) ? v.quality : 'best')
  if (v.lang !== 'auto') src.lang = v.lang
  if (v.remake) return remake(src, dir, clipsDir, o)
  // --again: a fresh look at a video that already has clips (other instructions, minutes or count). Its clips stay in
  // clips.json; the new ones are numbered after them. --skip-old leaves out moments an old clip already covers.
  const old: { file: string; start: number; end: number }[] = v.again && existsSync(path.join(clipsDir, 'clips.json')) ? JSON.parse(readFileSync(path.join(clipsDir, 'clips.json'), 'utf8')) : []
  const first = Math.max(0, ...old.map(c => parseInt(c.file) || 0))
  const taken = (a: number, b: number) => v['skip-old'] && old.some(c => a < c.end && b > c.start)
  let words = src.captions ?? []
  // Talk videos are chosen from the words, so they need the whole transcript. Gameplay is chosen from the picture: only the
  // moments looked at closely are transcribed, which saves minutes on a video without captions.
  const exact = !src.captions && o.focus === 'talk'
  if (exact) {
    emit({ t: 'step', step: 'transcribe', label: 'Transcribing the whole video' })
    words = await whisper(src.wav, src.lang, true)
  }
  const rms = loudness(src.wav)
  const range = (w: Word) => w.start >= o.from && (!o.to || w.end <= o.to)

  let found: { video: string; moments: Moment[] }
  const momentsFile = path.join(dir, 'moments.json') // also lets a run that failed later pick up without scanning again
  if (existsSync(momentsFile) && !v.again) found = JSON.parse(readFileSync(momentsFile, 'utf8'))
  else if (o.focus === 'talk') {
    emit({ t: 'step', step: 'scan', label: 'Reading the transcript for the best moments' })
    const top = rms.map((x, i) => [x, i]).sort((a, b) => b[0] - a[0]).slice(0, 15).map(x => x[1]).sort((a, b) => a - b)
    const a = await ask(o.notes + TALK_SYSTEM, [`Video: ${src.title} (${Math.round(src.duration)} seconds)`, src.about, `Pick up to ${o.n * 2} moments, each ${o.min} to ${o.max} seconds long.`,
      src.replayed.length ? `Most-replayed moments (seconds): ${src.replayed.join(', ')}` : '', `Loudest seconds: ${top.join(', ')}`,
      `Transcript:\n${transcriptLines(words.filter(range)) || '(no speech detected)'}`].filter(Boolean).join('\n\n'), SCAN_SCHEMA, { model: o.model, effort: o.effort })
    found = { video: a.video, moments: mergeMoments(a.moments, src.duration) }
  } else {
    emit({ t: 'step', step: 'scan', pct: 0, label: 'Scanning the video for moments' })
    found = await scan(src, words, rms, dir, o)
  }
  writeFileSync(momentsFile, JSON.stringify(found, null, 2))
  found.moments = found.moments.filter(m => !taken(m.start, m.end))
  if (!found.moments.length) throw new Error(old.length ? 'No new moment worth clipping was found; the ones found already have clips.' : 'No moment worth clipping was found in this video.')

  const cands = found.moments.slice(0, Math.min(o.n * 2, o.n + 5)) // spares, because the closer look rejects some
  let checked = 0
  emit({ t: 'step', step: 'edit', pct: 0, label: `Looking closely at the ${cands.length} strongest moments` })
  const edited = await pool(cands, 4, async (m, i) => {
    let c: Clip | null = null
    try { c = await edit(src, m, i + 1, words, exact, rms, dir, o) }
    catch (e: any) { emit({ t: 'warn', label: `Could not check the moment at ${Math.round(m.start)} s (${e?.message ?? e}).` }) }
    emit({ t: 'step', step: 'edit', pct: Math.round(++checked / cands.length * 100), label: `Looking closely at the strongest moments (${checked} of ${cands.length})` })
    return c
  })
  // kept for answering "why was this moment not chosen": every candidate with the editor's verdict
  writeFileSync(path.join(dir, 'verdicts.json'), JSON.stringify(cands.map((m, i) => ({ moment: m, verdict: edited[i] && { ...edited[i], words: undefined } })), null, 2))
  const fresh = edited.map(c => c && !taken(c.segments[0]?.start ?? c.start, c.segments.at(-1)?.end ?? c.end) ? c : null) // the closer look can widen a moment onto an old clip
  const real = fresh.filter((c): c is Clip => !!c?.keep), weak = fresh.filter((c): c is Clip => !!c && !c.keep)
  // --fill: make up the number with the best of what the editor turned down; their low scores say what they are
  const picks = pickClips(v.fill ? [...real, ...weak.map(c => ({ ...c, score: Math.min(c.score, 49) }))] : real, o.n)
  if (!picks.length) throw new Error('None of the moments held up on a closer look: nothing in this video is worth posting. To get clips anyway, tick "Always make that many clips".')
  const passed = picks.filter(c => c.keep).length
  if (passed < o.n) emit({ t: 'warn', label: `${passed === 0 ? 'No moment' : `Only ${passed} moment${passed > 1 ? 's' : ''}`} in this video held up when checked against the frames${picks.length > passed ? `; the other ${picks.length - passed} clip${picks.length - passed > 1 ? 's are' : ' is'} weaker, made because you asked for a fixed number` : ''}.` })

  emit({ t: 'step', step: 'captions', label: 'Writing the captions' })
  const native = picks.map(p => p.words)
  const roman = o.script === 'roman' ? await romanize(native) : null

  const done: unknown[] = [...old]
  picks.forEach((p, i) => {
    emit({ t: 'step', step: 'render', index: i + 1, total: picks.length, label: `Making clip ${i + 1} of ${picks.length}` })
    // no cut lands inside a spoken word
    const segments = cleanSegments(p.segments.map(s => ({ ...s, ...(s.speed === 1 ? snap(native[i], s.start, s.end) : {}) })), 0, src.duration)
    const { words: _said, ...rest } = p
    const c = { ...rest, segments, start: segments[0].start, end: segments.at(-1)!.end, length: Math.round((outLength(segments) + (p.teaser ? p.teaser.end - p.teaser.start : 0)) * 10) / 10 }
    const name = `${String(first + i + 1).padStart(2, '0')}-${slug(c.title)}`
    const layout = render(src, { ...c, words: [] }, { native: native[i], ...(roman ? { roman: roman[i] } : {}) }, roman ? 'roman' : 'native', clipsDir, name, v.layout, o.onVideo)
    done.push({ file: `${name}.mp4`, layout, ...c })
    writeFileSync(path.join(clipsDir, 'clips.json'), JSON.stringify(done, null, 2))
    emit({ t: 'clip', index: i + 1, total: picks.length, file: `${name}.mp4`, layout, ...c })
  })
  emit({ t: 'done', dir: clipsDir, video: found.video, label: `Done: ${clipsDir}` })
}

function selftest(): void {
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)
  const w: Word[] = [{ start: 0, end: 0.4, text: 'hello' }, { start: 0.5, end: 0.9, text: 'big' }, { start: 1, end: 1.4, text: 'world' },
    { start: 1.5, end: 2, text: 'again' }, { start: 5, end: 5.5, text: '{x}' }]
  const s = snap(w, 0.7, 1.2); near(s.start, 0.35); near(s.end, 1.65) // both inside a word: widened
  assert.deepEqual(snap(w, 3, 4), { start: 3, end: 4 }) // in silence: untouched
  assert.equal(transcriptLines(w.slice(0, 3)), '[0.0] hello big world')
  const parts = baseParts([{ start: 5, end: 20, speed: 1 }, { start: 30, end: 40, speed: 2, focus: 0.3 }, { start: 100, end: 110, speed: 1 }], 115, 0.5)
  assert.deepEqual(parts, [{ start: 0, end: 25, focus: 0.5, at: 0 }, { start: 25, end: 50, focus: 0.3, at: 25 }, { start: 90, end: 115, focus: 0.5, at: 50 }]) // 10 s spare around each, close ones joined
  assert.deepEqual([toBaseClock(parts, 30), toBaseClock(parts, 100), toBaseClock(parts, 70)], [30, 60, null])
  const tok = (text: string, ms: number, dtw: number) => ({ text, offsets: { from: ms, to: ms }, t_dtw: dtw })
  assert.deepEqual(parseWhisper({ transcription: [
    { offsets: { from: 0, to: 6000 }, text: ' What the hell?!', tokens: [tok('[_BEG_]', 0, -1), tok(' What', 750, 460), tok(' the', 1960, 492), tok(' hell', 3430, 536), tok('?!', 5400, 570), tok('[_TT_300]', 6000, -1)] },
    { offsets: { from: 6000, to: 7000 }, text: ' [MUSIC]', tokens: [tok(' [', 6000, 600), tok('MUS', 6000, 610), tok('IC', 6000, 620), tok(']', 6000, 630)] },
    { offsets: { from: 7000, to: 9000 }, text: ' hi there', tokens: [] }, { offsets: { from: 9000, to: 9500 }, text: ' -', tokens: [tok(' -', 9000, 900)] }] }),
    [{ text: 'What', start: 4.6, end: 4.92 }, { text: 'the', start: 4.92, end: 5.36 }, { text: 'hell?!', start: 5.36, end: 6 }, // DTW times; the last word ends with its segment
      { text: 'hi', start: 7, end: 8 }, { text: 'there', start: 8, end: 9 }]) // [MUSIC] dropped; no tokens: spread evenly
  assert.deepEqual(parseJson3({ events: [{ tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'one' }, { utf8: ' two', tOffsetMs: 500 }] }, { tStartMs: 3000, segs: [{ utf8: '\n' }] }] }),
    [{ start: 1, end: 1.5, text: 'one' }, { start: 1.5, end: 3, text: 'two' }])
  const rom = applyRoman([[{ start: 0, end: 1, text: 'गाड़ी' }, { start: 1, end: 2, text: 'पर' }]], [[{ i: 0, t: 'gaadi' }]])
  assert.deepEqual(rom[0].map(x => x.text), ['gaadi', 'पर']) // a skipped index keeps its original word
  assert.ok(NON_LATIN.test('गाड़ी') && !NON_LATIN.test('café, “ok” – 1!'))
  assert.equal(pickLayout('auto', { cam: { x: 0, y: 0, w: 0.2, h: 0.2 } }), 'split') // camera seen: camera on top
  assert.equal(pickLayout('auto', { cam: null }), 'crop')   // no camera: full-screen crop
  assert.equal(formatFor('best'), 'bv*+ba/b'); assert.equal(formatFor('1440'), 'bv*[height<=1440]+ba/b[height<=1440]/b')
  assert.equal(pickLayout('split', { cam: null }), 'crop')  // split asked for but no camera
  assert.equal(pickLayout('zoom', { cam: { x: 0, y: 0, w: 0.2, h: 0.2 } }), 'zoom')  // an explicit choice wins
  assert.deepEqual(saneBox({ found: true, x: 0.78, y: 0.02, w: 0.2, h: 0.25 }), { x: 0.78, y: 0.02, w: 0.2, h: 0.25 })
  assert.equal(saneBox({ found: true, x: 0.9, y: 0, w: 0.3, h: 0.3 }), null) // runs off the frame
  assert.equal(saneBox({ found: false, x: 0, y: 0, w: 0, h: 0 }), null)
  // clues
  assert.deepEqual(stamps('lol 8:20 and 1:02:05, not 12:345 or v1:2'), [500, 3725])
  const rms = Array.from({ length: 100 }, (_, i) => [10, 11, 12, 50].includes(i) ? 900 : 100)
  assert.equal(loudSpans(rms, 0, 100), '10-12, 50')
  assert.equal(loudSpans(rms, 11, 40), '11-12') // only the part asked about
  const m = (start: number, end: number, strength: number): Moment => ({ start, end, strength, kind: 'other', what: '' })
  const merged = mergeMoments([m(100, 160, 70), m(110, 150, 90), m(155, 200, 60), m(500, 501, 99), m(NaN, 9, 99), m(900, 2000, 50)], 1000)
  assert.deepEqual(merged.map(k => [k.start, k.end]), [[110, 150], [155, 200], [900, 1000]]) // duplicate loses to the stronger, too-short and NaN dropped, end clamped
  // the cut list
  const cut = cleanSegments([{ start: 30, end: 40, speed: 1 }, { start: 10, end: 20, speed: 1.2 }, { start: 19, end: 26, speed: 3 }, { start: 39, end: 45, speed: 1 }, { start: 5, end: 'x', speed: 1 }, { start: 50, end: 500, speed: 9 }], 8, 60)
  assert.deepEqual(cut, [{ start: 10, end: 20, speed: 1 }, { start: 20, end: 26, speed: 3 }, { start: 30, end: 45, speed: 1 }, { start: 50, end: 60, speed: 4 }]) // sorted, overlap trimmed, same-speed neighbours joined, speeds and range clamped
  near(outLength(cut), 10 + 2 + 15 + 2.5)
  assert.deepEqual(cleanSegments([{ start: 10, end: 20, speed: 1, focus_x: 0.3 }, { start: 30, end: 40, speed: 1, focus_x: 7 }], 0, 60), [{ start: 10, end: 20, speed: 1, focus: 0.3 }, { start: 30, end: 40, speed: 1 }]) // a sane focus is kept, a wild one dropped
  assert.deepEqual(teaserOf(cut, 40, 42), { start: 40, end: 42, speed: 1 })  // a flash from a later normal-speed stretch
  assert.equal(teaserOf(cut, 11, 13), null)   // too near the start to be worth it
  assert.equal(teaserOf(cut, 22, 24), null)   // inside the fast-forward
  assert.equal(teaserOf(cut, 27, 29), null)   // inside what was cut out
  const brief = briefText({ kinds: ['clutch', 'made-up'], tone: 'hype', subject: '', instructions: 'Only fights at the bridge', playbook: 'Short clips win', from: 0, to: 0 })
  assert.ok(brief.indexOf('clutch moments') < brief.indexOf('Only fights at the bridge') && brief.indexOf('Only fights at the bridge') < brief.indexOf('Short clips win') && brief.includes('made-up')) // kinds, then instructions, then what was learned
  assert.equal(briefText({ kinds: [], tone: '', subject: '', instructions: '', playbook: '', from: 0, to: 0 }), '')
  assert.equal(plainText('GTA 6 mein  chori 😂🔥 | wow'), 'GTA 6 mein chori | wow')
  assert.ok(LAYOUTS.zoom(0.5, 3).includes('[bg3][fg3]overlay') && splitLayout({ x: 0, y: 0, w: 0.2, h: 0.2 }, 0.5, 1).includes('[cam1][game1]vstack')) // labels are per stretch, so joined stretches do not collide
  const long = fitLength([{ start: 0, end: 50, speed: 1 }, { start: 60, end: 90, speed: 1 }, { start: 100, end: 101, speed: 1 }], 0, 200, 20, 60)
  assert.deepEqual(long, [{ start: 0, end: 50, speed: 1 }, { start: 60, end: 70, speed: 1 }]) // tail trimmed to 60 s
  const short = fitLength([{ start: 100, end: 110, speed: 1 }], 97, 130, 20, 60)
  assert.deepEqual(short, [{ start: 97, end: 115, speed: 1 }]) // grown both ways; the start is held by the range shown, so 18 s
  const c = (start: number, end: number, score: number) => ({ start, end, score }) as Clip
  assert.deepEqual(pickClips([c(0, 30, 50), c(20, 50, 90), c(60, 90, 70), c(100, 130, 10)], 2).map(k => k.score), [90, 70]) // overlap loser dropped, best two kept
  console.log('selftest ok')
}

main().catch(e => {
  if (jsonOut) process.stdout.write(JSON.stringify({ t: 'error', message: String(e?.message ?? e) }) + '\n')
  else console.error(`Error: ${e?.message ?? e}`)
  process.exit(1)
})
