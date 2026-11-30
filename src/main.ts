// Clipper main process: window, settings, jobs (the pipeline as a child process), terminal, accounts, posting queue.
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron'
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline as pump } from 'node:stream/promises'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import * as pty from 'node-pty'
import * as pub from './publish.ts'
import type { Platform, Route } from './publish.ts'
import * as ins from './insights.ts'
import type { PostRec } from './insights.ts'
import { ask, CURATED_MODELS, DEFAULT_MODEL, DEFAULT_SCAN_MODEL, listGeminiModels, testGeminiKey } from './gemini.ts'
import { buildAss, cleanDoc, clipWords, DEFAULT_CODEC, defaultDoc, exportArgs, newText, outLength, TEXT_STYLES, wrapText, type EditDoc, type Word, type Words } from './edit.ts'

app.setName('Clipper')
const WIN = process.platform === 'win32'
const DATA = app.getPath('userData')
const JOBS = path.join(DATA, 'jobs'), MODELS = path.join(DATA, 'models'), POSTS = path.join(DATA, 'posts'), BIN = path.join(DATA, 'bin')
const FILES = { settings: path.join(DATA, 'settings.json'), queue: path.join(DATA, 'queue.json'), usage: path.join(DATA, 'usage.jsonl'), posts: path.join(DATA, 'posts.json') }
for (const d of [JOBS, MODELS, POSTS, BIN]) mkdirSync(d, { recursive: true })
const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone

// A desktop-launched app can have a bare PATH; add common tool folders for Windows and macOS.
const EXTRA_PATHS = WIN ? [
  BIN,
  path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links'),
  path.join(os.homedir(), 'scoop', 'shims'),
  'C:\\ProgramData\\chocolatey\\bin',
  'C:\\ffmpeg\\bin',
] : ['/opt/homebrew/opt/ffmpeg-full/bin', '/usr/local/opt/ffmpeg-full/bin', '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')]
const PATH = [...EXTRA_PATHS, process.env.PATH ?? ''].filter(Boolean).join(path.delimiter)
const childEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  for (const k of Object.keys(extra)) if (extra[k] === undefined) delete env[k]
  return env
}

const readJson = <T>(file: string, fallback: T): T => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback } }
const writeJson = (file: string, value: unknown): void => { writeFileSync(file + '.tmp', JSON.stringify(value, null, 2)); renameSync(file + '.tmp', file) } // never leaves a half-written file

let win: BrowserWindow | null = null
const send = (channel: string, ...args: unknown[]): void => { if (win && !win.isDestroyed()) win.webContents.send(channel, ...args) }

// ---------- settings ----------
const MODEL_FILES = [
  { file: 'ggml-large-v3-turbo-q5_0.bin', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin', label: 'Speech model (574 MB)' },
  { file: 'ggml-silero-v5.1.2.bin', url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin', label: 'Silence detector (1 MB)' },
]
// One place a clip can be posted to. Several accounts may share a platform: one per niche, for example.
type Account = { id: string; name: string; platform: Platform; route: Route; niche: string; enabled: boolean
  times: string // posting slots on this Mac's clock, "12:00, 18:00"
  timezone: string; country: string // where the audience lives; used for timing advice
  upProfile: string; upPageId: string // Upload-Post: the profile this account is connected under, and the Facebook Page when there are several
  direct?: { name: string; pageId?: string; pages?: { id: string; name: string; igId?: string; igName?: string }[] } // set once connected with the owner's developer app
  insight?: ins.AccountInsight }
const DEFAULT_TIMES: Record<Platform, string> = { youtube: '12:00, 18:00', tiktok: '13:00, 20:00', instagram: '12:30, 19:00', facebook: '11:00, 17:00' }
const NAMES: Record<Platform, string> = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook' }
const newAccount = (platform: Platform, o: Partial<Account> = {}): Account => ({ id: randomBytes(4).toString('hex'), name: `${NAMES[platform]} (Gaming)`, platform, route: 'uploadpost', niche: 'Gaming', enabled: true,
  times: DEFAULT_TIMES[platform], timezone: LOCAL_TZ, country: '', upProfile: 'clipper', upPageId: '', ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) })

const DEFAULTS = {
  gemini: { model: DEFAULT_MODEL, effort: 'medium', scanModel: DEFAULT_SCAN_MODEL },
  defaults: { clips: 5, min: 20, max: 60, layout: 'auto', script: 'roman', liveMinutes: 10, quality: 'best', focus: 'gameplay', lookFor: '', niche: 'Gaming', fill: false,
    kinds: [] as string[], tone: '', subject: '', onVideo: 'hook', fromMin: 0, toMin: 0 }, // kinds, tone, subject, lookFor: the owner's brief; fromMin, toMin: only look in that stretch (0 = all)
  auto: { schedule: false, minScore: 80 },
  apps: { google: '', tiktok: '', meta: '' } as Record<pub.Provider, string>, // client id / client key / app id
  accounts: [] as Account[],
  playbooks: {} as Record<string, string>, // per niche: what has worked with that audience; handed to the clip finder
  stats: { browser: '' }, // read video sites as this browser's signed-in user: for YouTube's "confirm you're not a bot" wall, and for Instagram and Facebook numbers
  secrets: {} as Record<string, string>, // values encrypted by the OS credential store (Windows DPAPI / macOS Keychain), base64
}
type Settings = typeof DEFAULTS
const SECRET_NAME = /^(geminiKey|uploadPostKey|googleSecret|tiktokSecret|metaSecret|acct\.[a-f0-9]+\.(refresh|user|pages))$/

function loadSettings(): Settings {
  const s = readJson<any>(FILES.settings, {})
  const merged: any = structuredClone(DEFAULTS)
  for (const k of Object.keys(DEFAULTS) as (keyof Settings)[]) {
    const v = s[k]
    if (Array.isArray(merged[k])) merged[k] = Array.isArray(v) ? v : []
    else if (v && typeof v === 'object' && !Array.isArray(v)) merged[k] = { ...merged[k], ...v }
  }
  // Settings from before accounts could be many per platform: one account per platform, keeping its route and times.
  if (!Array.isArray(s.accounts)) merged.accounts = pub.PLATFORMS.map(p => newAccount(p, { route: s.routes?.[p], times: s.schedule?.[p]?.times, enabled: s.schedule?.[p]?.enabled,
    upProfile: s.uploadPost?.profile, upPageId: s.uploadPost?.facebookPageId }))
  return merged
}
let settings = loadSettings()
const saveSettings = (): void => writeJson(FILES.settings, settings)
if (!Array.isArray(readJson<any>(FILES.settings, {}).accounts)) saveSettings() // keep the new accounts' ids from the first start on
const account = (id: string | null | undefined): Account | undefined => settings.accounts.find(a => a.id === id)

const secret = (name: string): string => {
  const v = settings.secrets[name]
  if (!v) return ''
  try { return safeStorage.decryptString(Buffer.from(v, 'base64')) } catch { return '' }
}
function setSecret(name: string, value: string): void {
  if (!SECRET_NAME.test(name)) throw new Error(`Unknown secret: ${name}`)
  if (value) settings.secrets[name] = safeStorage.encryptString(value).toString('base64')
  else delete settings.secrets[name]
  saveSettings()
}
// What the window may see: everything except secret values (only whether each is set).
const publicSettings = () => ({ ...settings, secrets: Object.fromEntries(Object.keys(settings.secrets).map(n => [n, true])) })

// While developing, pick the Gemini API key up from the project's .env once, without ever showing it.
function importDevKey(): void {
  if (app.isPackaged || settings.secrets.geminiKey) return
  const envText = existsSync('.env') ? readFileSync('.env', 'utf8') : ''
  const m = /^(?:GEMINI_API_KEY|GOOGLE_API_KEY)\s*=\s*["']?([^"'\r\n]+)/m.exec(envText)
  if (m) setSecret('geminiKey', m[1].trim())
}

// ---------- tools and models ----------
const pathExists = (p: string): boolean => !!lstatSync(p, { throwIfNoEntry: false })
const onPath = (bin: string): string | null => {
  const exts = WIN ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const d of PATH.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) { const p = path.join(d, bin + ext); if (pathExists(p)) return p }
  }
  return null
}

let cachedCodec: string[] | null = null
function h264Codec(bitrate = '8M'): string[] {
  if (cachedCodec) return cachedCodec.map(x => x === 'BITRATE' ? bitrate : x)
  if (!onPath('ffmpeg')) return [...DEFAULT_CODEC, '-pix_fmt', 'yuv420p']
  const candidates: string[][] = WIN
    ? [['-c:v', 'h264_nvenc', '-preset', 'p4', '-b:v', 'BITRATE'],
       ['-c:v', 'h264_amf', '-b:v', 'BITRATE'],
       ['-c:v', 'h264_qsv', '-b:v', 'BITRATE']]
    : process.platform === 'darwin'
      ? [['-c:v', 'h264_videotoolbox', '-profile:v', 'high', '-level:v', '4.2', '-b:v', 'BITRATE']]
      : []
  for (const args of candidates) {
    const r = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=64x64:d=0.1', '-frames:v', '1', ...args.map(x => x === 'BITRATE' ? '2M' : x), '-f', 'null', '-'], { env: childEnv(), windowsHide: true, timeout: 8000 })
    if (r.status === 0) { cachedCodec = args; return args.map(x => x === 'BITRATE' ? bitrate : x) }
  }
  cachedCodec = [...DEFAULT_CODEC, '-pix_fmt', 'yuv420p']
  return cachedCodec
}

function tools() {
  const ffmpeg = WIN ? !!onPath('ffmpeg') : !!(['/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg', '/usr/local/opt/ffmpeg-full/bin/ffmpeg'].find(existsSync) || onPath('ffmpeg'))
  return {
    platform: process.platform,
    winget: WIN && !!onPath('winget'),
    brew: !WIN && !!onPath('brew'),
    items: [
      { name: 'yt-dlp', wingetId: 'yt-dlp.yt-dlp', label: 'Video downloader (yt-dlp)', ok: !!onPath('yt-dlp'), required: true },
      { name: 'ffmpeg', wingetId: 'Gyan.FFmpeg', label: WIN ? 'Video toolkit with captions (ffmpeg)' : 'Video toolkit with captions (ffmpeg-full)', ok: ffmpeg, required: true },
      { name: 'whisper-cpp', wingetId: '', label: 'Local speech-to-text (whisper.cpp — optional, Gemini transcribes automatically)', ok: !!onPath('whisper-cli'), required: false },
    ],
    models: MODEL_FILES.map(m => ({ file: m.file, label: m.label, ok: existsSync(path.join(MODELS, m.file)), optional: true })),
    browsers: installedBrowsers(), browserBlocked: browserBlocked(),
  }
}

let downloading = false
async function downloadTo(url: string, dest: string, label: string): Promise<void> {
  const r = await fetch(url)
  if (!r.ok || !r.body) throw new Error(`Download failed (HTTP ${r.status}) for ${label}`)
  const total = Number(r.headers.get('content-length') ?? 0)
  let got = 0, last = 0
  const body = Readable.fromWeb(r.body as any)
  body.on('data', (c: Buffer) => { got += c.length; if (Date.now() - last > 300) { last = Date.now(); send('setup:progress', { label, pct: total ? Math.round(got / total * 100) : 0 }) } })
  await pump(body, createWriteStream(dest + '.part'))
  renameSync(dest + '.part', dest)
}

async function downloadModels(): Promise<void> {
  if (downloading) return
  downloading = true
  try {
    for (const m of MODEL_FILES) {
      const dest = path.join(MODELS, m.file)
      if (existsSync(dest)) continue
      await downloadTo(m.url, dest, m.label)
    }
    send('setup:progress', { label: 'Done', pct: 100, done: true })
  } finally { downloading = false }
}

async function installWinTools(): Promise<void> {
  if (!WIN || downloading) return
  downloading = true
  try {
    if (!onPath('yt-dlp')) {
      await downloadTo('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe', path.join(BIN, 'yt-dlp.exe'), 'Downloading yt-dlp')
    }
    if (!onPath('ffmpeg') || !onPath('ffprobe')) {
      const zip = path.join(BIN, 'ffmpeg.zip'), stage = path.join(BIN, 'ffmpeg-extract')
      await downloadTo('https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip', zip, 'Downloading ffmpeg')
      send('setup:progress', { label: 'Extracting ffmpeg', pct: 95 })
      rmSync(stage, { recursive: true, force: true })
      await sh('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -Path '${zip}' -DestinationPath '${stage}' -Force`], childEnv(), { timeout: 120_000 })
      const findExe = (dir: string, name: string): string | null => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name)
          if (e.isDirectory()) { const hit = findExe(p, name); if (hit) return hit }
          else if (e.name.toLowerCase() === name) return p
        }
        return null
      }
      for (const exe of ['ffmpeg.exe', 'ffprobe.exe']) {
        const hit = findExe(stage, exe)
        if (hit) copyFileSync(hit, path.join(BIN, exe))
      }
      rmSync(stage, { recursive: true, force: true })
      rmSync(zip, { force: true })
    }
    send('setup:progress', { label: 'Done', pct: 100, done: true })
  } finally { downloading = false }
}

const sh = (cmd: string, args: string[], env = childEnv(), o: { timeout?: number; cwd?: string } = {}): Promise<string> => new Promise((resolve, reject) =>
  execFile(cmd, args, { env, timeout: o.timeout ?? 60_000, cwd: o.cwd, maxBuffer: 1 << 26, windowsHide: true }, (e, out, err) => e ? reject(new Error((err || e.message).trim().split('\n').pop())) : resolve(out)))

// Clipper's Gemini API environment.
const geminiEnv = (): NodeJS.ProcessEnv => childEnv({ CLIPPER_HOME: DATA, CLIPPER_USAGE: FILES.usage, GEMINI_API_KEY: secret('geminiKey') })
const askGemini = (sys: string, prompt: string, schema: string, o: { model?: string; effort?: string; files?: string[]; cwd?: string } = {}): Promise<any> =>
  ask(sys, prompt, schema, { model: settings.gemini.model, effort: settings.gemini.effort, env: geminiEnv(), apiKey: secret('geminiKey'), ...o })

const apiError = (e: any): string => String(e?.message ?? e).slice(0, 220)

async function models() {
  const key = secret('geminiKey')
  if (!key) return { live: false, models: CURATED_MODELS }
  try { return { live: true, models: await listGeminiModels(key) } }
  catch (e: any) { return { live: false, models: CURATED_MODELS, error: apiError(e) } }
}

async function testKey(): Promise<{ ok: boolean; message: string }> {
  const key = secret('geminiKey')
  if (!key) return { ok: false, message: 'No key saved.' }
  try { return await testGeminiKey(key) }
  catch (e: any) { return { ok: false, message: apiError(e) } }
}

function usage(days: number | null) {
  const since = days === null ? 0 : days === 0 ? new Date().setHours(0, 0, 0, 0) : Date.now() - days * 86_400_000
  const api = { calls: 0, cost: 0, input: 0, output: 0 }
  let lines: string[] = []
  try { lines = readFileSync(FILES.usage, 'utf8').split('\n') } catch { /* no usage yet */ }
  for (const line of lines) {
    if (!line) continue
    try {
      const u = JSON.parse(line)
      if (new Date(u.ts).getTime() < since) continue
      api.calls++; api.cost += u.cost_usd ?? 0; api.input += u.input_tokens ?? 0; api.output += u.output_tokens ?? 0
    } catch { /* skip a damaged line */ }
  }
  return { api }
}

// ---------- signing in to video sites ----------
// YouTube sometimes refuses anonymous downloads from a network ("confirm you're not a bot"). Clipper can then fetch as the user of an
// installed browser, by reading that browser's cookies.
const WIN_BROWSER_DIRS: [string, string[]][] = [
  ['chrome', [path.join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/User Data')]],
  ['edge', [path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft/Edge/User Data')]],
  ['brave', [path.join(process.env.LOCALAPPDATA ?? '', 'BraveSoftware/Brave-Browser/User Data')]],
  ['firefox', [path.join(process.env.APPDATA ?? '', 'Mozilla/Firefox/Profiles')]],
]
const BROWSERS: [string, string][] = [['chrome', 'Google Chrome'], ['brave', 'Brave Browser'], ['firefox', 'Firefox'], ['edge', 'Microsoft Edge'], ['safari', 'Safari']]
const installedBrowsers = (): string[] => WIN
  ? WIN_BROWSER_DIRS.filter(([, dirs]) => dirs.some(d => d && existsSync(d))).map(([id]) => id)
  : BROWSERS.filter(([, appName]) => ['/Applications', path.join(os.homedir(), 'Applications'), '/System/Volumes/Preboot/Cryptexes/App/System/Applications']
    .some(d => existsSync(path.join(d, `${appName}.app`)))).map(b => b[0])
// macOS refuses other apps' data unless Clipper has Full Disk Access. On Windows cookies are readable unless the browser locks its DB.
const BROWSER_DATA: Record<string, string> = { chrome: 'Application Support/Google/Chrome', brave: 'Application Support/BraveSoftware/Brave-Browser', firefox: 'Application Support/Firefox',
  edge: 'Application Support/Microsoft Edge', safari: 'Containers/com.apple.Safari/Data/Library/Cookies' }
function browserBlocked(): boolean {
  if (WIN) return false
  const dir = BROWSER_DATA[settings.stats.browser]
  if (!dir) return false
  try { readdirSync(path.join(os.homedir(), 'Library', dir)); return false } catch { return true }
}
const usableBrowser = (): string => settings.stats.browser && !browserBlocked() ? settings.stats.browser : ''
const cookies = (): string[] => usableBrowser() ? ['--cookies-from-browser', usableBrowser()] : []

// ---------- jobs ----------
type ClipRec = { file: string; start: number; end: number; title: string; hook: string; caption: string; hashtags: string[]; score: number; reason: string; layout?: string; status: 'new' | 'approved' | 'rejected'
  kind?: string; length?: number; segments?: { start: number; end: number; speed: number }[]; rev?: number
  titles?: string[]; onVideo?: string } // rev goes up each time the editor saves, so the window reloads the file
type Job = { id: string; input: string; title: string; channel?: string; thumbnail?: string; createdAt: string; status: 'running' | 'done' | 'error' | 'cancelled'; niche?: string; video?: string; warnings?: string[]
  step?: string; label?: string; progress?: number | null; error?: string; options: Record<string, unknown>; clips: ClipRec[]
  liveGone?: boolean } // the live recording was deleted to save space: its clips cannot be made again (the stream's saved copy has other timing)
const jobs = new Map<string, Job>()
const running = new Map<string, ChildProcess>()
const jobDir = (id: string) => path.join(JOBS, id)
const clipPath = (jobId: string, file: string) => path.join(jobDir(jobId), 'clips', path.basename(file))
const saveJob = (j: Job): void => { writeJson(path.join(jobDir(j.id), 'job.json'), j); send('job:changed', j) }

function loadJobs(): void {
  for (const id of readdirSync(JOBS)) {
    const j = readJson<Job | null>(path.join(JOBS, id, 'job.json'), null)
    if (!j) continue
    if (j.status === 'running') { j.status = 'error'; j.error = 'Clipper was closed while this was running.' }
    jobs.set(j.id, j)
  }
  void (async () => { // clips made before stills existed: make their stills now, quietly
    for (const j of jobs.values()) for (const c of j.clips) {
      const mp4 = clipPath(j.id, c.file), jpg = mp4.replace(/\.mp4$/, '.jpg')
      if (existsSync(mp4) && !existsSync(jpg)) await makeStill(mp4).catch(() => {})
    }
  })()
}
const makeStill = (mp4: string): Promise<string> => sh('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-ss', '1', '-i', mp4, '-frames:v', '1', '-vf', 'scale=540:-2', '-q:v', '4', mp4.replace(/\.mp4$/, '.jpg')])

function startJob(input: string, o: Partial<Settings['defaults']> = {}): Job {
  const opts = { ...settings.defaults, ...o }
  const id = Date.now().toString(36) + randomBytes(2).toString('hex')
  const job: Job = { id, input, title: /^https?:/.test(input) ? input : path.basename(input), createdAt: new Date().toISOString(), status: 'running', label: 'Starting', options: opts, niche: opts.niche, clips: [] }
  mkdirSync(jobDir(id), { recursive: true })
  jobs.set(id, job)
  writeBrief(id, opts)
  runPipeline(job, [])
  return job
}
// What the owner asked for with this video, plus what has worked with this niche's audience so far.
const writeBrief = (id: string, opts: Settings['defaults']) => writeJson(path.join(jobDir(id), 'brief.json'), { kinds: opts.kinds ?? [], tone: opts.tone ?? '',
  subject: String(opts.subject ?? '').trim(), instructions: String(opts.lookFor ?? '').trim(), playbook: String(settings.playbooks[opts.niche] ?? '').trim(),
  from: (Number(opts.fromMin) || 0) * 60, to: (Number(opts.toMin) || 0) * 60 })

// Look through a video again with other options, from the files already downloaded. Its clips stay; new ones are added.
function scanAgain(id: string, o: Partial<Settings['defaults']> = {}, skipOld = true): Job {
  const job = jobs.get(id)
  if (!job || running.has(id)) throw new Error('That job is missing or still running.')
  if (job.liveGone) throw new Error('The live recording was deleted to save space, so this video cannot be scanned again.')
  const opts = { ...settings.defaults, ...job.options, ...o }
  Object.assign(job, { options: opts, niche: opts.niche, status: 'running', label: 'Starting', error: undefined, progress: null, warnings: [] })
  writeBrief(id, opts)
  writeJson(path.join(jobDir(id), 'clips', 'clips.json'), job.clips) // numbered after these, and kept in the list
  runPipeline(job, ['--again', ...(skipOld ? ['--skip-old'] : [])])
  return job
}

// Make a finished job's clips again with this version of Clipper: same moments, cuts and titles; new video, captions and spare footage for the editor's sync tools.
function remakeJob(id: string): Job {
  const job = jobs.get(id)
  if (!job || running.has(id)) throw new Error('That job is missing or still running.')
  if (job.liveGone) throw new Error('The live recording these clips came from was deleted to save space, so they cannot be made again. They can still be edited.')
  if (!job.clips.length) throw new Error('This job has no clips to make again.')
  writeJson(path.join(jobDir(id), 'clips', 'clips.json'), job.clips) // the job's own record (titles, title-on-video) is the one to follow
  Object.assign(job, { status: 'running', label: 'Starting', error: undefined, progress: null })
  runPipeline(job, ['--remake'])
  return job
}

function runPipeline(job: Job, extra: string[]): void {
  const id = job.id, opts = { ...settings.defaults, ...job.options }, brief = path.join(jobDir(id), 'brief.json'), remake = extra.includes('--remake'), before = job.clips.length
  const child = spawn(process.execPath, [path.join(__dirname, 'pipeline.cjs'), job.input, '--json', '--dir', jobDir(id),
    '--clips', String(opts.clips), '--min', String(opts.min), '--max', String(opts.max), '--layout', opts.layout, '--script', opts.script, '--focus', opts.focus === 'talk' ? 'talk' : 'gameplay',
    '--live-minutes', String(opts.liveMinutes), '--quality', String(opts.quality ?? 'best'), '--model', settings.gemini.model, '--effort', settings.gemini.effort, '--scan-model', settings.gemini.scanModel, '--brief', brief, '--on-video', ['hook', 'title', 'none'].includes(opts.onVideo) ? opts.onVideo : 'hook', '--browser', usableBrowser(), ...(opts.fill ? ['--fill'] : []), ...extra], {
    detached: !WIN, // on POSIX: its own process group so Cancel stops ffmpeg; on Windows: taskkill /T handles the tree without flashing a console
    windowsHide: true,
    env: { ...geminiEnv(), ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  running.set(id, child)
  let buf = '', tail = '', lastSent = 0
  child.stdout!.on('data', (d: Buffer) => {
    buf += d.toString()
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      let e: any
      try { e = JSON.parse(buf.slice(0, i)) } catch { continue }
      if (e.t === 'step') { job.step = e.step; job.label = e.label; job.progress = e.pct ?? null }
      else if (e.t === 'meta') { job.title = e.title ?? job.title; job.channel = e.channel; job.thumbnail = e.thumbnail }
      else if (e.t === 'warn') { job.label = e.label; (job.warnings ??= []).push(e.label) }
      else if (e.t === 'clip') {
        const { t, index, total, ...c } = e, at = remake ? job.clips.findIndex(x => x.file === c.file) : -1
        if (at >= 0) job.clips[at] = { ...job.clips[at], ...c, rev: (job.clips[at].rev ?? 0) + 1 } // re-made: keeps its status and posts
        else job.clips.push({ ...c, status: 'new' })
      }
      else if (e.t === 'error') { job.status = 'error'; job.error = explain(e.message, tail) }
      else if (e.t === 'done') { job.status = 'done'; job.video = e.video ?? job.video }
      saveJob(job)
    }
  })
  child.stderr!.on('data', (d: Buffer) => { // the tools' own output: keep the last line for errors, and read progress out of it
    const text = d.toString()
    tail = (tail + text).slice(-3000)
    const m = [...text.matchAll(/\[download\]\s+([\d.]+)%|progress\s*=\s*(\d+)%/g)].pop()
    if (m && Date.now() - lastSent > 500) { lastSent = Date.now(); job.progress = Math.round(Number(m[1] ?? m[2])); send('job:changed', job) }
  })
  child.on('exit', code => {
    running.delete(id)
    if (job.status === 'running') {
      job.status = 'error'
      job.error = code === 0 ? 'Stopped before finishing.' : (tail.trim().split(/[\r\n]+/).filter(Boolean).pop() ?? 'Stopped unexpectedly.').slice(0, 300)
    }
    job.progress = null
    saveJob(job)
    if (job.status === 'done' && settings.auto.schedule && !remake) {
      for (const c of job.clips.slice(before).filter(c => c.score >= settings.auto.minScore)) // only this run's clips { c.status = 'approved'; schedulePost(job.id, c.file, nicheAccounts(job.niche).map(a => a.id), 'slots') }
      saveJob(job)
    }
  })
  saveJob(job)
}

// ---------- storage ----------
// The big files a video leaves behind, in groups the owner can delete one by one. Never offered: the clips, their clean
// copies (*.base.mp4, which the editor, Title on video and the Sync delays work from), captions and records.
const PARTS: { key: string; label: string; has: (rel: string) => boolean }[] = [
  { key: 'download', label: 'Downloaded video', has: rel => /^(live\.mp4|audio\.src|video\.(mp4|download\..*))$/.test(rel) },
  { key: 'speech', label: 'Sound for transcribing', has: rel => /^[^/]+\.wav$/.test(rel) },
  { key: 'frames', label: 'Frames from scanning', has: rel => /^(scan|edit)\//.test(rel) },
  { key: 'backups', label: 'Old versions of clips', has: rel => /^clips-[^/]+\//.test(rel) },
]
function jobParts(id: string): { parts: { key: string; label: string; size: number; files: string[] }[]; kept: number } {
  const dir = jobDir(id), parts = PARTS.map(p => ({ key: p.key, label: p.label, size: 0, files: [] as string[] }))
  let kept = 0
  for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
    const st = statSync(path.join(dir, rel), { throwIfNoEntry: false })
    if (!st?.isFile()) continue
    const i = PARTS.findIndex(p => p.has(rel))
    if (i < 0) kept += st.size; else { parts[i].size += st.size; parts[i].files.push(rel) }
  }
  return { parts, kept }
}
const storageList = () => [...jobs.values()].filter(j => existsSync(jobDir(j.id))).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  .map(j => { const { parts, kept } = jobParts(j.id); return { id: j.id, title: j.title, createdAt: j.createdAt, status: j.status, clips: j.clips.length, kept,
    parts: parts.filter(p => p.size > 0).map(({ files, ...p }) => p) } })
// keys: which groups to delete. Permanent: the Trash would not free the space.
function deleteParts(id: string, keys: string[]) {
  const job = jobs.get(id)
  if (!job || !/^[a-z0-9]+$/.test(id)) throw new Error('That video no longer exists.')
  if (running.has(id) || job.status === 'running') throw new Error('Clipper is still working on this video. Wait for it to finish or cancel it first.')
  const dir = jobDir(id)
  for (const p of jobParts(id).parts.filter(p => keys.includes(p.key))) {
    if (p.files.includes('live.mp4')) job.liveGone = true
    for (const rel of p.files) rmSync(path.join(dir, rel), { force: true })
  }
  for (const e of readdirSync(dir, { withFileTypes: true })) // folders left empty
    if (e.isDirectory() && e.name !== 'clips' && !readdirSync(path.join(dir, e.name), { recursive: true }).length) rmSync(path.join(dir, e.name), { recursive: true, force: true })
  saveJob(job)
  return storageList()
}

// A tool's exit code says nothing useful: add what the tool itself said, and plain advice for the failure we know.
function explain(message: string, tail: string): string {
  if (/cookies database|Operation not permitted|could not (find|copy).*cookie|DPAPI/i.test(tail)) return WIN
    ? `Could not read ${settings.stats.browser || 'the browser'}'s cookies (close the browser or try Firefox/Edge if Chrome locks its cookie database).`
    : `macOS is not letting Clipper read ${settings.stats.browser || 'the browser'}'s saved sign-in. Give Clipper Full Disk Access in System Settings, Privacy & Security, then quit Clipper and open it again.`
  if (/not a bot/i.test(tail)) return 'YouTube is asking this network to sign in before it hands out videos. It does this after many downloads in a short time and usually stops by itself within a day. ' +
    (cookies().length ? `It refused even as your ${settings.stats.browser} user: check that you are signed in to YouTube in that browser.`
      : 'To carry on now, open Settings, Video sites, and choose a browser where you are signed in to YouTube.')
  const said = tail.split(/[\r\n]+/).filter(l => /^ERROR:/.test(l)).pop()
  return said ? `${message}. ${said.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '').slice(0, 240)}` : message
}

function cancelJob(id: string): void {
  const child = running.get(id), job = jobs.get(id)
  if (job && job.status === 'running') { job.status = 'cancelled'; job.label = 'Cancelled' }
  if (child?.pid) {
    if (WIN) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
    else { try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill() } }
  }
  if (job) saveJob(job)
}

// Videos for a topic: this week's most viewed, the newest, or what is live right now.
async function searchTopic(topic: string, kind: 'popular' | 'latest' | 'live') {
  const sp = { popular: 'CAMSBAgDEAE%3D', latest: 'CAISAhAB', live: 'EgJAAQ%3D%3D' }[kind]
  const out = await sh('yt-dlp', ['--flat-playlist', '-J', '--playlist-end', '20', `https://www.youtube.com/results?search_query=${encodeURIComponent(topic)}&sp=${sp}`])
  return ((JSON.parse(out).entries ?? []) as any[]).filter(e => e.id && e.title && (e.duration == null || e.duration >= 120)).map(e => ({ // skip Shorts and trailers
    id: e.id, url: `https://www.youtube.com/watch?v=${e.id}`, title: e.title, channel: e.channel ?? e.uploader ?? '', duration: e.duration ?? null,
    views: e.view_count ?? null, watching: e.concurrent_view_count ?? null, live: e.live_status === 'is_live', thumbnail: e.thumbnails?.at(-1)?.url ?? `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`,
  }))
}

// ---------- posting queue ----------
type QItem = { id: string; jobId: string; file: string; accountId: string; platform: Platform; route: Route; when: string | null
  status: 'waiting' | 'posting' | 'handed' | 'processing' | 'posted' | 'failed' | 'cancelled'
  title: string; caption: string; hashtags: string[]; remoteId?: string; url?: string; note?: string; error?: string; createdAt: string }
let queue: QItem[] = readJson<QItem[]>(FILES.queue, [])
const saveQueue = (): void => { writeJson(FILES.queue, queue); send('queue:changed', queue) }
const nicheAccounts = (niche?: string): Account[] => settings.accounts.filter(a => a.enabled && (!niche || a.niche === niche))

const upCreds = (a: Account): pub.UploadPostCreds => ({ apiKey: secret('uploadPostKey'), profile: a.upProfile, facebookPageId: a.upPageId || undefined })
const directPage = (a: Account) => a.direct?.pages?.find(p => p.id === a.direct!.pageId) ?? a.direct?.pages?.[0]
function metaCreds(a: Account): pub.MetaCreds {
  const page = directPage(a), tokens = JSON.parse(secret(`acct.${a.id}.pages`) || '{}')
  return { appId: settings.apps.meta, appSecret: secret('metaSecret'), userToken: secret(`acct.${a.id}.user`), pageId: page?.id ?? '', pageToken: tokens[page?.id ?? ''] ?? '', igUserId: page?.igId ?? '' }
}

// Why an account cannot post right now, or null if it can.
function notReady(a: Account): string | null {
  if (a.route === 'uploadpost') return !settings.secrets.uploadPostKey ? 'Add your Upload-Post API key below.' : !a.upProfile.trim() ? `Give ${a.name} an Upload-Post profile name.` : null
  if (!a.direct) return `${a.name} is not connected yet (Accounts).`
  if (a.platform === 'instagram' && !metaCreds(a).igUserId) return 'The connected Facebook Page has no Instagram professional account linked.'
  return null
}

function schedulePost(jobId: string, file: string, accountIds: string[], mode: 'now' | 'slots' | 'at', at?: string): QItem[] {
  const job = jobs.get(jobId), clip = job?.clips.find(c => c.file === file)
  if (!job || !clip) throw new Error('That clip no longer exists.')
  const made = accountIds.map(account).filter(a => !!a).map(a => {
    const taken = queue.filter(q => q.accountId === a.id && q.when && !['cancelled', 'failed'].includes(q.status)).map(q => q.when!)
    const when = mode === 'now' ? null : mode === 'at' ? at ?? null : pub.nextSlots(a.times.split(','), taken, 1)[0] ?? null
    const item: QItem = { id: randomBytes(6).toString('hex'), jobId, file: clipPath(jobId, file), accountId: a.id, platform: a.platform, route: a.route, when, status: 'waiting',
      title: clip.title, caption: clip.caption, hashtags: clip.hashtags, createdAt: new Date().toISOString() }
    queue.push(item)
    return item
  })
  saveQueue()
  void tick()
  return made
}

async function postItem(q: QItem): Promise<void> {
  const a = account(q.accountId)
  const blocked = !a ? 'The account this was scheduled for has been removed.' : notReady(a) ?? (existsSync(q.file) ? null : 'The clip file is missing.')
  if (!a || blocked) { q.status = 'failed'; q.error = blocked ?? ''; return saveQueue() }
  q.status = 'posting'; q.error = undefined; q.route = a.route
  saveQueue()
  try {
    const post: pub.Post = { file: q.file, title: q.title, caption: q.caption, hashtags: q.hashtags, when: q.when && new Date(q.when).getTime() > Date.now() ? q.when : undefined }
    let r: pub.Result
    if (a.route === 'uploadpost') r = await pub.upPost(upCreds(a), a.platform, post)
    else if (a.platform === 'youtube') r = await pub.ytPost({ clientId: settings.apps.google, clientSecret: secret('googleSecret'), refreshToken: secret(`acct.${a.id}.refresh`) }, post)
    else if (a.platform === 'tiktok') {
      const t = await pub.ttPost({ clientKey: settings.apps.tiktok, clientSecret: secret('tiktokSecret'), refreshToken: secret(`acct.${a.id}.refresh`) }, post)
      setSecret(`acct.${a.id}.refresh`, t.refreshToken) // TikTok can hand back a new one each time
      r = t
    }
    else if (a.platform === 'instagram') r = await pub.igPost(metaCreds(a), post)
    else r = await pub.fbPost(metaCreds(a), post)
    q.status = r.state === 'posted' ? 'posted' : r.state === 'scheduled' ? 'handed' : 'processing'
    q.remoteId = r.id; q.url = r.url; q.note = r.note
    if (q.status === 'posted') recordPost(q)
  } catch (e: any) { q.status = 'failed'; q.error = String(e?.message ?? e).slice(0, 300) }
  saveQueue()
}

let ticking = false
// Runs every 30 s: post what is due (or can be handed over early), and follow posts the platform or Upload-Post is still holding.
async function tick(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    for (const q of queue) {
      const passed = !!q.when && new Date(q.when).getTime() < Date.now()
      if (q.status === 'waiting') {
        if (!q.when || passed || pub.nativeSchedule(q.platform, q.route, q.when ?? undefined)) await postItem(q)
      } else if (q.route === 'uploadpost' && q.remoteId && (q.status === 'processing' || (q.status === 'handed' && passed))) {
        try {
          const r = await pub.upStatus(secret('uploadPostKey'), q.remoteId, q.platform)
          if (r.state === 'posted') { q.status = 'posted'; q.url = r.url ?? q.url; recordPost(q); saveQueue() }
        } catch (e: any) { q.status = 'failed'; q.error = String(e?.message ?? e).slice(0, 300); saveQueue() }
      } else if (q.route === 'direct' && q.status === 'handed' && passed) { q.status = 'posted'; recordPost(q); saveQueue() } // YouTube or Facebook published it at its time
    }
  } finally { ticking = false }
}

async function cancelPost(id: string): Promise<void> {
  const q = queue.find(x => x.id === id)
  if (!q) return
  if (q.status === 'handed' && q.route === 'uploadpost' && q.remoteId?.startsWith('job:')) await pub.upCancel(secret('uploadPostKey'), q.remoteId)
  else if (q.status === 'handed') throw new Error(`It is already on ${q.platform}; remove it there.`)
  else if (q.status !== 'waiting' && q.status !== 'failed') throw new Error('It is too late to cancel this post.')
  q.status = 'cancelled'
  saveQueue()
}

// ---------- accounts ----------
const directName = (a: Account): string | null => !a.direct ? null : a.platform === 'instagram' ? directPage(a)?.igName ?? null : a.platform === 'facebook' ? directPage(a)?.name ?? a.direct.name : a.direct.name
async function accountStatus() {
  const key = secret('uploadPostKey')
  let profiles: Awaited<ReturnType<typeof pub.upProfiles>> = [], upError = '', plan = ''
  if (key) {
    try { const [me, list] = await Promise.all([pub.upMe(key), pub.upProfiles(key)]); plan = me.plan ?? ''; profiles = list }
    catch (e: any) { upError = String(e?.message ?? e) }
  }
  return {
    uploadPost: { keySet: !!key, plan, error: upError, profiles: profiles.map(p => p.username) },
    redirects: pub.REDIRECT,
    accounts: Object.fromEntries(settings.accounts.map(a => {
      const provider = pub.providerOf(a.platform)
      return [a.id, { provider, uploadPost: pub.upConnected(profiles.find(p => p.username === a.upProfile), a.platform), direct: directName(a),
        appSet: !!settings.apps[provider] && !!settings.secrets[`${provider}Secret`], blocked: notReady(a) }]
    })),
  }
}

function saveAccount(patch: Partial<Account> & { id?: string; platform?: Platform }): Account {
  let a = account(patch.id)
  if (!a) {
    if (!patch.platform || !pub.PLATFORMS.includes(patch.platform)) throw new Error('Choose a platform for the new account.')
    a = newAccount(patch.platform, { niche: patch.niche, name: patch.name ?? `${NAMES[patch.platform]} (${patch.niche || 'Gaming'})` })
    settings.accounts.push(a)
  }
  for (const k of ['name', 'route', 'niche', 'enabled', 'times', 'timezone', 'country', 'upProfile', 'upPageId'] as const) if (patch[k] !== undefined) (a as any)[k] = patch[k]
  if (patch.direct?.pageId && a.direct) a.direct.pageId = patch.direct.pageId
  saveSettings()
  return a
}

function deleteAccount(id: string): void {
  disconnect(id)
  settings.accounts = settings.accounts.filter(a => a.id !== id)
  queue = queue.filter(q => !(q.accountId === id && q.status === 'waiting'))
  saveSettings(); saveQueue()
}

let signIn: { cancel: () => void } | null = null
async function connectDirect(id: string) {
  const a = account(id)
  if (!a) throw new Error('That account no longer exists.')
  const provider = pub.providerOf(a.platform), clientId = settings.apps[provider], clientSecret = secret(`${provider}Secret`)
  if (!clientId || !clientSecret) throw new Error('Enter the app ID and secret first.')
  signIn?.cancel()
  const state = randomBytes(12).toString('hex'), { verifier, challenge } = pub.pkce(provider)
  const waiting = pub.waitForCode(state)
  signIn = waiting
  await shell.openExternal(pub.authUrl(provider, clientId, state, challenge))
  const done = await pub.exchangeCode(provider, clientId, clientSecret, await waiting.code, verifier)
  signIn = null
  if (provider === 'meta') {
    setSecret(`acct.${a.id}.user`, done.tokens.userToken)
    setSecret(`acct.${a.id}.pages`, JSON.stringify(Object.fromEntries(done.pages!.map(p => [p.id, p.token]))))
  } else setSecret(`acct.${a.id}.refresh`, done.tokens.refreshToken)
  a.direct = { name: done.name, pageId: done.pages?.[0]?.id, pages: done.pages?.map(({ token, ...p }) => p) }
  saveSettings()
  return done.name
}

function disconnect(id: string): void {
  const a = account(id)
  if (a) delete a.direct
  for (const n of ['refresh', 'user', 'pages']) delete settings.secrets[`acct.${id}.${n}`]
  saveSettings()
}

// ---------- posts and their performance ----------
let posts: PostRec[] = readJson<PostRec[]>(FILES.posts, [])
const postsView = () => posts.map(p => ({ ...p, hasFile: !!p.file && existsSync(p.file) }))
const savePosts = (): void => { writeJson(FILES.posts, posts); send('posts:changed', postsView()) }

// A clip Clipper posted itself: remember it, with what was known about it before posting.
function recordPost(q: QItem): void {
  if (posts.some(p => p.id === q.id)) return
  const clip = jobs.get(q.jobId)?.clips.find(c => path.basename(q.file) === c.file)
  posts.push({ id: q.id, accountId: q.accountId, platform: q.platform, url: q.url ?? '', title: q.title, caption: q.caption, hashtags: q.hashtags,
    postedAt: q.when && new Date(q.when).getTime() < Date.now() ? q.when : new Date().toISOString(), source: 'clipper', file: q.file,
    kind: clip?.kind, score: clip?.score, length: clip?.length ?? (clip ? Math.round(clip.end - clip.start) : undefined), hook: clip?.hook, stats: [] })
  savePosts()
}

const describe = (url: string): Promise<any> => sh('yt-dlp', ['-J', '--no-playlist', '--skip-download', ...cookies(), '--', url]).then(JSON.parse)

async function readStats(p: PostRec): Promise<void> {
  if (!p.url) { p.statsError = 'Add the link to this post to read its numbers.'; return }
  try {
    const s = ins.snapshot(await describe(p.url))
    if (ins.hasNumbers(s)) { p.stats.push(s); p.statsError = undefined }
    else p.statsError = `${NAMES[p.platform]} showed no numbers for this link. Type them in by hand, or choose a signed-in browser under Performance settings.`
  } catch (e: any) { p.statsError = `Could not read this link: ${String(e?.message ?? e).replace(/^ERROR:\s*/, '').slice(0, 160)}` }
}

let reading = false
async function refreshStats(only?: string): Promise<void> {
  if (reading) return
  reading = true
  try {
    for (const p of posts.filter(p => only ? p.id === only : !!p.url && ins.refreshDue(p)).slice(0, 25)) { await readStats(p); savePosts() }
  } finally { reading = false }
}

// A post made outside Clipper: read what the platform says about it and fetch a copy to watch and analyse.
async function addLink(accountId: string | null, url: string): Promise<PostRec> {
  url = String(url ?? '').trim()
  const platform = ins.platformOf(url) ?? account(accountId)?.platform
  if (!/^https:\/\/\S+$/.test(url) || !platform) throw new Error('Paste the full link to a YouTube, TikTok, Instagram or Facebook post.')
  if (posts.some(p => p.url === url)) throw new Error('That link is already in the list.')
  const p: PostRec = { id: randomBytes(6).toString('hex'), accountId, platform, url, title: url, caption: '', hashtags: [], postedAt: new Date().toISOString(), source: 'manual', stats: [] }
  try {
    const info = await describe(url), s = ins.snapshot(info)
    p.title = info.title ?? url; p.caption = String(info.description ?? '').slice(0, 2000); p.hashtags = (info.tags ?? []).slice(0, 15); p.length = info.duration ? Math.round(info.duration) : undefined
    if (info.timestamp) p.postedAt = new Date(info.timestamp * 1000).toISOString()
    if (ins.hasNumbers(s)) p.stats.push(s)
  } catch (e: any) { p.statsError = `Could not read this link: ${String(e?.message ?? e).replace(/^ERROR:\s*/, '').slice(0, 160)}` }
  posts.push(p); savePosts()
  const file = path.join(POSTS, `${p.id}.mp4`) // in the background: a copy to watch in the app and for Claude to look at
  sh('yt-dlp', ['-f', 'b[height<=1080]/bv*[height<=1080]+ba/b', '--merge-output-format', 'mp4', '--no-playlist', ...cookies(), '-o', file, '--', url], childEnv(), { timeout: 600_000 })
    .then(() => { if (existsSync(file)) { p.file = file; savePosts() } }).catch(() => {})
  return p
}

const stamp = (h: number) => `drawtext=text='%{eif\\:t\\:d}s':x=4:y=4:fontsize=${Math.round(h / 12)}:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=3`
// Why did this post do what it did? Claude gets the text, the numbers, the account's other posts and frames of the video.
async function analysePost(id: string): Promise<PostRec> {
  const p = posts.find(x => x.id === id)
  if (!p) throw new Error('That post no longer exists.')
  await readStats(p)
  const dir = path.join(POSTS, `${p.id}-frames`), files: string[] = []
  if (p.file && existsSync(p.file)) {
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
    const tile = 'scale=216:384:force_original_aspect_ratio=decrease,pad=216:384:-1:-1'
    await sh('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-t', '3', '-i', p.file, '-an', '-vf', `fps=4,${tile},tile=6x2`, '-frames:v', '1', '-q:v', '4', path.join(dir, 'opening.jpg')])
    await sh('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-t', '180', '-i', p.file, '-an', '-vf', `fps=1,${tile},${stamp(384)},tile=6x3`, '-q:v', '4', path.join(dir, 'sheet_%02d.jpg')], childEnv(), { timeout: 180_000 })
    files.push(...readdirSync(dir).sort())
  }
  const a = account(p.accountId)
  const answer = await askGemini(ins.POST_SYSTEM, ins.postPrompt(p, posts.filter(o => o.accountId === p.accountId && o.platform === p.platform), a?.timezone ?? LOCAL_TZ, files), ins.POST_SCHEMA,
    files.length ? { files, cwd: dir } : {})
  p.analysis = { at: new Date().toISOString(), ...answer }
  savePosts()
  return p
}

// What does this account's audience respond to, and when? The answer also carries a playbook for the clip finder.
async function analyseAccount(id: string): Promise<Account> {
  const a = account(id)
  if (!a) throw new Error('That account no longer exists.')
  const mine = posts.filter(p => p.accountId === id).sort((x, y) => x.postedAt.localeCompare(y.postedAt))
  const answer = await askGemini(ins.ACCOUNT_SYSTEM, ins.accountPrompt(a, mine), ins.ACCOUNT_SCHEMA)
  a.insight = { at: new Date().toISOString(), posts: mine.length, ...answer }
  saveSettings()
  return a
}

// ---------- saving a clip out of the app ----------
// The clip as it is now (edited or not) goes to Downloads, in a folder named for today: 26-11-20.
function saveToDownloads(jobId: string, file: string): string {
  const clip = jobs.get(jobId)?.clips.find(c => c.file === file), from = clipPath(jobId, file)
  if (!clip || !existsSync(from)) throw new Error('The clip file is missing.')
  const now = new Date(), two = (n: number) => String(n).padStart(2, '0')
  const dir = path.join(app.getPath('downloads'), `${two(now.getFullYear() % 100)}-${two(now.getMonth() + 1)}-${two(now.getDate())}`)
  mkdirSync(dir, { recursive: true })
  const name = (clip.title || file).replace(/[\\/:*?"<>|\n\r]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90) || 'clip'
  let to = path.join(dir, `${name}.mp4`)
  for (let n = 2; existsSync(to); n++) to = path.join(dir, `${name} (${n}).mp4`) // never write over an earlier save
  copyFileSync(from, to)
  return to
}

// ---------- the clip editor ----------
const clipFiles = (jobId: string, file: string) => {
  const mp4 = clipPath(jobId, file), stem = mp4.replace(/\.mp4$/, '')
  return { mp4, dir: path.dirname(mp4), name: path.basename(stem), base: `${stem}.base.mp4`, doc: `${stem}.edit.json`, orig: `${stem}.orig.json`, words: `${stem}.words.json`, ass: `${stem}.ass` }
}
const fileUrl = (file: string): string => {
  const norm = file.replace(/\\/g, '/')
  const parts = norm.split('/').map((s, i) => (i === 0 && /^[A-Za-z]:$/.test(s)) ? s : encodeURIComponent(s))
  return (norm.startsWith('/') ? 'file://' : 'file:///') + parts.join('/')
}
async function probe(file: string): Promise<{ length: number; fps: number }> {
  const j = JSON.parse(await sh('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=avg_frame_rate', '-of', 'json', file]))
  const [n, d] = String(j.streams?.[0]?.avg_frame_rate ?? '30/1').split('/').map(Number)
  return { length: Number(j.format.duration), fps: Math.min(60, Math.round(n / (d || 1)) || 30) }
}

async function editOpen(jobId: string, file: string) {
  const f = clipFiles(jobId, file)
  if (!existsSync(f.mp4)) throw new Error('The clip file is missing.')
  const legacy = !existsSync(f.base) // made before clips kept a clean copy: its captions are part of the picture
  const source = legacy ? f.mp4 : f.base, { length } = await probe(source)
  const fresh = defaultDoc(length)
  const doc = readJson<EditDoc | null>(f.doc, null) ?? { ...fresh, captions: { ...fresh.captions, on: false } }
  return { doc: cleanDoc(doc, length), original: cleanDoc(readJson<EditDoc | null>(f.orig, null) ?? doc, length), words: readJson<Words>(f.words, {}), length, src: fileUrl(source), legacy }
}

async function editSave(jobId: string, file: string, raw: EditDoc) {
  const f = clipFiles(jobId, file), job = jobs.get(jobId), clip = job?.clips.find(c => c.file === file)
  if (!job || !clip || !existsSync(f.mp4)) throw new Error('That clip no longer exists.')
  if (!existsSync(f.base)) copyFileSync(f.mp4, f.base) // keep the untouched original: every save is made from it, never from an earlier save
  const { length, fps } = await probe(f.base), doc = cleanDoc(raw, length), words = readJson<Words>(f.words, {})
  if (doc.music && !existsSync(doc.music.file)) throw new Error('The music file is missing.')
  if (doc.captions.on && !words[doc.captions.lang]?.length) doc.captions.on = false
  if (existsSync(f.doc) && !existsSync(f.orig)) copyFileSync(f.doc, f.orig) // the version Clipper made, for "Back to Clipper's version"
  writeJson(f.doc, doc)
  writeFileSync(f.ass, buildAss(doc, clipWords(words[doc.captions.lang] ?? [], doc)))
  const tmp = `${f.name}.saving.mp4`
  await sh('ffmpeg', exportArgs(path.basename(f.base), doc, path.basename(f.ass), tmp, fps, h264Codec('8M')), childEnv(), { cwd: f.dir, timeout: 600_000 })
  renameSync(path.join(f.dir, tmp), f.mp4)
  await makeStill(f.mp4)
  clip.length = Math.round(outLength(doc.pieces) * 10) / 10; clip.rev = (clip.rev ?? 0) + 1
  saveJob(job)
  return clip
}

// Emoji have no outline font, so the caption renderer draws them as empty boxes: keep them off the picture.
const plainText = (t: string): string => t.replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, '').replace(/\s+/g, ' ').trim()

// Show the clip's title on the video for its whole length (in place of the 3-second hook), or take it off again.
async function titleOnVideo(jobId: string, file: string, show: boolean) {
  const job = jobs.get(jobId), clip = job?.clips.find(c => c.file === file)
  if (!job || !clip) throw new Error('That clip no longer exists.')
  const { doc } = await editOpen(jobId, file)
  const isTop = (l: EditDoc['texts'][number]) => l.id === 'title' || l.id === 'hook' || (l.start === 0 && l.end <= 3.01 && l.box) // the last: a hook from before hooks were named
  const old = doc.texts.find(isTop), texts = doc.texts.filter(l => !isTop(l)), len = outLength(doc.pieces)
  if (show && plainText(clip.title)) texts.unshift(newText(0, len, { id: 'title', text: wrapText(plainText(clip.title).toUpperCase(), 22), end: len, y: old?.y ?? (clip.layout === 'split' ? 0.35 : 0.16), size: 54, // camera-on-top clips: just under the camera
    ...TEXT_STYLES['Black on white plate'], animIn: 'none', animOut: 'none' }))
  await editSave(jobId, file, { ...doc, texts })
  clip.onVideo = show ? 'title' : 'none'
  saveJob(job)
  return clip
}

const TRANSLATE_SYSTEM = `You translate the captions of a short video. You get numbered caption lines in the order they are spoken.
Translate each line into the language asked for, short and natural, the way a subtitle reads. Keep names, game terms and slang people would not translate.
Return every line number with its translation. Never merge, split or drop lines.`
const TRANSLATE_SCHEMA = JSON.stringify({ type: 'object', required: ['lines'], additionalProperties: false,
  properties: { lines: { type: 'array', items: { type: 'object', required: ['i', 't'], additionalProperties: false, properties: { i: { type: 'integer' }, t: { type: 'string' } } } } } })

// Captions in another language: sentences are translated, then each translated word gets a share of its sentence's time.
async function editTranslate(jobId: string, file: string, lang: string): Promise<Words> {
  const f = clipFiles(jobId, file), words = readJson<Words>(f.words, {}), native = words.native ?? []
  lang = String(lang).replace(/[^\p{L} -]/gu, '').slice(0, 30)
  if (!native.length || !lang) throw new Error('This clip has no saved transcript to translate.')
  const lines: Word[][] = []
  for (const w of native) { // a sentence ends at its punctuation, a pause, or after 6 seconds
    const cur = lines.at(-1)
    if (cur && w.start - cur.at(-1)!.end < 0.8 && w.end - cur[0].start < 6 && !/[.?!…।]$/.test(cur.at(-1)!.text)) cur.push(w); else lines.push([w])
  }
  const a = await askGemini(TRANSLATE_SYSTEM, `Translate into ${lang}:\n${lines.map((l, i) => `${i}: ${l.map(w => w.text).join(' ')}`).join('\n')}`, TRANSLATE_SCHEMA, { model: DEFAULT_SCAN_MODEL, effort: 'low' })
  const byLine = new Map<number, string>((a.lines as { i: number; t: string }[]).map(x => [x.i, x.t]))
  words[lang] = lines.flatMap((l, i) => {
    const parts = (byLine.get(i) ?? '').split(/\s+/).filter(Boolean), start = l[0].start, span = l.at(-1)!.end - start, total = parts.join('').length || 1
    let at = start
    return parts.map(text => { const d = span * text.length / total, w = { text, start: at, end: at + d }; at += d; return w })
  })
  writeJson(f.words, words)
  return words
}

// ---------- viral rewrite (Gemini) ----------
const REWRITE_SYSTEM = `You are a viral short-form copywriter for TikTok, Reels, and YouTube Shorts.
Given a clip's current title, caption, reason, and spoken words, generate a sharper viral hook (<= 6 words), 4 distinct punchy titles (20-60 chars each), an engaging caption, and 4-6 relevant hashtags without #.`
const REWRITE_SCHEMA = JSON.stringify({
  type: 'object', additionalProperties: false, required: ['hook', 'titles', 'caption', 'hashtags'],
  properties: { hook: { type: 'string' }, titles: { type: 'array', items: { type: 'string' } }, caption: { type: 'string' }, hashtags: { type: 'array', items: { type: 'string' } } },
})
async function rewriteClip(jobId: string, file: string, tone = ''): Promise<ClipRec> {
  const job = jobs.get(jobId), clip = job?.clips.find(c => c.file === file)
  if (!job || !clip) throw new Error('That clip no longer exists.')
  const f = clipFiles(jobId, file), words = readJson<Words>(f.words, {})
  const transcript = (words.roman ?? words.native ?? []).map(w => w.text).join(' ').slice(0, 800)
  const prompt = [
    `Video: ${job.title}`,
    `Moment kind: ${clip.kind ?? 'highlight'}. Why it works: ${clip.reason}`,
    `Current title: ${clip.title}`,
    transcript ? `Spoken words: ${transcript}` : '',
    tone ? `Requested tone: ${tone}` : 'Make it punchier and higher retention.',
  ].filter(Boolean).join('\n')
  const a = await askGemini(REWRITE_SYSTEM, prompt, REWRITE_SCHEMA)
  const titles = ((a.titles ?? []) as unknown[]).map(t => String(t).trim()).filter(Boolean).slice(0, 5)
  if (titles.length) { clip.titles = titles; clip.title = titles[0] }
  if (a.hook) clip.hook = String(a.hook).trim()
  if (a.caption) clip.caption = String(a.caption).trim()
  if (Array.isArray(a.hashtags)) clip.hashtags = a.hashtags.map((h: unknown) => String(h).replace(/^#+/, '').trim()).filter(Boolean)
  saveJob(job)
  return clip
}

// ---------- terminal ----------
let term: pty.IPty | null = null
function termStart(cols: number, rows: number, command?: string): void {
  if (!term) {
    const shellBin = WIN ? (onPath('pwsh') ?? onPath('powershell') ?? process.env.COMSPEC ?? 'cmd.exe') : (process.env.SHELL || '/bin/zsh')
    const shellArgs = WIN ? (shellBin.toLowerCase().includes('powershell') || shellBin.toLowerCase().includes('pwsh') ? ['-NoLogo'] : []) : ['-l']
    term = pty.spawn(shellBin, shellArgs, { name: 'xterm-256color', cols, rows, cwd: os.homedir(), env: childEnv() as Record<string, string> })
    term.onData(d => send('term:data', d))
    term.onExit(() => { term = null; send('term:data', '\r\n[session ended: press any key to start a new one]\r\n') })
  } else term.resize(cols, rows)
  if (command) term.write(command + '\r')
}

// ---------- window and IPC ----------
const handlers: Record<string, (...a: any[]) => unknown> = {
  'state:get': async () => ({ settings: publicSettings(), jobs: [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), queue, posts: postsView(), tools: tools(), dataDir: DATA, localTz: LOCAL_TZ }),
  'settings:set': (patch: Partial<Settings>) => {
    for (const k of Object.keys(patch) as (keyof Settings)[]) {
      if (k === 'secrets' || k === 'accounts' || !(k in DEFAULTS)) continue
      ;(settings as any)[k] = { ...(settings as any)[k], ...(patch as any)[k] }
    }
    saveSettings()
    return publicSettings()
  },
  'secret:set': (name: string, value: string) => { if (name.startsWith('acct.')) throw new Error('Account sign-ins are set by connecting the account.'); setSecret(name, String(value ?? '').trim()); return publicSettings() },
  'tools:get': tools,
  'tools:download-models': () => downloadModels(),
  'tools:install-win': () => installWinTools(),
  'gemini:models': models,
  'gemini:test-key': testKey,
  'usage:get': (days: number | null) => usage(days),
  'job:start': (input: string, o?: Partial<Settings['defaults']>) => {
    const text = String(input ?? '').trim()
    if (!/^https?:\/\/\S+$/.test(text) && !existsSync(text)) throw new Error('Paste a video link or choose a video file.')
    return startJob(text, o)
  },
  'job:cancel': cancelJob,
  'job:remake': remakeJob,
  'job:again': scanAgain,
  'storage:list': storageList,
  'storage:clean': deleteParts,
  'job:delete': async (id: string) => {
    if (!jobs.has(id) || !/^[a-z0-9]+$/.test(id)) return
    cancelJob(id); jobs.delete(id)
    queue = queue.filter(q => !(q.jobId === id && q.status === 'waiting')); saveQueue()
    await shell.trashItem(jobDir(id)).catch(() => rmSync(jobDir(id), { recursive: true, force: true })) // to the Trash, so a wrong click can be undone
    savePosts() // posts made from these clips stay listed, without a file to watch
  },
  'clip:update': (jobId: string, file: string, patch: Partial<ClipRec>) => {
    const job = jobs.get(jobId), clip = job?.clips.find(c => c.file === file)
    if (!job || !clip) return
    for (const k of ['title', 'caption', 'hashtags', 'status'] as const) if (patch[k] !== undefined) (clip as any)[k] = patch[k]
    saveJob(job)
  },
  'clip:url': (jobId: string, file: string) => fileUrl(clipPath(jobId, file)),
  'clip:reveal': (jobId: string, file: string) => shell.showItemInFolder(clipPath(jobId, file)),
  'clip:rewrite': rewriteClip,
  'file:open': (file: string) => { if ([JOBS, POSTS].some(d => path.resolve(file).startsWith(d + path.sep))) void shell.openPath(file) }, // in the OS default player
  'edit:open': editOpen,
  'edit:save': editSave,
  'edit:translate': editTranslate,
  'clip:save-copy': (jobId: string, file: string) => { const to = saveToDownloads(jobId, file); return { to, folder: path.basename(path.dirname(to)) } },
  'clip:title-on-video': titleOnVideo,
  'pick:audio': async () => (await dialog.showOpenDialog(win!, { properties: ['openFile'], filters: [{ name: 'Audio', extensions: ['mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg'] }] })).filePaths[0] ?? null,
  'topic:search': searchTopic,
  'pick:file': async () => (await dialog.showOpenDialog(win!, { properties: ['openFile'], filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'mkv', 'webm', 'm4v'] }] })).filePaths[0] ?? null,
  'open:external': (url: string) => { if (/^https:\/\//.test(url)) void shell.openExternal(url) },
  'post:schedule': (jobId: string, file: string, accountIds: string[], mode: 'now' | 'slots' | 'at', at?: string) => schedulePost(jobId, file, accountIds, mode, at),
  'post:cancel': cancelPost,
  'post:retry': (id: string) => { const q = queue.find(x => x.id === id); if (q && q.status === 'failed') { q.status = 'waiting'; saveQueue(); void tick() } },
  'post:remove': (id: string) => { queue = queue.filter(q => q.id !== id || ['waiting', 'posting'].includes(q.status)); saveQueue() },
  'accounts:status': accountStatus,
  'account:save': (patch: Partial<Account>) => { saveAccount(patch); return publicSettings() },
  'account:delete': (id: string) => { deleteAccount(id); return publicSettings() },
  'account:connect-uploadpost': async (id: string) => {
    const key = secret('uploadPostKey'), a = account(id)
    if (!key || !a) throw new Error('Add your Upload-Post API key first.')
    await shell.openExternal(await pub.upConnectUrl(key, a.upProfile, a.platform))
  },
  'account:uploadpost-pages': (id: string) => pub.upPages(upCreds(account(id)!)),
  'account:connect-direct': connectDirect,
  'account:disconnect': disconnect,
  'account:analyse': async (id: string) => { await analyseAccount(id); return publicSettings() },
  // The advised times are on the audience's clock; the posting slots are on this Mac's.
  'account:use-times': (id: string) => {
    const a = account(id)
    if (a?.insight?.times.length) { a.times = a.insight.times.map(t => ins.shiftTime(t.time, a.timezone, LOCAL_TZ)).join(', '); saveSettings() }
    return publicSettings()
  },
  'playbook:set': (niche: string, text: string) => { settings.playbooks[String(niche)] = String(text); saveSettings(); return publicSettings() },
  'posts:add-link': addLink,
  'posts:refresh': async (id?: string) => { await refreshStats(id); return postsView() },
  'posts:analyse': analysePost,
  'posts:set': (id: string, patch: Partial<PostRec> & { numbers?: Partial<ins.Snapshot> }) => {
    const p = posts.find(x => x.id === id)
    if (!p) return
    if (patch.accountId !== undefined) p.accountId = patch.accountId
    if (patch.url !== undefined) { p.url = String(patch.url).trim(); p.statsError = undefined }
    if (patch.postedAt) p.postedAt = new Date(patch.postedAt).toISOString()
    if (patch.numbers) { // typed in by hand, for links the platform will not let Clipper read
      const n = (v: unknown) => v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v)
      p.stats.push({ ts: new Date().toISOString(), views: n(patch.numbers.views), likes: n(patch.numbers.likes), comments: n(patch.numbers.comments), shares: n(patch.numbers.shares) })
      p.statsError = undefined
    }
    savePosts()
  },
  'posts:delete': (id: string) => {
    posts = posts.filter(p => p.id !== id)
    for (const f of [`${id}.mp4`, `${id}-frames`]) if (/^[a-f0-9]+$/.test(id)) rmSync(path.join(POSTS, f), { recursive: true, force: true })
    savePosts()
  },
  'term:start': termStart,
  'term:input': (d: string) => term?.write(d),
  'term:resize': (cols: number, rows: number) => term?.resize(cols, rows),
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 980, minHeight: 640,
    ...(WIN ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#10201f', symbolColor: '#eef2ea', height: 34 } } : { titleBarStyle: 'hiddenInset' }),
    backgroundColor: '#0f1113', show: !process.env.CLIPPER_SHOT,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false },
  })
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) void shell.openExternal(url); return { action: 'deny' } })
  win.webContents.on('will-navigate', e => e.preventDefault())
  void win.loadFile(path.join(__dirname, 'index.html'), { hash: process.env.CLIPPER_VIEW ?? '' })
  const shot = process.env.CLIPPER_SHOT // development aid: save a picture of the window, then quit
  const snap = async () => {
    const js = process.env.CLIPPER_EVAL // development aid: act in the window (for example, click a button) before the picture
    try {
      if (js && !app.isPackaged) { await win!.webContents.executeJavaScript(js, true); await new Promise(r => setTimeout(r, 2500)) }
      writeFileSync(shot!, (await win!.webContents.capturePage()).toPNG())
    } catch (e) { console.error('shot failed:', e) }
    app.quit()
  }
  const auto = process.env.CLIPPER_AUTOSTART // development aid: run one video through the app as if it had been pasted
  if (auto) win.webContents.once('did-finish-load', () => {
    const job = startJob(auto, { clips: Number(process.env.CLIPPER_AUTOCLIPS ?? 3) })
    if (shot) running.get(job.id)?.on('exit', () => setTimeout(snap, 2500))
  })
  else if (shot) win.webContents.once('did-finish-load', () => setTimeout(snap, Number(process.env.CLIPPER_SHOT_WAIT ?? 2500)))
}

app.whenReady().then(() => {
  importDevKey()
  loadJobs()
  for (const [channel, fn] of Object.entries(handlers)) ipcMain.handle(channel, (_e, ...args) => fn(...args))
  createWindow()
  setInterval(() => void tick(), 30_000)
  void tick()
  setInterval(() => void refreshStats(), 10 * 60_000) // post numbers: hourly while a post is young, rarely once it has settled
  setTimeout(() => void refreshStats(), 20_000)
})
app.on('window-all-closed', () => app.quit())
app.on('before-quit', () => { for (const id of running.keys()) cancelJob(id); term?.kill(); signIn?.cancel() })
