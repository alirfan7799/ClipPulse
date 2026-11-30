// The clip editor: cut and speed, text layers, captions, look and reframing, sound. Every change goes through one history
// (undo and redo), and Save renders the clip again from its clean base video, so edits never stack on earlier edits.
// The preview is drawn by the browser; the saved file is drawn by ffmpeg from the same numbers (see ../edit.ts).
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { act, api, clock, fileUrl } from './ui.tsx'
import { censor, clipWords, colorMatrix, delayRange, FONTS, fromBase, groupWords, LANGUAGES, layerPose, LOOKS, MAX_DELAY, newText, outLength, TEXT_STYLES, toBase, type EditDoc, type TextLayer, type Words } from '../edit.ts'

type Opened = { doc: EditDoc; original: EditDoc; words: Words; length: number; src: string; legacy: boolean }
const LANG_NAME: Record<string, string> = { native: 'Original script', roman: 'Roman letters' }
const ANIMS: [string, string][] = [['none', 'None'], ['fade', 'Fade'], ['slide', 'Slide'], ['pop', 'Pop']]

// libass sizes a font by its full line height, the browser by its em: this is the factor between the two for a font.
const ratios = new Map<string, number>()
function ratio(font: string): number {
  if (!ratios.has(font)) {
    const c = document.createElement('canvas').getContext('2d')!
    c.font = `100px "${font}"`
    const m = c.measureText('Hg')
    ratios.set(font, (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent) / 100 || 1.2)
  }
  return ratios.get(font)!
}

function Slider({ label, value, min, max, step, onChange, show }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; show?: (v: number) => string }) {
  return <label className="slider"><span>{label}</span><input type="range" min={min} max={max} step={step} value={value} onChange={e => onChange(Number(e.target.value))} /><output>{show ? show(value) : value}</output></label>
}
const Row = ({ label, children }: { label: string; children: ReactNode }) => <label className="slider"><span>{label}</span>{children}</label>

export function Editor({ jobId, clip, onClose }: { jobId: string; clip: any; onClose: () => void }) {
  const [data, setData] = useState<Opened | null>(null)
  const [hist, setHist] = useState<{ past: EditDoc[]; doc: EditDoc; future: EditDoc[] } | null>(null)
  const [t, setT] = useState(0), [playing, setPlaying] = useState(false), [sel, setSel] = useState<string | null>(null), [tab, setTab] = useState('cut'), [busy, setBusy] = useState('')
  const [k, setK] = useState(0.3) // stage pixels per pixel of the 1080-wide frame
  const video = useRef<HTMLVideoElement>(null), music = useRef<HTMLAudioElement>(null), stage = useRef<HTMLDivElement>(null)
  const voice = useRef<HTMLVideoElement>(null), camv = useRef<HTMLVideoElement>(null) // the moved voice and camera, for the preview
  const last = useRef({ key: '', at: 0 }), live = useRef<EditDoc | null>(null)
  const doc = hist?.doc ?? null
  live.current = doc

  useEffect(() => { void act(() => api('edit:open', jobId, clip.file)).then((r: Opened | undefined) => { if (!r) return onClose(); setData(r); setHist({ past: [], doc: r.doc, future: [] }) }) }, [])
  useEffect(() => {
    if (!stage.current) return
    const ro = new ResizeObserver(() => stage.current && setK(stage.current.clientWidth / 1080))
    ro.observe(stage.current)
    return () => ro.disconnect()
  }, [!!data])

  // One history for everything. Changes of the same kind in quick succession (a drag, typing) count as one step.
  const change = (next: EditDoc, key = ''): void => {
    const now = Date.now(), merge = !!key && key === last.current.key && now - last.current.at < 800
    last.current = { key, at: now }
    setHist(h => h && { past: merge ? h.past : [...h.past.slice(-199), h.doc], doc: next, future: [] })
  }
  const undo = () => { last.current.key = ''; setHist(h => h && h.past.length ? { past: h.past.slice(0, -1), doc: h.past.at(-1)!, future: [h.doc, ...h.future] } : h) }
  const redo = () => { last.current.key = ''; setHist(h => h && h.future.length ? { past: [...h.past, h.doc], doc: h.future[0], future: h.future.slice(1) } : h) }

  const len = doc ? outLength(doc.pieces) : 0
  // The moved voice and camera are their own copies of the base video, kept the delay behind (or ahead of) the picture.
  const follow = (): void => {
    const v = video.current, d = live.current?.delays
    if (!v || !d) return
    for (const [el, by] of [[voice.current, d.audio], [camv.current, d.cam]] as const) {
      if (!el) continue
      if (by === 0) { if (!el.paused) el.pause(); continue }
      const want = Math.max(0, v.currentTime - by)
      if (Math.abs(el.currentTime - want) > 0.12) el.currentTime = want
      if (el.playbackRate !== v.playbackRate) el.playbackRate = v.playbackRate
      if (v.paused !== el.paused) void (v.paused ? el.pause() : el.play())
    }
  }
  const seek = (to: number, pieces = doc?.pieces): void => { // pieces: pass the new list when seeking right after a cut
    if (!pieces || !video.current) return
    const at = Math.min(outLength(pieces), Math.max(0, to))
    video.current.currentTime = Math.min(toBase(pieces, at), pieces.at(-1)!.end - 0.03)
    if (music.current?.duration) music.current.currentTime = at % music.current.duration
    follow()
    setT(at)
  }

  // Playback walks the pieces: skip what was cut out, play each piece at its own speed, stop after the last one.
  useEffect(() => {
    const v = video.current
    if (!playing || !v) return
    let raf = 0
    const step = () => {
      const segs = live.current!.pieces, cur = segs.find(s => s.end - 0.03 > v.currentTime)
      if (!cur) { setPlaying(false); setT(outLength(segs)); return }
      if (v.currentTime < cur.start) v.currentTime = cur.start
      if (v.playbackRate !== cur.speed) v.playbackRate = cur.speed
      setT(fromBase(segs, Math.max(cur.start, v.currentTime)) ?? 0)
      follow()
      raf = requestAnimationFrame(step)
    }
    void v.play(); void music.current?.play()
    raf = requestAnimationFrame(step)
    return () => { cancelAnimationFrame(raf); v.pause(); music.current?.pause(); voice.current?.pause(); camv.current?.pause() }
  }, [playing])
  const toggle = () => { if (!playing && t >= len - 0.05) seek(0); setPlaying(p => !p) }

  useEffect(() => {
    if (!doc || !video.current) return
    const moved = doc.delays.audio !== 0 // the sound then comes from the voice copy
    video.current.volume = Math.min(1, doc.volume); video.current.muted = doc.volume === 0 || moved
    if (voice.current) { voice.current.volume = Math.min(1, doc.volume); voice.current.muted = doc.volume === 0 || !moved }
    if (music.current) music.current.volume = Math.min(1, doc.music?.volume ?? 0)
    follow()
  }, [doc?.volume, doc?.music?.volume, doc?.music?.file, doc?.delays.audio, doc?.delays.cam, !!data])
  useEffect(() => { if (doc && t > len) seek(len) }, [len])

  const layer = doc?.texts.find(l => l.id === sel) ?? null
  const setLayer = (id: string, patch: Partial<TextLayer>, key = ''): void => change({ ...doc!, texts: doc!.texts.map(l => l.id === id ? { ...l, ...patch } : l) }, key)
  const removeLayer = (id: string) => { change({ ...doc!, texts: doc!.texts.filter(l => l.id !== id) }); setSel(null) }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo() }
      else if (typing) return
      else if (e.key === ' ') { e.preventDefault(); toggle() }
      else if ((e.key === 'Backspace' || e.key === 'Delete') && sel) removeLayer(sel)
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') seek(t + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : 0.1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const caps = useMemo(() => !data || !doc ? [] : groupWords(clipWords(data.words[doc.captions.lang] ?? [], doc)), [data, doc?.captions.lang, doc?.pieces, doc?.delays.captions, doc?.delays.audio])
  if (!data || !doc) return <div className="editor"><div className="empty"><h1>Opening the editor</h1></div></div>

  // ---- cutting
  let acc = 0
  const spans = doc.pieces.map(p => { const from = acc; acc += (p.end - p.start) / p.speed; return { from, to: acc } })
  const curI = Math.max(0, spans.findIndex(s => t < s.to)), cur = doc.pieces[curI] ?? doc.pieces.at(-1)!, here = toBase(doc.pieces, t)
  const setPieces = (pieces: EditDoc['pieces'], key = '') => change({ ...doc, pieces }, key)
  const split = () => { if (here - cur.start > 0.2 && cur.end - here > 0.2) setPieces(doc.pieces.flatMap((p, i) => i === curI ? [{ ...p, end: here }, { ...p, start: here }] : [p])) }
  const save = async () => {
    setPlaying(false); setBusy('Saving')
    const r = await act(() => api('edit:save', jobId, clip.file, doc), 'Saved')
    setBusy('')
    if (r) onClose()
  }
  const pickLang = async (lang: string) => {
    if (!data.words[lang]) {
      setBusy('Translating')
      const words = await act(() => api('edit:translate', jobId, clip.file, lang))
      setBusy('')
      if (!words) return
      setData({ ...data, words })
    }
    change({ ...doc, captions: { ...doc.captions, lang, on: true } })
  }

  // ---- what is on the stage right now
  const m = colorMatrix(doc.look), c = doc.captions
  const fade = Math.max(doc.fadeIn > 0 && t < doc.fadeIn ? 1 - t / doc.fadeIn : 0, doc.fadeOut > 0 && t > len - doc.fadeOut ? (t - (len - doc.fadeOut)) / doc.fadeOut : 0)
  const group = c.on ? caps.findLast(g => g[0].start <= t && t < g.at(-1)!.end + 0.4) : undefined
  const drag = (l: TextLayer) => (e: React.PointerEvent) => {
    e.stopPropagation(); setSel(l.id); setTab('text')
    const box = stage.current!.getBoundingClientRect(), from = { x: l.x, y: l.y, px: e.clientX, py: e.clientY }
    const move = (ev: PointerEvent) => setLayer(l.id, { x: Math.min(1, Math.max(0, from.x + (ev.clientX - from.px) / box.width)), y: Math.min(1, Math.max(0, from.y + (ev.clientY - from.py) / box.height)) }, 'drag' + l.id)
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
  }
  const scrub = (e: React.PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect(), to = (x: number) => seek((x - box.left) / box.width * len)
    setPlaying(false); to(e.clientX)
    const move = (ev: PointerEvent) => to(ev.clientX), up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
  }

  return <div className="editor">
    <header className="ed-top">
      <b className="grow">{clip.title}</b>
      <button className="btn quiet" disabled={!hist!.past.length} onClick={undo} title="Ctrl+Z / Command+Z">Undo</button>
      <button className="btn quiet" disabled={!hist!.future.length} onClick={redo} title="Ctrl+Shift+Z / Shift+Command+Z">Redo</button>
      <button className="btn quiet" onClick={() => change(data.original)}>Back to Clipper's version</button>
      <button className="btn quiet" onClick={onClose}>Close without saving</button>
      <button className="btn go" disabled={!!busy} onClick={save}>{busy || 'Save'}</button>
    </header>
    <div className="ed-body">
      <div className="ed-left">
        <div className="stage" ref={stage} onPointerDown={() => setSel(null)}>
          <svg width="0" height="0" style={{ position: 'absolute' }}><filter id="ed-look" colorInterpolationFilters="sRGB">
            <feColorMatrix type="matrix" values={`${m[0]} ${m[1]} ${m[2]} 0 0 ${m[3]} ${m[4]} ${m[5]} 0 0 ${m[6]} ${m[7]} ${m[8]} 0 0 0 0 0 1 0`} />
            <feComponentTransfer>{['R', 'G', 'B'].map(ch => { const F = `feFunc${ch}` as 'feFuncR'; return <F key={ch} type="linear" slope={doc.look.contrast} intercept={(1 - doc.look.contrast) / 2} /> })}</feComponentTransfer>
          </filter></svg>
          <div className="zoomer" style={{ transform: `scale(${doc.zoom})`, transformOrigin: `${doc.cx * 100}% ${doc.cy * 100}%` }}>
            <video ref={video} src={data.src} playsInline preload="auto" style={{ filter: 'url(#ed-look)', transform: doc.flip ? 'scaleX(-1)' : undefined }} onClick={toggle} />
            {doc.camBand > 0 && doc.delays.cam !== 0 && <div style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: `${doc.camBand * 100}%`, overflow: 'hidden', pointerEvents: 'none' }}>
              <video ref={camv} src={data.src} muted playsInline preload="auto" onLoadedMetadata={follow} style={{ height: `${100 / doc.camBand}%`, filter: 'url(#ed-look)', transform: doc.flip ? 'scaleX(-1)' : undefined }} /></div>}
            <video ref={voice} src={data.src} playsInline preload="auto" onLoadedMetadata={follow} style={{ display: 'none' }} />
          </div>
          {fade > 0 && <div className="fadeover" style={{ opacity: fade }} />}
          {group && <div className="cap" style={{ bottom: `${(1 - c.y) * 100}%`, fontFamily: `"${c.font}"`, fontSize: c.size * k / ratio(c.font), WebkitTextStroke: `${2 * Math.max(3, Math.round(c.size / 12.5)) * k}px #000` }}>
            {group.map((w, i) => <span key={i} style={{ color: w.start <= t && (group[i + 1]?.start ?? Infinity) > t ? c.highlight : '#fff' }}>{(c.censor ? censor(w.text) : w.text).toUpperCase()} </span>)}</div>}
          {doc.texts.map(l => {
            const pose = layerPose(l, t)
            if (!pose && l.id !== sel) return null
            return <div key={l.id} className={`layer ${l.id === sel ? 'on' : ''}`} onPointerDown={drag(l)} style={{ left: `${l.x * 100}%`, top: `${l.y * 100}%`, opacity: Math.max(pose?.opacity ?? 0, l.id === sel ? 0.35 : 0), // the selected text stays faintly visible outside its time, so it can still be placed
              transform: `translate(-50%, -50%) translateY(${(pose?.dy ?? 0) * k}px) rotate(${l.rotate}deg) scale(${pose?.scale ?? 1})`,
              fontFamily: `"${l.font}"`, fontSize: l.size * k / ratio(l.font), lineHeight: `${l.size * k}px`, color: l.color, fontWeight: l.bold ? 700 : 400, fontStyle: l.italic ? 'italic' : 'normal',
              ...(l.box ? { background: l.outline, padding: l.outlineW * k } : { WebkitTextStroke: `${2 * l.outlineW * k}px ${l.outline}` }) }}>{l.text}</div>
          })}
        </div>
        <div className="transport">
          <button className="btn" onClick={toggle}>{playing ? 'Pause' : 'Play'}</button>
          <span className="time">{t.toFixed(1)} / {len.toFixed(1)} s</span>
          {data.legacy && <span className="muted small">Made before clips kept a clean copy: its captions are part of the picture and cannot be switched off.</span>}
        </div>
        <div className="tl" onPointerDown={scrub}>
          {doc.pieces.map((p, i) => <div key={i} className={`piece ${i === curI ? 'on' : ''}`} style={{ width: `${(spans[i].to - spans[i].from) / len * 100}%` }}>{p.speed !== 1 ? `${p.speed}x` : ''}</div>)}
          <div className="head" style={{ left: `${t / len * 100}%` }} />
        </div>
        {doc.texts.map(l => <div className="tl-row" key={l.id}><button className={`tl-text ${l.id === sel ? 'on' : ''}`} style={{ left: `${l.start / len * 100}%`, width: `${Math.max(1, (Math.min(len, l.end) - l.start) / len * 100)}%` }}
          onClick={() => { setSel(l.id); setTab('text'); if (!layerPose(l, t)) seek(l.start) }}>{l.text.split('\n')[0]}</button></div>)}
        {doc.music && <audio ref={music} src={fileUrl(doc.music.file)} loop />}
      </div>

      <div className="ed-side">
        <div className="seg">{[['cut', 'Cut'], ['text', 'Text'], ['captions', 'Captions'], ['look', 'Look'], ['sound', 'Sound'], ['sync', 'Sync']].map(([id, label]) => <button key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>)}</div>

        {tab === 'cut' && <div className="ed-panel">
          <p className="muted small">Move the playhead on the bar under the video, then cut there. The highlighted piece is the one under the playhead.</p>
          <div className="row">
            <button className="btn" onClick={split}>Split here</button>
            <button className="btn" disabled={doc.pieces.length < 2} onClick={() => { const next = doc.pieces.filter((_, i) => i !== curI); setPieces(next); seek(spans[curI].from, next) }}>Delete this piece</button>
          </div>
          <div className="row">
            <button className="btn" onClick={() => { const next = [{ ...cur, start: Math.min(here, cur.end - 0.2) }, ...doc.pieces.slice(curI + 1)]; setPieces(next); seek(0, next) }}>Cut everything before</button>
            <button className="btn" onClick={() => setPieces([...doc.pieces.slice(0, curI), { ...cur, end: Math.max(here, cur.start + 0.2) }])}>Cut everything after</button>
          </div>
          <Row label="Speed of this piece"><select value={cur.speed} onChange={e => setPieces(doc.pieces.map((p, i) => i === curI ? { ...p, speed: Number(e.target.value) } : p))}>
            {[0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4].map(s => <option key={s} value={s}>{s === 1 ? 'Normal' : `${s}x`}</option>)}</select></Row>
          <Slider label="Fade in" value={doc.fadeIn} min={0} max={3} step={0.1} onChange={v => change({ ...doc, fadeIn: v }, 'fadeIn')} show={v => `${v} s`} />
          <Slider label="Fade out" value={doc.fadeOut} min={0} max={3} step={0.1} onChange={v => change({ ...doc, fadeOut: v }, 'fadeOut')} show={v => `${v} s`} />
          <div className="row"><button className="btn quiet" onClick={() => { const next = data.original.pieces; setPieces(next); seek(0, next) }}>Restore the whole clip</button>
            <span className="muted small">{doc.pieces.length} piece{doc.pieces.length > 1 ? 's' : ''}, {clock(len) || '0'} ({len.toFixed(1)} s) when finished</span></div>
          <p className="muted small">Captions follow the cuts. They are hidden on pieces that are not at normal speed.</p>
        </div>}

        {tab === 'text' && <div className="ed-panel">
          <div className="row"><button className="btn go" onClick={() => { const l = newText(Math.min(t, Math.max(0, len - 0.5)), len); change({ ...doc, texts: [...doc.texts, l] }); setSel(l.id) }}>Add text</button>
            {layer && <button className="btn" onClick={() => { const l = { ...layer, id: newText(0, 1).id, y: Math.min(1, layer.y + 0.06) }; change({ ...doc, texts: [...doc.texts, l] }); setSel(l.id) }}>Duplicate</button>}
            {layer && <button className="btn quiet danger" onClick={() => removeLayer(layer.id)}>Delete</button>}</div>
          {!layer ? <p className="muted small">{doc.texts.length ? 'Click a text on the video or on its bar under the timeline to change it. Drag it on the video to move it.' : 'Add a text, then drag it anywhere on the video.'}</p> : <>
            <textarea rows={2} value={layer.text} onChange={e => setLayer(layer.id, { text: e.target.value }, 'text')} />
            <Row label="Design"><select value="" onChange={e => e.target.value && setLayer(layer.id, TEXT_STYLES[e.target.value])}><option value="">Choose a design</option>{Object.keys(TEXT_STYLES).map(s => <option key={s}>{s}</option>)}</select></Row>
            <Row label="Font"><select value={layer.font} style={{ fontFamily: `"${layer.font}"` }} onChange={e => setLayer(layer.id, { font: e.target.value })}>{[...new Set([layer.font, ...FONTS])].map(f => <option key={f} style={{ fontFamily: `"${f}"` }}>{f}</option>)}</select></Row>
            <Slider label="Size" value={layer.size} min={20} max={260} step={2} onChange={v => setLayer(layer.id, { size: v }, 'size')} />
            <Row label="Colours"><span className="row"><input type="color" value={layer.color} onChange={e => setLayer(layer.id, { color: e.target.value }, 'color')} title="Text" />
              <input type="color" value={layer.outline} onChange={e => setLayer(layer.id, { outline: e.target.value }, 'outline')} title="Outline or plate" />
              <label className="check"><input type="checkbox" checked={layer.box} onChange={e => setLayer(layer.id, { box: e.target.checked })} />Plate</label></span></Row>
            <Slider label={layer.box ? 'Plate padding' : 'Outline'} value={layer.outlineW} min={0} max={30} step={1} onChange={v => setLayer(layer.id, { outlineW: v }, 'outlineW')} />
            <Row label="Style"><span className="row"><label className="check"><input type="checkbox" checked={layer.bold} onChange={e => setLayer(layer.id, { bold: e.target.checked })} />Bold</label>
              <label className="check"><input type="checkbox" checked={layer.italic} onChange={e => setLayer(layer.id, { italic: e.target.checked })} />Italic</label></span></Row>
            <Slider label="Across" value={layer.x} min={0} max={1} step={0.005} onChange={v => setLayer(layer.id, { x: v }, 'x')} show={v => `${Math.round(v * 100)}%`} />
            <Slider label="Down" value={layer.y} min={0} max={1} step={0.005} onChange={v => setLayer(layer.id, { y: v }, 'y')} show={v => `${Math.round(v * 100)}%`} />
            <Slider label="Turn" value={layer.rotate} min={-90} max={90} step={1} onChange={v => setLayer(layer.id, { rotate: v }, 'rotate')} show={v => `${v}°`} />
            <Slider label="Appears at" value={layer.start} min={0} max={Math.max(0, len - 0.2)} step={0.1} onChange={v => setLayer(layer.id, { start: v, end: Math.max(layer.end, v + 0.2) }, 'start')} show={v => `${v.toFixed(1)} s`} />
            <Slider label="Leaves at" value={Math.min(len, layer.end)} min={0.2} max={len} step={0.1} onChange={v => setLayer(layer.id, { end: v, start: Math.min(layer.start, v - 0.2) }, 'end')} show={v => `${v.toFixed(1)} s`} />
            <Row label="Comes in"><select value={layer.animIn} onChange={e => setLayer(layer.id, { animIn: e.target.value as any })}>{ANIMS.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select></Row>
            <Row label="Goes out"><select value={layer.animOut} onChange={e => setLayer(layer.id, { animOut: e.target.value as any })}>{ANIMS.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select></Row>
            <Slider label="Animation length" value={layer.animDur} min={0.1} max={1.5} step={0.05} onChange={v => setLayer(layer.id, { animDur: v }, 'animDur')} show={v => `${v} s`} />
          </>}
        </div>}

        {tab === 'captions' && <div className="ed-panel">
          {!Object.keys(data.words).length ? <p className="muted small">This clip has no saved transcript, so captions cannot be added or changed here. Clips made from now on keep theirs.</p> : <>
            <label className="check"><input type="checkbox" checked={c.on} onChange={e => change({ ...doc, captions: { ...c, on: e.target.checked } })} />Show the spoken words on screen</label>
            <Row label="Language"><select value={c.lang} disabled={!!busy} onChange={e => void pickLang(e.target.value)}>
              {Object.keys(data.words).map(l => <option key={l} value={l}>{LANG_NAME[l] ?? l}</option>)}
              <optgroup label="Translate with Gemini">{LANGUAGES.filter(l => !data.words[l]).map(l => <option key={l} value={l}>{l}</option>)}</optgroup></select></Row>
            <Row label="Font"><select value={c.font} onChange={e => change({ ...doc, captions: { ...c, font: e.target.value } })}>{FONTS.map(f => <option key={f}>{f}</option>)}</select></Row>
            <Slider label="Size" value={c.size} min={40} max={150} step={2} onChange={v => change({ ...doc, captions: { ...c, size: v } }, 'capSize')} />
            <Slider label="Height on screen" value={c.y} min={0.1} max={0.97} step={0.005} onChange={v => change({ ...doc, captions: { ...c, y: v } }, 'capY')} show={v => `${Math.round(v * 100)}%`} />
            <Row label="Spoken word colour"><input type="color" value={c.highlight} onChange={e => change({ ...doc, captions: { ...c, highlight: e.target.value } }, 'capHi')} /></Row>
            <label className="check"><input type="checkbox" checked={c.censor} onChange={e => change({ ...doc, captions: { ...c, censor: e.target.checked } })} />Hide swear words with stars (F**K)</label>
          </>}
        </div>}

        {tab === 'sync' && (() => {
          const room = delayRange(doc.pieces, data.length), d = doc.delays, ms = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(2)} s`
          const set = (key: keyof EditDoc['delays'], v: number) => change({ ...doc, delays: { ...d, [key]: Math.round(v * 100) / 100 } }, 'delay' + key)
          const nudge = (key: keyof EditDoc['delays'], lo: number, hi: number) => <span className="row">
            {[-0.5, -0.1, 0.1, 0.5].map(x => <button key={x} className="btn quiet" onClick={() => set(key, Math.min(hi, Math.max(lo, d[key] + x)))}>{x > 0 ? '+' : ''}{x}</button>)}</span>
          return <div className="ed-panel">
            <p className="muted small">For when something is out of step. Plus makes it come later, minus earlier. Play the clip after each change to check.</p>
            <Slider label="Captions" value={d.captions} min={-MAX_DELAY} max={MAX_DELAY} step={0.05} onChange={v => set('captions', v)} show={ms} />
            {nudge('captions', -MAX_DELAY, MAX_DELAY)}
            {room.max - room.min > 0 ? <>
              <Slider label="Voice and sound" value={d.audio} min={room.min} max={room.max} step={0.05} onChange={v => set('audio', v)} show={ms} />
              {nudge('audio', room.min, room.max)}
              {doc.camBand > 0 && <><Slider label="Streamer camera" value={d.cam} min={room.min} max={room.max} step={0.05} onChange={v => set('cam', v)} show={ms} />
                {nudge('cam', room.min, room.max)}</>}
              <p className="muted small">Captions move with the voice; the Captions setting moves them on top of that.</p>
            </> : <p className="muted small">This clip was made without spare video around it, so its voice and camera cannot be moved. Clips made from now on can be.</p>}
            <button className="btn quiet" onClick={() => change({ ...doc, delays: { captions: 0, audio: 0, cam: 0 } })}>Reset all to 0</button>
          </div>
        })()}

        {tab === 'look' && <div className="ed-panel">
          <div className="chips">{Object.entries(LOOKS).map(([name, look]) => <button key={name} className={`chip ${JSON.stringify(look) === JSON.stringify(doc.look) ? 'on' : ''}`} onClick={() => change({ ...doc, look: { ...look } })}>{name}</button>)}</div>
          {(['brightness', 'contrast', 'saturation'] as const).map(key => <Slider key={key} label={key[0].toUpperCase() + key.slice(1)} value={doc.look[key]} min={key === 'saturation' ? 0 : 0.5} max={key === 'saturation' ? 2 : 1.5} step={0.01}
            onChange={v => change({ ...doc, look: { ...doc.look, [key]: v } }, key)} show={v => `${Math.round(v * 100)}%`} />)}
          <Slider label="Cool to warm" value={doc.look.warmth} min={-1} max={1} step={0.02} onChange={v => change({ ...doc, look: { ...doc.look, warmth: v } }, 'warmth')} show={v => v === 0 ? 'Neutral' : v > 0 ? 'Warm' : 'Cool'} />
          <h3>Crop and reframe</h3>
          <Slider label="Zoom in" value={doc.zoom} min={1} max={3} step={0.01} onChange={v => change({ ...doc, zoom: v }, 'zoom')} show={v => `${v.toFixed(2)}x`} />
          <Slider label="Left to right" value={doc.cx} min={0} max={1} step={0.01} onChange={v => change({ ...doc, cx: v }, 'cx')} show={v => `${Math.round(v * 100)}%`} />
          <Slider label="Top to bottom" value={doc.cy} min={0} max={1} step={0.01} onChange={v => change({ ...doc, cy: v }, 'cy')} show={v => `${Math.round(v * 100)}%`} />
          <label className="check"><input type="checkbox" checked={doc.flip} onChange={e => change({ ...doc, flip: e.target.checked })} />Mirror the picture</label>
          <p className="muted small">Zooming crops the picture; the two sliders choose which part stays. The clip stays 9:16.</p>
        </div>}

        {tab === 'sound' && <div className="ed-panel">
          <label className="check"><input type="checkbox" checked={doc.volume === 0} onChange={e => change({ ...doc, volume: e.target.checked ? 0 : 1 })} />Mute the clip's own sound</label>
          <Slider label="Volume" value={doc.volume} min={0} max={2} step={0.05} onChange={v => change({ ...doc, volume: v }, 'volume')} show={v => `${Math.round(v * 100)}%`} />
          <h3>Music</h3>
          <div className="row"><button className="btn" onClick={async () => { const f = await api('pick:audio'); if (f) change({ ...doc, music: { file: f, volume: doc.music?.volume ?? 0.4 } }) }}>{doc.music ? 'Choose another file' : 'Add a music file'}</button>
            {doc.music && <button className="btn quiet" onClick={() => change({ ...doc, music: null })}>Remove</button>}</div>
          {doc.music && <><p className="muted small">{doc.music.file.split(/[\\/]/).pop()}</p>
            <Slider label="Music volume" value={doc.music.volume} min={0} max={1.5} step={0.05} onChange={v => change({ ...doc, music: { ...doc.music!, volume: v } }, 'musicVol')} show={v => `${Math.round(v * 100)}%`} /></>}
          <p className="muted small">Music starts with the clip and repeats if it is shorter. Volumes above 100% are applied when saving; the preview stops at 100%.</p>
        </div>}
      </div>
    </div>
  </div>
}
