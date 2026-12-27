#!/usr/bin/env node
// Uploads one video to YouTube and Instagram (Reels). No dependencies, needs Node 18+.
// Usage: node upload.mjs <video.mp4> [--title "..."] [--caption "..."]
//        [--only youtube|instagram] [--private] [--video-url https://...] [--yes]
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { exec } from 'node:child_process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const GV = 'v25.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes' || a === '--private' || a === '--next') out[a.slice(2)] = true;
    else if (a.startsWith('--')) out[a.slice(2)] = argv[++i];
    else out._.push(a);
  }
  return out;
}

async function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(q);
  rl.close();
  return a.trim();
}

async function jfetch(url, opts = {}) {
  const r = await fetch(url, opts);
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { j = null; }
  if (!r.ok || (j && j.error && j.error.code !== 'ok')) {
    const m = j?.error?.message || j?.error_description || j?.debug_info?.message || text.slice(0, 400);
    throw new Error(`${r.status} ${m}`);
  }
  return j ?? {};
}

// ---------------- YouTube ----------------
async function ytAccessToken() {
  const csPath = path.join(DIR, 'client_secret.json');
  if (!fs.existsSync(csPath)) throw new Error('client_secret.json is missing from the script folder');
  const raw = JSON.parse(fs.readFileSync(csPath, 'utf8').replace(/^\uFEFF/, '').trim());
  const cs = raw.installed || raw.web;
  const tokFile = path.join(DIR, 'youtube_token.json');
  const tokenCall = (params) => jfetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: cs.client_id, client_secret: cs.client_secret, ...params }),
  });

  if (fs.existsSync(tokFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(tokFile, 'utf8').replace(/^\uFEFF/, '').trim());
      const j = await tokenCall({ refresh_token: saved.refresh_token, grant_type: 'refresh_token' });
      if (j.access_token) return j.access_token;
    } catch {
      console.log('  Saved YouTube login expired - logging in again.');
    }
  }

  const state = crypto.randomBytes(12).toString('hex');
  const { code, redirect } = await new Promise((resolve, reject) => {
    let redirect;
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      if (!code && !err) { res.writeHead(404); res.end(); return; }
      const ok = code && u.searchParams.get('state') === state;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ok ? '<h2>YouTube connected. You can close this tab.</h2>' : '<h2>Login failed. Go back to the terminal.</h2>');
      srv.close();
      ok ? resolve({ code, redirect }) : reject(new Error('Google login was cancelled or failed'));
    });
    setTimeout(() => { srv.close(); reject(new Error('YouTube login is needed - run upload-next.bat by hand and log in')); }, 180000).unref();
    srv.listen(0, '127.0.0.1', () => {
      redirect = `http://127.0.0.1:${srv.address().port}`;
      const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: cs.client_id,
        redirect_uri: redirect,
        response_type: 'code',
        scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
        access_type: 'offline',
        prompt: 'consent',
        state,
      });
      console.log('  Opening the browser for Google login. If it does not open, paste this link:\n  ' + url + '\n');
      const cmd = process.platform === 'win32' ? `start "" "${url}"`
        : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
      exec(cmd, () => {});
    });
  });

  const j = await tokenCall({ code, redirect_uri: redirect, grant_type: 'authorization_code' });
  if (j.refresh_token) fs.writeFileSync(tokFile, JSON.stringify({ refresh_token: j.refresh_token }, null, 2));
  return j.access_token;
}

async function uploadYouTube({ file, title, description, privacy }) {
  const at = await ytAccessToken();
  const buf = fs.readFileSync(file);
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${at}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'video/mp4',
      'X-Upload-Content-Length': String(buf.length),
    },
    body: JSON.stringify({
      snippet: { title: title.slice(0, 100), description, categoryId: '20' },
      status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
    }),
  });
  if (!init.ok) throw new Error(`${init.status} ${(await init.text()).slice(0, 400)}`);
  const loc = init.headers.get('location');
  console.log('  Uploading file to YouTube...');
  const done = await jfetch(loc, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: buf });
  let actual = done.status?.privacyStatus;
  try {
    await sleep(4000);
    const chk = await jfetch(`https://www.googleapis.com/youtube/v3/videos?part=status&id=${done.id}`, { headers: { Authorization: `Bearer ${at}` } });
    actual = chk.items?.[0]?.status?.privacyStatus || actual;
  } catch { /* keep the status from the upload response */ }
  return { url: `https://youtu.be/${done.id}`, privacy: actual };
}

// ---------------- Instagram ----------------
async function igResolve(token, cfgId) {
  const h = { Authorization: `Bearer ${token}` };
  let e1;
  try {
    const j = await jfetch(`https://graph.instagram.com/${GV}/me?fields=user_id,username`, { headers: h });
    return { host: 'https://graph.instagram.com', id: j.user_id || j.id, username: j.username };
  } catch (e) { e1 = e; }
  try {
    const j = await jfetch(`https://graph.facebook.com/${GV}/${cfgId}?fields=username`, { headers: h });
    return { host: 'https://graph.facebook.com', id: cfgId, username: j.username };
  } catch (e2) {
    throw new Error(`token check failed.\n    instagram host: ${e1.message}\n    facebook host: ${e2.message}`);
  }
}

async function uploadInstagram(opts) {
  // Instagram sometimes answers a valid upload with a temporary error, so try once more after a short wait.
  try {
    return await uploadInstagramOnce(opts);
  } catch (e) {
    console.log(`  Instagram failed (${e.message.split('\n')[0]}) - retrying in 20 seconds...`);
    await sleep(20000);
    return await uploadInstagramOnce(opts);
  }
}

async function uploadInstagramOnce({ file, caption, token, cfgId, videoUrl }) {
  const acct = await igResolve(token, cfgId);
  console.log(`  Instagram account: @${acct.username}`);
  const h = { Authorization: `Bearer ${token}` };
  const base = `${acct.host}/${GV}`;
  let containerId;

  if (videoUrl) {
    const c = await jfetch(`${base}/${acct.id}/media`, { method: 'POST', headers: h, body: new URLSearchParams({ media_type: 'REELS', video_url: videoUrl, caption }) });
    containerId = c.id;
  } else {
    try {
      const c = await jfetch(`${base}/${acct.id}/media`, { method: 'POST', headers: h, body: new URLSearchParams({ media_type: 'REELS', upload_type: 'resumable', caption }) });
      containerId = c.id;
      const buf = fs.readFileSync(file);
      console.log('  Uploading file to Instagram...');
      try {
        await jfetch(`https://rupload.facebook.com/ig-api-upload/${GV}/${containerId}`, {
          method: 'POST',
          headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(buf.length) },
          body: buf,
        });
      } catch (e) {
        if (!containerId) throw e;
        // Instagram often answers "Request processing failed" for bigger files even though it received them.
        console.log(`  Upload answered "${e.message}" - checking whether Instagram received the video anyway...`);
      }
    } catch (e) {
      throw new Error(`direct file upload was refused (${e.message}).\n    Instagram may require a public link for this token: run again with --video-url "https://...mp4"`);
    }
  }

  console.log('  Waiting for Instagram to process the video...');
  for (let i = 0; i < 75; i++) {
    const s = await jfetch(`${base}/${containerId}?fields=status_code,status`, { headers: h });
    if (s.status_code === 'FINISHED') break;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`processing failed: ${s.status || s.status_code}`);
    if (i === 74) throw new Error('processing timed out after 10 minutes');
    await sleep(8000);
  }
  const pub = await jfetch(`${base}/${acct.id}/media_publish`, { method: 'POST', headers: h, body: new URLSearchParams({ creation_id: containerId }) });
  let url = '(published, id ' + pub.id + ')';
  try { url = (await jfetch(`${base}/${pub.id}?fields=permalink`, { headers: h })).permalink || url; } catch { /* link is optional */ }
  return { url };
}

// ---------------- queue mode ----------------

// ---------------- TikTok (draft to inbox) ----------------
// The OAuth token is kept in tiktok_token.enc, encrypted with a key derived from the
// TIKTOK_CLIENT_SECRET GitHub secret, so the repo never holds it in readable form.
const TT_FILE = path.join(DIR, 'tiktok_token.enc');
const ttKey = () => crypto.createHash('sha256').update('tt:' + process.env.TIKTOK_CLIENT_SECRET).digest();
function ttSave(tok) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', ttKey(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(tok), 'utf8'), c.final()]);
  fs.writeFileSync(TT_FILE, Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64'));
}
function ttLoad() {
  const b = Buffer.from(fs.readFileSync(TT_FILE, 'utf8').trim(), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', ttKey(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
}
const ttEnabled = () => !!((process.env.TIKTOK_CLIENT_KEY || 'sbawsfm453tkg2ixbu') && process.env.TIKTOK_CLIENT_SECRET && fs.existsSync(TT_FILE));
async function ttTokenCall(params) {
  const j = await jfetch('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
    body: new URLSearchParams({ client_key: (process.env.TIKTOK_CLIENT_KEY || 'sbawsfm453tkg2ixbu'), client_secret: process.env.TIKTOK_CLIENT_SECRET, ...params }),
  });
  if (!j.access_token) throw new Error('TikTok token answer had no access_token: ' + (j.error_description || j.error || JSON.stringify(j).slice(0, 200)));
  return { access_token: j.access_token, refresh_token: j.refresh_token, open_id: j.open_id, scope: j.scope, saved: Date.now() };
}
async function tiktokAuth(code, redirect) {
  code = decodeURIComponent(code.trim());
  const tok = await ttTokenCall({ code, grant_type: 'authorization_code', redirect_uri: redirect });
  ttSave(tok);
  log(`TikTok:    connected (scopes: ${tok.scope})`);
}
async function uploadTikTok(file) {
  const old = ttLoad();
  const tok = await ttTokenCall({ grant_type: 'refresh_token', refresh_token: old.refresh_token });
  ttSave(tok);
  const size = fs.statSync(file).size;
  const init = await jfetch('https://open.tiktokapis.com/v2/post/publish/inbox/video/init/', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: size, total_chunk_count: 1 } }),
  });
  const { upload_url, publish_id } = init.data || {};
  if (!upload_url) throw new Error('no upload_url from TikTok: ' + JSON.stringify(init).slice(0, 300));
  const r = await fetch(upload_url, {
    method: 'PUT',
    headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(size), 'Content-Range': `bytes 0-${size - 1}/${size}` },
    body: fs.readFileSync(file),
  });
  if (!r.ok) throw new Error(`video upload answered ${r.status} ${(await r.text()).slice(0, 200)}`);
  let st = '';
  for (let i = 0; i < 20; i++) {
    await sleep(6000);
    const s = await jfetch('https://open.tiktokapis.com/v2/post/publish/status/fetch/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ publish_id }),
    });
    st = s.data?.status || '';
    if (st === 'FAILED') throw new Error('TikTok processing failed: ' + (s.data?.fail_reason || 'unknown'));
    if (st === 'SEND_TO_USER_INBOX' || st === 'PUBLISH_COMPLETE') break;
  }
  return { publish_id, status: st || 'sent' };
}


// ---------------- Buffer (posts to YouTube, Instagram and TikTok) ----------------
// Buffer's API takes the video as a public link, so each video is first put on a
// temporary host (kept 72 hours), then one post is created per connected channel.
const bufferOn = () => !!process.env.BUFFER_API_KEY;
async function bq(query, variables = {}) {
  const j = await jfetch('https://api.buffer.com', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.BUFFER_API_KEY}` },
    body: JSON.stringify({ query, variables }),
  });
  if (j.errors?.length) throw new Error('Buffer: ' + j.errors.map((e) => e.message).join('; '));
  return j.data;
}
async function bufferChannels() {
  const d = await bq('query { account { organizations { id name } } }');
  const out = [];
  for (const o of d.account.organizations) {
    const c = await bq('query($i: ChannelsInput!) { channels(input: $i) { id name service displayName isLocked } }', { i: { organizationId: o.id } });
    out.push(...c.channels);
  }
  return out;
}
async function hostVideo(file, pinnedOnly = false) {
  // First choice: the file's own link on GitHub, pinned to this run's commit so it
  // keeps working after the video is moved out of the queue. Needs a public repo.
  const repo = process.env.GITHUB_REPOSITORY, sha = process.env.GITHUB_SHA;
  if (repo && sha) {
    const rel = path.relative(DIR, file).split(path.sep).map(encodeURIComponent).join('/');
    // A clip the workflow just moved from incoming/ to queue/ is still in incoming/ at this commit.
    const rels = [rel, ...(rel.startsWith('queue/') ? ['incoming/' + rel.slice(6)] : [])];
    for (let attempt = 1; attempt <= 4; attempt++) {
      for (const r of rels) {
        const url = `https://raw.githubusercontent.com/${repo}/${sha}/${r}`;
        try {
          const h = await fetch(url, { method: 'HEAD' });
          if (h.ok) return url;
          log(`GitHub link ${r} not reachable (${h.status}).`);
        } catch (e) { log(`GitHub link check for ${r} failed (${e.message}).`); }
      }
      if (attempt < 4) await new Promise((res) => setTimeout(res, 15000 * attempt));   // GitHub sometimes answers 503 for a moment
    }
    if (pinnedOnly) throw new Error('GitHub link for the video is not reachable right now');
    log('No GitHub link for the video - is the repo public? Trying litterbox instead.');
  }
  // Fallback: a temporary public host.
  const fd = new FormData();
  fd.append('reqtype', 'fileupload');
  fd.append('time', '72h');
  fd.append('fileToUpload', new Blob([fs.readFileSync(file)], { type: 'video/mp4' }), path.basename(file));
  const r = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', { method: 'POST', body: fd });
  const t = (await r.text()).trim();
  if (!r.ok || !/^https:\/\//.test(t)) throw new Error(`could not host the video for Buffer: ${r.status} ${t.slice(0, 200)}`);
  return t;
}
async function bufferPost({ channel, url, text, title, dueAt }) {
  const md = {
    youtube: { youtube: { title: title.slice(0, 100), categoryId: '20', privacy: 'public', type: 'short', madeForKids: false, notifySubscribers: true } },
    instagram: { instagram: { type: 'reel', shouldShareToFeed: true } },
    tiktok: { tiktok: {} },
  }[channel.service];
  const d = await bq(`mutation($i: CreatePostInput!) { createPost(input: $i) {
      __typename ... on PostActionSuccess { post { id status dueAt } } ... on MutationError { message } } }`,
    { i: { channelId: channel.id, text, schedulingType: 'automatic', ...(dueAt ? { mode: 'customScheduled', dueAt } : { mode: 'shareNow' }), assets: [{ video: { url } }], ...(md ? { metadata: md } : {}) } });
  const r = d.createPost;
  if (r.__typename !== 'PostActionSuccess') throw new Error(`${r.__typename}: ${r.message || ''}`);
  bufferPost.last = r.post;
  return r.post.id;
}

function log(line) {
  console.log(line);
  fs.appendFileSync(path.join(DIR, 'log.txt'), `[${new Date().toLocaleString('sv-SE')}] ${line}\n`);
}

// Takes the first video in the "queue" folder, uploads it, and moves it to "posted".
async function runNextInner(cfg) {
  const Q = path.join(DIR, 'queue'), P = path.join(DIR, 'posted'), F = path.join(DIR, 'failed');
  for (const d of [Q, P, F]) fs.mkdirSync(d, { recursive: true });
  const statusFile = path.join(DIR, 'status.txt');
  if (fs.existsSync(statusFile) && /paused/i.test(fs.readFileSync(statusFile, 'utf8'))) {
    log('Uploads are PAUSED (status.txt says "paused") - nothing was uploaded.');
    return;
  }
  const vids = fs.readdirSync(Q).filter((f) => /\.(mp4|mov)$/i.test(f) && !/\.ig\.mp4$/i.test(f)).sort();
  if (!vids.length) { log('Queue is empty - nothing to upload.'); return; }
  // Paused until the date in pause_until.txt (YYYY-MM-DD, Israel date), scheduled runs only.
  const pauseFile = path.join(DIR, 'pause_until.txt');
  if (process.env.GITHUB_EVENT_NAME === 'schedule' && fs.existsSync(pauseFile)) {
    const until = fs.readFileSync(pauseFile, 'utf8').trim();
    const today = new Date(Date.now() + 2 * 3600000).toISOString().slice(0, 10);
    if (today < until) { log(`Paused until ${until} - no upload this run.`); return; }
  }
  // A scheduled run that GitHub started late must not upload a second video right after another one.
  if (process.env.GITHUB_EVENT_NAME === 'schedule' && !cfg._chained && fs.existsSync(path.join(DIR, 'log.txt'))) {
    const done = fs.readFileSync(path.join(DIR, 'log.txt'), 'utf8').split('\n').filter((l) => / Done - moved/.test(l)).pop();
    const m = done && done.match(/^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\]/);
    if (m) {
      const hours = (Date.now() - Date.parse(`${m[1]}T${m[2]}Z`)) / 3600000;
      if (hours < 3) { log(`Last upload was ${hours.toFixed(1)} hours ago - skipping this run so two videos don't go up back to back.`); return; }
    }
  }
  const name = vids[0];
  const stem = name.replace(/\.[^.]+$/, '');
  const file = path.join(Q, name);
  const readJson = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')) : d);
  const statePath = path.join(Q, stem + '.state.json');
  const meta = readJson(path.join(Q, stem + '.json'), {});
  const state = readJson(statePath, { attempts: 0 });
  const moveAll = (dest) => {
    for (const f of [name, stem + '.ig.mp4', stem + '.json', stem + '.state.json']) {
      if (fs.existsSync(path.join(Q, f))) fs.renameSync(path.join(Q, f), path.join(dest, f));
    }
  };
  if (!meta.title) { log(`${name}: no title file (${stem}.json) - moved to "failed"`); moveAll(F); return; }

  if ((meta.skip || []).includes('youtube') && (meta.skip || []).includes('instagram')) {
    moveAll(P);
    log(`${name}: marked "do not upload" - moved to "posted" without uploading.`);
    return runNextInner(cfg);
  }

  let title = meta.title;
  if (cfg.youtube?.add_shorts_tag && !/#shorts/i.test(title)) title = `${title} #Shorts`.slice(0, 100);
  const caption = meta.caption || title;
  const skip = meta.skip || [];
  state.attempts = (state.attempts || 0) + 1;
  log(`--- ${name} (attempt ${state.attempts}) ---`);
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  if (bufferOn()) {
    const SVC = { youtube: 'YouTube:  ', instagram: 'Instagram:', tiktok: 'TikTok:   ' };
    try {
      const chans = (await bufferChannels()).filter((c) => SVC[c.service] && !c.isLocked);
      for (const svc of Object.keys(SVC)) if (!chans.some((c) => c.service === svc) && !skip.includes(svc)) { state[svc] = 'not connected in Buffer'; log(`${SVC[svc]} not connected in Buffer - skipped`); }
      const todo = chans.filter((c) => !state[c.service] && !skip.includes(c.service));
      if (todo.length) {
        if (!state.hosted || Date.now() - (state.hostedAt || 0) > 48 * 3600000) {
          state.hosted = await hostVideo(file); state.hostedAt = Date.now();
          fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
        }
        for (const c of todo) {
          try {
            const id = await bufferPost({ channel: c, url: state.hosted, text: caption, title });
            state[c.service] = `buffer ${id}`;
            fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
            log(`${SVC[c.service]} OK  sent to Buffer (${c.displayName || c.name}), publishing now`);
          } catch (e) { log(`${SVC[c.service]} FAILED - ${e.message}`); }
        }
      }
    } catch (e) { log(`Buffer:    FAILED - ${e.message}`); }
  } else {
    if (!state.youtube && !skip.includes('youtube')) {
      try {
        const r = await uploadYouTube({ file, title, description: caption, privacy: cfg.youtube?.privacy || 'public' });
        state.youtube = r.url;
        fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
        log(`YouTube:   OK  ${r.url}  (visibility: ${r.privacy})`);
      } catch (e) { log(`YouTube:   FAILED - ${e.message}`); }
    }
    if (!state.instagram && !skip.includes('instagram')) {
      try {
        const token = cfg.instagram?.access_token;
        if (!token || token.startsWith('PASTE_')) throw new Error('Instagram token is missing in config.json');
        const igFile = fs.existsSync(path.join(Q, stem + '.ig.mp4')) ? path.join(Q, stem + '.ig.mp4') : file;
        const r = await uploadInstagram({ file: igFile, caption, token, cfgId: cfg.instagram.ig_user_id, videoUrl: meta.video_url });
        state.instagram = r.url;
        fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
        log(`Instagram: OK  ${r.url}`);
      } catch (e) { log(`Instagram: FAILED - ${e.message}`); }
    }

    // TikTok is tried once per video and never holds up the queue.
    if (!state.tiktok && !skip.includes('tiktok') && ttEnabled()) {
      try {
        const r = await uploadTikTok(file);
        state.tiktok = `inbox ${r.publish_id}`;
        log(`TikTok:    OK  sent to your TikTok inbox as a draft (${r.status})`);
      } catch (e) { state.tiktok = 'failed'; log(`TikTok:    FAILED - ${e.message}`); }
    }
  }

  const done = bufferOn()
    ? ['youtube', 'instagram', 'tiktok'].every((k) => state[k] || skip.includes(k))
    : (state.youtube || skip.includes('youtube')) && (state.instagram || skip.includes('instagram'));
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  if (done) {
    moveAll(P); log(`Done - moved to "posted". ${vids.length - 1} video(s) left in the queue.`);
    if (state.attempts > 1 && !cfg._chained) return runNextInner({ ...cfg, _chained: true });
  }
  else if (state.attempts >= 3) { moveAll(F); log('Failed 3 times - moved to "failed".'); }
  else log('Not finished - will try the missing platform again on the next run.');
}

const bufferGet = async (id) => (await bq('query($i: PostInput!) { post(input: $i) { id status dueAt externalLink error { message } } }', { i: { id } })).post;
// "retry:<UTC time>" in schedule.json: posts again, at that time, on every platform where
// Buffer reported the clip's post as failed (status error). Uses the clip's pinned GitHub link.
async function retryFailed(stem, dueAt, cfg, services, chans) {
  if (Date.parse(dueAt) < Date.now() + 5 * 60000) return true;   // its time has passed
  const P = path.join(DIR, 'posted'), statePath = path.join(P, stem + '.state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const meta = JSON.parse(fs.readFileSync(path.join(P, stem + '.json'), 'utf8'));
  let title = meta.title;
  if (cfg.youtube?.add_shorts_tag && !/#shorts/i.test(title)) title = `${title} #Shorts`.slice(0, 100);
  if (!(await fetch(state.hosted, { method: 'HEAD' })).ok) { log(`${stem}: video link not reachable - not retried`); return false; }
  let ok = true;
  for (const svc of services) {
    const id = /^buffer (\S+)/.exec(state[svc] || '')?.[1];
    if (!id) continue;
    try {
      if ((await bufferGet(id)).status !== 'error') continue;
      const c = chans.find((x) => x.service === svc);
      const nid = await bufferPost({ channel: c, url: state.hosted, text: meta.caption || title, title, dueAt });
      state[svc] = `buffer ${nid}`;
      log(`${stem} ${svc}: retried (${c.displayName || c.name}) status=${bufferPost.last.status} dueAt=${bufferPost.last.dueAt}`);
    } catch (e) { if (!isFull(e)) ok = false; log(`${stem} ${svc}: retry ${isFull(e) ? 'waits for a free Buffer slot' : 'FAILED - ' + e.message}`); }
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  }
  return ok;
}

// "delete" in schedule.json: takes a clip's not-yet-published posts out of Buffer.
async function unschedule(statePath, stem, services) {
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  let ok = true;
  for (const svc of services) {
    const id = /^buffer (\S+)/.exec(state[svc] || '')?.[1];
    if (!id) continue;
    try {
      const post = await bufferGet(id);
      if (post.status !== 'scheduled') { log(`${stem} ${svc}: status is ${post.status} - not removed`); ok = false; continue; }
      const r = (await bq('mutation($i: DeletePostInput!) { deletePost(input: $i) { __typename ... on VoidMutationError { message } } }', { i: { id } })).deletePost;
      if (r.__typename !== 'DeletePostSuccess') throw new Error(r.message || r.__typename);
      state[svc] = `removed from Buffer (${id})`;
      log(`${stem} ${svc}: removed from Buffer (was due ${post.dueAt})`);
    } catch (e) { ok = false; log(`${stem} ${svc}: FAILED to remove - ${e.message}`); }
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  }
  return ok;
}

// Buffer's free plan holds 10 scheduled posts per channel. A full channel is normal: the clip waits for the next run.
const isFull = (e) => /Scheduled posts limit reached/i.test(e.message);

// Moves an already-sent clip's YouTube post to the time in schedule.json (remove + post again).
// If it was removed but could not be posted again, the next run posts it.
async function retimeYouTube(stem, ytAt, cfg, chans) {
  const P = path.join(DIR, 'posted'), statePath = path.join(P, stem + '.state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  if (Date.parse(ytAt) < Date.now() + 5 * 60000) return true;   // its time has passed
  const c = chans.find((x) => x.service === 'youtube');
  if (!c) { log(`${stem} youtube: not connected in Buffer`); return false; }
  try {
    const id = /^buffer (\S+)/.exec(state.youtube || '')?.[1];
    if (id) {
      const post = await bufferGet(id);
      if (post.status !== 'scheduled' || Date.parse(post.dueAt) === Date.parse(ytAt)) return true;
      if (!(await fetch(state.hosted, { method: 'HEAD' })).ok) throw new Error('video link not reachable - left as it was');
      const r = (await bq('mutation($i: DeletePostInput!) { deletePost(input: $i) { __typename ... on VoidMutationError { message } } }', { i: { id } })).deletePost;
      if (r.__typename !== 'DeletePostSuccess') throw new Error(r.message || r.__typename);
      delete state.youtube; save();
    } else if (state.youtube) return true;   // removed on purpose
    const meta = JSON.parse(fs.readFileSync(path.join(P, stem + '.json'), 'utf8'));
    let title = meta.title;
    if (cfg.youtube?.add_shorts_tag && !/#shorts/i.test(title)) title = `${title} #Shorts`.slice(0, 100);
    state.youtube = `buffer ${await bufferPost({ channel: c, url: state.hosted, text: meta.caption || title, title, dueAt: ytAt })}`;
    save();
    log(`${stem} youtube: moved to ${bufferPost.last.dueAt}`);
    return true;
  } catch (e) { log(`${stem} youtube: could not move - ${e.message}`); return isFull(e); }
}

// Sends the clips listed in schedule.json ({"<clip name>": "now" | "<UTC ISO time>"}) to Buffer,
// which publishes them by itself at that time. Safe to re-run: a platform already sent is skipped.
async function runPlan(cfg) {
  if (!bufferOn()) throw new Error('BUFFER_API_KEY is missing');
  const Q = path.join(DIR, 'queue'), P = path.join(DIR, 'posted');
  const plan = JSON.parse(fs.readFileSync(path.join(DIR, 'schedule.json'), 'utf8'));
  const services = ['youtube', 'instagram', 'tiktok'];
  const chans = (await bufferChannels()).filter((c) => services.includes(c.service) && !c.isLocked);
  let bad = 0;
  const full = new Set();   // channels with no free slot in this run
  // Last clip first, so a post never moves onto a day still held by the next clip.
  for (const [stem, when] of Object.entries(plan).reverse()) {
    if (when.includes('|youtube=') && fs.existsSync(path.join(P, stem + '.state.json')))
      if (!(await retimeYouTube(stem, new Date(when.split('|youtube=')[1]).toISOString(), cfg, chans))) bad++;
  }
  for (let [stem, when] of Object.entries(plan)) {
    // "<time>|youtube=<time>": a different time for YouTube (it allows 1 post per rolling 24 hours).
    let ytWhen = null;
    if (when.includes('|youtube=')) [when, ytWhen] = when.split('|youtube=');
    if (when.startsWith('retry:')) { if (!(await retryFailed(stem, new Date(when.slice(6)).toISOString(), cfg, services, chans))) bad++; continue; }
    if (when === 'status') continue;   // only print where everything stands
    if (when === 'delete') { if (!(await unschedule(path.join(P, stem + '.state.json'), stem, services))) bad++; continue; }
    const file = path.join(Q, stem + '.mp4'), statePath = path.join(Q, stem + '.state.json');
    if (!fs.existsSync(file)) continue;   // already sent earlier
    const dueAt = when === 'now' ? null : new Date(when).toISOString();
    if (dueAt && Date.parse(dueAt) < Date.now() + 5 * 60000) { log(`${stem}: time ${when} has passed - not sent`); bad++; continue; }
    const meta = JSON.parse(fs.readFileSync(path.join(Q, stem + '.json'), 'utf8'));
    const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : { attempts: 0 };
    let title = meta.title;
    if (cfg.youtube?.add_shorts_tag && !/#shorts/i.test(title)) title = `${title} #Shorts`.slice(0, 100);
    log(`--- ${stem} (${dueAt ? 'scheduled for ' + dueAt : 'now'}) ---`);
    if (services.every((k) => state[k] || full.has(k))) continue;   // nothing can be sent for it now
    let url;
    try { url = await hostVideo(file, true); } catch (e) { log(`${stem}: ${e.message} - will try again next run`); bad++; continue; }
    if (dueAt && !url.startsWith('https://raw.githubusercontent.com/')) { log('No permanent video link - not scheduled'); bad++; continue; }
    state.hosted = url; state.hostedAt = Date.now();
    for (const svc of services) {
      if (state[svc] || full.has(svc)) continue;
      const c = chans.find((x) => x.service === svc);
      if (!c) { bad++; log(`${svc}: FAILED - not connected in Buffer`); continue; }
      try {
        const due = svc === 'youtube' && ytWhen ? new Date(ytWhen).toISOString() : dueAt;
        state[svc] = `buffer ${await bufferPost({ channel: c, url, text: meta.caption || title, title, dueAt: due })}`;
        log(`${svc}: OK (${c.displayName || c.name}) status=${bufferPost.last.status} dueAt=${bufferPost.last.dueAt}`);
      } catch (e) {
        if (isFull(e)) { full.add(svc); log(`${svc}: Buffer is full (10 scheduled) - the rest waits for the next run`); } else { bad++; log(`${svc}: FAILED - ${e.message}`); }
      }
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    }
    if (services.every((k) => state[k])) {
      for (const x of ['.mp4', '.json', '.state.json']) if (fs.existsSync(path.join(Q, stem + x))) fs.renameSync(path.join(Q, stem + x), path.join(P, stem + x));
      log(`${stem}: sent to Buffer on all platforms.`);
    }
  }
  // Show where every clip sent from here stands in Buffer.
  if (Object.values(plan).some((v) => v === 'delete' || v === 'status')) {
    for (const f of fs.readdirSync(P).filter((x) => /^1[12]\d\d-.*\.state\.json$/.test(x)).sort()) {
      const st = JSON.parse(fs.readFileSync(path.join(P, f), 'utf8')), out = [];
      for (const svc of services) {
        const id = /^buffer (\S+)/.exec(st[svc] || '')?.[1];
        if (!id) { out.push(`${svc}=${st[svc]}`); continue; }
        try { const x = await bufferGet(id); out.push(`${svc}=${x.status} ${x.status === 'error' ? '(' + x.error?.message + ')' : x.externalLink || x.dueAt}`); } catch (e) { out.push(`${svc}=? (${e.message})`); }
      }
      log(`status ${f.replace('.state.json', '')}: ${out.join(' | ')}`);
    }
  }
  if (bad) process.exitCode = 1;
}

// Only one upload run at a time (two scheduled runs can start together after the PC was off).
async function runNext(cfg) {
  const lock = path.join(DIR, 'upload.lock');
  if (fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs < 30 * 60 * 1000) {
    log('Another upload run is already in progress - this one was skipped.');
    return;
  }
  fs.writeFileSync(lock, String(process.pid));
  try { await runNextInner(cfg); } finally { try { fs.unlinkSync(lock); } catch { /* already gone */ } }
}

// Diagnostic only: shows Instagram's raw answers for each step, never publishes.
async function igDebug(cfg) {
  const token = cfg.instagram.access_token;
  const acct = await igResolve(token, cfg.instagram.ig_user_id);
  console.log('host', acct.host, 'user', acct.username);
  const h = { Authorization: `Bearer ${token}` };
  const base = `${acct.host}/${GV}`;
  const files = fs.readFileSync(path.join(DIR, 'ig-debug.txt'), 'utf8').split('\n').map((x) => x.trim()).filter(Boolean);
  for (const f of files) {
    const file = path.join(DIR, f);
    const buf = fs.readFileSync(file);
    console.log(`\n=== ${f} (${buf.length} bytes)`);
    const r1 = await fetch(`${base}/${acct.id}/media`, { method: 'POST', headers: h, body: new URLSearchParams({ media_type: 'REELS', upload_type: 'resumable', caption: 'test' }) });
    const t1 = await r1.text(); console.log('create', r1.status, t1.slice(0, 600));
    let id; try { id = JSON.parse(t1).id; } catch { /* no id */ }
    if (!id) continue;
    const r2 = await fetch(`https://rupload.facebook.com/ig-api-upload/${GV}/${id}`, { method: 'POST', headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(buf.length) }, body: buf });
    console.log('rupload', r2.status, (await r2.text()).slice(0, 800));
    for (let i = 0; i < 12; i++) {
      await sleep(8000);
      const r3 = await fetch(`${base}/${id}?fields=status_code,status`, { headers: h });
      const t3 = await r3.text(); console.log('status', t3.slice(0, 400));
      if (/FINISHED|ERROR|EXPIRED/.test(t3)) break;
    }
  }
}

// ---------------- main ----------------
async function main() {
  if (Number(process.versions.node.split('.')[0]) < 18) throw new Error('Node 18 or newer is required');
  const args = parseArgs(process.argv.slice(2));
  if (args['buffer-check']) {
    const ch = await bufferChannels();
    log('Buffer channels: ' + (ch.map((c) => `${c.service}="${c.displayName || c.name}"${c.isLocked ? ' (locked)' : ''}`).join(', ') || 'none'));
    return;
  }
  if (args['yt-login']) {
    const tf = path.join(DIR, 'youtube_token.json');
    if (fs.existsSync(tf)) fs.renameSync(tf, tf + '.old');
    await ytAccessToken();
    console.log('\n  YouTube login renewed. The new token was copied to your clipboard.');
    return;
  }
  if (args['tiktok-whoami']) {
    const old = ttLoad();
    const tok = await ttTokenCall({ grant_type: 'refresh_token', refresh_token: old.refresh_token });
    ttSave(tok);
    const u = await jfetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name', { headers: { Authorization: `Bearer ${tok.access_token}` } });
    log(`TikTok account connected: "${u.data?.user?.display_name}" (scopes: ${tok.scope})`);
    return;
  }
  if (args['tiktok-auth']) {
    await tiktokAuth(args['tiktok-auth'], args.redirect || 'https://github.com/yyrlwzwn-ai/gta-uploader');
    return;
  }
  if (args.next && fs.existsSync(path.join(DIR, 'ig-debug.txt'))) {
    await igDebug(JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8').replace(/^\uFEFF/, '').trim()));
    return;
  }
  if (args.plan) {
    await runPlan(JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8').replace(/^\uFEFF/, '').trim()));
    return;
  }
  if (args.next) {
    await runNext(JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8').replace(/^\uFEFF/, '').trim()));
    return;
  }
  const file = args._[0];
  if (!file) {
    console.log('Usage: node upload.mjs <video.mp4> [--title "..."] [--caption "..."] [--only youtube|instagram] [--private] [--video-url URL] [--yes]');
    process.exit(1);
  }
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const cfg = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8').replace(/^\uFEFF/, '').trim());

  // Optional ready-made text: a .json file with the same name as the video ({"title": "...", "caption": "..."}).
  const metaPath = args.meta || file.replace(/\.[^.\\/]+$/, '') + '.json';
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, '')) : {};
  let title = args.title ?? meta.title ?? await ask('Title (YouTube): ');
  if (!title) throw new Error('A title is required');
  const caption = args.caption ?? meta.caption ?? ((await ask('Caption / description (Enter = same as title): ')) || cfg.default_caption || title);
  if (cfg.youtube?.add_shorts_tag && !/#shorts/i.test(title)) title = `${title} #Shorts`.slice(0, 100);
  const privacy = args.private ? 'private' : (cfg.youtube?.privacy || 'public');
  const doYT = !args.only || args.only === 'youtube';
  const doIG = !args.only || args.only === 'instagram';
  const sizeMB = (fs.statSync(file).size / 1048576).toFixed(1);

  console.log('\n--------------------------------------------');
  console.log(`File:     ${path.basename(file)} (${sizeMB} MB)`);
  console.log(`Title:    ${title}`);
  console.log(`Caption:  ${caption}`);
  console.log(`Targets:  ${[doYT && `YouTube (${privacy})`, doIG && 'Instagram Reels'].filter(Boolean).join(' + ')}`);
  console.log('--------------------------------------------');
  if (!args.yes) {
    const ok = (await ask('Publish now? (y/n): ')).toLowerCase();
    if (ok !== 'y' && ok !== 'yes') { console.log('Cancelled. Nothing was published.'); return; }
  }

  const results = [];
  if (doYT) {
    console.log('\n[YouTube]');
    try {
      const r = await uploadYouTube({ file, title, description: caption, privacy });
      results.push(`YouTube:   OK  ${r.url}  (visibility: ${r.privacy})`);
      if (privacy === 'public' && r.privacy !== 'public') results.push('           Note: YouTube kept it non-public. Unverified API projects are locked to private.');
    } catch (e) { results.push(`YouTube:   FAILED - ${e.message}`); }
  }
  if (doIG) {
    console.log('\n[Instagram]');
    try {
      const token = cfg.instagram?.access_token;
      if (!token || token.startsWith('PASTE_')) throw new Error('paste your Instagram token into config.json first');
      const r = await uploadInstagram({ file, caption, token, cfgId: cfg.instagram.ig_user_id, videoUrl: args['video-url'] });
      results.push(`Instagram: OK  ${r.url}`);
    } catch (e) { results.push(`Instagram: FAILED - ${e.message}`); }
  }
  console.log('\n============ RESULT ============');
  for (const r of results) console.log(r);
}

main().catch((e) => { console.error('\nError: ' + e.message); process.exit(1); });
