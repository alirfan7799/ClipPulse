// Headless Gemini API calls with native multimodal image input and JSON-schema structured output.
// Every call is added to the usage ledger.
import { GoogleGenAI } from '@google/genai'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

export type AskOpts = {
  model?: string
  effort?: string
  files?: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  usageFile?: string
  apiKey?: string
  timeoutMs?: number
}

export const DEFAULT_MODEL = 'gemini-4-hydrogen'
export const DEFAULT_SCAN_MODEL = 'gemini-3.5-flash-lite'

export const CURATED_MODELS = [
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (Fast & balanced)', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], group: 'Gemini 4' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon (Frontier fast)', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], group: 'Gemini 4' },
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon (Frontier coding & research)', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], group: 'Gemini 4' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon (Deepest reasoning)', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], group: 'Gemini 4' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite (Ultra-fast scan)', efforts: ['minimal', 'low', 'medium', 'high'], group: 'Fast & Lite' },
  { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash-Lite (Lightweight)', efforts: ['minimal', 'low', 'medium', 'high'], group: 'Fast & Lite' },
]

// Approximate USD per 1M tokens [input, output] for local usage ledger estimates.
const RATES: Record<string, [number, number]> = {
  'gemini-4-carbon': [2.5, 15.0],
  'gemini-4-neon': [1.25, 10.0],
  'gemini-4-argon': [1.0, 6.0],
  'gemini-4-hydrogen': [0.5, 3.0],
  'gemini-3.5-flash-lite': [0.1, 0.4],
  'gemini-3.1-flash-lite': [0.075, 0.3],
  'gemini-3.5-transcribe': [0.15, 0.6],
}

const estimateCost = (model: string, inputTokens: number, outputTokens: number): number => {
  const key = Object.keys(RATES).find(k => model.includes(k)) ?? DEFAULT_MODEL
  const [inRate, outRate] = RATES[key]
  return (inputTokens * inRate + outputTokens * outRate) / 1_000_000
}

function getApiKey(o: AskOpts): string {
  const env = o.env ?? process.env
  const key = (o.apiKey || env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '').trim()
  if (!key) throw new Error('No Gemini API key is set. Add it in Settings or .env.')
  return key
}

const normalizeThinking = (effort?: string): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined => {
  if (!effort) return undefined
  if (effort === 'max') return 'xhigh'
  if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) return effort as any
  return undefined
}

const mimeFor = (file: string): string => {
  const ext = path.extname(file).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.wav') return 'audio/wav'
  if (ext === '.mp3') return 'audio/mp3'
  return 'image/jpeg'
}

function buildInput(prompt: string, o: AskOpts) {
  const files = (o.files ?? []).filter(Boolean)
  if (!files.length) return prompt
  const content: any[] = [{ type: 'text', text: prompt }]
  for (const f of files) {
    const full = path.isAbsolute(f) ? f : o.cwd ? path.join(o.cwd, f) : f
    if (!existsSync(full)) continue
    const ext = path.extname(full).toLowerCase()
    const isAudio = ext === '.wav' || ext === '.mp3'
    content.push({
      type: isAudio ? 'audio' : 'image',
      data: readFileSync(full).toString('base64'),
      mime_type: mimeFor(full),
    })
  }
  return content.length > 1 ? content : prompt
}

async function once(sys: string, prompt: string, schema: string, o: AskOpts): Promise<any> {
  const env = o.env ?? process.env
  const key = getApiKey(o)
  const model = (o.model || DEFAULT_MODEL).replace(/^models\//, '')
  const input = buildInput(prompt, o)
  const ai = new GoogleGenAI({ apiKey: key, ...(Array.isArray(input) ? { apiVersion: 'v1beta' } : {}) })
  const parsedSchema = typeof schema === 'string' ? JSON.parse(schema) : schema
  const thinking = normalizeThinking(o.effort)

  const call = (useThinking: boolean) => ai.interactions.create({
    model,
    system_instruction: sys,
    input,
    store: false,
    generation_config: {
      max_output_tokens: 8192,
      ...(useThinking && thinking ? { thinking_level: thinking } : {}),
    },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: parsedSchema,
    },
  })

  const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Gemini request timed out after ${Math.round(ms / 1000)}s`)), ms)
    p.then(v => { clearTimeout(t); resolve(v) }, e => { clearTimeout(t); reject(e) })
  })

  let interaction: any
  try {
    interaction = await withTimeout(call(true), o.timeoutMs ?? 75_000)
  } catch (e: any) {
    // If a specific model does not accept thinking_level, retry cleanly without it.
    if (thinking && /thinking|generation_config|invalid/i.test(String(e?.message ?? e))) {
      interaction = await withTimeout(call(false), o.timeoutMs ?? 75_000)
    } else {
      throw e
    }
  }

  const raw = (interaction.output_text ?? '').trim()
  if (!raw) throw new Error(`Gemini (${model}) returned an empty response.`)
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim()
  let parsed: any
  try { parsed = JSON.parse(cleaned) }
  catch (e: any) { throw new Error(`Gemini returned invalid JSON: ${cleaned.slice(0, 240)}`) }

  const u = interaction.usage
  const inTok = u?.total_input_tokens ?? 0
  const outTok = (u?.total_output_tokens ?? 0) + (u?.total_thought_tokens ?? 0)
  const file = o.usageFile ?? env.CLIPPER_USAGE
  if (file) {
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify({
      ts: new Date().toISOString(),
      mode: 'api',
      models: [model],
      cost_usd: estimateCost(model, inTok, outTok),
      input_tokens: inTok,
      output_tokens: outTok,
    }) + '\n')
  }
  return parsed
}

// On 503/capacity spikes or transient errors, retry once and automatically fall back to healthy Gemini models.
const FALLBACK_MODELS = ['gemini-4-argon', 'gemini-4-neon', 'gemini-3.5-flash-lite']
export async function ask(sys: string, prompt: string, schema: string, o: AskOpts = {}): Promise<any> {
  const primary = (o.model || DEFAULT_MODEL).replace(/^models\//, '')
  try { return await once(sys, prompt, schema, o) } catch (e: any) {
    const msg = String(e?.message ?? e)
    if (/No Gemini API key|API_KEY_INVALID|API key not valid|PERMISSION_DENIED/i.test(msg)) throw e
    const overloaded = /503|429|UNAVAILABLE|high demand|overloaded|timed out|resource exhausted/i.test(msg)
    if (overloaded) {
      for (const alt of FALLBACK_MODELS) {
        if (alt === primary) continue
        try { return await once(sys, prompt, schema, { ...o, model: alt }) } catch { /* try next fallback */ }
      }
    }
    await new Promise(r => setTimeout(r, 3000))
    return once(sys, prompt, schema, o)
  }
}

// Fallback speech-to-text using Gemini when whisper-cli is not installed locally.
export async function transcribeAudio(wavFile: string, lang: string, o: AskOpts = {}): Promise<{ start: number; end: number; text: string }[]> {
  const schema = JSON.stringify({
    type: 'object',
    required: ['words'],
    additionalProperties: false,
    properties: {
      words: {
        type: 'array',
        items: {
          type: 'object',
          required: ['start', 'end', 'text'],
          additionalProperties: false,
          properties: {
            start: { type: 'number' },
            end: { type: 'number' },
            text: { type: 'string' },
          },
        },
      },
    },
  })
  const sys = 'You transcribe spoken words from an audio clip with accurate word-level start and end timestamps in seconds relative to the start of the audio file. Return every spoken word in order. If there is no intelligible speech (only silence, tones, sound effects, or instrumental music), immediately return {"words": []}.'
  const prompt = lang && lang !== 'auto'
    ? `Transcribe every spoken word in this audio (language hint: ${lang}). Return word timestamps in seconds, or {"words": []} if no speech.`
    : 'Transcribe every spoken word in this audio in the language spoken. Return word timestamps in seconds, or {"words": []} if no speech.'
  const res = await ask(sys, prompt, schema, { ...o, model: 'gemini-3.5-flash-lite', effort: 'minimal', files: [wavFile], timeoutMs: 35_000 })
  return (res.words ?? []).filter((w: any) => typeof w.text === 'string' && w.text.trim() && Number.isFinite(w.start) && Number.isFinite(w.end))
    .map((w: any) => ({ start: Math.max(0, Number(w.start)), end: Math.max(Number(w.start) + 0.08, Number(w.end)), text: w.text.trim() }))
}

export async function listGeminiModels(apiKey: string) {
  const ai = new GoogleGenAI({ apiKey })
  const pager = await ai.models.list({ config: { pageSize: 50 } })
  const live: typeof CURATED_MODELS = []
  const seen = new Set(CURATED_MODELS.map(m => m.id))
  for await (const m of pager) {
    const id = String(m.name ?? '').replace(/^models\//, '')
    if (!id || seen.has(id)) continue
    if (!/gemini/i.test(id) || /embedding|tts|image|omni|genie|lyria|decision|live|1\.5|2\.0|2\.5/i.test(id)) continue
    seen.add(id)
    live.push({ id, name: m.displayName ? `${m.displayName} (${id})` : id, efforts: ['minimal', 'low', 'medium', 'high'], group: 'From your Gemini account' })
  }
  return [...CURATED_MODELS, ...live]
}

export async function testGeminiKey(apiKey: string): Promise<{ ok: boolean; message: string }> {
  if (!apiKey) return { ok: false, message: 'No key saved.' }
  const ai = new GoogleGenAI({ apiKey })
  await ai.interactions.create({
    model: DEFAULT_SCAN_MODEL,
    input: 'Reply with ok',
    store: false,
    generation_config: { max_output_tokens: 8, thinking_level: 'minimal' },
  })
  return { ok: true, message: 'Gemini API key verified and ready.' }
}

// Run fn over items, at most `limit` at a time, keeping the order of results.
export async function pool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let i; (i = next++) < items.length;) out[i] = await fn(items[i], i)
  }))
  return out
}
