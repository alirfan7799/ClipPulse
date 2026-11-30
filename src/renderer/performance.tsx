// Accounts (several per platform, grouped by niche) and Performance (every post, its numbers, and what Gemini makes of them).
import { useEffect, useState } from 'react'
import { act, api, compact, day, NAMES, Player, PLATFORMS, SaveArea, SaveInput, Seg, KINDS, type Ctx } from './ui.tsx'

const ZONES: string[] = (Intl as any).supportedValuesOf('timeZone')
const niches = (st: any): string[] => [...new Set<string>(st.settings.accounts.map((a: any) => a.niche).filter(Boolean))]
const VERDICT: Record<string, string> = { hit: 'Hit', average: 'Average', under: 'Under', too_early: 'Too early to say' }
const latest = (p: any) => p.stats.at(-1) ?? {}

// ---------- Accounts ----------
const APP_HELP: Record<string, { title: string; id: string; where: string; note: string }> = {
  google: { title: 'YouTube: your Google Cloud app', id: 'Client ID', where: 'Google Cloud Console, Clients, Create client, type "Desktop app". Enable the YouTube Data API.', note: 'While the project is in "Testing", Google signs you out every 7 days.' },
  tiktok: { title: 'TikTok: your developer app', id: 'Client key', where: 'developers.tiktok.com: add Login Kit and Content Posting API with the Direct Post setting.', note: 'Until TikTok audits the app, posts are private and the account must be private. TikTok does not audit personal tools.' },
  meta: { title: 'Instagram and Facebook: your Meta app', id: 'App ID', where: 'developers.facebook.com: add Facebook Login. Instagram must be a professional account linked to your Page.', note: 'While the Meta app is in Development mode, Facebook says its posts may be visible only to people with a role on the app.' },
}

export function Accounts({ st, refresh }: Ctx) {
  const [status, setStatus] = useState<any>(null)
  const [pages, setPages] = useState<Record<string, any[]>>({})
  const [add, setAdd] = useState({ platform: 'facebook', niche: '' })
  const load = () => api('accounts:status').then(setStatus)
  useEffect(() => { void load() }, [])
  const s = st.settings
  const again = () => refresh().then(load)
  const save = (id: string, patch: any) => act(() => api('account:save', { id, ...patch }).then(again))
  const patch = (p: any) => act(() => api('settings:set', p).then(again))
  const secret = (n: string, v: string) => act(() => api('secret:set', n, v).then(again), v ? 'Saved' : 'Removed')
  const groups = [...niches(st), ...(s.accounts.some((a: any) => !a.niche) ? [''] : [])]
  return <>
    <h1>Accounts</h1>
    <p className="muted">Add as many accounts as you post to, several per platform if you like: one Facebook Page for gaming, another for tech, another for sport. Accounts that share a niche are offered together when you schedule a clip.</p>
    <datalist id="niches">{niches(st).map(n => <option key={n} value={n} />)}</datalist>
    <datalist id="zones">{ZONES.map(z => <option key={z} value={z} />)}</datalist>
    <datalist id="profiles">{(status?.uploadPost.profiles ?? []).map((p: string) => <option key={p} value={p} />)}</datalist>
    <div className="bigbar small">
      <select value={add.platform} onChange={e => setAdd({ ...add, platform: e.target.value })}>{PLATFORMS.map(p => <option key={p} value={p}>{NAMES[p]}</option>)}</select>
      <input type="text" list="niches" placeholder="Niche, for example Gaming, AI and tech, Sport" value={add.niche} onChange={e => setAdd({ ...add, niche: e.target.value })} />
      <button className="btn go" onClick={() => act(() => api('account:save', { platform: add.platform, niche: add.niche.trim() || 'Gaming' }).then(again), 'Account added')}>Add account</button>
    </div>

    {groups.map(niche => <div key={niche}>
      <h2>{niche || 'No niche'}</h2>
      {s.accounts.filter((a: any) => a.niche === niche).map((a: any) => { const x = status?.accounts[a.id]; return <div className="panel" key={a.id}>
        <div className="row"><b>{NAMES[a.platform]}</b><span className="grow"><SaveInput wide value={a.name} onSave={v => save(a.id, { name: v })} /></span>
          <label className="check"><input type="checkbox" checked={a.enabled} onChange={e => save(a.id, { enabled: e.target.checked })} />In use</label>
          <button className="btn quiet danger" onClick={() => confirm(`Remove ${a.name}? Posts waiting for it are removed too.`) && act(() => api('account:delete', a.id).then(again))}>Remove</button></div>
        <div className="kv" style={{ marginTop: 12 }}>
          <span>Niche</span><SaveInput value={a.niche} list="niches" onSave={v => save(a.id, { niche: v.trim() })} />
          <span>Post through</span><Seg value={a.route} options={[['uploadpost', 'Upload-Post'], ['direct', 'Directly, with my own app']]} onChange={v => save(a.id, { route: v })} />
          {a.route === 'uploadpost' ? <>
            <span>Upload-Post profile</span><span className="row"><SaveInput value={a.upProfile} list="profiles" onSave={v => save(a.id, { upProfile: v.trim() })} />
              {!status ? '' : x?.uploadPost ? <span className="ok">{x.uploadPost.name}{x.uploadPost.reauth ? ' (sign in again)' : ''}</span> : <span className="muted">Not connected</span>}
              <button className="btn quiet" disabled={!status?.uploadPost.keySet} onClick={() => act(() => api('account:connect-uploadpost', a.id))}>{x?.uploadPost ? 'Manage' : 'Connect'}</button></span>
            {a.platform === 'facebook' && <><span>Facebook Page</span>
              <select value={a.upPageId} onFocus={() => !pages[a.id] && act(() => api('account:uploadpost-pages', a.id).then((p: any[]) => setPages(o => ({ ...o, [a.id]: p }))))} onChange={e => save(a.id, { upPageId: e.target.value })}>
                <option value="">The only connected Page</option>{(pages[a.id] ?? []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                {a.upPageId && !pages[a.id] && <option value={a.upPageId}>{a.upPageId}</option>}</select></>}
          </> : <>
            <span>Connected as</span><span className="row">{x?.direct ? <span className="ok">{x.direct}</span> : <span className="muted">Not connected</span>}
              <button className="btn quiet" disabled={!x?.appSet} onClick={() => act(() => api('account:connect-direct', a.id).then(again), 'Connected')}>{a.direct ? 'Connect again' : 'Connect'}</button>
              {a.direct && <button className="btn quiet" onClick={() => act(() => api('account:disconnect', a.id).then(again))}>Disconnect</button>}
              {status && !x?.appSet && <span className="muted small">Fill in the developer app below first.</span>}</span>
            {a.direct?.pages?.length > 0 && <><span>Page to post to</span><select value={a.direct.pageId} onChange={e => save(a.id, { direct: { pageId: e.target.value } })}>
              {a.direct.pages.map((p: any) => <option key={p.id} value={p.id}>{p.name}{p.igName ? ` (Instagram: ${p.igName})` : ' (no Instagram linked)'}</option>)}</select></>}
          </>}
          <span>Audience lives in</span><span className="row"><SaveInput value={a.country} placeholder="Country, for example Pakistan" onSave={v => save(a.id, { country: v.trim() })} />
            <SaveInput value={a.timezone} list="zones" onSave={v => ZONES.includes(v) ? save(a.id, { timezone: v }) : act(async () => { throw new Error('Choose a timezone from the list, for example Asia/Karachi.') })} /></span>
        </div>
        {x?.blocked && <p className="warn small" style={{ marginTop: 10 }}>{x.blocked}</p>}
      </div> })}
    </div>)}
    {!s.accounts.length && <p className="muted">No accounts yet. Add one above.</p>}
    <div className="row" style={{ marginTop: 8 }}><button className="btn quiet" onClick={load}>Check connections again</button></div>

    <h2>Upload-Post</h2>
    <div className="panel"><div className="kv">
      <span>API key</span><span className="row"><SaveInput secret wide value="" placeholder={s.secrets.uploadPostKey ? 'Saved. Paste a new key to replace it' : 'Paste your key from app.upload-post.com'} onSave={v => secret('uploadPostKey', v)} />
        {s.secrets.uploadPostKey && <button className="btn quiet" onClick={() => secret('uploadPostKey', '')}>Remove</button>}</span>
      <span>Plan</span><span>{status?.uploadPost.error ? <span className="bad">{status.uploadPost.error}</span> : status?.uploadPost.plan || <span className="muted">Unknown until a key is saved</span>}</span>
    </div><p className="muted small" style={{ marginTop: 10 }}>One Upload-Post profile holds one account per platform. For a second Facebook, TikTok, Instagram or YouTube account, give that account a different profile name above and connect it there. How many profiles you may have depends on your Upload-Post plan.</p></div>

    <h2>Your own developer apps</h2>
    <p className="muted small">One app per platform family is enough: every account of that platform signs in through it.</p>
    {(['google', 'tiktok', 'meta'] as const).map(k => { const h = APP_HELP[k]; return <div className="panel" key={k}>
      <h3>{h.title}</h3>
      <div className="kv">
        <span>{h.id}</span><SaveInput wide value={s.apps[k]} onSave={v => patch({ apps: { [k]: v.trim() } })} />
        <span>Secret</span><SaveInput secret wide value="" placeholder={s.secrets[`${k}Secret`] ? 'Saved. Paste a new one to replace it' : ''} onSave={v => secret(`${k}Secret`, v)} />
        <span>Redirect address to register</span><code>{status?.redirects[k] ?? ''}</code>
      </div>
      <p className="muted small" style={{ marginTop: 10 }}>{h.where} {h.note}</p>
    </div> })}
  </>
}

// ---------- Performance ----------
function Spark({ stats }: { stats: any[] }) {
  const pts = stats.filter(s => s.views != null)
  if (pts.length < 2) return <p className="muted small">The curve appears after a second reading.</p>
  const t0 = new Date(pts[0].ts).getTime(), t1 = new Date(pts.at(-1).ts).getTime(), top = Math.max(...pts.map(s => s.views), 1)
  const line = pts.map(s => `${((new Date(s.ts).getTime() - t0) / Math.max(1, t1 - t0) * 296 + 2).toFixed(1)},${(58 - s.views / top * 54).toFixed(1)}`).join(' ')
  return <svg className="spark" viewBox="0 0 300 60" role="img" aria-label={`Views over time, from ${pts[0].views} to ${pts.at(-1).views}`}><polyline points={line} fill="none" stroke="currentColor" strokeWidth="2" /></svg>
}

function PostDetail({ p, st, refresh }: { p: any; st: any; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(''), [n, setN] = useState({ views: '', likes: '', comments: '', shares: '' })
  const acct = st.settings.accounts.find((a: any) => a.id === p.accountId), s = latest(p), a = p.analysis
  const run = async (label: string, fn: () => Promise<any>, done?: string) => { setBusy(label); await act(fn, done); setBusy(''); await refresh() }
  return <div className="post-detail">
    {p.hasFile ? <Player file={p.file} /> : <div className="frame msg"><span className="muted">{p.source === 'manual' && !p.statsError ? 'Fetching a copy to watch. It appears here when ready.' : 'No copy of this video on this device.'}</span>
      {p.url && <a href={p.url} target="_blank">Open the post</a>}</div>}
    <div className="grow">
      <h3>{p.title}</h3>
      <p className="muted small">{NAMES[p.platform]}{acct ? `, ${acct.name}` : ''}. Posted {day(p.postedAt)}.{p.kind ? ` ${KINDS[p.kind] ?? p.kind}, ${p.length} s, scored ${Math.round(p.score)} before posting.` : ''} {p.url && <a href={p.url} target="_blank">Open the post</a>}</p>
      <div className="stats">{[['Views', s.views], ['Likes', s.likes], ['Comments', s.comments], ['Shares', s.shares]].map(([l, v]) => <div key={l as string}><b>{compact(v as number)}</b><span className="muted small">{l}</span></div>)}</div>
      <Spark stats={p.stats} />
      {p.statsError && <p className="warn small">{p.statsError}</p>}
      <div className="kv" style={{ marginTop: 10 }}>
        <span>Account</span><select value={p.accountId ?? ''} onChange={e => act(() => api('posts:set', p.id, { accountId: e.target.value || null }).then(refresh))}>
          <option value="">Not set</option>{st.settings.accounts.filter((x: any) => x.platform === p.platform).map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
        <span>Link to the post</span><SaveInput wide value={p.url} placeholder="Paste the link once it is live" onSave={v => act(() => api('posts:set', p.id, { url: v }).then(() => api('posts:refresh', p.id)).then(refresh))} />
        <span>Numbers by hand</span><span className="row">{(['views', 'likes', 'comments', 'shares'] as const).map(key => <input key={key} type="number" min={0} placeholder={key} style={{ width: 92 }} value={n[key]} onChange={e => setN({ ...n, [key]: e.target.value })} />)}
          <button className="btn" disabled={!Object.values(n).some(Boolean)} onClick={() => act(() => api('posts:set', p.id, { numbers: n }).then(refresh), 'Saved').then(() => setN({ views: '', likes: '', comments: '', shares: '' }))}>Save</button></span>
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn go" disabled={!!busy} onClick={() => run('Gemini is watching it', () => api('posts:analyse', p.id))}>{busy || (a ? 'Analyse again' : 'Why did it do this? Ask Gemini')}</button>
        <button className="btn" disabled={!!busy || !p.url} onClick={() => run('Reading', () => api('posts:refresh', p.id))}>Read the numbers now</button>
        <button className="btn quiet danger" onClick={() => confirm('Remove this post from the list? The post itself stays online.') && act(() => api('posts:delete', p.id).then(refresh))}>Remove</button>
      </div>
      {a && <div className="analysis">
        <p><span className={`verdict ${a.verdict}`}>{VERDICT[a.verdict]}</span> {a.summary} <span className="muted small">({day(a.at)})</span></p>
        {a.why.length > 0 && <><h4>Why</h4><ul>{a.why.map((x: string, i: number) => <li key={i}>{x}</li>)}</ul></>}
        {a.fixes.length > 0 && <><h4>What to change</h4><ul>{a.fixes.map((x: string, i: number) => <li key={i}>{x}</li>)}</ul></>}
        {a.lessons.length > 0 && <><h4>Lessons for the next clips</h4><ul>{a.lessons.map((x: string, i: number) => <li key={i}>{x}</li>)}</ul>
          {acct?.niche && <button className="btn" onClick={() => act(() => api('playbook:set', acct.niche, [st.settings.playbooks[acct.niche], ...a.lessons.map((x: string) => `- ${x}`)].filter(Boolean).join('\n')).then(refresh), `Added to the ${acct.niche} playbook`)}>Add these to the {acct.niche} playbook</button>}</>}
      </div>}
    </div>
  </div>
}

function AccountInsight({ a, st, refresh }: { a: any; st: any; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const i = a.insight
  return <div className="panel wide">
    <div className="row"><h3 className="grow">{a.name}: what works and when to post</h3>
      <button className="btn go" disabled={busy} onClick={async () => { setBusy(true); await act(() => api('account:analyse', a.id)); setBusy(false); await refresh() }}>{busy ? 'Gemini is analysing' : i ? 'Analyse again' : 'Analyse this account'}</button></div>
    <p className="muted small">Audience: {a.country || 'country not set'}, {a.timezone}. Posting now at {a.times || 'no set times'} (local clock). Change the audience in Accounts.</p>
    {!i ? <p className="muted">Gemini reads every tracked post of this account and reports what the audience responds to and the best times to post. With few posts it starts from known patterns for the platform, niche and country and says so.</p> : <div className="analysis">
      <p>{i.summary} <span className="muted small">({day(i.at)}, from {i.posts} post{i.posts === 1 ? '' : 's'})</span></p>
      <div className="cols">
        <div><h4>Works</h4><ul>{i.works.map((x: string, n: number) => <li key={n}>{x}</li>)}</ul></div>
        <div><h4>Does not work</h4><ul>{i.fails.map((x: string, n: number) => <li key={n}>{x}</li>)}</ul></div>
      </div>
      <h4>Best times to post (audience clock, {a.timezone})</h4>
      <ul>{i.times.map((x: any, n: number) => <li key={n}><b>{x.time}</b> {x.why}</li>)}</ul>
      <button className="btn" onClick={() => act(() => api('account:use-times', a.id).then(refresh), 'Posting times updated')}>Use these times for {a.name}</button>
      <h4>Clips to make next</h4><ul>{i.ideas.map((x: string, n: number) => <li key={n}>{x}</li>)}</ul>
      <h4>Playbook Gemini suggests</h4><pre className="playbook">{i.playbook}</pre>
      {a.niche && <button className="btn" onClick={() => confirm(`Replace the ${a.niche} playbook with this one?`) && act(() => api('playbook:set', a.niche, i.playbook).then(refresh), 'Playbook replaced')}>Use as the {a.niche} playbook</button>}
    </div>}
  </div>
}

export function Performance({ st, refresh }: Ctx) {
  const accounts: any[] = st.settings.accounts
  const [filter, setFilter] = useState('all') // all, n:<niche>, or an account id
  const [open, setOpen] = useState<string | null>(null)
  const [link, setLink] = useState({ accountId: '', url: '' })
  const [busy, setBusy] = useState(false)
  const inFilter = (p: any) => filter === 'all' || p.accountId === filter || (filter.startsWith('n:') && accounts.find(a => a.id === p.accountId)?.niche === filter.slice(2))
  const posts: any[] = st.posts.filter(inFilter).sort((a: any, b: any) => b.postedAt.localeCompare(a.postedAt))
  const sum = (k: string) => posts.reduce((n, p) => n + (latest(p)[k] ?? 0), 0)
  const account = accounts.find(a => a.id === filter), niche = account?.niche ?? (filter.startsWith('n:') ? filter.slice(2) : niches(st).length === 1 ? niches(st)[0] : '')
  return <>
    <h1>Performance</h1>
    <p className="muted">Every clip Clipper posts lands here by itself. Add links to posts you uploaded by hand and they are tracked the same way. Numbers are read every hour while a post is young, then less often.</p>
    <div className="row" style={{ margin: '14px 0' }}>
      <select value={filter} onChange={e => { setFilter(e.target.value); setOpen(null) }}>
        <option value="all">All accounts</option>
        {niches(st).map(n => <optgroup key={n} label={n}><option value={`n:${n}`}>Everything in {n}</option>{accounts.filter(a => a.niche === n).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</optgroup>)}
      </select>
      <div className="stats grow">{[['Posts', posts.length], ['Views', sum('views')], ['Likes', sum('likes')], ['Comments', sum('comments')], ['Shares', sum('shares')]].map(([l, v]) => <div key={l as string}><b>{compact(v as number)}</b><span className="muted small">{l}</span></div>)}</div>
      <button className="btn" disabled={busy} onClick={async () => { setBusy(true); await act(() => api('posts:refresh')); setBusy(false); await refresh() }}>{busy ? 'Reading' : 'Read due numbers now'}</button>
    </div>
    <div className="bigbar small">
      <select value={link.accountId} onChange={e => setLink({ ...link, accountId: e.target.value })}><option value="">Which account?</option>{accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
      <input type="text" placeholder="Paste the link to a post you uploaded yourself" value={link.url} onChange={e => setLink({ ...link, url: e.target.value })} />
      <button className="btn go" disabled={!link.url.trim()} onClick={() => act(() => api('posts:add-link', link.accountId || null, link.url).then((p: any) => { setOpen(p.id); setLink({ ...link, url: '' }) }).then(refresh), 'Added. Fetching a copy to watch.')}>Track this post</button>
    </div>

    {account && <AccountInsight a={account} st={st} refresh={refresh} />}

    {posts.length === 0 ? <p className="muted" style={{ marginTop: 18 }}>Nothing tracked here yet. Post a clip from Clips, or paste a link above.</p> : <table className="posts">
      <thead><tr><th>Posted</th><th>Where</th><th>Post</th><th className="num">Views</th><th className="num">Likes</th><th className="num">Comments</th><th className="num">Shares</th><th>Gemini's view</th></tr></thead>
      <tbody>{posts.map(p => { const s = latest(p), a = accounts.find(x => x.id === p.accountId); return [
        <tr key={p.id} className={`pick ${open === p.id ? 'on' : ''}`} onClick={() => setOpen(open === p.id ? null : p.id)}>
          <td>{day(p.postedAt)}</td><td>{NAMES[p.platform]}<div className="muted small">{a?.name ?? 'No account set'}</div></td>
          <td>{p.title}<div className="muted small">{p.kind ? KINDS[p.kind] ?? p.kind : p.source === 'manual' ? 'Uploaded by hand' : ''}{p.statsError ? <span className="warn"> Numbers not read</span> : ''}</div></td>
          <td className="num">{compact(s.views)}</td><td className="num">{compact(s.likes)}</td><td className="num">{compact(s.comments)}</td><td className="num">{compact(s.shares)}</td>
          <td>{p.analysis ? <span className={`verdict ${p.analysis.verdict}`}>{VERDICT[p.analysis.verdict]}</span> : <span className="muted small">Not analysed</span>}</td>
        </tr>,
        open === p.id && <tr key={p.id + 'd'}><td colSpan={8}><PostDetail p={p} st={st} refresh={refresh} /></td></tr>] })}</tbody></table>}

    <h2>{niche ? `${niche} playbook` : 'Playbooks'}</h2>
    <p className="muted small">What has worked with each audience. Clipper hands the playbook of a video's niche to Gemini when it looks for moments, so new clips follow what you learned. Edit it freely.</p>
    {(niche ? [niche] : niches(st)).map(n => <div key={n} className="panel wide">{!niche && <h3>{n}</h3>}
      <SaveArea rows={6} value={st.settings.playbooks[n] ?? ''} placeholder="Nothing learned yet. Analyse an account or a post, or write your own rules here." onSave={v => act(() => api('playbook:set', n, v).then(refresh), 'Playbook saved')} /></div>)}

    <p className="muted small" style={{ marginTop: 18 }}>YouTube shows its numbers to everyone. Instagram and Facebook often show them only to signed-in visitors: set a sign-in under Settings, Video sites. Where a platform still refuses, type the numbers in by hand on the post.</p>
  </>
}
