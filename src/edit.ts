// How a finished clip is described and exported. A clip is its clean "base" video (framed 9:16, no text) plus an EditDoc:
// which pieces play, the reframing, the look, the sound, the captions and the text layers.
// Pure (no Node imports) because the pipeline, the app and the editor window all use it. Check: node src/edit.ts --selftest
export type Word = { start: number; end: number; text: string }
export type Seg = { start: number; end: number; speed: number } // a stretch of video, played at this speed
export type Anim = 'none' | 'fade' | 'slide' | 'pop'
export type TextLayer = { id: string; text: string; start: number; end: number // seconds on the finished clip
  x: number; y: number // centre of the text, as fractions of the frame
  size: number; font: string; color: string; outline: string; outlineW: number; box: boolean // box: the outline colour becomes a solid plate behind the text
  bold: boolean; italic: boolean; rotate: number; animIn: Anim; animOut: Anim; animDur: number }
export type Look = { brightness: number; contrast: number; saturation: number; warmth: number } // 1, 1, 1, 0 = untouched; warmth runs -1 (cool) to 1 (warm)
export type EditDoc = {
  pieces: Seg[] // stretches of the base video, in order
  zoom: number; cx: number; cy: number; flip: boolean // reframing: zoom in (1 = whole frame) around a point
  look: Look; fadeIn: number; fadeOut: number
  volume: number // 0 = muted
  music: { file: string; volume: number } | null
  captions: { on: boolean; lang: string; font: string; size: number; y: number; highlight: string; censor: boolean } // lang: 'native', 'roman' or a language name; y: where the bottom of the line sits
  texts: TextLayer[]
  // Fixes for sync trouble, in seconds; positive = later. Voice and camera are read from the base video that much earlier,
  // so the base keeps spare video around the pieces (see delayRange).
  delays: { captions: number; audio: number; cam: number }
  camBand: number // height of the streamer's camera band at the top of the frame, as a fraction; 0 = no separate camera
}
export type Words = Record<string, Word[]> // per caption language, on the base video's clock

export const W = 1080, H = 1920
export const DEFAULT_CODEC = ['-c:v', 'libx264', '-preset', 'fast', '-crf', '18']
export const FONTS = ['Arial Black', 'Impact', 'Segoe UI', 'Segoe UI Black', 'Bahnschrift', 'Trebuchet MS', 'Verdana', 'Tahoma', 'Georgia', 'Times New Roman',
  'Courier New', 'Consolas', 'Comic Sans MS', 'Calibri', 'Cambria', 'Franklin Gothic Medium', 'Lucida Console', 'Segoe Print']
export const TEXT_STYLES: Record<string, Partial<TextLayer>> = {
  'White, black outline': { font: 'Arial Black', color: '#ffffff', outline: '#000000', outlineW: 7, box: false },
  'Yellow punch': { font: 'Impact', color: '#ffe500', outline: '#000000', outlineW: 8, box: false },
  'Black on white plate': { font: 'Arial Black', color: '#000000', outline: '#ffffff', outlineW: 14, box: true },
  'White on black plate': { font: 'Bahnschrift', color: '#ffffff', outline: '#000000', outlineW: 14, box: true },
  'Red alert': { font: 'Impact', color: '#ffffff', outline: '#e0201b', outlineW: 14, box: true },
  'Neon': { font: 'Segoe UI Black', color: '#7dfcff', outline: '#5a1aff', outlineW: 5, box: false },
  'Handwritten': { font: 'Segoe Print', color: '#ffffff', outline: '#14201f', outlineW: 5, box: false },
  'Clean, no outline': { font: 'Segoe UI', color: '#ffffff', outline: '#000000', outlineW: 0, box: false },
}
export const LOOKS: Record<string, Look> = {
  None: { brightness: 1, contrast: 1, saturation: 1, warmth: 0 },
  Vivid: { brightness: 1.03, contrast: 1.12, saturation: 1.35, warmth: 0 },
  Punchy: { brightness: 1, contrast: 1.25, saturation: 1.15, warmth: 0.1 },
  Warm: { brightness: 1.02, contrast: 1.05, saturation: 1.1, warmth: 0.5 },
  Cool: { brightness: 1, contrast: 1.05, saturation: 1.05, warmth: -0.5 },
  Cinematic: { brightness: 0.95, contrast: 1.18, saturation: 0.85, warmth: -0.15 },
  Faded: { brightness: 1.08, contrast: 0.85, saturation: 0.75, warmth: 0.15 },
  'Black and white': { brightness: 1, contrast: 1.1, saturation: 0, warmth: 0 },
}
export const LANGUAGES = ['English', 'Urdu', 'Hindi', 'Arabic', 'Spanish', 'Portuguese', 'French', 'German', 'Turkish', 'Indonesian', 'Bengali', 'Russian', 'Japanese', 'Korean']

let ids = 0
export const newText = (at: number, length: number, patch: Partial<TextLayer> = {}): TextLayer => ({
  id: `t${Date.now().toString(36)}${ids++}`, text: 'Your text', start: at, end: Math.min(length, at + 3), x: 0.5, y: 0.3, size: 80, rotate: 0, bold: true, italic: false,
  animIn: 'fade', animOut: 'fade', animDur: 0.3, ...TEXT_STYLES['White, black outline'], ...patch } as TextLayer)

export const defaultDoc = (length: number, lang = 'roman'): EditDoc => ({
  pieces: [{ start: 0, end: length, speed: 1 }], zoom: 1, cx: 0.5, cy: 0.5, flip: false, look: { ...LOOKS.None }, fadeIn: 0, fadeOut: 0, volume: 1, music: null,
  captions: { on: true, lang, font: 'Arial Black', size: 88, y: 0.77, highlight: '#ffe500', censor: true }, texts: [], delays: { captions: 0, audio: 0, cam: 0 }, camBand: 0 })
export const MAX_DELAY = 10 // seconds of spare video kept before and after each stretch of a clip

// Break a line into lines of at most `max` characters, at spaces.
export const wrapText = (text: string, max: number): string => text.split(/\s+/).reduce<string[]>((lines, w) => {
  if (lines.length && (lines.at(-1) + ' ' + w).length <= max) lines[lines.length - 1] += ' ' + w; else lines.push(w)
  return lines
}, []).join('\n')

export const outLength = (segs: Seg[]): number => segs.reduce((n, s) => n + (s.end - s.start) / s.speed, 0)

// Word times on the clock of the joined pieces. A word mostly inside a normal-speed piece is kept (trimmed to the piece);
// words in cut-out or sped-up stretches are dropped.
export function remapWords(words: Word[], segs: Seg[]): Word[] {
  const out: Word[] = []
  let t = 0
  for (const s of segs) {
    if (s.speed === 1) for (const w of words) {
      const a = Math.max(w.start, s.start), b = Math.min(w.end, s.end)
      if (b - a >= Math.min(0.5, (w.end - w.start) / 2) && b > a) out.push({ text: w.text, start: t + a - s.start, end: t + b - s.start })
    }
    t += (s.end - s.start) / s.speed
  }
  return out
}
// The caption words of a doc on the finished clip's clock. They follow the voice (whose copy plays each piece's range moved by
// the voice delay), plus their own delay.
export const clipWords = (words: Word[], doc: EditDoc): Word[] => {
  const { captions: d, audio: a } = doc.delays
  return remapWords(words, doc.pieces.map(p => ({ ...p, start: p.start - a, end: p.end - a }))).map(w => ({ ...w, start: w.start + d, end: w.end + d })).filter(w => w.end > 0)
}
// How far the voice and camera may be moved (min..max seconds) while every piece still reads inside the base video.
export function delayRange(pieces: Seg[], baseLength: number): { min: number; max: number } {
  const room = (x: number) => Math.max(0, Math.min(MAX_DELAY, Math.floor(x * 10) / 10))
  return { min: -room(Math.min(...pieces.map(p => baseLength - p.end))), max: room(Math.min(...pieces.map(p => p.start))) }
}

// Swear words keep their first and last letter: FUCK -> F**K. English plus common Roman Hindi/Urdu ones.
const SWEARS = /(fuck|shit|bitch|nigga|nigger|cunt|pussy|asshole|bastard|whore|slut|dick|madarchod|behenchod|bhenchod|chutiya|chutia|bhosdi|bhosda|gandu|randi|lauda|lund)/gi
export const censor = (text: string): string => text.replace(SWEARS, m => m.length < 3 ? m : m[0] + '*'.repeat(m.length - 2) + m.at(-1))
// A time on the finished clip -> the time in the base video, and back (null when that base time was cut out).
export function toBase(segs: Seg[], t: number): number {
  for (const s of segs) { const d = (s.end - s.start) / s.speed; if (t < d) return s.start + t * s.speed; t -= d }
  return segs.at(-1)?.end ?? 0
}
export function fromBase(segs: Seg[], b: number): number | null {
  let t = 0
  for (const s of segs) { if (b >= s.start && b < s.end) return t + (b - s.start) / s.speed; t += (s.end - s.start) / s.speed }
  return null
}

// The look as one 3x3 colour matrix (rows r, g, b). Contrast is separate because it needs an offset.
export function colorMatrix(l: Look): number[] {
  const s = l.saturation, [lr, lg, lb] = [0.213, 0.715, 0.072], gain = [l.brightness * (1 + 0.15 * l.warmth), l.brightness, l.brightness * (1 - 0.15 * l.warmth)]
  const sat = [[lr + (1 - lr) * s, lg - lg * s, lb - lb * s], [lr - lr * s, lg + (1 - lg) * s, lb - lb * s], [lr - lr * s, lg - lg * s, lb + (1 - lb) * s]]
  return sat.flatMap((row, i) => row.map(v => Math.round(v * gain[i] * 1000) / 1000))
}
const plain = (l: Look): boolean => l.brightness === 1 && l.saturation === 1 && l.warmth === 0

// Where a text layer is at time t: null when hidden, otherwise its opacity, downward offset (px of 1920) and scale.
const SLIDE = 120
export function layerPose(l: TextLayer, t: number): { opacity: number; dy: number; scale: number } | null {
  if (t < l.start || t >= l.end) return null
  const d = Math.max(0.01, Math.min(l.animDur, (l.end - l.start) / 2))
  const pose = (a: Anim, p: number) => a === 'none' || p >= 1 ? { opacity: 1, dy: 0, scale: 1 } : { opacity: p, dy: a === 'slide' ? (1 - p) * SLIDE : 0, scale: a === 'pop' ? 0.6 + 0.4 * p : 1 }
  const i = pose(l.animIn, (t - l.start) / d), o = pose(l.animOut, (l.end - t) / d)
  return { opacity: Math.min(i.opacity, o.opacity), dy: i.dy + o.dy, scale: Math.min(i.scale, o.scale) }
}

// ---------- captions and text as an ASS subtitle file ----------
export const assTime = (t: number): string => {
  const cs = Math.max(0, Math.round(t * 100)), p = (n: number) => String(n).padStart(2, '0')
  return `${Math.floor(cs / 360000)}:${p(Math.floor(cs / 6000) % 60)}:${p(Math.floor(cs / 100) % 60)}.${p(cs % 100)}`
}
const assText = (s: string): string => s.replace(/[{}\\\r]/g, '').replace(/\n/g, '\\N') // braces and backslashes cannot inject ASS tags
const assColor = (hex: string): string => { const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex); return m ? `&H00${m[3]}${m[2]}${m[1]}`.toUpperCase() : '&H00FFFFFF' }

// Up to 3 words on screen at once; a pause or a long line starts a new group.
export function groupWords(words: Word[]): Word[][] {
  const groups: Word[][] = []
  for (const w of words) {
    const g = groups.at(-1)
    const fits = g && g.length < 3 && w.start - g.at(-1)!.end <= 0.6 && g.map(x => x.text).join(' ').length + w.text.length < 18
    if (fits) g.push(w); else groups.push([w])
  }
  return groups
}

const STYLE_FORMAT = 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding'

// words: on the finished clip's clock. The spoken word is shown in the highlight colour.
export function buildAss(doc: EditDoc, words: Word[]): string {
  const c = doc.captions, hi = assColor(c.highlight).replace('&H00', '&H')
  const styles = [`Style: Cap,${c.font},${Math.round(c.size)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,${Math.max(3, Math.round(c.size / 12.5))},2,2,60,60,${Math.round((1 - c.y) * H)},1`]
  const ev: string[] = []
  if (c.on) {
    const groups = groupWords(words)
    groups.forEach((g, gi) => g.forEach((w, i) => {
      const until = i < g.length - 1 ? g[i + 1].start : Math.min(w.end + 0.4, groups[gi + 1]?.[0].start ?? Infinity)
      const say = (x: Word) => assText(c.censor ? censor(x.text) : x.text).toUpperCase()
      const text = g.map((x, j) => j === i ? `{\\c${hi}&}${say(x)}{\\c&HFFFFFF&}` : say(x)).join(' ')
      ev.push(`Dialogue: 0,${assTime(w.start)},${assTime(Math.max(until, w.start + 0.05))},Cap,,0,0,0,,${text}`)
    }))
  }
  doc.texts.forEach((l, n) => {
    if (!l.text.trim() || l.end <= l.start) return
    styles.push(`Style: T${n},${l.font},${Math.round(l.size)},${assColor(l.color)},${assColor(l.color)},${assColor(l.outline)},${assColor(l.outline)},${l.bold ? -1 : 0},${l.italic ? -1 : 0},0,0,100,100,0,0,${l.box ? 3 : 1},${l.outlineW},0,5,0,0,0,1`)
    const X = Math.round(l.x * W), Y = Math.round(l.y * H), d = Math.min(l.animDur, (l.end - l.start) / 2), ms = Math.round(d * 1000)
    const pos = `\\pos(${X},${Y})`, rot = l.rotate ? `\\frz${-l.rotate}` : ''
    const line = (a: number, b: number, tags: string) => ev.push(`Dialogue: 1,${assTime(a)},${assTime(b)},T${n},,0,0,0,,{\\an5${rot}${tags}}${assText(l.text)}`)
    const inEnd = l.animIn === 'none' ? l.start : l.start + d, outStart = l.animOut === 'none' ? l.end : l.end - d
    if (l.animIn === 'fade') line(l.start, inEnd, `${pos}\\fad(${ms},0)`)
    if (l.animIn === 'slide') line(l.start, inEnd, `\\move(${X},${Y + SLIDE},${X},${Y})\\fad(${ms},0)`)
    if (l.animIn === 'pop') line(l.start, inEnd, `${pos}\\fad(${ms},0)\\fscx60\\fscy60\\t(0,${ms},\\fscx100\\fscy100)`)
    if (outStart > inEnd) line(inEnd, outStart, pos)
    if (l.animOut === 'fade') line(outStart, l.end, `${pos}\\fad(0,${ms})`)
    if (l.animOut === 'slide') line(outStart, l.end, `\\move(${X},${Y},${X},${Y + SLIDE})\\fad(0,${ms})`)
    if (l.animOut === 'pop') line(outStart, l.end, `${pos}\\fad(0,${ms})\\t(0,${ms},\\fscx60\\fscy60)`)
  })
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${H}\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\n${STYLE_FORMAT}\n${styles.join('\n')}\n\n` +
    `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${ev.join('\n')}\n`
}

// ---------- export ----------
// ffmpeg arguments that turn the base video plus the doc into the finished clip. Run with the clip's folder as the working
// directory: base, ass and out are bare file names there (the subtitles filter then needs no path escaping).
export function exportArgs(base: string, doc: EditDoc, ass: string, out: string, fps = 30, codecArgs: string[] = DEFAULT_CODEC): string[] {
  const segs = doc.pieces, n = segs.length, len = outLength(segs), f = (x: number) => +x.toFixed(3)
  const { audio: dA, cam: dC } = doc.delays, camH = Math.round(doc.camBand * H / 2) * 2, moveCam = camH > 0 && dC !== 0
  // Inputs: each piece's picture (0..n-1), the music (n), then a voice copy per piece and a camera copy per piece when those are moved.
  const extra: string[][] = [], at = (s: Seg, d: number) => ['-ss', String(f(s.start - d)), '-t', String(f(s.end - s.start)), '-i', base]
  const voiceIn = segs.map(s => dA === 0 ? -1 : n + (doc.music ? 1 : 0) + extra.push(at(s, dA)) - 1)
  const camIn = segs.map(s => moveCam ? n + (doc.music ? 1 : 0) + extra.push(at(s, dC)) - 1 : -1)
  const parts = segs.map((s, i) => {
    const pace = `setpts=(PTS-STARTPTS)/${s.speed},fps=${fps}`
    const pic = camIn[i] < 0 ? `[${i}:v]${pace}[v${i}]` : `[${i}:v]${pace}[p${i}];[${camIn[i]}:v]${pace},crop=${W}:${camH}:0:0[c${i}];[p${i}][c${i}]overlay=0:0[v${i}]`
    return `${pic};[${voiceIn[i] < 0 ? i : voiceIn[i]}:a]${s.speed !== 1 ? `atempo=${s.speed},` : ''}aresample=48000[a${i}]`
  })
  const v: string[] = []
  if (doc.flip) v.push('hflip')
  if (doc.zoom > 1) v.push(`crop=iw/${f(doc.zoom)}:ih/${f(doc.zoom)}:(iw-ow)*${f(doc.cx)}:(ih-oh)*${f(doc.cy)}`, `scale=${W}:${H}`)
  if (!plain(doc.look)) { const m = colorMatrix(doc.look); v.push(`colorchannelmixer=rr=${m[0]}:rg=${m[1]}:rb=${m[2]}:gr=${m[3]}:gg=${m[4]}:gb=${m[5]}:br=${m[6]}:bg=${m[7]}:bb=${m[8]}`) }
  if (doc.look.contrast !== 1) { const e = `clip((val-127.5)*${f(doc.look.contrast)}+127.5\\,0\\,255)`; v.push(`lutrgb=r='${e}':g='${e}':b='${e}'`) }
  if (doc.fadeIn > 0) v.push(`fade=t=in:st=0:d=${f(doc.fadeIn)}`)
  if (doc.fadeOut > 0) v.push(`fade=t=out:st=${f(Math.max(0, len - doc.fadeOut))}:d=${f(doc.fadeOut)}`)
  v.push('setsar=1', `subtitles=${ass}`, 'format=yuv420p')
  const a = [`volume=${f(doc.volume)}`]
  if (doc.fadeIn > 0) a.push(`afade=t=in:st=0:d=${f(doc.fadeIn)}`)
  if (doc.fadeOut > 0) a.push(`afade=t=out:st=${f(Math.max(0, len - doc.fadeOut))}:d=${f(doc.fadeOut)}`)
  const music = doc.music ? `;[${n}:a]aresample=48000,volume=${f(doc.music.volume)},atrim=0:${f(len)}[mu];[am][mu]amix=inputs=2:duration=first:normalize=0[ao]` : ''
  return ['-nostdin', '-v', 'error', '-y', ...segs.flatMap(s => ['-ss', String(s.start), '-t', String(s.end - s.start), '-i', base]),
    ...(doc.music ? ['-stream_loop', '-1', '-i', doc.music.file] : []), ...extra.flat(),
    '-filter_complex', `${parts.join(';')};${segs.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${n}:v=1:a=1[cv][ca];[cv]${v.join(',')}[vo];[ca]${a.join(',')}[${doc.music ? 'am' : 'ao'}]${music}`,
    '-map', '[vo]', '-map', '[ao]', '-t', String(f(len)), ...codecArgs, // level 4.2 / H.264 1080x1920 at up to 60 fps
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-movflags', '+faststart', out]
}

// Make a doc from anywhere safe to export: sane numbers, pieces in range and in order.
export function cleanDoc(d: EditDoc, baseLength: number): EditDoc {
  const clamp = (x: unknown, lo: number, hi: number, dflt: number) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt }
  const pieces = (d.pieces ?? []).map(s => ({ start: clamp(s.start, 0, baseLength, 0), end: clamp(s.end, 0, baseLength, baseLength), speed: clamp(s.speed, 0.5, 4, 1) })).filter(s => s.end - s.start >= 0.1)
  const base = defaultDoc(baseLength), room = delayRange(pieces.length ? pieces : base.pieces, baseLength)
  return { pieces: pieces.length ? pieces : base.pieces, zoom: clamp(d.zoom, 1, 4, 1), cx: clamp(d.cx, 0, 1, 0.5), cy: clamp(d.cy, 0, 1, 0.5), flip: !!d.flip,
    look: { brightness: clamp(d.look?.brightness, 0.5, 1.5, 1), contrast: clamp(d.look?.contrast, 0.5, 1.5, 1), saturation: clamp(d.look?.saturation, 0, 2, 1), warmth: clamp(d.look?.warmth, -1, 1, 0) },
    fadeIn: clamp(d.fadeIn, 0, 5, 0), fadeOut: clamp(d.fadeOut, 0, 5, 0), volume: clamp(d.volume, 0, 2, 1),
    music: d.music?.file ? { file: String(d.music.file), volume: clamp(d.music.volume, 0, 2, 0.5) } : null,
    captions: { ...base.captions, ...d.captions, size: clamp(d.captions?.size, 30, 160, 88), y: clamp(d.captions?.y, 0.05, 0.98, 0.77), censor: d.captions?.censor ?? true },
    delays: { captions: clamp(d.delays?.captions, -MAX_DELAY, MAX_DELAY, 0), audio: clamp(d.delays?.audio, room.min, room.max, 0), cam: clamp(d.delays?.cam, room.min, room.max, 0) },
    camBand: clamp(d.camBand, 0, 0.6, 0),
    texts: (d.texts ?? []).map(l => ({ ...newText(0, baseLength), ...l, font: String(l.font).replace(/[,\n]/g, ''), size: clamp(l.size, 16, 300, 80), outlineW: clamp(l.outlineW, 0, 40, 0), x: clamp(l.x, 0, 1, 0.5), y: clamp(l.y, 0, 1, 0.5),
      rotate: clamp(l.rotate, -180, 180, 0), animDur: clamp(l.animDur, 0.05, 2, 0.3) })) }
}

function selftest(): void {
  const same = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`) }
  const ok = (v: unknown, what: string) => { if (!v) throw new Error(what) }
  same(assTime(0), '0:00:00.00'); same(assTime(3725.5), '1:02:05.50')
  const w: Word[] = [{ start: 0, end: 0.4, text: 'hello' }, { start: 0.5, end: 0.9, text: 'big' }, { start: 1, end: 1.4, text: 'world' }, { start: 1.5, end: 2, text: 'again' }, { start: 5, end: 5.5, text: '{x}' }]
  same(groupWords(w).map(g => g.length), [3, 1, 1]) // max 3 words, then a pause splits
  const pieces = [{ start: 10, end: 20, speed: 1 }, { start: 20, end: 26, speed: 3 }, { start: 30, end: 45, speed: 1 }]
  same(outLength(pieces), 27)
  same(wrapText('HOW A PRO PLAYS 1V1 POST-PLANT', 20), 'HOW A PRO PLAYS 1V1\nPOST-PLANT')
  same(remapWords([{ start: 11, end: 12, text: 'a' }, { start: 22, end: 23, text: 'fast' }, { start: 27, end: 28, text: 'gone' }, { start: 31, end: 32, text: 'b' }], pieces),
    [{ text: 'a', start: 1, end: 2 }, { text: 'b', start: 13, end: 14 }]) // 10 s + 2 s of fast-forward before the third piece
  same([toBase(pieces, 5), toBase(pieces, 11), toBase(pieces, 13), toBase(pieces, 99)], [15, 23, 31, 45])
  same([fromBase(pieces, 15), fromBase(pieces, 23), fromBase(pieces, 28), fromBase(pieces, 31)], [5, 11, null, 13])
  same(remapWords([{ start: 9.5, end: 10.5, text: 'edge' }, { start: 9, end: 10.2, text: 'out' }, { start: 19.8, end: 21, text: 'late' }], pieces), [{ text: 'edge', start: 0, end: 0.5 }]) // mostly inside: kept, trimmed
  same(censor('What the fuck, SHIT motherfucker bhenchod hello'), 'What the f**k, S**T motherf**ker b******d hello')
  same(delayRange([{ start: 10, end: 40, speed: 1 }], 45), { min: -5, max: 10 })
  same(delayRange([{ start: 0, end: 30, speed: 1 }], 30), { min: -0, max: 0 }) // no spare video: nothing to move
  same(clipWords([{ start: 11, end: 12, text: 'a' }], { ...defaultDoc(30), pieces: [{ start: 10, end: 20, speed: 1 }], delays: { captions: 0.5, audio: 1, cam: 0 } }), [{ text: 'a', start: 2.5, end: 3.5 }]) // follows the voice too
  same(clipWords([{ start: 8.5, end: 9, text: 'heard' }, { start: 19.2, end: 19.6, text: 'unheard' }], { ...defaultDoc(30), pieces: [{ start: 10, end: 20, speed: 1 }, { start: 30, end: 35, speed: 1 }], delays: { captions: 0, audio: 2, cam: 0 } }),
    [{ text: 'heard', start: 0.5, end: 1 }]) // the voice copy plays 8-18 then 28-33
  same(colorMatrix(LOOKS.None), [1, 0, 0, 0, 1, 0, 0, 0, 1])
  same(colorMatrix({ ...LOOKS.None, saturation: 0 }), [0.213, 0.715, 0.072, 0.213, 0.715, 0.072, 0.213, 0.715, 0.072]) // grey: every channel becomes the luma
  const doc = defaultDoc(30)
  const layer = newText(2, 30, { id: 'a', text: 'Hi {\\b1}\nthere', animIn: 'slide', animOut: 'fade', animDur: 0.5, x: 0.5, y: 0.25 })
  const ass = buildAss({ ...doc, texts: [layer] }, w)
  ok(ass.includes('{\\c&HFFE5FF&}') === false && ass.includes('{\\c&H00E5FF&}HELLO{\\c&HFFFFFF&} BIG WORLD'), 'highlighted caption word') // #ffe500 is 00E5FF in ASS order
  ok(!ass.includes('{x}') && !ass.includes('{X}') && ass.includes('Hi b1\\Nthere'), 'speech and typed text cannot inject tags')
  ok(ass.includes('\\move(540,600,540,480)\\fad(500,0)') && ass.includes('\\pos(540,480)\\fad(0,500)'), 'slide in, fade out')
  same(ass.match(/^Dialogue: 1/gm)!.length, 3) // in, hold, out
  same(buildAss({ ...doc, captions: { ...doc.captions, on: false } }, w).match(/^Dialogue/gm), null) // captions off: nothing drawn
  same(layerPose(layer, 1), null)
  same(layerPose(layer, 2.25), { opacity: 0.5, dy: 60, scale: 1 })
  same(layerPose(layer, 3), { opacity: 1, dy: 0, scale: 1 })
  same(layerPose(layer, 4.75), { opacity: 0.5, dy: 0, scale: 1 })
  const args = exportArgs('b.mp4', { ...doc, pieces, zoom: 2, flip: true, look: LOOKS['Black and white'], fadeOut: 1, volume: 0, music: { file: '/m.mp3', volume: 0.5 } }, 'x.ass', 'o.mp4', 60).join(' ')
  ok(args.includes('-ss 20 -t 6 -i b.mp4') && args.includes('[1:v]setpts=(PTS-STARTPTS)/3,fps=60[v1];[1:a]atempo=3,aresample=48000[a1]'), 'each piece is its own input at its speed')
  ok(args.includes('hflip,crop=iw/2:ih/2:(iw-ow)*0.5:(ih-oh)*0.5,scale=1080:1920,colorchannelmixer=rr=0.213'), 'flip, zoom, look')
  ok(args.includes('fade=t=out:st=26:d=1') && args.includes('volume=0,afade=t=out:st=26:d=1[am]') && args.includes('[3:a]aresample=48000,volume=0.5,atrim=0:27[mu]'), 'fade, mute, music')
  ok(!exportArgs('b.mp4', doc, 'x.ass', 'o.mp4').join(' ').includes('colorchannelmixer'), 'an untouched look adds no colour filter')
  const moved = exportArgs('b.mp4', { ...doc, pieces: [{ start: 10, end: 20, speed: 1 }, { start: 30, end: 35, speed: 1 }], camBand: 608 / 1920, delays: { captions: 0, audio: 1.5, cam: -2 }, music: { file: '/m.mp3', volume: 0.5 } }, 'x.ass', 'o.mp4', 60).join(' ')
  ok(moved.includes('-ss 8.5 -t 10 -i b.mp4 -ss 28.5 -t 5 -i b.mp4 -ss 12 -t 10 -i b.mp4 -ss 32 -t 5 -i b.mp4'), 'voice read 1.5 s earlier, camera 2 s later, after the music input')
  ok(moved.includes('[5:v]setpts=(PTS-STARTPTS)/1,fps=60,crop=1080:608:0:0[c0];[p0][c0]overlay=0:0[v0];[3:a]aresample=48000[a0]') && moved.includes('[2:a]aresample=48000,volume=0.5'), 'camera band over the picture, voice from its copy, music still input n')
  ok(!exportArgs('b.mp4', { ...doc, camBand: 0.3 }, 'x.ass', 'o.mp4').join(' ').includes('overlay=0:0'), 'no delay: no extra inputs')
  same(cleanDoc({ ...doc, pieces: [{ start: 10, end: 20, speed: 1 }], delays: { captions: 99, audio: 50, cam: -50 } } as EditDoc, 25).delays, { captions: 10, audio: 10, cam: -5 })
  const cleaned = cleanDoc({ ...doc, zoom: 99, pieces: [{ start: -5, end: 9999, speed: 0 }, { start: 3, end: 3, speed: 1 }], texts: [{ ...layer, font: 'A,B', size: NaN }] } as EditDoc, 30)
  same([cleaned.zoom, cleaned.pieces, cleaned.texts[0].font, cleaned.texts[0].size], [4, [{ start: 0, end: 30, speed: 0.5 }], 'AB', 80])
  console.log('edit selftest ok')
}
if (typeof process !== 'undefined' && process.argv?.[1]?.endsWith('edit.ts') && process.argv.includes('--selftest')) selftest()
