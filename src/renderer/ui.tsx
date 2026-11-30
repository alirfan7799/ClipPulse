// Small pieces every screen uses: the bridge to the main process, the toast, form controls and the one-at-a-time video player.
import { useEffect, useState, type ReactNode } from 'react'

export const bridge = (window as any).clipper
export const api = (channel: string, ...args: any[]): Promise<any> => bridge.invoke(channel, ...args)

export type Ctx = { st: any; refresh: () => Promise<void>; go: (v: string) => void; runInTerminal: (cmd: string) => void }

export const toast = { show: (_text: string, _bad?: boolean): void => {} }
// Run an action; show its error (or an optional success line) at the bottom of the window.
export async function act<T>(fn: () => Promise<T>, done?: string): Promise<T | undefined> {
  try { const r = await fn(); if (done) toast.show(done); return r }
  catch (e: any) { toast.show(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true) }
}

export const PLATFORMS = ['youtube', 'tiktok', 'instagram', 'facebook'] as const
export const NAMES: Record<string, string> = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook' }
export const KINDS: Record<string, string> = { clutch: 'Clutch', comeback: 'Comeback', multi_kill: 'Multi-kill', skill: 'Skill shot', glitch: 'Glitch', funny: 'Funny', fail: 'Fail', surprise: 'Surprise',
  reaction: 'Reaction', stunt: 'Stunt', new_detail: 'New detail', story: 'Story', tip: 'Tip', talk: 'Talk', other: 'Moment' }
// The kinds of clip the owner can ask for on Create (the engine's own guidance covers the rest).
export const WANTS: [string, string][] = [['funny', 'Funny'], ['story', 'Story'], ['difference', 'Different or interesting'], ['surprise', 'Surprise'], ['detail', 'Details'], ['clutch', 'Clutch'],
  ['comeback', 'Comeback'], ['skill', 'Skill play'], ['fight', 'Fights and kills'], ['glitch', 'Glitch'], ['fail', 'Fail'], ['reaction', 'Reaction'], ['tip', 'Tips']]
export const TONES = ['Hype', 'Funny', 'Serious', 'Dramatic', 'Curious', 'Chill']

export const clock = (s: number | null | undefined): string => s == null ? '' : [Math.floor(s / 3600), Math.floor(s / 60) % 60, Math.floor(s) % 60]
  .filter((v, i) => i > 0 || v > 0).map((v, i) => i === 0 ? String(v) : String(v).padStart(2, '0')).join(':')
export const compact = (n: number | null | undefined): string => n == null ? '–' : new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n)
export const day = (iso: string | null): string => iso ? new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Now'
export const fileUrl = (file: string, rev?: number): string => {
  const norm = file.replace(/\\/g, '/')
  const parts = norm.split('/').map((s, i) => (i === 0 && /^[A-Za-z]:$/.test(s)) ? s : encodeURIComponent(s))
  return (norm.startsWith('/') ? 'file://' : 'file:///') + parts.join('/') + (rev ? `?v=${rev}` : '')
}

export function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return <div className="seg">{options.map(([v, label]) => <button key={v} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>{label}</button>)}</div>
}
export const Field = ({ label, children }: { label: string; children: ReactNode }) => <label className="field">{label}{children}</label>

// A text box that saves when you leave it.
export function SaveInput({ value, onSave, secret, placeholder, wide, list }: { value: string; onSave: (v: string) => void; secret?: boolean; placeholder?: string; wide?: boolean; list?: string }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return <input type={secret ? 'password' : 'text'} value={v} placeholder={placeholder} list={list} style={wide ? { width: 340 } : undefined}
    onChange={e => setV(e.target.value)} onBlur={() => v !== value && onSave(v)} onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
}
export function SaveArea({ value, onSave, rows = 3, placeholder }: { value: string; onSave: (v: string) => void; rows?: number; placeholder?: string }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return <textarea rows={rows} value={v} placeholder={placeholder} onChange={e => setV(e.target.value)} onBlur={() => v !== value && onSave(v)} />
}

// A still with a play button; the video itself loads only when asked for, and starting one stops the one before.
// (Loading every clip's full-quality video at once is what left a clip unplayable.)
let playing: (() => void) | null = null
export function Player({ file, rev }: { file: string; rev?: number }) {
  const [on, setOn] = useState(false), [bad, setBad] = useState(false), [tries, setTries] = useState(0) // the still may not be made yet: look again a few times
  useEffect(() => { setOn(false); setBad(false); setTries(0) }, [file, rev])
  const start = () => { playing?.(); playing = () => setOn(false); setBad(false); setOn(true) }
  if (bad) return <div className="frame msg"><b>This clip would not play here.</b>
    <button className="btn" onClick={() => api('file:open', file)}>Open in default player</button><button className="btn quiet" onClick={start}>Try again</button></div>
  return <div className="frame">{on ? <video src={fileUrl(file, rev)} controls autoPlay onError={() => setBad(true)} />
    : <button className="poster" onClick={start} aria-label="Play"><img key={tries} src={fileUrl(file.replace(/\.mp4$/, '.jpg'), (rev ?? 0) * 10 + tries + 1)} alt="" onError={e => { e.currentTarget.style.visibility = 'hidden'; if (tries < 5) setTimeout(() => setTries(t => t + 1), 3000) }} /><span className="play" /></button>}</div>
}
