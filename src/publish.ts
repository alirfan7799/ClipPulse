// Posting clips to TikTok, Instagram, Facebook and YouTube.
// Two routes per platform: the Upload-Post service, or the platform's own API with the owner's developer app.
// Written from the official docs (Nov 2026). Check: node src/publish.ts --selftest
import { createHash, randomBytes } from 'node:crypto'
import { openAsBlob, statSync } from 'node:fs'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import path from 'node:path'

export type Platform = 'youtube' | 'tiktok' | 'instagram' | 'facebook'
export type Route = 'uploadpost' | 'direct'
export const PLATFORMS: Platform[] = ['youtube', 'tiktok', 'instagram', 'facebook']

export type Post = { file: string; title: string; caption: string; hashtags: string[]; when?: string } // when: ISO time in the future
export type Result = { state: 'posted' | 'scheduled' | 'processing'; id?: string; url?: string; note?: string }

export type UploadPostCreds = { apiKey: string; profile: string; facebookPageId?: string }
export type GoogleCreds = { clientId: string; clientSecret: string; refreshToken: string }
export type TikTokCreds = { clientKey: string; clientSecret: string; refreshToken: string }
export type MetaCreds = { appId: string; appSecret: string; userToken: string; pageId: string; pageToken: string; igUserId: string }

const GRAPH = 'https://graph.facebook.com/v27.0'
const UP = 'https://api.upload-post.com/api'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ---------- shared helpers ----------
export const hashtagLine = (tags: string[]): string => tags.map(t => '#' + t.replace(/^#+/, '').replace(/\s+/g, '')).filter(t => t.length > 1).join(' ')
export const captionText = (p: Pick<Post, 'caption' | 'hashtags'>): string => [p.caption.trim(), hashtagLine(p.hashtags)].filter(Boolean).join('\n\n')
const clean = (s: string, max: number): string => s.replace(/[<>]/g, '').trim().slice(0, max) // YouTube rejects < and >

// One JSON request. Throws an Error carrying the service's own message.
async function api(url: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(url, init)
  const text = await r.text()
  let body: any = {}
  try { body = text ? JSON.parse(text) : {} } catch { body = { message: text.slice(0, 300) } }
  const err = body?.error
  const failed = !r.ok || (err && typeof err === 'object' && err.code !== undefined && err.code !== 'ok') || (typeof err === 'string' && err) || body?.success === false
  if (failed) {
    const msg = (typeof err === 'object' ? err?.message || err?.code : body?.error_description || err) || body?.message || body?.debug_info?.message || `HTTP ${r.status}`
    throw new Error(String(msg).slice(0, 400))
  }
  return body
}
const form = (o: Record<string, string>) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) })
const video = (file: string) => openAsBlob(file, { type: 'video/mp4' })

// Which combinations let the service hold the post until its time (so the Mac can be off).
export function nativeSchedule(platform: Platform, route: Route, when?: string, now = Date.now()): boolean {
  if (!when) return false
  if (route === 'uploadpost') return true
  if (platform === 'youtube') return true
  if (platform === 'facebook') { // Page Reels: more than 10 minutes ahead and within 29 days
    const ahead = new Date(when).getTime() - now
    return ahead > 11 * 60_000 && ahead < 29 * 86_400_000
  }
  return false // TikTok and Instagram have no scheduling in their APIs: the app posts at the time itself
}

// Next free posting slots. times: local "HH:MM" strings; taken: ISO times already booked.
export function nextSlots(times: string[], taken: string[], count: number, from = new Date()): string[] {
  const hm = times.map(t => /^(\d{1,2}):(\d{2})$/.exec(t.trim())).filter(Boolean).map(m => [Number(m![1]), Number(m![2])])
    .filter(([h, m]) => h < 24 && m < 60).sort((a, b) => a[0] * 60 + a[1] - (b[0] * 60 + b[1]))
  if (!hm.length || count <= 0) return []
  const busy = new Set(taken.map(t => new Date(t).getTime())), out: string[] = []
  for (let day = 0; out.length < count && day < 366; day++) {
    for (const [h, m] of hm) {
      const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + day, h, m, 0, 0)
      if (d.getTime() <= from.getTime() + 15 * 60_000 || busy.has(d.getTime())) continue // leave time to upload
      out.push(d.toISOString())
      if (out.length === count) break
    }
  }
  return out
}

// ---------- Upload-Post ----------
const upAuth = (key: string) => ({ Authorization: `Apikey ${key}` })

export const upMe = (key: string): Promise<{ email?: string; plan?: string }> => api(`${UP}/uploadposts/me`, { headers: upAuth(key) })

export async function upProfiles(key: string): Promise<{ username: string; social_accounts: Record<string, any> }[]> {
  return (await api(`${UP}/uploadposts/users`, { headers: upAuth(key) })).profiles ?? []
}

// A platform is connected only when its entry is a non-empty object.
export const upConnected = (profile: { social_accounts?: Record<string, any> } | undefined, p: Platform): { name: string; reauth: boolean } | null => {
  const a = profile?.social_accounts?.[p]
  return a && typeof a === 'object' ? { name: a.handle || a.display_name || a.username || 'connected', reauth: !!a.reauth_required } : null
}

export async function upEnsureProfile(key: string, username: string): Promise<void> {
  if ((await upProfiles(key)).some(p => p.username === username)) return
  await api(`${UP}/uploadposts/users`, { method: 'POST', headers: { ...upAuth(key), 'Content-Type': 'application/json' }, body: JSON.stringify({ username }) })
}

// Page the owner opens in the browser to link a social account. Plans without this feature fall back to the dashboard.
export async function upConnectUrl(key: string, username: string, platform: Platform): Promise<string> {
  try {
    await upEnsureProfile(key, username)
    const r = await api(`${UP}/uploadposts/users/generate-jwt`, { method: 'POST', headers: { ...upAuth(key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, platforms: [platform], preserve_settings: true }) })
    if (r.access_url) return r.access_url
  } catch { /* fall through to the dashboard */ }
  return 'https://app.upload-post.com/manage-users'
}

export async function upPages(c: UploadPostCreds): Promise<{ id: string; name: string }[]> {
  const r = await api(`${UP}/uploadposts/facebook/pages?profile=${encodeURIComponent(c.profile)}`, { headers: upAuth(c.apiKey) })
  return (r.pages ?? []).map((p: any) => ({ id: String(p.id ?? p.page_id), name: p.name ?? p.page_name ?? '' })) // the docs show both shapes
}

export async function upPost(c: UploadPostCreds, platform: Platform, p: Post): Promise<Result> {
  const fd = new FormData(), text = captionText(p)
  fd.set('user', c.profile)
  fd.append('platform[]', platform)
  fd.set('video', await video(p.file), path.basename(p.file))
  fd.set('title', platform === 'youtube' ? clean(p.title, 100) : text.slice(0, 2200)) // TikTok and Instagram use the title as the caption
  fd.set('description', clean(text, 4900))
  fd.set('async_upload', 'true')
  if (platform === 'youtube') { fd.set('categoryId', '20'); fd.set('selfDeclaredMadeForKids', 'false'); p.hashtags.forEach(t => fd.append('tags[]', t)) }
  if (platform === 'instagram') fd.set('media_type', 'REELS')
  if (platform === 'facebook') {
    fd.set('facebook_media_type', 'REELS'); fd.set('facebook_title', clean(p.title, 255))
    if (c.facebookPageId) fd.set('facebook_page_id', c.facebookPageId)
  }
  if (p.when) fd.set('scheduled_date', new Date(p.when).toISOString())
  const r = await api(`${UP}/upload`, { method: 'POST', headers: { ...upAuth(c.apiKey), 'Idempotency-Key': randomBytes(16).toString('hex') }, body: fd })
  if (r.job_id) return { state: 'scheduled', id: `job:${r.job_id}`, note: 'Upload-Post will publish it at the scheduled time.' }
  if (r.request_id) return { state: 'processing', id: `req:${r.request_id}` }
  const res = r.results?.[platform]
  if (res && res.success === false) throw new Error(res.error || res.skip_reason || 'Upload-Post could not post it')
  return { state: 'posted', url: res?.url, id: res?.post_id ?? res?.video_id }
}

// Follow a background upload. id is "req:<request_id>" or "job:<job_id>" as returned by upPost.
export async function upStatus(key: string, id: string, platform: Platform): Promise<Result> {
  const [kind, value] = [id.slice(0, 3), id.slice(4)]
  const r = await api(`${UP}/uploadposts/status?${kind === 'job' ? 'job_id' : 'request_id'}=${encodeURIComponent(value)}`, { headers: upAuth(key) })
  const mine = (r.results ?? []).find((x: any) => x.platform === platform)
  if (r.status === 'failed' || mine?.success === false) throw new Error(mine?.message || mine?.error || r.message || 'Upload-Post reported a failure')
  if (r.status === 'completed' && mine) return { state: 'posted', url: mine.post_url ?? undefined, id }
  return { state: kind === 'job' ? 'scheduled' : 'processing', id }
}

export const upCancel = (key: string, id: string): Promise<any> =>
  api(`${UP}/uploadposts/schedule/${encodeURIComponent(id.slice(4))}`, { method: 'DELETE', headers: upAuth(key) })

// ---------- sign-in with the owner's own developer apps ----------
export const OAUTH_PORT = 3455
// Each of these must be registered in the matching developer console exactly as written.
export const REDIRECT = { google: `http://127.0.0.1:${OAUTH_PORT}`, tiktok: `http://127.0.0.1:${OAUTH_PORT}/callback/`, meta: `http://localhost:${OAUTH_PORT}/callback/` }
export type Provider = keyof typeof REDIRECT
export const providerOf = (p: Platform): Provider => p === 'youtube' ? 'google' : p === 'tiktok' ? 'tiktok' : 'meta'

const b64url = (b: Buffer) => b.toString('base64url')
export const pkce = (provider: Provider, verifier = b64url(randomBytes(48))): { verifier: string; challenge: string } => {
  const hash = createHash('sha256').update(verifier)
  return { verifier, challenge: provider === 'tiktok' ? hash.digest('hex') : b64url(hash.digest()) } // TikTok wants hex, not base64url
}

export function authUrl(provider: Provider, clientId: string, state: string, challenge: string): string {
  const q = (o: Record<string, string>) => new URLSearchParams(o).toString()
  if (provider === 'google') return 'https://accounts.google.com/o/oauth2/v2/auth?' + q({ client_id: clientId, redirect_uri: REDIRECT.google, response_type: 'code',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly', code_challenge: challenge, code_challenge_method: 'S256', state,
    access_type: 'offline', prompt: 'consent select_account' }) // always show the account chooser: several channels can be connected, one per Clipper account
  if (provider === 'tiktok') return 'https://www.tiktok.com/v2/auth/authorize/?' + q({ client_key: clientId, response_type: 'code', scope: 'user.info.basic,video.publish',
    redirect_uri: REDIRECT.tiktok, state, code_challenge: challenge, code_challenge_method: 'S256', disable_auto_auth: '1' }) // show the page even when signed in, so another TikTok account can be picked
  return `https://www.facebook.com/v27.0/dialog/oauth?` + q({ client_id: clientId, redirect_uri: REDIRECT.meta, state, response_type: 'code',
    scope: 'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish' })
}

// Wait for the browser to come back to the loopback address with ?code=...&state=...
export function waitForCode(state: string, timeoutMs = 5 * 60_000): { code: Promise<string>; cancel: () => void } {
  let cancel = () => {}
  const code = new Promise<string>((resolve, reject) => {
    const servers = ['127.0.0.1', '::1'].map(host => createServer((req, res) => { // localhost may mean either address
      const u = new URL(req.url ?? '/', 'http://x')
      const got = u.searchParams.get('code'), err = u.searchParams.get('error_description') ?? u.searchParams.get('error')
      if (!got && !err) { res.writeHead(404).end(); return }
      const ok = got && u.searchParams.get('state') === state
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<body style="font:16px system-ui;padding:48px"><h2>${ok ? 'Connected.' : 'Could not connect.'}</h2><p>${ok ? 'You can close this tab and go back to Clipper.' : 'Go back to Clipper and try again.'}</p></body>`)
      done()
      ok ? resolve(got!) : reject(new Error(err ?? 'The sign-in answer did not match this request.'))
    }).on('error', e => { if (host === '127.0.0.1') { done(); reject(new Error(`Could not listen on port ${OAUTH_PORT}: ${e.message}`)) } }).listen(OAUTH_PORT, host))
    const timer = setTimeout(() => { done(); reject(new Error('Sign-in timed out.')) }, timeoutMs)
    const done = () => { clearTimeout(timer); servers.forEach(s => s.close()) }
    cancel = () => { done(); reject(new Error('Sign-in cancelled.')) }
  })
  return { code, cancel }
}

export type Connected = { name: string; tokens: Record<string, string>; pages?: { id: string; name: string; token: string; igId?: string; igName?: string }[] }

export async function exchangeCode(provider: Provider, clientId: string, clientSecret: string, code: string, verifier: string): Promise<Connected> {
  if (provider === 'google') {
    const t = await api('https://oauth2.googleapis.com/token', form({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: REDIRECT.google }))
    if (!t.refresh_token) throw new Error('Google did not return a refresh token; remove the app under myaccount.google.com/permissions and connect again.')
    const ch = await api('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: `Bearer ${t.access_token}` } })
    if (!ch.items?.length) throw new Error('This Google account has no YouTube channel.')
    return { name: ch.items[0].snippet.title, tokens: { refreshToken: t.refresh_token } }
  }
  if (provider === 'tiktok') {
    const t = await api('https://open.tiktokapis.com/v2/oauth/token/', form({ client_key: clientId, client_secret: clientSecret, code, grant_type: 'authorization_code', redirect_uri: REDIRECT.tiktok, code_verifier: verifier }))
    const info = await api('https://open.tiktokapis.com/v2/post/publish/creator_info/query/', { method: 'POST', headers: { Authorization: `Bearer ${t.access_token}`, 'Content-Type': 'application/json; charset=UTF-8' } })
    return { name: info.data?.creator_username ?? info.data?.creator_nickname ?? 'connected', tokens: { refreshToken: t.refresh_token } }
  }
  const q = (o: Record<string, string>) => new URLSearchParams(o).toString()
  const short = await api(`${GRAPH}/oauth/access_token?` + q({ client_id: clientId, redirect_uri: REDIRECT.meta, client_secret: clientSecret, code }))
  const long = await api(`${GRAPH}/oauth/access_token?` + q({ grant_type: 'fb_exchange_token', client_id: clientId, client_secret: clientSecret, fb_exchange_token: short.access_token }))
  const acc = await api(`${GRAPH}/me/accounts?` + q({ fields: 'id,name,access_token,instagram_business_account{id,username}', access_token: long.access_token }))
  const pages = ((acc.data ?? []) as any[]).map(p => ({ id: p.id, name: p.name, token: p.access_token, igId: p.instagram_business_account?.id, igName: p.instagram_business_account?.username }))
  if (!pages.length) throw new Error('No Facebook Page was shared with the app. Reconnect and tick the Page (and its Instagram account).')
  return { name: pages[0].name, tokens: { userToken: long.access_token }, pages }
}

// ---------- YouTube (direct) ----------
async function googleAccess(c: GoogleCreds): Promise<string> {
  return (await api('https://oauth2.googleapis.com/token', form({ client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'refresh_token', refresh_token: c.refreshToken }))).access_token
}

export async function ytPost(c: GoogleCreds, p: Post): Promise<Result> {
  const token = await googleAccess(c), size = statSync(p.file).size
  const meta = {
    snippet: { title: clean(p.title, 100), description: clean(captionText(p), 4900), tags: p.hashtags.slice(0, 15), categoryId: '20' },
    status: { privacyStatus: p.when ? 'private' : 'public', ...(p.when ? { publishAt: new Date(p.when).toISOString() } : {}), selfDeclaredMadeForKids: false, containsSyntheticMedia: false },
  }
  const start = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST', body: JSON.stringify(meta),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(size), 'X-Upload-Content-Type': 'video/mp4' },
  })
  const session = start.headers.get('location')
  if (!start.ok || !session) throw new Error(`YouTube refused the upload: ${(await start.text()).slice(0, 300)}`)
  const r = await api(session, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'video/mp4' }, body: await video(p.file) })
  return { state: p.when ? 'scheduled' : 'posted', id: r.id, url: `https://www.youtube.com/shorts/${r.id}`, note: p.when ? 'YouTube will publish it at the scheduled time.' : undefined }
}

// ---------- TikTok (direct) ----------
const MiB = 1024 * 1024
// One chunk up to 64 MiB; larger files in 32 MiB chunks with the remainder folded into the last one.
export function tiktokChunks(size: number): { chunk: number; ranges: [number, number][] } {
  if (size <= 64 * MiB) return { chunk: size, ranges: [[0, size - 1]] }
  const chunk = 32 * MiB, count = Math.floor(size / chunk)
  return { chunk, ranges: Array.from({ length: count }, (_, i) => [i * chunk, i === count - 1 ? size - 1 : (i + 1) * chunk - 1] as [number, number]) }
}

// TikTok may rotate the refresh token: the caller must store the one returned here.
export async function ttPost(c: TikTokCreds, p: Post): Promise<Result & { refreshToken: string }> {
  const t = await api('https://open.tiktokapis.com/v2/oauth/token/', form({ client_key: c.clientKey, client_secret: c.clientSecret, grant_type: 'refresh_token', refresh_token: c.refreshToken }))
  const h = { Authorization: `Bearer ${t.access_token}`, 'Content-Type': 'application/json; charset=UTF-8' }
  const info = (await api('https://open.tiktokapis.com/v2/post/publish/creator_info/query/', { method: 'POST', headers: h })).data
  const levels: string[] = info.privacy_level_options ?? []
  const privacy = levels.includes('PUBLIC_TO_EVERYONE') ? 'PUBLIC_TO_EVERYONE' : levels.includes('SELF_ONLY') ? 'SELF_ONLY' : levels[0]
  const size = statSync(p.file).size, plan = tiktokChunks(size)
  const init = (await api('https://open.tiktokapis.com/v2/post/publish/video/init/', { method: 'POST', headers: h, body: JSON.stringify({
    post_info: { title: captionText(p).slice(0, 2200), privacy_level: privacy, disable_duet: false, disable_comment: false, disable_stitch: false,
      video_cover_timestamp_ms: 1000, brand_content_toggle: false, brand_organic_toggle: false },
    source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: plan.chunk, total_chunk_count: plan.ranges.length },
  }) })).data
  const blob = await video(p.file)
  for (const [a, b] of plan.ranges) {
    const r = await fetch(init.upload_url, { method: 'PUT', body: blob.slice(a, b + 1), headers: { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${a}-${b}/${size}` } })
    if (r.status !== 201 && r.status !== 206) throw new Error(`TikTok refused the upload (HTTP ${r.status})`)
  }
  for (let i = 0; i < 40; i++) { // up to about 5 minutes
    await sleep(8000)
    const s = (await api('https://open.tiktokapis.com/v2/post/publish/status/fetch/', { method: 'POST', headers: h, body: JSON.stringify({ publish_id: init.publish_id }) })).data
    if (s.status === 'FAILED') throw new Error(`TikTok could not publish it: ${s.fail_reason || 'unknown reason'}`)
    if (s.status === 'PUBLISH_COMPLETE') {
      const note = privacy === 'PUBLIC_TO_EVERYONE' ? undefined : 'Posted as private: TikTok only allows private posts until your developer app passes its audit.'
      return { state: 'posted', id: init.publish_id, note, refreshToken: t.refresh_token ?? c.refreshToken }
    }
  }
  return { state: 'processing', id: init.publish_id, note: 'TikTok is still processing it.', refreshToken: t.refresh_token ?? c.refreshToken }
}

// ---------- Instagram and Facebook (direct) ----------
const rupload = (url: string, token: string, blob: Blob, octet = false) => api(url, { method: 'POST', body: blob,
  headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(blob.size), ...(octet ? { 'Content-Type': 'application/octet-stream' } : {}) } })

export async function igPost(c: MetaCreds, p: Post): Promise<Result> {
  // The docs name the user token in some places and the Page token in others: try the user token first.
  const attempt = async (token: string): Promise<Result> => {
    const q = (o: Record<string, string>) => new URLSearchParams({ ...o, access_token: token }).toString()
    const box = await api(`${GRAPH}/${c.igUserId}/media?` + q({ media_type: 'REELS', upload_type: 'resumable', caption: captionText(p).slice(0, 2200) }), { method: 'POST' })
    await rupload(box.uri, token, await video(p.file))
    for (let i = 0; ; i++) {
      const s = await api(`${GRAPH}/${box.id}?` + q({ fields: 'status_code,status' }))
      if (s.status_code === 'FINISHED') break
      if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram could not process the video (${s.status ?? s.status_code})`)
      if (i >= 30) throw new Error('Instagram took too long to process the video.')
      await sleep(10_000)
    }
    const pub = await api(`${GRAPH}/${c.igUserId}/media_publish?` + q({ creation_id: box.id }), { method: 'POST' })
    const link = await api(`${GRAPH}/${pub.id}?` + q({ fields: 'permalink' })).catch(() => ({}))
    return { state: 'posted', id: pub.id, url: link.permalink }
  }
  try { return await attempt(c.userToken) } catch (e) {
    if (!c.pageToken || !/token|permission|OAuth|authoriz/i.test(String(e))) throw e
    return attempt(c.pageToken)
  }
}

export async function fbPost(c: MetaCreds, p: Post, now = Date.now()): Promise<Result> {
  const start = await api(`${GRAPH}/${c.pageId}/video_reels`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ upload_phase: 'start', access_token: c.pageToken }) })
  await rupload(start.upload_url, c.pageToken, await video(p.file), true)
  const later = nativeSchedule('facebook', 'direct', p.when, now)
  await api(`${GRAPH}/${c.pageId}/video_reels?` + new URLSearchParams({ access_token: c.pageToken, video_id: start.video_id, upload_phase: 'finish',
    video_state: later ? 'SCHEDULED' : 'PUBLISHED', description: captionText(p), title: clean(p.title, 255),
    ...(later ? { scheduled_publish_time: String(Math.floor(new Date(p.when!).getTime() / 1000)) } : {}) }), { method: 'POST' })
  return { state: later ? 'scheduled' : 'posted', id: start.video_id, url: `https://www.facebook.com/reel/${start.video_id}`, note: later ? 'Facebook will publish it at the scheduled time.' : undefined }
}

// ---------- self-check ----------
function selftest(): void {
  assert.equal(hashtagLine(['gta5', '#gaming', 'hindi gaming', '#']), '#gta5 #gaming #hindigaming')
  assert.equal(captionText({ caption: ' Big win ', hashtags: ['a'] }), 'Big win\n\n#a')
  assert.equal(clean('a<b>c', 3), 'abc')
  assert.deepEqual(tiktokChunks(10 * MiB), { chunk: 10 * MiB, ranges: [[0, 10 * MiB - 1]] })
  const big = tiktokChunks(100 * MiB) // 3 chunks of 32 MiB, the last one carrying the 4 MiB remainder
  assert.equal(big.ranges.length, 3)
  assert.deepEqual(big.ranges[2], [64 * MiB, 100 * MiB - 1])
  assert.equal(big.ranges.reduce((n, [a, b]) => n + b - a + 1, 0), 100 * MiB)
  const now = Date.UTC(2026, 10, 18, 12)
  const at = (min: number) => new Date(now + min * 60_000).toISOString()
  assert.equal(nativeSchedule('tiktok', 'uploadpost', at(60), now), true)
  assert.equal(nativeSchedule('tiktok', 'direct', at(60), now), false)
  assert.equal(nativeSchedule('instagram', 'direct', at(60), now), false)
  assert.equal(nativeSchedule('youtube', 'direct', at(60), now), true)
  assert.equal(nativeSchedule('facebook', 'direct', at(5), now), false) // too soon for Facebook to hold
  assert.equal(nativeSchedule('facebook', 'direct', at(60), now), true)
  assert.equal(nativeSchedule('youtube', 'direct', undefined, now), false)
  const from = new Date(2026, 10, 18, 17, 50)
  const slots = nextSlots(['18:00', '09:00', 'bad'], [new Date(2026, 10, 19, 9, 0).toISOString()], 3, from)
  assert.deepEqual(slots.map(s => new Date(s).toString().slice(4, 21)), ['Nov 19 2026 18:00', 'Nov 20 2026 09:00', 'Nov 20 2026 18:00']) // 18:00 today is too close, 09:00 tomorrow is taken
  assert.deepEqual(nextSlots([], [], 3, from), [])
  assert.equal(pkce('tiktok', 'abc').challenge, createHash('sha256').update('abc').digest('hex'))
  assert.equal(pkce('google', 'abc').challenge, 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0')
  assert.ok(authUrl('tiktok', 'k', 's', 'c').includes('scope=user.info.basic%2Cvideo.publish'))
  assert.deepEqual(upConnected({ social_accounts: { tiktok: { handle: 'me' }, youtube: '', instagram: null } }, 'tiktok'), { name: 'me', reauth: false })
  assert.equal(upConnected({ social_accounts: { youtube: '' } }, 'youtube'), null)
  console.log('publish selftest ok')
}
if (process.argv[1]?.endsWith('publish.ts') && process.argv.includes('--selftest')) selftest()
