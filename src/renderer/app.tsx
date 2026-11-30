// Clipper window: Create, Clips (with the editor), Schedule, Performance, Accounts, Settings, Terminal.
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import './style.css'
import { act, api, bridge, clock, compact, day, Field, KINDS, NAMES, Player, SaveArea, SaveInput, Seg, toast, TONES, WANTS, type Ctx } from './ui.tsx'
import { Editor } from './editor.tsx'
import { Accounts, Performance } from './performance.tsx'

const LAYOUTS = [['auto', 'Auto: Gemini frames each clip'], ['split', 'Camera on top, gameplay below'], ['crop', 'Full screen, centred on the action'],
  ['zoom', 'Square on a blurred background'], ['fit', 'Whole frame on a blurred background']]
const LAYOUT_NAME: Record<string, string> = { split: 'Camera on top', crop: 'Full screen', zoom: 'Square', fit: 'Whole frame' }
const STATUS: Record<string, string> = { waiting: 'Waiting for its time', posting: 'Posting', handed: 'Scheduled on the platform', processing: 'Processing', posted: 'Posted', failed: 'Failed', cancelled: 'Cancelled' }
const QUALITIES = [['best', 'Best available'], ['2160', 'Up to 4K (2160p)'], ['1440', 'Up to 1440p'], ['1080', 'Up to 1080p'], ['720', 'Up to 720p'], ['480', 'Up to 480p']]
const FOCUS: [string, string][] = [['gameplay', 'What happens on screen: clutches, kills, glitches, stunts'], ['talk', 'What is said: stories, jokes, opinions']]
const nichesOf = (st: any): string[] => [...new Set<string>(st.settings.accounts.map((a: any) => a.niche).filter(Boolean))]

// What the owner wants from the video: the kinds of clip, their own instructions, the tone. Gemini reads this before its own guidance.
function BriefFields({ o, set, st, perVideo }: { o: any; set: (k: string, v: any) => void; st: any; perVideo?: boolean }) {
  const kinds: string[] = o.kinds ?? []
  return <div className="brief">
    <div><div className="label">Kinds of clip to look for <span className="muted">(none chosen: anything good)</span></div>
      <div className="chips">{WANTS.map(([k, label]) => <button key={k} className={`chip ${kinds.includes(k) ? 'on' : ''}`} onClick={() => set('kinds', kinds.includes(k) ? kinds.filter(x => x !== k) : [...kinds, k])}>{label}</button>)}</div></div>
    <div><div className="label">Your instructions {perVideo ? 'for this video' : 'for every video'} <span className="muted">(optional)</span></div>
      <textarea rows={3} value={o.lookFor ?? ''} onChange={e => set('lookFor', e.target.value)} placeholder="In your own words: what to find, what makes a good clip here, what to leave out. For example: the new driving and police mechanics compared with GTA 5; skip cutscenes; I like 1 v 4 fights that end in a win." /></div>
    <div className="options">
      {perVideo && <Field label="Game or subject (optional)"><input type="text" style={{ width: 220 }} value={o.subject ?? ''} onChange={e => set('subject', e.target.value)} placeholder="For example GTA 6, ranked" /></Field>}
      <Field label="Tone of titles and captions"><select value={o.tone ?? ''} onChange={e => set('tone', e.target.value)}><option value="">Let Gemini decide</option>{TONES.map(t => <option key={t}>{t}</option>)}</select></Field>
      <Field label="Look for"><select value={o.focus} onChange={e => set('focus', e.target.value)}>{FOCUS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
      <Field label="These clips are for"><select value={o.niche} onChange={e => set('niche', e.target.value)}>
        {!nichesOf(st).includes(o.niche) && <option value={o.niche}>{o.niche || 'No niche'}</option>}{nichesOf(st).map(n => <option key={n} value={n}>{n}</option>)}</select></Field>
      {perVideo && <Field label="Only look between minutes"><span className="row"><input type="number" min={0} value={o.fromMin || ''} placeholder="start" onChange={e => set('fromMin', Number(e.target.value))} />
        <input type="number" min={0} value={o.toMin || ''} placeholder="end" onChange={e => set('toMin', Number(e.target.value))} /></span></Field>}
    </div>
  </div>
}

// How the clips are made: number, length, framing, text.
function FormatFields({ o, set, again }: { o: any; set: (k: string, v: any) => void; again?: boolean }) {
  return <div className="options">
    <Field label={again ? 'New clips to make' : 'Clips per video'}><input type="number" min={1} max={20} value={o.clips} onChange={e => set('clips', Number(e.target.value))} /></Field>
    <Field label="Shortest (seconds)"><input type="number" min={5} value={o.min} onChange={e => set('min', Number(e.target.value))} /></Field>
    <Field label="Longest (seconds)"><input type="number" min={10} value={o.max} onChange={e => set('max', Number(e.target.value))} /></Field>
    <Field label="Framing"><select value={o.layout} onChange={e => set('layout', e.target.value)}>{LAYOUTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
    <Field label="Text at the top of the video"><select value={o.onVideo ?? 'hook'} onChange={e => set('onVideo', e.target.value)}>
      <option value="hook">A short hook for the first 3 seconds</option><option value="title">The title, for the whole clip</option><option value="none">Nothing</option></select></Field>
    <Field label="Caption letters"><select value={o.script} onChange={e => set('script', e.target.value)}><option value="roman">Roman (Hindi and Urdu in English letters)</option><option value="native">The language's own script</option></select></Field>
    <Field label="Download quality"><select value={o.quality ?? 'best'} onChange={e => set('quality', e.target.value)} title={again ? 'Another quality downloads the video again' : 'The whole video is saved on this PC and clipped from there'}>
      {QUALITIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
    {!again && <Field label="Live: minutes to record"><input type="number" min={1} max={240} value={o.liveMinutes} onChange={e => set('liveMinutes', Number(e.target.value))} /></Field>}
    <label className="check"><input type="checkbox" checked={!!o.fill} onChange={e => set('fill', e.target.checked)} />Always make that many clips, even from weak moments</label>
  </div>
}

// ---------- Create ----------
function Setup({ st, refresh, runInTerminal }: Ctx) {
  const [dl, setDl] = useState<{ label: string; pct: number } | null>(null)
  useEffect(() => bridge.on('setup:progress', (p: any) => { setDl(p.done ? null : p); if (p.done) void refresh() }), [])
  const missing = st.tools.items.filter((t: any) => !t.ok && t.required)
  const noKey = !st.settings.secrets.geminiKey
  if (!missing.length && !noKey) return null
  const isWin = st.tools.platform === 'win32'
  const wingetIds = missing.map((t: any) => t.wingetId).filter(Boolean)
  const brewNames = missing.map((t: any) => t.name === 'ffmpeg' ? 'ffmpeg-full' : t.name)
  return <div className="notice">
    <b>Finish setting up</b>
    {noKey && <div>No Gemini API key is set yet. Add it in Settings.</div>}
    {missing.map((t: any) => <div key={t.name}>{t.label} is not installed.</div>)}
    <div className="row" style={{ marginTop: 10 }}>
      {isWin && missing.length > 0 && <button className="btn go" disabled={!!dl} onClick={() => { setDl({ label: 'Starting', pct: 0 }); void act(() => api('tools:install-win')).then(() => setDl(null)) }}>
        {dl ? `${dl.label}: ${dl.pct}%` : 'Download & install tools automatically'}</button>}
      {isWin && wingetIds.length > 0 && st.tools.winget && <button className="btn" onClick={() => runInTerminal(`winget install --accept-package-agreements --accept-source-agreements ${wingetIds.join(' ; winget install --accept-package-agreements --accept-source-agreements ')}`)}>Install via winget</button>}
      {!isWin && brewNames.length > 0 && <button className="btn" onClick={() => runInTerminal(st.tools.brew ? `brew install ${brewNames.join(' ')}` : '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"')}>
        {st.tools.brew ? 'Install the tools' : 'Install Homebrew first'}</button>}
      <button className="btn quiet" onClick={() => void refresh()}>Check again</button>
    </div>
  </div>
}

function Create(ctx: Ctx) {
  const { st, go } = ctx
  const [tab, setTab] = useState<'link' | 'topic'>('link')
  const [input, setInput] = useState('')
  const [o, setO] = useState<any>(st.settings.defaults)
  const [topic, setTopic] = useState('')
  const [kind, setKind] = useState<'popular' | 'latest' | 'live'>('popular')
  const [results, setResults] = useState<any[] | null>(null)
  const [busy, setBusy] = useState(false)
  const set = (k: string, v: any) => setO((x: any) => ({ ...x, [k]: v }))
  const start = (source: string) => act(async () => { await api('job:start', source, o); go('clips') })
  const search = async () => { if (!topic.trim()) return; setBusy(true); setResults(await act(() => api('topic:search', topic.trim(), kind)) ?? []); setBusy(false) }
  const active = st.jobs.filter((j: any) => j.status === 'running')
  return <>
    <h1>Make clips</h1>
    <p className="muted">Give Clipper a video, a live stream or a topic. Gemini 4 watches the whole video for real moments (a clutch, a glitch, a one-in-a-million shot), checks each one closely, cuts out the dead time, frames it for a tall screen and writes the captions.</p>
    <Setup {...ctx} />
    <div style={{ marginTop: 18 }}><Seg value={tab} onChange={setTab} options={[['link', 'A link or a file'], ['topic', 'A topic']]} /></div>
    {tab === 'link' ? <div className="bigbar">
      <input type="text" autoFocus placeholder="Paste a YouTube link, or choose a file" value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && input.trim() && start(input)} />
      <button className="btn" onClick={async () => { const f = await api('pick:file'); if (f) setInput(f) }}>Choose a file</button>
      <button className="btn go" disabled={!input.trim()} onClick={() => start(input)}>Make clips</button>
    </div> : <div className="bigbar">
      <input type="text" autoFocus placeholder="A game or topic, for example: Valorant gameplay" value={topic} onChange={e => setTopic(e.target.value)} onKeyDown={e => e.key === 'Enter' && search()} />
      <select value={kind} onChange={e => setKind(e.target.value as any)}>
        <option value="popular">Most viewed this week</option><option value="latest">Newest</option><option value="live">Live right now</option>
      </select>
      <button className="btn go" disabled={!topic.trim() || busy} onClick={search}>{busy ? 'Searching' : 'Find videos'}</button>
    </div>}
    <h2>What you want from it</h2>
    <BriefFields o={o} set={set} st={st} perVideo />
    <details className="fold"><summary>Format: {o.clips} clips, {o.min} to {o.max} seconds, {LAYOUTS.find(l => l[0] === o.layout)?.[1].split(':')[0].toLowerCase()}</summary><FormatFields o={o} set={set} /></details>
    {tab === 'topic' && results && <div className="results">
      {results.length === 0 && <p className="muted">Nothing found for that topic. Try other words.</p>}
      {results.map(r => <div className="result" key={r.id}>
        <img src={r.thumbnail} alt="" />
        <div><div className="t">{r.title}</div>
          <div className="muted small">{r.channel}{r.live ? <span className="live">  Live{r.watching ? `, ${compact(r.watching)} watching` : ''}</span> : `  ${compact(r.views)} views  ${clock(r.duration)}`}</div></div>
        <button className="btn" onClick={() => start(r.url)}>Make clips</button>
      </div>)}
    </div>}
    {active.length > 0 && <><h2>Working on</h2>{active.map((j: any) => <Progress key={j.id} job={j} />)}</>}
  </>
}

function Progress({ job }: { job: any }) {
  return <div className="panel"><div className="row"><b className="grow">{job.title}</b><button className="btn quiet" onClick={() => api('job:cancel', job.id)}>Cancel</button></div>
    <div className="muted">{job.label}{job.progress != null ? `: ${job.progress}%` : ''}{job.clips.length ? `. ${job.clips.length} ready` : ''}</div>
    <div className={`bar ${job.progress == null ? 'wait' : ''}`}><i style={job.progress != null ? { width: `${job.progress}%` } : undefined} /></div></div>
}

// ---------- Clips ----------
function ClipCard({ job, clip, st, onEdit }: { job: any; clip: any; st: any; onEdit: () => void }) {
  const accounts: any[] = st.settings.accounts.filter((a: any) => a.enabled)
  const mine = accounts.filter(a => a.niche === job.niche)
  const [on, setOn] = useState<string[]>((mine.length ? mine : accounts).map(a => a.id))
  const [at, setAt] = useState(''), [busy, setBusy] = useState('')
  const save = (patch: any) => api('clip:update', job.id, clip.file, patch)
  const titled = clip.onVideo === 'title'
  const post = (mode: string) => act(async () => {
    if (!on.length) throw new Error(accounts.length ? 'Choose at least one account.' : 'Add an account in Accounts first.')
    await api('post:schedule', job.id, clip.file, on, mode, mode === 'at' ? new Date(at).toISOString() : undefined)
    await save({ status: 'approved' })
  }, mode === 'now' ? 'Posting now' : 'Added to the schedule')
  const posts = st.queue.filter((q: any) => q.jobId === job.id && (q.file.endsWith('/' + clip.file) || q.file.endsWith('\\' + clip.file)) && q.status !== 'cancelled')
  const cuts = (clip.segments?.length ?? 1) - 1, fast = clip.segments?.filter((s: any) => s.speed > 1).length ?? 0
  return <div className={`clip ${clip.status}`}>
    <Player file={`${st.dataDir}/jobs/${job.id}/clips/${clip.file}`} rev={clip.rev} />
    <div className="score"><b>{Math.round(clip.score)}</b><span className="tags">{clip.kind && <span className="tag kind">{KINDS[clip.kind] ?? clip.kind}</span>}<span className="tag">{Math.round(clip.length ?? clip.end - clip.start)} s</span>
      <span className="tag">{LAYOUT_NAME[clip.layout] ?? clip.layout}</span>{cuts > 0 && <span className="tag">{cuts + 1} pieces</span>}{fast > 0 && <span className="tag">{fast} sped up</span>}
      {clip.teaser && <span className="tag">Opens on the payoff</span>}{clip.rev ? <span className="tag">Edited</span> : null}</span></div>
    <div className="muted small">{clip.reason}</div>
    {clip.titles?.length > 1 && <div className="titles"><div className="label">Choose a title</div>
      {clip.titles.map((t: string) => <button key={t} className={t === clip.title ? 'on' : ''} onClick={() => save({ title: t })}>{t}</button>)}</div>}
    <SaveInput value={clip.title} onSave={v => save({ title: v })} placeholder="Title" />
    <SaveArea value={clip.caption} onSave={v => save({ caption: v })} />
    <SaveInput value={clip.hashtags.join(' ')} onSave={v => save({ hashtags: v.split(/[\s,#]+/).filter(Boolean) })} placeholder="hashtags" />
    <div className="chips">{accounts.map(a => <button key={a.id} className={`chip ${on.includes(a.id) ? 'on' : ''}`} title={`${NAMES[a.platform]}, ${a.niche}`} onClick={() => setOn(x => x.includes(a.id) ? x.filter(y => y !== a.id) : [...x, a.id])}>{a.name}</button>)}
      {!accounts.length && <span className="muted small">No accounts yet. Add them in Accounts.</span>}</div>
    <div className="actions">
      <button className="btn go" onClick={() => post('slots')}>Schedule</button>
      <button className="btn" onClick={() => post('now')}>Post now</button>
    </div>
    <div className="actions">
      <button className="btn" onClick={onEdit}>Edit</button>
      <button className="btn" onClick={() => act(() => api('clip:save-copy', job.id, clip.file).then((r: any) => toast.show(`Saved to Downloads, folder ${r.folder}`)))}>Save</button>
      <button className="btn" disabled={!!busy} title="Shows the chosen title at the top of the video for the whole clip" onClick={async () => { setBusy('title'); await act(() => api('clip:title-on-video', job.id, clip.file, !titled), titled ? 'Title removed from the video' : 'Title added to the video'); setBusy('') }}>
        {busy === 'title' ? 'Rendering' : titled ? 'Remove title from video' : 'Title on video'}</button>
    </div>
    <div className="actions">
      <button className="btn" disabled={!!busy} title="Ask Gemini 4 to rewrite hook, titles, caption and hashtags" onClick={async () => { setBusy('rewrite'); await act(() => api('clip:rewrite', job.id, clip.file), 'Rewritten with Gemini'); setBusy('') }}>
        {busy === 'rewrite' ? 'Rewriting' : 'AI Rewrite'}</button>
      <button className="btn quiet" onClick={() => save({ status: clip.status === 'rejected' ? 'new' : 'rejected' })}>{clip.status === 'rejected' ? 'Bring back' : 'Reject'}</button>
      <button className="btn quiet" onClick={() => api('clip:reveal', job.id, clip.file)}>Show file</button>
    </div>
    <div className="actions"><input type="datetime-local" value={at} onChange={e => setAt(e.target.value)} /><button className="btn" disabled={!at} onClick={() => post('at')}>Post at this time</button></div>
    {posts.map((q: any) => <div className="posted" key={q.id}><span className={`status ${q.status}`}>{st.settings.accounts.find((a: any) => a.id === q.accountId)?.name ?? NAMES[q.platform]}: {STATUS[q.status]}</span> <span className="muted">{q.when ? day(q.when) : ''}</span></div>)}
  </div>
}

function Clips({ st, go, refresh }: Ctx) {
  const [sel, setSel] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ jobId: string; clip: any } | null>(null)
  const [again, setAgain] = useState<any>(null) // the "Find more clips" options while that panel is open
  const setA = (k: string, v: any) => setAgain((x: any) => ({ ...x, [k]: v }))
  const job = st.jobs.find((j: any) => j.id === sel) ?? st.jobs[0]
  if (!job) return <div className="detail"><div className="empty"><h1>No clips yet</h1><p className="muted">Clips appear here as soon as a video has been processed.</p><button className="btn go" onClick={() => go('create')}>Make clips</button></div></div>
  if (editing) return <Editor jobId={editing.jobId} clip={editing.clip} onClose={() => setEditing(null)} />
  const clips = [...job.clips].sort((a: any, b: any) => b.score - a.score)
  return <div className="split">
    <div className="joblist">{st.jobs.map((j: any) => <button key={j.id} className={j.id === job.id ? 'on' : ''} onClick={() => { setSel(j.id); setAgain(null) }}>
      <div className="t">{j.title}</div>
      <div className="muted small">{j.status === 'running' ? j.label : j.status === 'error' ? 'Stopped with an error' : j.status === 'cancelled' ? 'Cancelled' : `${j.clips.length} clips`}, {new Date(j.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}</div>
    </button>)}</div>
    <div className="detail">
      <div className="row"><h1 className="grow">{job.title}</h1>
        {job.status !== 'running' && !job.liveGone && job.clips.length > 0 && <button className="btn quiet" title="Same moments and titles; new video, captions and room for the Sync tools" onClick={() => confirm('Make these clips again with this version of Clipper? Changes made in the editor are replaced.') && act(() => api('job:remake', job.id).then(refresh), 'Making the clips again')}>Re-make clips</button>}
        {job.status !== 'running' && !job.liveGone && !again && <button className="btn quiet" title="Scan this video again with other instructions; its clips stay" onClick={() => setAgain({ ...st.settings.defaults, ...job.options, skipOld: true })}>Find more clips</button>}
        <button className="btn danger quiet" onClick={() => confirm('Delete this video and all of its clips? They go to the Trash.') && act(() => api('job:delete', job.id).then(() => { setSel(null); return refresh() }), 'Moved to the Trash')}>Delete</button></div>
      <p className="muted">{[job.channel, job.niche && `for ${job.niche}`].filter(Boolean).join(', ')}</p>
      {again && job.status !== 'running' && <div className="panel">
        <b>Find more clips in this video</b>
        <p className="muted small">Gemini scans it again with these options, from the video saved on this PC (videos made with older versions are downloaded once first, and so is a new download quality). The clips below stay; the new ones are added to them.</p>
        <BriefFields o={again} set={setA} st={st} perVideo />
        <FormatFields o={again} set={setA} again />
        <label className="check"><input type="checkbox" checked={again.skipOld} onChange={e => setA('skipOld', e.target.checked)} />Leave out moments that already have a clip</label>
        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn go" onClick={() => { const { skipOld, ...o } = again; void act(() => api('job:again', job.id, o, skipOld).then(() => { setAgain(null); return refresh() }), 'Scanning again') }}>Scan again</button>
          <button className="btn quiet" onClick={() => setAgain(null)}>Cancel</button></div>
      </div>}
      {job.status === 'running' && <Progress job={job} />}
      {job.status === 'error' && <div className="notice bad"><b>This video stopped before finishing.</b><div>{job.error}</div></div>}
      {job.status !== 'running' && job.warnings?.length > 0 && <div className="notice">{job.warnings.map((w: string, i: number) => <div key={i}>{w}</div>)}</div>}
      {clips.length > 0 && <p className="muted small">Best first. The number is how likely a stranger scrolling past is to stop and watch to the end: 90 and up is a one-in-a-million moment, 75 a clear highlight, 60 decent. Gemini checked every clip against the frames before making it.</p>}
      <div className="strip">{clips.map((c: any) => <ClipCard key={c.file} job={job} clip={c} st={st} onEdit={() => setEditing({ jobId: job.id, clip: c })} />)}</div>
    </div>
  </div>
}

// ---------- Schedule ----------
function Schedule({ st, refresh }: Ctx) {
  const s = st.settings
  const patch = (p: any) => act(() => api('settings:set', p).then(refresh))
  const saveAccount = (id: string, p: any) => act(() => api('account:save', { id, ...p }).then(refresh))
  const rows = [...st.queue].sort((a: any, b: any) => (b.when ?? b.createdAt).localeCompare(a.when ?? a.createdAt))
  return <>
    <h1>Schedule</h1>
    <p className="muted">Posts handed to Upload-Post, YouTube or Facebook go out on their own. Direct TikTok and Instagram posts need Clipper open at their time.</p>
    <h2>Posting times</h2>
    <div className="panel"><div className="kv">
      {s.accounts.map((a: any) => [<label className="check" key={a.id}><input type="checkbox" checked={a.enabled} onChange={e => saveAccount(a.id, { enabled: e.target.checked })} /><span>{a.name}<span className="muted small"> {a.niche}</span></span></label>,
        <span className="row" key={a.id + 't'}><SaveInput value={a.times} placeholder="12:00, 18:00" onSave={v => saveAccount(a.id, { times: v })} />
          {a.insight?.times?.length > 0 && <button className="btn quiet" title={a.insight.times.map((t: any) => `${t.time} ${t.why}`).join('\n')} onClick={() => act(() => api('account:use-times', a.id).then(refresh), 'Posting times updated')}>Use Gemini's suggested times</button>}</span>])}
      {!s.accounts.length && <span className="muted">Add accounts in Accounts first.</span>}{!s.accounts.length && <span />}
      <label className="check"><input type="checkbox" checked={s.auto.schedule} onChange={e => patch({ auto: { schedule: e.target.checked } })} />Schedule on its own</label>
      <span className="row">clips that score at least <input type="number" min={0} max={100} value={s.auto.minScore} onChange={e => patch({ auto: { minScore: Number(e.target.value) } })} /> to the accounts of the video's niche, without waiting for my review</span>
    </div><p className="muted small" style={{ marginTop: 10 }}>Times are on this PC's clock. For times that suit each audience, open Performance, choose the account and ask Gemini to analyse it.</p></div>
    <h2>Posts</h2>
    {rows.length === 0 ? <p className="muted">Nothing scheduled. Open Clips and choose Schedule on a clip.</p> : <table>
      <thead><tr><th>When</th><th>Account</th><th>Clip</th><th>Status</th><th></th></tr></thead>
      <tbody>{rows.map((q: any) => <tr key={q.id}>
        <td>{day(q.when)}</td>
        <td>{s.accounts.find((a: any) => a.id === q.accountId)?.name ?? NAMES[q.platform]}<div className="muted small">{NAMES[q.platform]}, {q.route === 'uploadpost' ? 'Upload-Post' : 'direct'}</div></td>
        <td>{q.title}</td>
        <td><span className={`status ${q.status}`}>{STATUS[q.status]}</span>{(q.error || q.note) && <div className="muted small">{q.error || q.note}</div>}{q.url && <div><a href={q.url} target="_blank">Open the post</a></div>}</td>
        <td><div className="row">
          <button className="btn quiet" onClick={() => api('file:open', q.file)}>Watch</button>
          {['waiting', 'handed'].includes(q.status) && <button className="btn quiet" onClick={() => act(() => api('post:cancel', q.id))}>Cancel</button>}
          {q.status === 'failed' && <button className="btn" onClick={() => api('post:retry', q.id)}>Try again</button>}
          {['posted', 'failed', 'cancelled'].includes(q.status) && <button className="btn quiet" onClick={() => api('post:remove', q.id)}>Remove</button>}
        </div></td>
      </tr>)}</tbody></table>}
  </>
}

// ---------- Settings ----------
function Settings({ st, refresh, runInTerminal }: Ctx) {
  const s = st.settings
  const [models, setModels] = useState<any>(null)
  const [days, setDays] = useState<string>('30')
  const [use, setUse] = useState<any>(null)
  const [dl, setDl] = useState<{ label: string; pct: number } | null>(null)
  const loadModels = () => api('gemini:models').then(setModels)
  useEffect(() => { void loadModels() }, [s.secrets.geminiKey])
  useEffect(() => { void api('usage:get', days === 'all' ? null : Number(days)).then(setUse) }, [days])
  useEffect(() => bridge.on('setup:progress', (p: any) => { setDl(p.done ? null : p); if (p.done) void refresh() }), [])
  const patch = (p: any) => act(() => api('settings:set', p).then(refresh))
  const secret = (v: string) => act(() => api('secret:set', 'geminiKey', v).then(refresh), v ? 'Gemini key saved' : 'Gemini key removed')
  const model = models?.models.find((m: any) => m.id === s.gemini.model)
  const efforts: string[] = model?.efforts?.length ? model.efforts : ['minimal', 'low', 'medium', 'high', 'xhigh']
  const groups: string[] = [...new Set<string>((models?.models ?? []).map((m: any) => m.group))]
  const d = s.defaults, setD = (k: string, v: any) => patch({ defaults: { [k]: v } })
  const missingModels = st.tools.models.filter((m: any) => !m.ok)
  return <>
    <h1>Settings</h1>
    <h2>Gemini AI</h2>
    <div className="panel"><div className="kv">
      <span>Editor & analysis model</span><select value={s.gemini.model} onChange={e => patch({ gemini: { model: e.target.value } })}>
        {!model && <option value={s.gemini.model}>{s.gemini.model}</option>}
        {groups.map(g => <optgroup key={g} label={g}>{models.models.filter((m: any) => m.group === g).map((m: any) => <option key={m.id} value={m.id}>{m.name}</option>)}</optgroup>)}</select>
      <span>Thinking level</span><select value={efforts.includes(s.gemini.effort) ? s.gemini.effort : ''} onChange={e => patch({ gemini: { effort: e.target.value } })}>
        <option value="">Model default</option>{efforts.map(e => <option key={e} value={e}>{e}</option>)}</select>
      <span>Scan model</span><select value={s.gemini.scanModel} onChange={e => patch({ gemini: { scanModel: e.target.value } })}>
        {!models?.models.some((m: any) => m.id === s.gemini.scanModel) && <option value={s.gemini.scanModel}>{s.gemini.scanModel}</option>}
        {groups.map(g => <optgroup key={g} label={g}>{models.models.filter((m: any) => m.group === g).map((m: any) => <option key={m.id} value={m.id}>{m.name}</option>)}</optgroup>)}</select>
    </div>
    <p className="muted small" style={{ marginTop: 10 }}>The scan model scans contact sheets across the full video at high speed. The editor model looks closer at 1 fps frames, cuts dead time, frames 9:16, and writes viral hooks & titles.</p>
    <p className="muted small" style={{ marginTop: 10 }}>{models?.live ? 'Model list loaded live from your Gemini account.' : models?.error ? `Could not load the live model list: ${models.error}` : 'Add your Gemini API key below to verify and load all available models.'}</p></div>

    <div className="panel"><h3>Gemini API key</h3><div className="row">
      <SaveInput secret wide value="" placeholder={s.secrets.geminiKey ? 'Saved. Paste a new key to replace it' : 'AIza... or AQ...'} onSave={secret} />
      <button className="btn" disabled={!s.secrets.geminiKey} onClick={async () => { const r = await api('gemini:test-key'); toast.show(r.message, !r.ok) }}>Test key</button>
      {s.secrets.geminiKey && <button className="btn quiet" onClick={() => secret('')}>Remove</button>}
    </div>
    <p className="muted small" style={{ marginTop: 10 }}>Stored encrypted in your OS credential store ({st.tools.platform === 'win32' ? 'Windows DPAPI' : 'macOS Keychain'}).</p></div>

    <h2>Usage</h2>
    <Seg value={days} options={[['0', 'Today'], ['7', '7 days'], ['30', '30 days'], ['all', 'All time']]} onChange={setDays} />
    <table style={{ maxWidth: 640, marginTop: 10 }}><thead><tr><th>Engine</th><th className="num">Gemini calls</th><th className="num">Tokens in</th><th className="num">Tokens out</th><th className="num">Est. cost</th></tr></thead>
      <tbody>{use && <tr><td>Gemini API</td><td className="num">{use.api.calls}</td>
        <td className="num">{compact(use.api.input)}</td><td className="num">{compact(use.api.output)}</td><td className="num">${use.api.cost.toFixed(3)}</td></tr>}</tbody></table>
    <p className="muted small" style={{ marginTop: 8 }}>Estimated cost across all scan, edit, transcription, translation, rewrite, and performance analysis calls.</p>

    <h2>Defaults for new videos</h2>
    <div className="panel wide"><BriefFields o={d} set={setD} st={st} /><div style={{ marginTop: 16 }}><FormatFields o={d} set={setD} /></div></div>

    <h2>Video sites</h2>
    <div className="panel"><div className="kv">
      <span>Fetch videos as</span><select value={s.stats.browser} onChange={e => patch({ stats: { browser: e.target.value } })}>
        <option value="">Nobody (no sign-in)</option>{[...new Set([...st.tools.browsers, ...(s.stats.browser ? [s.stats.browser] : [])])].map((b: string) => <option key={b} value={b}>My {b[0].toUpperCase() + b.slice(1)} user{st.tools.browsers.includes(b) ? '' : ' (not installed)'}</option>)}</select>
      {st.tools.browserBlocked && <><span /><span className="warn small">macOS is not letting Clipper read this browser's data, so it is being skipped. Give Clipper Full Disk Access (System Settings, Privacy & Security), then quit Clipper and open it again.</span></>}
    </div><p className="muted small" style={{ marginTop: 10 }}>After many downloads YouTube can ask a network to "sign in to confirm you're not a bot". With a browser chosen, Clipper fetches videos and post numbers as the account signed in to YouTube in that browser.</p></div>

    <Storage refresh={refresh} />

    <h2>Tools</h2>
    <div className="panel"><div className="kv">{[...st.tools.items, ...st.tools.models].map((t: any) => [<span key={t.label}>{t.label}</span>, <span key={t.label + 's'} className={t.ok ? 'ok' : t.optional ? 'muted' : 'bad'}>{t.ok ? 'Ready' : t.optional ? 'Optional' : 'Missing'}</span>])}
      <span>Clips and settings folder</span><code>{st.dataDir}</code></div>
      {missingModels.length > 0 && <div className="row" style={{ marginTop: 12 }}>
        <button className="btn" disabled={!!dl} onClick={() => { setDl({ label: 'Starting', pct: 0 }); void act(() => api('tools:download-models')).then(() => setDl(null)) }}>
          {dl ? `${dl.label}: ${dl.pct}%` : 'Download optional local whisper model (575 MB)'}</button></div>}</div>
  </>
}

const bytes = (n: number): string => n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} KB`

// What each video leaves on disk, in groups with their sizes. Tick the ones to delete. The clips and the clean copies the
// editor works from are never listed, so editing, titles and the Sync delays keep working.
function Storage({ refresh }: { refresh: () => Promise<unknown> }) {
  const [rows, setRows] = useState<any[] | null>(null), [ticked, setTicked] = useState<Set<string>>(new Set()), [busy, setBusy] = useState(false)
  useEffect(() => { void api('storage:list').then(setRows) }, [])
  const id = (r: any, p: any) => `${r.id}/${p.key}`
  const picked = (rows ?? []).flatMap(r => r.parts.filter((p: any) => ticked.has(id(r, p))).map((p: any) => ({ r, p })))
  const total = picked.reduce((n, x) => n + x.p.size, 0)
  const tick = (keys: string[], on: boolean) => setTicked(t => { const n = new Set(t); for (const k of keys) on ? n.add(k) : n.delete(k); return n })
  const remove = async () => {
    if (!confirm(`Delete ${picked.length} item${picked.length > 1 ? 's' : ''} and free ${bytes(total)}? This cannot be undone.\n\nThe clips, editing, titles and the Sync delays keep working.` +
      (picked.some(x => x.p.key === 'download') ? ' "Re-make clips" will download the video again; for a live recording it can no longer be used.' : ''))) return
    setBusy(true)
    for (const r of rows!) { const keys = r.parts.filter((p: any) => ticked.has(id(r, p))).map((p: any) => p.key); if (keys.length) { const next = await act(() => api('storage:clean', r.id, keys)); if (next) setRows(next) } }
    setTicked(new Set()); setBusy(false); await refresh()
    toast.show(`Freed ${bytes(total)}`)
  }
  return <>
    <h2>Storage</h2>
    <div className="panel wide">
      {!rows ? <p className="muted">Measuring</p> : !rows.length ? <p className="muted">No videos yet.</p> : <>
        {rows.map(r => <div key={r.id} style={{ marginBottom: 14 }}>
          <div className="row"><label className="check grow"><input type="checkbox" disabled={!r.parts.length || r.status === 'running'} checked={r.parts.length > 0 && r.parts.every((p: any) => ticked.has(id(r, p)))}
            onChange={e => tick(r.parts.map((p: any) => id(r, p)), e.target.checked)} /><b>{r.title}</b></label>
            <span className="muted small">{new Date(r.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}, {r.clips} clip{r.clips === 1 ? '' : 's'} and their edit copies: {bytes(r.kept)}{r.status === 'running' ? ', still working' : ''}</span></div>
          {!r.parts.length ? <p className="muted small" style={{ marginLeft: 26 }}>Nothing left to delete.</p> :
            r.parts.map((p: any) => <label key={p.key} className="check" style={{ marginLeft: 26, display: 'flex', gap: 8 }}>
              <input type="checkbox" disabled={r.status === 'running'} checked={ticked.has(id(r, p))} onChange={e => tick([id(r, p)], e.target.checked)} />
              <span className="grow">{p.label}</span><span className="num">{bytes(p.size)}</span></label>)}
        </div>)}
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn danger" disabled={!picked.length || busy} onClick={() => void remove()}>{busy ? 'Deleting' : picked.length ? `Delete ticked (${bytes(total)})` : 'Tick what to delete'}</button>
          <button className="btn quiet" disabled={busy} onClick={() => tick(rows.flatMap(r => r.status === 'running' ? [] : r.parts.map((p: any) => id(r, p))), true)}>Tick everything</button>
          {ticked.size > 0 && <button className="btn quiet" disabled={busy} onClick={() => setTicked(new Set())}>Clear</button>}</div>
      </>}
    </div>
  </>
}

// ---------- Terminal ----------
function Term({ visible, command }: { visible: boolean; command: { text: string; n: number } | null }) {
  const box = useRef<HTMLDivElement>(null), t = useRef<{ term: Terminal; fit: FitAddon } | null>(null), ran = useRef(0)
  useEffect(() => {
    if (!visible || !box.current) return
    if (!t.current) {
      const term = new Terminal({ fontFamily: 'Cascadia Mono, Consolas, Menlo, monospace', fontSize: 13, theme: { background: '#0b1514', foreground: '#eef2ea', cursor: '#ffe500' }, cursorBlink: true })
      const fit = new FitAddon()
      term.loadAddon(fit); term.open(box.current)
      term.onData(d => { void api('term:start', term.cols, term.rows).then(() => api('term:input', d)) })
      bridge.on('term:data', (d: string) => term.write(d))
      new ResizeObserver(() => { if (box.current?.offsetWidth) { fit.fit(); void api('term:resize', term.cols, term.rows) } }).observe(box.current)
      t.current = { term, fit }
    }
    t.current.fit.fit()
    const fresh = command && command.n !== ran.current // a button's command is typed once, not again each time this tab is opened
    if (command) ran.current = command.n
    void api('term:start', t.current.term.cols, t.current.term.rows, fresh ? command.text : undefined)
    t.current.term.focus()
  }, [visible, command?.n])
  return <div className="term" style={{ display: visible ? 'block' : 'none' }}><div ref={box} style={{ height: '100%' }} /></div>
}

// ---------- App ----------
const VIEWS: [string, string][] = [['create', 'Create'], ['clips', 'Clips'], ['schedule', 'Schedule'], ['performance', 'Performance'], ['accounts', 'Accounts'], ['settings', 'Settings'], ['terminal', 'Terminal']]
function App() {
  const [st, setSt] = useState<any>(null)
  const [view, setView] = useState(VIEWS.some(v => v[0] === location.hash.slice(1)) ? location.hash.slice(1) : 'create')
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)
  const [command, setCommand] = useState<{ text: string; n: number } | null>(null)
  const refresh = () => api('state:get').then(setSt)
  useEffect(() => {
    void refresh()
    toast.show = (text, bad) => { setNote({ text, bad }); setTimeout(() => setNote(null), bad ? 7000 : 2500) }
    const offJob = bridge.on('job:changed', (j: any) => setSt((s: any) => s && { ...s, jobs: s.jobs.some((x: any) => x.id === j.id) ? s.jobs.map((x: any) => x.id === j.id ? j : x) : [j, ...s.jobs] }))
    const offQueue = bridge.on('queue:changed', (q: any) => setSt((s: any) => s && { ...s, queue: q }))
    const offPosts = bridge.on('posts:changed', (p: any) => setSt((s: any) => s && { ...s, posts: p }))
    return () => { offJob(); offQueue(); offPosts() }
  }, [])
  if (!st) return null
  const ctx: Ctx = { st, refresh, go: setView, runInTerminal: cmd => { setCommand(c => ({ text: cmd, n: (c?.n ?? 0) + 1 })); setView('terminal') } }
  const counts: Record<string, number> = { clips: st.jobs.filter((j: any) => j.status === 'running').length, schedule: st.queue.filter((q: any) => ['waiting', 'handed', 'posting', 'processing'].includes(q.status)).length }
  const flush = view === 'clips' || view === 'terminal'
  return <div className="app">
    <nav className="rail">
      <div className="name">Clipper</div>
      {VIEWS.map(([id, label]) => <button key={id} className={view === id ? 'on' : ''} onClick={() => setView(id)}>{label}{counts[id] ? <span className="count">{counts[id]}</span> : null}</button>)}
      <div className="foot">{st.settings.secrets.geminiKey ? `Gemini: ${st.settings.gemini.model}` : 'No Gemini key'}</div>
    </nav>
    <main className={`main ${flush ? 'flush' : ''}`}>
      <div className="drag" />
      {view === 'create' && <Create {...ctx} />}
      {view === 'clips' && <Clips {...ctx} />}
      {view === 'schedule' && <Schedule {...ctx} />}
      {view === 'performance' && <Performance {...ctx} />}
      {view === 'accounts' && <Accounts {...ctx} />}
      {view === 'settings' && <Settings {...ctx} />}
      <Term visible={view === 'terminal'} command={command} />
    </main>
    {note && <div className={`toast ${note.bad ? 'bad' : ''}`}>{note.text}</div>}
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
