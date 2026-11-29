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

function fetchAssets(item) {
  fs.rmSync('work', {recursive: true, force: true}); fs.mkdirSync('work');
  execFileSync('git', ['fetch', '--depth', '1', 'origin', item.branch], {stdio: 'inherit'});
  for (const f of ['video.mp4', 'cover.png']) fs.writeFileSync(`work/${f}`, execFileSync('git', ['show', `FETCH_HEAD:${f}`], {maxBuffer: 300e6}));
}

// Instagram only accepts a cover as a public URL: park the PNG as an UNPUBLISHED Page photo,
// use its CDN link, and delete it afterwards.
async function coverUrl() {
  const form = new FormData();
  form.append('source', new Blob([fs.readFileSync('work/cover.png')], {type: 'image/png'}), 'cover.png');
  form.append('published', 'false');
  form.append('access_token', TOKEN);
  const r = await fetch(`${G}/${CFG.page_id}/photos`, {method: 'POST', body: form});
  const j = await r.json();
  if (j.error) throw new Error('cover upload: ' + j.error.message);
  const {images} = await graph('GET', j.id, {fields: 'images'});
  return {photoId: j.id, url: images.sort((a, b) => b.width - a.width)[0].source};
}

async function publish(item, {dryRun}) {
  log(`== ${item.slug}${dryRun ? ' (CHECK, will not publish)' : ''}`);
  fetchAssets(item);
  const bytes = fs.readFileSync('work/video.mp4');
  const cover = await coverUrl().catch((e) => { log('cover NOT set: ' + e.message); return null; });
  if (cover) log('1/5 cover parked');
  try {
    const params = {media_type: 'REELS', upload_type: 'resumable', caption: item.caption, share_to_feed: 'true'};
    if (cover) params.cover_url = cover.url;
    // Instagram's rupload answers ProcessingFailedError intermittently for valid files; the same upload
    // into the same container usually succeeds on a retry. 5 tries per container, then one fresh container.
    let c, lastErr = '';
    for (let round = 1; round <= 2 && !c?.ok; round++) {
      c = await graph('POST', `${CFG.ig_user_id}/media`, params);
      log(`2/5 container created${round > 1 ? ' (fresh one)' : ''}`);
      for (let attempt = 1; attempt <= 5; attempt++) {
        const up = await fetch(c.uri || `https://rupload.facebook.com/ig-api-upload/${CFG.graph_version}/${c.id}`, {
          method: 'POST', body: bytes,
          headers: {Authorization: `OAuth ${TOKEN}`, offset: '0', file_size: String(bytes.length), 'Content-Type': 'application/octet-stream'},
        });
        const uj = await up.json().catch(() => ({}));
        if (up.ok && uj.success !== false && !uj.error && !uj.debug_info) { c.ok = true; break; }
        lastErr = `HTTP ${up.status} ${JSON.stringify(uj).slice(0, 200)}`;
        log(`   upload try ${attempt}/5 refused: ${lastErr}`);
        await sleep(5000 * attempt);
      }
    }
    if (!c.ok) throw new Error('video upload: ' + lastErr);
    log(`3/5 uploaded ${(bytes.length / 1e6).toFixed(1)} MB`);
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
  } finally {
    if (cover) await graph('DELETE', cover.photoId).catch(() => {});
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
