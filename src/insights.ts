// Performance tracking: what a post's numbers are, when to read them again, posting-time arithmetic across timezones,
// and the two questions put to Gemini (why did this post do what it did; what does this account's audience respond to).
// Check: node src/insights.ts --selftest
import assert from 'node:assert/strict'
import type { Platform } from './publish.ts'

export type Snapshot = { ts: string; views: number | null; likes: number | null; comments: number | null; shares: number | null }
export type PostAnalysis = { at: string; verdict: 'hit' | 'average' | 'under' | 'too_early'; summary: string; why: string[]; fixes: string[]; lessons: string[] }
export type PostRec = {
  id: string; accountId: string | null; platform: Platform; url: string; title: string; caption: string; hashtags: string[]; postedAt: string
  source: 'clipper' | 'manual'; file?: string // local copy of the video, for watching and for Claude to look at
  kind?: string; score?: number; length?: number; hook?: string
  stats: Snapshot[]; statsError?: string; analysis?: PostAnalysis
}
export type AccountInsight = { at: string; posts: number; summary: string; works: string[]; fails: string[]; times: { time: string; why: string }[]; ideas: string[]; playbook: string }

export const platformOf = (url: string): Platform | null =>
  /(^|\.)youtu(be\.com|\.be)$/.test(host(url)) ? 'youtube' : /(^|\.)tiktok\.com$/.test(host(url)) ? 'tiktok' : /(^|\.)instagram\.com$/.test(host(url)) ? 'instagram'
    : /(^|\.)(facebook\.com|fb\.watch)$/.test(host(url)) ? 'facebook' : null
function host(url: string): string { try { return new URL(url).hostname.toLowerCase() } catch { return '' } }

// The numbers out of yt-dlp's description of a post. Platforms leave out what they do not publish.
const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null
export const snapshot = (info: any, now = new Date()): Snapshot =>
  ({ ts: now.toISOString(), views: num(info.view_count), likes: num(info.like_count), comments: num(info.comment_count), shares: num(info.repost_count) })
export const hasNumbers = (s: Snapshot): boolean => [s.views, s.likes, s.comments, s.shares].some(v => v !== null)

// Read often while a post is young, rarely once it has settled.
export function refreshDue(p: Pick<PostRec, 'postedAt' | 'stats'>, now = Date.now()): boolean {
  const HOUR = 3_600_000, age = now - new Date(p.postedAt).getTime(), last = p.stats.at(-1)
  const gap = age < 48 * HOUR ? HOUR : age < 14 * 24 * HOUR ? 6 * HOUR : age < 90 * 24 * HOUR ? 24 * HOUR : 7 * 24 * HOUR
  return !last || now - new Date(last.ts).getTime() >= gap
}

// Minutes a timezone is ahead of UTC at a given moment (so daylight saving is handled).
export function tzOffset(tz: string, at = new Date()): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(at).map(x => [x.type, Number(x.value)]))
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at.getTime()) / 60_000)
}
// "20:00" in one timezone as the clock time in another.
export function shiftTime(hhmm: string, from: string, to: string, at = new Date()): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (!m) return hhmm
  const t = ((Number(m[1]) * 60 + Number(m[2]) - tzOffset(from, at) + tzOffset(to, at)) % 1440 + 1440) % 1440
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}
// When a post went out on the audience's clock: "Tue 20:15".
export function localStamp(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)).replace(',', '')
}

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : 0 }
export const views = (p: Pick<PostRec, 'stats'>): number | null => p.stats.at(-1)?.views ?? null

// Typical views by the hour the post went out (audience clock), for the hours that have posts.
export function hourTable(posts: PostRec[], tz: string): { hour: number; posts: number; views: number }[] {
  const by = new Map<number, number[]>()
  for (const p of posts) {
    const v = views(p)
    if (v === null) continue
    const hour = Math.floor((((new Date(p.postedAt).getTime() / 60_000 + tzOffset(tz, new Date(p.postedAt))) % 1440) + 1440) % 1440 / 60)
    by.set(hour, [...(by.get(hour) ?? []), v])
  }
  return [...by].map(([hour, v]) => ({ hour, posts: v.length, views: Math.round(median(v)) })).sort((a, b) => a.hour - b.hour)
}

const list = { type: 'array', items: { type: 'string' } }

export const POST_SYSTEM = `You review one short vertical video that was posted to a social platform, and say why it performed the way it did.
You get the post's text, when it went out on the audience's clock, its numbers over time, how the same account's other posts did, and, when listed, image files with frames from the video: time-stamped sheets, and one sheet of the opening three seconds, which decide whether people keep watching. Read every image file listed before you answer.
Judge it against this account's own normal results, not against famous channels. Be concrete: point at seconds, at words on screen, at the title. If the numbers are too few or the post too young to conclude anything, use the verdict too_early and say what to wait for.
Return: verdict (hit = clearly above this account's normal, average, under, or too_early), summary (2-3 sentences), why (the specific causes, most important first), fixes (what to change if this clip were cut or posted again), lessons (short rules worth carrying to future clips for this audience; none if nothing can be concluded).`

export const POST_SCHEMA = JSON.stringify({
  type: 'object', additionalProperties: false, required: ['verdict', 'summary', 'why', 'fixes', 'lessons'],
  properties: { verdict: { type: 'string', enum: ['hit', 'average', 'under', 'too_early'] }, summary: { type: 'string' }, why: list, fixes: list, lessons: list },
})

const numbers = (s: Snapshot | undefined): string => !s ? 'no numbers yet'
  : [['views', s.views], ['likes', s.likes], ['comments', s.comments], ['shares', s.shares]].filter(x => x[1] !== null).map(x => `${x[1]} ${x[0]}`).join(', ') || 'no numbers yet'
const hoursAfter = (p: PostRec, ts: string): number => Math.round((new Date(ts).getTime() - new Date(p.postedAt).getTime()) / 3_600_000)

export function postPrompt(p: PostRec, others: PostRec[], tz: string, files: string[]): string {
  const peers = others.filter(o => o.id !== p.id && views(o) !== null)
  return [
    `Platform: ${p.platform}. Posted ${localStamp(p.postedAt, tz)} (audience time, ${tz}), ${hoursAfter(p, new Date().toISOString())} hours ago.`,
    `Title: ${p.title}`, p.hook ? `Hook shown on screen: ${p.hook}` : '', `Caption: ${p.caption}`, p.hashtags.length ? `Hashtags: ${p.hashtags.join(' ')}` : '',
    p.kind ? `Kind of moment: ${p.kind}. Length: ${p.length ?? '?'} s. Score given before posting: ${p.score ?? '?'}` : '',
    `Numbers over time:\n${p.stats.map(s => `  ${hoursAfter(p, s.ts)} h after posting: ${numbers(s)}`).join('\n') || '  none yet'}`,
    peers.length ? `The account's other ${peers.length} posts: typical ${Math.round(median(peers.map(o => views(o)!)))} views; best ${Math.max(...peers.map(o => views(o)!))}; worst ${Math.min(...peers.map(o => views(o)!))}.\n` +
      peers.slice(0, 15).map(o => `  ${views(o)} views, ${localStamp(o.postedAt, tz)}, ${o.kind ?? ''} "${o.title}"`).join('\n') : 'The account has no other posts with numbers to compare with.',
    files.length ? `Image files: ${files.join(', ')}` : 'No video file is available to look at; judge from the text and numbers.',
  ].filter(Boolean).join('\n\n')
}

export const ACCOUNT_SYSTEM = `You are the analyst for one social media account that posts short vertical clips.
You get the account's platform and niche, where its audience lives and their timezone, and a table of its posts: when each went out on the audience's clock, what kind of moment it was, its length, its title and its numbers.
Work out what this audience responds to, what it ignores, and when posts do best. With fewer than 8 posts that carry numbers, say plainly that the evidence is thin, and base the posting times on well-known patterns for this platform, this niche and this country (work and school hours, meal and prayer times, which days are the weekend there). With 8 or more, base them on the table.
Return: summary (2-4 sentences), works (what gets results here), fails (what does not), times (2 to 4 posting times on the AUDIENCE's clock as 24-hour HH:MM, each with a short reason), ideas (concrete clips to make next), and playbook: 5 to 10 short direct instructions for choosing and cutting future clips for this audience. The playbook is handed to the clip finder, so write it as rules to follow.`

export const ACCOUNT_SCHEMA = JSON.stringify({
  type: 'object', additionalProperties: false, required: ['summary', 'works', 'fails', 'times', 'ideas', 'playbook'],
  properties: { summary: { type: 'string' }, works: list, fails: list, ideas: list, playbook: { type: 'string' },
    times: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['time', 'why'], properties: { time: { type: 'string' }, why: { type: 'string' } } } } },
})

export function accountPrompt(a: { name: string; platform: string; niche: string; country: string; timezone: string }, posts: PostRec[]): string {
  const table = hourTable(posts, a.timezone)
  return [
    `Account: ${a.name} on ${a.platform}. Niche: ${a.niche || 'not set'}. Audience: ${a.country || 'country not set'}, timezone ${a.timezone}.`,
    `Posts (${posts.length}, ${posts.filter(p => views(p) !== null).length} with numbers):\n` + (posts.map(p =>
      `  ${localStamp(p.postedAt, a.timezone)} | ${p.kind ?? 'unknown kind'} | ${p.length ? p.length + ' s' : ''} | "${p.title}" | ${numbers(p.stats.at(-1))}${p.analysis ? ` | reviewed as ${p.analysis.verdict}` : ''}`).join('\n') || '  none yet'),
    table.length ? `Typical views by posting hour (audience clock):\n${table.map(r => `  ${String(r.hour).padStart(2, '0')}:00  ${r.views} views over ${r.posts} post${r.posts > 1 ? 's' : ''}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n')
}

function selftest(): void {
  assert.equal(platformOf('https://youtu.be/abc'), 'youtube')
  assert.equal(platformOf('https://www.youtube.com/shorts/abc'), 'youtube')
  assert.equal(platformOf('https://vm.tiktok.com/x/'), 'tiktok')
  assert.equal(platformOf('https://www.instagram.com/reel/x/'), 'instagram')
  assert.equal(platformOf('https://fb.watch/x/'), 'facebook')
  assert.equal(platformOf('https://notyoutube.com/x'), null)
  assert.equal(platformOf('nonsense'), null)
  const at = new Date('2026-01-15T12:00:00Z') // winter: New York is UTC-5, Karachi UTC+5, Kolkata UTC+5:30
  assert.equal(tzOffset('Asia/Karachi', at), 300)
  assert.equal(tzOffset('America/New_York', at), -300)
  assert.equal(tzOffset('America/New_York', new Date('2026-07-15T12:00:00Z')), -240) // summer time
  assert.equal(shiftTime('20:00', 'America/New_York', 'Asia/Karachi', at), '06:00') // wraps past midnight
  assert.equal(shiftTime('09:15', 'Asia/Kolkata', 'Asia/Karachi', at), '08:45')
  assert.equal(shiftTime('bad', 'Asia/Kolkata', 'Asia/Karachi', at), 'bad')
  assert.equal(localStamp('2026-01-15T15:15:00Z', 'Asia/Karachi'), 'Thu 20:15')
  const s = snapshot({ view_count: 10, like_count: 2, comment_count: null }, at)
  assert.deepEqual(s, { ts: at.toISOString(), views: 10, likes: 2, comments: null, shares: null })
  assert.ok(hasNumbers(s) && !hasNumbers(snapshot({}, at)))
  const H = 3_600_000, now = at.getTime(), post = (ageH: number, lastH: number | null) => ({ postedAt: new Date(now - ageH * H).toISOString(), stats: lastH === null ? [] : [{ ...s, ts: new Date(now - lastH * H).toISOString() }] })
  assert.equal(refreshDue(post(1, null), now), true)   // never read
  assert.equal(refreshDue(post(5, 0.5), now), false)   // young, read half an hour ago
  assert.equal(refreshDue(post(5, 1.5), now), true)    // young, read 90 minutes ago
  assert.equal(refreshDue(post(100, 3), now), false)   // days old: every 6 hours
  assert.equal(refreshDue(post(100, 7), now), true)
  const p = (iso: string, v: number | null): PostRec => ({ id: iso, accountId: 'a', platform: 'youtube', url: '', title: 't', caption: '', hashtags: [], postedAt: iso, source: 'manual', stats: v === null ? [] : [{ ...s, views: v }] })
  const table = hourTable([p('2026-01-15T15:10:00Z', 100), p('2026-01-16T15:40:00Z', 300), p('2026-01-15T03:00:00Z', 50), p('2026-01-15T04:00:00Z', null)], 'Asia/Karachi')
  assert.deepEqual(table, [{ hour: 8, posts: 1, views: 50 }, { hour: 20, posts: 2, views: 200 }]) // 15:xx UTC is 20:xx in Karachi; posts without numbers are left out
  assert.ok(postPrompt(p('2026-01-15T03:00:00Z', 50), table.length ? [p('2026-01-14T03:00:00Z', 70)] : [], 'Asia/Karachi', ['a.jpg']).includes('typical 70 views'))
  assert.ok(accountPrompt({ name: 'n', platform: 'tiktok', niche: 'Gaming', country: 'Pakistan', timezone: 'Asia/Karachi' }, [p('2026-01-15T15:10:00Z', 100)]).includes('20:00  100 views over 1 post'))
  console.log('insights selftest ok')
}
if (process.argv[1]?.endsWith('insights.ts') && process.argv.includes('--selftest')) selftest()
