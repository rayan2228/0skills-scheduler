// Publish queued Reels to Instagram (@000skills) via the Instagram Graph API (Facebook-login path).
// Runs in GitHub Actions. No dependencies (Node 20+). Never prints the token.
//
//   node scripts/ig-publish.mjs due            → posts every queue item due within the next 75 min
//                                                 (waits until its exact time) or up to 6 h overdue
//   node scripts/ig-publish.mjs check <slug>   → full dry run: upload video + cover, wait until Instagram
//                                                 has processed it, but DO NOT publish
//   node scripts/ig-publish.mjs now <slug>     → publish <slug> immediately
//
// queue/<slug>.json : {"slug","at":"2026-11-30T20:00:00+06:00","caption","branch":"media/<slug>"}
//   branch media/<slug> holds video.mp4 + cover.png (pushed by Claude from the claude-videos folder);
//   it is deleted after a successful publish.
// posted/<slug>.json: written after a successful publish; an item with this file is never posted again.
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';

const CFG = JSON.parse(fs.readFileSync('config.json', 'utf8'));
const G = `https://graph.facebook.com/${CFG.graph_version}`;
const TOKEN = process.env.IG_TOKEN;
if (!TOKEN) { console.error('IG_TOKEN secret is missing (repo Settings → Secrets → Actions).'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function graph(method, path, params = {}, body) {
  const u = new URL(path.startsWith('http') ? path : `${G}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (!path.startsWith('http')) u.searchParams.set('access_token', TOKEN);
  const r = await fetch(u, {method, body});
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error(`${path.split('?')[0].replace(/\d{6,}/g, '<id>')}: ${j.error.message} (code ${j.error.code}${j.error.error_subcode ? '/' + j.error.error_subcode : ''})`);
  return j;
}

// Instagram fetches the video and cover itself from public URLs (the repo is public; the media branch
// is deleted after posting). Direct (resumable) uploads with a Page token are refused by Instagram.
const REPO = process.env.GITHUB_REPOSITORY || 'rayan2228/0skills-scheduler';
const rawUrl = (item, f) => `https://raw.githubusercontent.com/${REPO}/refs/heads/${item.branch}/${f}`;
async function assertReachable(url) {
  const r = await fetch(url, {method: 'HEAD'});
  if (!r.ok) throw new Error(`not publicly reachable (${r.status}): ${url}`);
  return Number(r.headers.get('content-length') || 0);
}

async function publish(item, {dryRun}) {
  log(`== ${item.slug}${dryRun ? ' (CHECK, will not publish)' : ''}`);
  const video = rawUrl(item, 'video.mp4'), cover = rawUrl(item, 'cover.png');
  const size = await assertReachable(video); await assertReachable(cover);
  log(`1/5 video (${(size / 1e6).toFixed(1)} MB) + cover reachable`);
  {
    const c = await graph('POST', `${CFG.ig_user_id}/media`, {media_type: 'REELS', video_url: video, cover_url: cover, caption: item.caption, share_to_feed: 'true'});
    log('2/5 container created, 3/5 Instagram is fetching the video');
    let status = '';
    for (let i = 0; i < 40; i++) {           // up to ~10 min of processing
      ({status_code: status} = await graph('GET', c.id, {fields: 'status_code,status'}));
      if (status === 'FINISHED' || status === 'ERROR' || status === 'EXPIRED') break;
      await sleep(15000);
    }
    if (status !== 'FINISHED') {
      const s = await graph('GET', c.id, {fields: 'status'}).catch(() => ({}));
      throw new Error(`processing ended as ${status}: ${s.status || ''}`);
    }
    log('4/5 processed by Instagram');
    if (dryRun) { log('✓ CHECK passed: everything works up to the publish step. Nothing was posted.'); return; }
    const p = await graph('POST', `${CFG.ig_user_id}/media_publish`, {creation_id: c.id});
    const m = await graph('GET', p.id, {fields: 'permalink'}).catch(() => ({}));
    fs.writeFileSync(`posted/${item.slug}.json`, JSON.stringify({slug: item.slug, media_id: p.id, permalink: m.permalink || null, posted_at: new Date().toISOString(), scheduled_for: item.at}, null, 2) + '\n');
    log(`5/5 ✓ PUBLISHED ${m.permalink || p.id}`);
    try { execFileSync('git', ['push', 'origin', '--delete', item.branch], {stdio: 'inherit'}); } catch {}
  }
}

const [mode = 'due', slug] = process.argv.slice(2);
const items = fs.readdirSync('queue').filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(`queue/${f}`, 'utf8')));
const done = (s) => fs.existsSync(`posted/${s}.json`);
let failed = 0;
if (mode === 'due') {
  const now = Date.now();
  const due = items.filter((i) => !done(i.slug)).map((i) => ({...i, t: Date.parse(i.at)}))
    .filter((i) => i.t - now < 75 * 60e3 && now - i.t < 6 * 3600e3).sort((a, b) => a.t - b.t);
  if (!due.length) log('nothing due');
  for (const i of due) {
    const wait = i.t - Date.now();
    if (wait > 0) { log(`waiting ${Math.round(wait / 60e3)} min for ${i.slug} (${i.at})`); await sleep(wait); }
    if (done(i.slug)) continue;
    try { await publish(i, {dryRun: false}); } catch (e) { failed++; log(`✗ ${i.slug} FAILED: ${e.message}`); }
  }
} else {
  const i = items.find((x) => x.slug === slug);
  if (!i) { console.error(`no queue/${slug}.json`); process.exit(1); }
  if (mode === 'now' && done(slug)) { log(`${slug} already posted`); process.exit(0); }
  try { await publish(i, {dryRun: mode === 'check'}); } catch (e) { failed++; log(`✗ ${slug} FAILED: ${e.message}`); }
}
process.exit(failed ? 1 : 0);
