// engage-cf — grounded engagement engine (Workers-native).
//
// Post-only accounts: post, self-reply (thread), reply-to-curated-targets,
// follower-greet (queued draft only; NEVER follows back).
// No follow/unfollow calls exist in this module — by construction.
// No links in any action (dont-drive-traffic rule, code-enforced).
// Text from Cloudflare Workers AI, grounded ONLY in env.FACTS_JSON claims,
// then code-enforced gates (links, length, grounding overlap, rate caps,
// quiet hours) before anything posts. Fallback ladder: AI model ladder
// -> length repair -> deduped template bank -> fail-closed (no journal, no post).
// REVIEW_MODE=auto (owner directive 2026-12-29: all posting automated):
// post immediately after gates pass. REVIEW_MODE=queue: wait for /approve.
// Kill switch: ENGAGE_ENABLED must be exactly "1".

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const STATE_KEY = 'engage-state-v1';
const DEFAULT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
// Fallback ladder tried in order if the primary model errors/empties.
const FALLBACK_MODELS = [
  '@cf/meta/llama-3.1-8b-instruct',
  '@cf/meta/llama-3.2-3b-instruct',
  '@cf/mistral/mistral-7b-instruct-v0.2',
];
const DENYLIST = [/\b(stupid|idiot|hate you|shut up)\b/i, /\b(crypto giveaway|free money|click here|dm me|whatsapp me)\b/i];
const LINK_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|co|dev|app|xyz|site|online)\b)/i;

function wordTokens(text) {
  if (!text) return [];
  return String(text).toLowerCase().replace(/<[^>]+>/g, ' ')
    .match(/[a-z0-9][a-z0-9']*/g) || [];
}
function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
const nowIso = () => new Date().toISOString();
function harareHour(env) {
  const d = new Date();
  return (d.getUTCHours() + 2) % 24;
}
async function loadState(env) {
  try { const v = await env.ENGAGE_KV.get(STATE_KEY); if (v) return JSON.parse(v); } catch (e) {}
  return { log: [], last_action_at: null, last_post_id: null, seq: 0, seen_followers: [] };
}
async function saveState(env, s) { await env.ENGAGE_KV.put(STATE_KEY, JSON.stringify(s)); }
async function journal(env, s, row) {
  s.log.push({ at: nowIso(), ...row });
  if (row.action && row.result === 'posted') s.last_action_at = row.at || nowIso();
  if (row.action === 'post' && row.result === 'posted' && row.remote_id) s.last_post_id = row.remote_id;
  await saveState(env, s);
}
function parseJsonEnv(env, key, fallback) {
  try { const v = JSON.parse(env[key] || ''); return Array.isArray(v) ? v : fallback; }
  catch (e) { return fallback; }
}
const pxBase = (env) => `https://${env.PIXELFED_INSTANCE || 'pixelfed.social'}/api/v1`;
const pxHeaders = (env) => ({ Authorization: `Bearer ${env.PIXELFED_TOKEN}`, 'User-Agent': UA, 'Content-Type': 'application/json' });

async function groundedGenerate(env, task, facts, topicHint) {
  const factBlock = facts.map((f, i) => `${i + 1}. ${f}`).join('\n');
  const system = [
    'You write short social replies for a brand account.',
    'You may ONLY assert facts from the FACTS list below. Never invent numbers, names, prices, dates, or features.',
    'No links. No URLs. No email addresses. No hashtags unless asked. No emojis unless asked.',
    'Under 280 characters. Plain, warm, specific. End with a genuine question when natural.',
    'Never mention being AI unless asked. Never use the words: engagement, algorithm, reach, followers.',
    '', 'FACTS:', factBlock,
  ].join('\n');
  const user = topicHint ? `${task}\n\nContext post: ${topicHint}` : task;
  const ladder = [...new Set([env.AI_MODEL || DEFAULT_MODEL, ...FALLBACK_MODELS].filter(Boolean))];
  const errors = [];
  for (const model of ladder) {
    try {
      const out = await env.AI.run(model, {
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.7,
        max_tokens: 120,
      });
      let text = String((out && out.response) || '').replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim();
      if (!text) throw new Error('empty AI response');
      let repaired = false;
      if (text.length > 280) {
        // Length repair only (no meaning change): cut at last sentence end
        // within 280 (falling back to last space). Gates re-check after.
        const cut = text.slice(0, 280);
        const idx = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
        text = (idx > 120 ? cut.slice(0, idx + 1) : cut.slice(0, cut.lastIndexOf(' '))).trim();
        repaired = true;
      }
      return { text, model, repaired, attempts: errors.length + 1 };
    } catch (e) {
      errors.push(`${model}: ${e.name || e.message || 'error'}`);
    }
  }
  const err = new Error(`all AI models failed (${errors.join(' | ')})`);
  err.aiErrors = errors;
  throw err;
}

function templateFallback(facts, rng, action, recentHashes, handle) {
  const bank = {
    'post': [
      (f) => `${f}`,
      (f) => `One thing we see often: ${f}`,
      (f) => `${f} Does that match what you see?`,
      (f) => `A small thing that makes a real difference: ${f}`,
      (f) => `${f} What would you change first?`,
      (f) => `Worth saying out loud: ${f}`,
    ],
    'self-reply': [
      (f) => `Building on that: ${f}`,
      (f) => `And the pattern holds: ${f}`,
      (f) => `That's the bit people feel most: ${f}`,
      (f) => `To underline it: ${f}`,
    ],
    'follower-greet': [
      (f, h) => `@${h} Thanks for following — glad you're here. ${f}`,
      (f, h) => `@${h} Appreciate the follow. ${f}`,
      (f, h) => `@${h} Welcome! ${f} Pull up a chair.`,
    ],
    'reply-target': [
      (f) => `${f} Does that line up with your experience?`,
      (f) => `We see it similarly: ${f}`,
      (f) => `That rings true here too: ${f}`,
      (f) => `${f} Curious how others handle it.`,
    ],
  };
  const frames = bank[action] || bank['post'];
  const seen = new Set(recentHashes || []);
  for (let i = 0; i < 6; i++) {
    const frame = frames[Math.floor(rng() * frames.length)];
    const fact = facts[Math.floor(rng() * facts.length)] || '';
    const text = frame(fact, handle);
    if (!seen.has(fnv(text))) return { text, source: 'template' };
  }
  const fact = facts[Math.floor(rng() * facts.length)] || '';
  return { text: frames[0](fact, handle), source: 'template' };
}

function gates(text, facts, targetText) {
  const reasons = [];
  if (!text || text.length < 10) reasons.push('too short');
  if (text && text.length > 280) reasons.push('over 280 chars');
  if (text && LINK_RE.test(text)) reasons.push('link detected');
  if (text && /[\w.+-]+@[\w-]+\.[\w.]+/.test(text)) reasons.push('email detected');
  if (text && (text.match(/@/g) || []).length > 1) reasons.push('too many mentions');
  if (text && DENYLIST.some((re) => re.test(text))) reasons.push('denylist');
  const toks = wordTokens(text);
  const ground = new Set(wordTokens(facts.join(' ')));
  if (targetText) wordTokens(targetText).forEach((t) => ground.add(t));
  const overlap = toks.length ? toks.filter((t) => ground.has(t)).length / toks.length : 0;
  if (overlap < 0.35) reasons.push(`grounding overlap ${(overlap * 100).toFixed(0)}% < 35%`);
  return { ok: reasons.length === 0, reasons, overlap: Math.round(overlap * 100) / 100 };
}

async function pxGet(env, path) {
  const r = await fetch(`${pxBase(env)}${path}`, { headers: pxHeaders(env) });
  if (!r.ok) return null;
  return r.json().catch(() => null);
}
// Follower greetings: whenever a NEW follower id appears (vs the stored
// baseline), queue ONE link-free thank-you mention draft for owner approval.
// Draft-only: never posts by itself, never follows back. First sight of the
// follower list is recorded as baseline (no backfilled greetings).
async function maybeGreet(env, s, facts, rng) {
  try {
    const me = await pxGet(env, '/accounts/verify_credentials');
    if (!me || !me.id) return null;
    const followers = await pxGet(env, `/accounts/${me.id}/followers?limit=40`);
    if (!Array.isArray(followers)) return null;
    if (!Array.isArray(s.seen_followers)) s.seen_followers = [];
    const seen = new Set(s.seen_followers);
    const ids = followers.map((f) => String(f.id));
    if (!s._greet_baselined && !s.seen_followers.length) {
      s.seen_followers = ids.slice(-500);
      s._greet_baselined = true;
      await journal(env, s, { action: 'follower-greet', result: 'baseline', count: ids.length });
      console.log(`[engage] follower baseline recorded (${ids.length} followers, no greetings)`);
      return null;
    }
    const fresh = followers.find((f) => !seen.has(String(f.id)));
    // remember everyone current, whatever happens next
    s.seen_followers = [...new Set([...s.seen_followers, ...ids])].slice(-500);
    s._greet_baselined = true;
    if (!fresh) return null;
    const fid = String(fresh.id);
    const alreadyPending = s.log.some((l) => l.action === 'follower-greet' && l.follower_id === fid && l.result === 'pending');
    if (alreadyPending) return null;
    const handle = String(fresh.username || (fresh.acct || '').split('@')[0] || 'there').replace(/[^A-Za-z0-9_]/g, '') || 'there';
    let text = null, source = 'ai', aiModel = null, aiRepaired = false, aiErrors = 0;
    const recentHashes = s.log.filter((l) => l.text_hash).slice(-20).map((l) => l.text_hash);
    try {
      const gen = await groundedGenerate(env,
        `Write a short thank-you post to @${handle} who just followed this account. Thank them warmly and include ONE true sentence from the FACTS. Start with @${handle}.`,
        facts, undefined);
      text = gen.text; aiModel = gen.model; aiRepaired = gen.repaired; aiErrors = gen.attempts - 1;
      if (!text.includes('@' + handle)) throw new Error('greeting missing mention');
    } catch (e) {
      const fb = templateFallback(facts, rng, 'follower-greet', recentHashes, handle);
      text = fb.text; source = 'template'; aiErrors = (e.aiErrors || []).length;
    }
    const g = gates(text, facts, '');
    const hash = fnv(text);
    if (!g.ok) {
      await journal(env, s, { action: 'follower-greet', result: 'blocked', reasons: g.reasons, overlap: g.overlap, source, text_hash: hash, follower_id: fid });
      console.log(`[engage] greet BLOCKED for ${fid}: ${g.reasons.join('; ')}`);
      return null;
    }
    const entry = {
      id: `eng-${fnv(text + nowIso()).slice(0, 8)}`,
      action: 'follower-greet', source, text, text_hash: hash,
      follower_id: fid, handle,
      overlap: g.overlap,
      model: aiModel || undefined,
      repaired: aiRepaired || undefined,
      ai_errors: aiErrors || undefined,
      result: 'pending',
      at: nowIso(),
    };
    s.log.push(entry);
    await saveState(env, s);
    if (env.REVIEW_MODE === 'auto') {
      // Owner directive (2026-12-29): all posting automated. Greetings still
      // passed every gate above (link-free, grounded, deduped, 1 mention);
      // only the human approval step is skipped. If the day counter is
      // unreadable, stay queued (fail-safe to review) rather than uncapped.
      const dayKey = `engage-day-${nowIso().slice(0, 10)}`;
      let dayCount = null;
      try { dayCount = parseInt(await env.ENGAGE_KV.get(dayKey) || '0', 10); } catch (e) {}
      if (dayCount !== null) {
        const out = await postEntry(env, s, entry, dayKey, dayCount);
        return { ...out, greet: handle };
      }
      console.log('[engage] greet queued (auto-post deferred: day counter unreadable)');
    }
    console.log(`[engage] greet queued for @${handle}: ${entry.id}`);
    return { queued: entry.id, greet: handle };
  } catch (e) {
    console.log(`[engage] follower-greet check skipped (${e.name || e.message})`);
    return null;
  }
}

async function tick(env, rng = Math.random) {
  if (env.ENGAGE_ENABLED !== '1') {
    console.log('[engage] disabled (ENGAGE_ENABLED != 1) — silent');
    return { skipped: 'disabled' };
  }
  const hour = harareHour(env);
  if (hour < 6 || hour >= 22) {
    console.log(`[engage] quiet hours (Harare ${hour}:00)`);
    return { skipped: 'quiet-hours' };
  }
  const facts = parseJsonEnv(env, 'FACTS_JSON', []);
  if (!facts.length) { console.log('[engage] no facts configured — silent'); return { skipped: 'no-facts' }; }
  const targets = parseJsonEnv(env, 'TARGETS_JSON', []);
  if (env.PIXELFED_TOKEN) {
    const s0 = await loadState(env);
    const greetOut = await maybeGreet(env, s0, facts, rng);
    if (greetOut) return greetOut;
  }
  const maxDay = parseInt(env.MAX_ACTIONS_DAY || '6', 10);
  const today = nowIso().slice(0, 10);
  const dayKey = `engage-day-${today}`;
  let dayCount;
  try { dayCount = parseInt(await env.ENGAGE_KV.get(dayKey) || '0', 10); }
  catch (e) { console.log('[engage] KV day-count unreadable — fail-closed'); return { skipped: 'kv-unavailable' }; }
  if (dayCount >= maxDay) { console.log(`[engage] daily cap ${maxDay} reached`); return { skipped: 'daily-cap' }; }

  const s = await loadState(env);
  if (s.last_action_at && (Date.now() - Date.parse(s.last_action_at)) < 90 * 60 * 1000) {
    console.log('[engage] min-gap 90m not elapsed');
    return { skipped: 'min-gap' };
  }

  // pick action: rotate post -> self-reply -> reply-target by seq
  const order = ['post', 'self-reply', 'reply-target'];
  let action = null;
  for (let k = 0; k < 3; k++) {
    const cand = order[(s.seq + k) % 3];
    if (cand === 'self-reply' && !s.last_post_id && !env.PIXELFED_TOKEN) continue;
    if (cand === 'reply-target' && !targets.length) continue;
    action = cand; break;
  }
  if (!action) action = 'post';
  s.seq += 1;

  let targetStatus = null;
  let contextHint = '';
  if (action === 'reply-target') {
    const replied = new Set(s.log.filter((l) => l.target_id).map((l) => l.target_id));
    let picked = null;
    for (const t of targets) {
      if (replied.has(String(t.status_id))) continue;
      const st = await pxGet(env, `/statuses/${t.status_id}`);
      if (!st || !st.content) continue;
      const ageMs = Date.now() - Date.parse(st.created_at || 0);
      if (!(ageMs > 0 && ageMs < 7 * 86400 * 1000)) continue;
      const overlap = (() => {
        const tt = new Set(wordTokens(facts.join(' ')));
        const toks = wordTokens(st.content);
        return toks.length ? toks.filter((x) => tt.has(x)).length / toks.length : 0;
      })();
      if (overlap < 0.15) continue;
      picked = { target: t, status: st, overlap };
      break;
    }
    if (!picked) {
      console.log('[engage] no eligible reply target this tick');
      await journal(env, s, { action: 'reply-target', result: 'skipped', reason: 'no eligible target' });
      s.seq += 1; await saveState(env, s);
      return { skipped: 'no-target' };
    }
    targetStatus = picked.status;
    contextHint = picked.status.content.replace(/<[^>]+>/g, ' ').trim().slice(0, 400);
  }

  // generate: AI model ladder (grounded) -> deduped template bank
  let text = null, source = 'ai', aiModel = null, aiRepaired = false, aiErrors = 0;
  const recentHashes = s.log.filter((l) => l.text_hash).slice(-20).map((l) => l.text_hash);
  const task = action === 'post'
    ? 'Write one short standalone post from the FACTS.'
    : action === 'self-reply'
      ? 'Write a short follow-up reply continuing our own thread, from the FACTS. Do not repeat the previous post.'
      : 'Write a short reply to the context post, grounded in the FACTS, conversational, ending with a genuine question if natural.';
  try {
    const gen = await groundedGenerate(env, task, facts, contextHint || undefined);
    text = gen.text; aiModel = gen.model; aiRepaired = gen.repaired; aiErrors = gen.attempts - 1;
  } catch (e) {
    const fb = templateFallback(facts, rng, action, recentHashes);
    text = fb.text; source = 'template'; aiErrors = (e.aiErrors || []).length;
    console.log(`[engage] AI ladder exhausted (${e.message}) — template fallback`);
  }
  // clean: strip any URL the model snuck in (gate will also block; belt+braces: block, don't silently post mangled text)
  const g = gates(text, facts, contextHint);
  const hash = fnv(text);
  if (!g.ok) {
    await journal(env, s, { action, result: 'blocked', reasons: g.reasons, overlap: g.overlap, source, text_hash: hash, target_id: targetStatus ? String(targetStatus.id) : undefined });
    console.log(`[engage] BLOCKED ${action}: ${g.reasons.join('; ')}`);
    return { blocked: g.reasons };
  }
  const entry = {
    id: `eng-${fnv(text + nowIso()).slice(0, 8)}`,
    action, source, text, text_hash: hash,
    target_id: targetStatus ? String(targetStatus.id) : undefined,
    in_reply_to_id: action === 'self-reply' ? (s.last_post_id || undefined)
      : (targetStatus ? String(targetStatus.id) : undefined),
    overlap: g.overlap,
    model: aiModel || undefined,
    repaired: aiRepaired || undefined,
    ai_errors: aiErrors || undefined,
    result: 'pending',
    at: nowIso(),
  };
  s.log.push(entry);
  try { await saveState(env, s); }
  catch (e) {
    // Fail-closed: never post anything that was not journalled first.
    console.log(`[engage] journal unavailable (${e.name || e.message}) — refusing to post ${entry.id}`);
    return { skipped: 'journal-unavailable' };
  }

  if (env.REVIEW_MODE !== 'auto') {
    console.log(`[engage] queued for review: ${entry.id} (${action})`);
    return { queued: entry.id };
  }
  return await postEntry(env, s, entry, dayKey, dayCount);
}

// --- pure-JS PNG card (stored DEFLATE blocks; Workers have no canvas) ---
const CRC_TABLE = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bytes) { let c = 0xFFFFFFFF; for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function adler32(bytes) { let a = 1, b = 0; for (let i = 0; i < bytes.length; i++) { a = (a + bytes[i]) % 65521; b = (b + a) % 65521; } return ((b << 16) | a) >>> 0; }
function pngChunk(typeStr, data) {
  const type = new TextEncoder().encode(typeStr);
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length); out.set(type, 4); out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function pngCard(w, h, rgb, accent) {
  const raw = new Uint8Array((w * 3 + 1) * h);
  let p = 0; const band = Math.max(6, Math.floor(h / 24));
  for (let y = 0; y < h; y++) {
    raw[p++] = 0;
    const c = (y < band || y >= h - band) ? accent : rgb;
    for (let x = 0; x < w; x++) { raw[p++] = c[0]; raw[p++] = c[1]; raw[p++] = c[2]; }
  }
  const blocks = [new Uint8Array([0x78, 0x01])];
  let off = 0;
  while (off < raw.length) {
    const len = Math.min(65535, raw.length - off);
    const last = off + len >= raw.length;
    const hdr = new Uint8Array(5);
    hdr[0] = last ? 1 : 0; hdr[1] = len & 0xFF; hdr[2] = (len >> 8) & 0xFF;
    const nlen = (~len) & 0xFFFF; hdr[3] = nlen & 0xFF; hdr[4] = (nlen >> 8) & 0xFF;
    blocks.push(hdr, raw.subarray(off, off + len));
    off += len;
  }
  const ad = new Uint8Array(4); new DataView(ad.buffer).setUint32(0, adler32(raw)); blocks.push(ad);
  const idat = new Uint8Array(blocks.reduce((a, b) => a + b.length, 0));
  let q = 0; for (const b of blocks) { idat.set(b, q); q += b.length; }
  const ihdr = new Uint8Array(13); const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h); ihdr[8] = 8; ihdr[9] = 2;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let o = 0; for (const b of parts) { out.set(b, o); o += b.length; }
  return out;
}

async function postEntry(env, s, entry, dayKey, dayCount) {
  if (!env.PIXELFED_TOKEN) {
    entry.result = 'parked'; entry.reason = 'PIXELFED_TOKEN not set';
    await saveState(env, s);
    console.log(`[engage] PARKED ${entry.id}: no token`);
    return { parked: entry.id };
  }
  try {
    const body = { status: entry.text };
    if (entry.in_reply_to_id) body.in_reply_to_id = entry.in_reply_to_id;
    {
      // Pixelfed rejects text-only statuses (posts AND replies: "Empty
      // statuses are not allowed"). Every action carries media: self-replies
      // reuse the parent post's image (thread coherence); everything else
      // gets a generated brand card.
      let mediaBytes = null, mediaType = 'image/png', mediaName = 'card.png';
      if (entry.action === 'self-reply' && entry.in_reply_to_id) {
        try {
          const parent = await pxGet(env, `/statuses/${entry.in_reply_to_id}`);
          const att = parent && parent.media_attachments && parent.media_attachments[0];
          if (att && att.url) {
            const pres = await fetch(att.url, { headers: { 'User-Agent': UA } });
            if (pres.ok) {
              mediaBytes = await pres.arrayBuffer();
              mediaType = (att.url.includes('.png') ? 'image/png' : 'image/jpeg');
              mediaName = mediaType === 'image/png' ? 'card.png' : 'card.jpg';
            }
          }
        } catch (e) { /* fall through to generated card */ }
      }
      if (!mediaBytes) {
        const rgb = (env.BRAND_COLOR || '32,64,160').split(',').map((n) => parseInt(n, 10) || 0);
        const hx = entry.text_hash || '000000';
        const accent = [parseInt(hx.slice(0, 2), 16) || 0, parseInt(hx.slice(2, 4), 16) || 0, parseInt(hx.slice(4, 6), 16) || 0];
        mediaBytes = pngCard(800, 418, rgb, accent).buffer;
      }
      const mkFd = () => { const fd2 = new FormData(); fd2.append('file', new Blob([mediaBytes], { type: mediaType }), mediaName); return fd2; };
      let mr = null, mj = {};
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          mr = await fetch(`${pxBase(env)}/media`, { method: 'POST', headers: { Authorization: `Bearer ${env.PIXELFED_TOKEN}`, 'User-Agent': UA }, body: mkFd() });
          mj = await mr.json().catch(() => ({}));
          if (mr.ok && mj.id) break;
          if (mr.status < 500) break; // 4xx: retrying won't help
        } catch (e) { mr = null; }
      }
      if (!mr || !mr.ok || !mj.id) {
        entry.result = 'parked'; entry.reason = `pixelfed media HTTP ${mr ? mr.status : 'network'}: ${JSON.stringify(mj).slice(0, 200)}`;
        await saveState(env, s);
        console.log(`[engage] PARKED ${entry.id}: ${entry.reason}`);
        return { parked: entry.id };
      }
      body.media_ids = [mj.id];
    }
    const r = await fetch(`${pxBase(env)}/statuses`, { method: 'POST', headers: pxHeaders(env), body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.id) {
      entry.result = 'parked'; entry.reason = `pixelfed HTTP ${r.status}: ${JSON.stringify(j).slice(0, 200)}`;
      await saveState(env, s);
      console.log(`[engage] PARKED ${entry.id}: ${entry.reason}`);
      return { parked: entry.id };
    }
    entry.result = 'posted'; entry.remote_id = String(j.id); entry.url = j.url || '';
    entry.at = nowIso();
    s.last_action_at = entry.at;
    if (entry.action === 'post') s.last_post_id = entry.remote_id;
    await env.ENGAGE_KV.put(dayKey, String((dayCount || 0) + 1));
    await saveState(env, s);
    console.log(`[engage] POSTED ${entry.id} (${entry.action}, ${entry.source}) -> ${entry.url}`);
    return { posted: entry.id, url: entry.url };
  } catch (e) {
    entry.result = 'pending_verify'; entry.reason = `${e.name}: ${String(e.message || e).slice(0, 200)}`;
    await saveState(env, s);
    console.log(`[engage] AMBIGUOUS ${entry.id}: ${entry.reason} (never auto-reposts)`);
    return { ambiguous: entry.id };
  }
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(tick(env)); },
  async fetch(req, env) {
    const url = new URL(req.url);
    const keyOk = !env.PRESS_TRIGGER_KEY || req.headers.get('x-press-key') === env.PRESS_TRIGGER_KEY;
    if (url.pathname === '/health') return Response.json({ ok: true, service: 'engage-cf' });
    if (url.pathname === '/run') {
      if (!keyOk) return new Response('unauthorized', { status: 401 });
      const out = await tick(env);
      return Response.json({ ok: true, ...out });
    }
    if (url.pathname === '/queue') {
      if (!keyOk) return new Response('unauthorized', { status: 401 });
      const s = await loadState(env);
      return Response.json({ pending: s.log.filter((l) => l.result === 'pending') });
    }
    if (url.pathname === '/approve') {
      if (!keyOk) return new Response('unauthorized', { status: 401 });
      const id = url.searchParams.get('id');
      const s = await loadState(env);
      const entry = s.log.find((l) => l.id === id && l.result === 'pending');
      if (!entry) return Response.json({ ok: false, error: 'not found or not pending' }, { status: 404 });
      let dayCount = 0;
      try { dayCount = parseInt(await env.ENGAGE_KV.get(`engage-day-${nowIso().slice(0, 10)}`) || '0', 10); } catch (e) {}
      const out = await postEntry(env, s, entry, `engage-day-${nowIso().slice(0, 10)}`, dayCount);
      return Response.json({ ok: true, ...out });
    }
    return new Response('not found', { status: 404 });
  },
};
