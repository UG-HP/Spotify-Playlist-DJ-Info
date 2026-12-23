/* Tempo & Key — static, client-side only. No backend, no secrets.
 *
 * Why not Spotify's own audio-features endpoint? Spotify closed it to new apps in Nov 2024,
 * so tempo/key come from ReccoBeats (free, keyless), looked up by Spotify track ID.
 */
(() => {
  'use strict';

  /* ------------------------------------------------------------------ config */
  const CFG = window.APP_CONFIG || {};
  const SCOPES = 'playlist-read-private playlist-read-collaborative';
  const SPOTIFY_API = 'https://api.spotify.com/v1';
  const SPOTIFY_ACCOUNTS = 'https://accounts.spotify.com';
  const RECCO = 'https://api.reccobeats.com/v1/audio-features';
  const BATCH = 40;          // ReccoBeats max IDs per request
  const PARALLEL = 2;        // concurrent batches
  const CACHE_KEY = 'tk.features.v1';
  const MISS_TTL = 24 * 60 * 60 * 1000;

  /* ----------------------------------------------------------------- helpers */
  const $ = (s, r = document) => r.querySelector(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

  const LS = {
    get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };

  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  class ApiError extends Error {
    constructor(status, message, soft = false) { super(message); this.status = status; this.soft = soft; }
  }

  let toastTimer;
  function toast(msg, ms = 4800) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  /* ------------------------------------------------------------ music theory */
  const NOTES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];   // by pitch class
  const CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];

  const keyName = (k, m) => (k >= 0 && k <= 11 ? `${NOTES[k]} ${m === 1 ? 'major' : 'minor'}` : null);
  function camelot(k, m) {
    if (!(k >= 0 && k <= 11)) return null;
    return m === 1 ? { n: CAMELOT_MAJOR[k], l: 'B' } : { n: CAMELOT_MINOR[k], l: 'A' };
  }
  const camText = (c) => `${c.n}${c.l}`;
  const camRank = (c) => c.n * 2 + (c.l === 'B' ? 1 : 0);
  function compatible(c) {
    const wrap = (n) => ((n + 11) % 12) + 1;
    return [`${c.n}${c.l}`, `${wrap(c.n - 1)}${c.l}`, `${wrap(c.n + 1)}${c.l}`, `${c.n}${c.l === 'A' ? 'B' : 'A'}`];
  }
  const fmtTime = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  /* -------------------------------------------------------------------- state */
  const state = {
    tracks: [],
    sort: { key: 'idx', dir: 1 },
    query: '',
    compat: null,
    analysed: 0,
    total: 0,
    meta: null,
    failed: false,
    failMsg: '',
    skipped: 0,
  };
  let runId = 0;
  let libraryCache = null;

  /* --------------------------------------------------------------------- auth */
  const getClientId = () => String(CFG.SPOTIFY_CLIENT_ID || LS.get('tk.clientId') || '').trim();
  const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');

  const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  function randomString(n) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => chars[x % chars.length]).join('');
  }
  async function sha256(v) { return crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)); }

  async function login() {
    if (!getClientId()) { openSetup(); return; }
    if (!window.isSecureContext) { toast('Spotify sign-in needs https, or http://127.0.0.1 when testing locally.'); return; }
    const verifier = randomString(96);
    const state = randomString(24);
    LS.set('tk.pkce', { verifier, state, redirect: redirectUri() });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: getClientId(),
      scope: SCOPES,
      redirect_uri: redirectUri(),
      state,
      code_challenge_method: 'S256',
      code_challenge: b64url(await sha256(verifier)),
    });
    location.assign(`${SPOTIFY_ACCOUNTS}/authorize?${params}`);
  }

  async function tokenRequest(params) {
    const res = await fetch(`${SPOTIFY_ACCOUNTS}/api/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: getClientId(), ...params }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, j.error_description || j.error || 'Sign-in failed');
    const prev = LS.get('tk.auth') || {};
    const auth = { access: j.access_token, refresh: j.refresh_token || prev.refresh, exp: Date.now() + j.expires_in * 1000 };
    LS.set('tk.auth', auth);
    return auth;
  }

  async function handleRedirect() {
    const q = new URLSearchParams(location.search);
    if (!q.has('code') && !q.has('error')) return;
    history.replaceState({}, '', redirectUri() + location.hash);
    const saved = LS.get('tk.pkce'); LS.del('tk.pkce');
    if (q.get('error')) { toast('Spotify sign-in was cancelled.'); return; }
    if (!saved || saved.state !== q.get('state')) { toast('Sign-in could not be verified. Please try again.'); return; }
    try {
      await tokenRequest({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: saved.redirect, code_verifier: saved.verifier });
    } catch (e) { toast(`Sign-in failed: ${e.message}`); }
  }

  async function refreshToken() {
    const a = LS.get('tk.auth');
    if (!a || !a.refresh) { signOut(); throw new ApiError(401, 'Your session expired. Please sign in again.'); }
    try { return await tokenRequest({ grant_type: 'refresh_token', refresh_token: a.refresh }); }
    catch (e) { signOut(); throw new ApiError(401, 'Your session expired. Please sign in again.'); }
  }

  async function accessToken() {
    const a = LS.get('tk.auth');
    if (!a) throw new ApiError(401, 'Not signed in.');
    return Date.now() > a.exp - 60000 ? (await refreshToken()).access : a.access;
  }

  function signOut() {
    LS.del('tk.auth'); LS.del('tk.me'); libraryCache = null; runId++;
    $('#user').hidden = true;
    if (location.hash && !location.hash.startsWith('#/demo')) location.hash = '#/';
    route();
  }

  /* ---------------------------------------------------------------- Spotify API */
  const FRIENDLY = {
    403: 'Spotify refused access. Check your account is listed under User Management for this app (and that it has Premium, which Spotify requires for personal-tier apps).',
    404: 'Playlist not found. It may be private or removed.',
  };

  async function api(path) {
    const url = path.startsWith('http') ? path : SPOTIFY_API + path;
    let token = await accessToken();
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (res.status === 401 && attempt === 0) { token = (await refreshToken()).access; continue; }
      if (res.status === 429) {
        const wait = (Number(res.headers.get('Retry-After')) || 2) * 1000;
        await sleep(Math.min(wait, 15000)); continue;
      }
      if (!res.ok) throw new ApiError(res.status, FRIENDLY[res.status] || `Spotify error (${res.status}).`);
      return res.json();
    }
    throw new ApiError(429, 'Spotify is rate-limiting requests. Try again in a moment.');
  }

  function bestImage(images, min = 0) {
    const list = (images || []).filter((i) => i && i.url);
    if (!list.length) return null;
    const sorted = [...list].sort((a, b) => (a.width || 9999) - (b.width || 9999));
    return (sorted.find((i) => (i.width || 9999) >= min) || sorted[sorted.length - 1]).url;
  }

  function normTrack(entry, idx) {
    const t = entry && (entry.item || entry.track);   // Spotify renamed `track` → `item` in 2026
    if (!t || t.type === 'episode' || !t.id || t.is_local) return null;
    return {
      id: t.id,
      name: t.name || 'Untitled',
      artists: (t.artists || []).map((a) => a.name).join(', '),
      img: bestImage(t.album && t.album.images, 64),
      dur: t.duration_ms || 0,
      url: (t.external_urls && t.external_urls.spotify) || `https://open.spotify.com/track/${t.id}`,
      idx,
      feat: undefined,   // undefined = pending, null = not found, object = {t,k,m}
    };
  }

  /* ---------------------------------------------------------- ReccoBeats lookup */
  const loadCache = () => LS.get(CACHE_KEY, {}) || {};
  function saveCache(c) {
    const keys = Object.keys(c);
    if (keys.length > 6000) { keys.sort((a, b) => c[a].at - c[b].at).slice(0, keys.length - 5000).forEach((k) => delete c[k]); }
    LS.set(CACHE_KEY, c);
  }

  async function reccoFetch(ids) {
    for (let attempt = 0; attempt < 4; attempt++) {
      let res;
      try { res = await fetch(`${RECCO}?ids=${ids.join(',')}`, { headers: { Accept: 'application/json' } }); }
      catch { throw new ApiError(0, 'Could not reach the tempo and key service.'); }
      if (res.status === 429) { await sleep(Math.min((Number(res.headers.get('Retry-After')) || 2) * 1000, 15000)); continue; }
      if ([400, 404, 422].includes(res.status)) throw new ApiError(res.status, 'Not found', true);
      if (!res.ok) throw new ApiError(res.status, `Tempo and key service error (${res.status}).`);
      const j = await res.json().catch(() => ({}));
      return Array.isArray(j) ? j : (j.content || j.data || j.audio_features || []);
    }
    throw new ApiError(429, 'The tempo and key service is busy. Try again in a moment.');
  }

  const spotifyIdOf = (it) => {
    const m = String(it.href || it.spotifyId || it.spotify_id || '').match(/track\/([A-Za-z0-9]{10,})/) || String(it.href || '').match(/([A-Za-z0-9]{22})$/);
    return m ? m[1] : null;
  };

  async function lookup(ids) {
    const out = new Map();
    try {
      const list = await reccoFetch(ids);
      list.forEach((it, i) => {
        const id = spotifyIdOf(it) || (list.length === ids.length ? ids[i] : null);
        if (!id || !ids.includes(id)) return;
        const tempo = Number(it.tempo);
        out.set(id, {
          t: Number.isFinite(tempo) && tempo > 0 ? tempo : null,
          k: Number.isInteger(it.key) ? it.key : -1,
          m: it.mode === 1 || it.mode === '1' ? 1 : 0,
        });
      });
    } catch (e) {
      if (!e.soft) throw e;
      if (ids.length > 1) {     // one bad ID can fail a batch — split and retry
        const mid = ids.length >> 1;
        for (const part of [ids.slice(0, mid), ids.slice(mid)]) (await lookup(part)).forEach((v, k) => out.set(k, v));
      }
    }
    return out;
  }

  /* ----------------------------------------------------------------- rendering */
  const views = ['connect', 'library', 'playlist'];
  function show(name) { views.forEach((v) => { $(`#view-${v}`).hidden = v !== name; }); window.scrollTo(0, 0); }

  function placeholderCover(seed, size = 56) {
    let n = 0; for (const c of String(seed)) n = (n * 31 + c.charCodeAt(0)) >>> 0;
    const a = n % 360, b = (a + 48) % 360;
    return h('div', { class: 'cover ph', style: `background:linear-gradient(135deg,hsl(${a} 65% 45%),hsl(${b} 70% 32%))` }, svgNote(size));
  }
  function svgNote(size) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', size / 2.4); s.setAttribute('height', size / 2.4);
    s.setAttribute('fill', 'currentColor');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'M9 17.5V6.2l10-2v11.3a2.7 2.7 0 1 1-1.6-2.45V7.6L10.6 9v8.5a2.7 2.7 0 1 1-1.6-2.45Z');
    s.append(p); return s;
  }

  function setProgress(done, total) {
    const bar = $('#progress');
    if (!total || done >= total) { bar.hidden = true; return; }
    bar.hidden = false;
    $('span', bar).style.width = `${Math.max(4, (done / total) * 100)}%`;
  }

  /* ---- library ---- */
  async function openLibrary() {
    show('library');
    const grid = $('#grid');
    $('#lib-search').value = '';
    if (!libraryCache) {
      grid.replaceChildren(...Array.from({ length: 8 }, () => h('div', { class: 'card skel' }, h('div', { class: 'cover' }), h('div', { class: 'line' }), h('div', { class: 'line s' }))));
      try {
        const all = [];
        let url = '/me/playlists?limit=50';
        while (url) { const page = await api(url); all.push(...(page.items || []).filter(Boolean)); url = page.next; }
        libraryCache = all;
      } catch (e) { grid.replaceChildren(h('p', { class: 'note' }, e.message)); return; }
    }
    renderLibrary('');
  }

  function renderLibrary(filter) {
    const grid = $('#grid');
    const f = filter.trim().toLowerCase();
    const list = (libraryCache || []).filter((p) => !f || (p.name || '').toLowerCase().includes(f));
    if (!list.length) { grid.replaceChildren(h('p', { class: 'note' }, f ? 'No playlists match.' : 'No playlists found. Paste a playlist link above instead.')); return; }
    grid.replaceChildren(...list.map((p) => {
      const count = (p.items && p.items.total) ?? (p.tracks && p.tracks.total);
      const img = bestImage(p.images, 300);
      return h('a', { class: 'card', href: `#/playlist/${p.id}` },
        img ? h('div', { class: 'cover' }, h('img', { src: img, alt: '', loading: 'lazy' })) : placeholderCover(p.name, 160),
        h('div', { class: 'card-title' }, p.name || 'Untitled playlist'),
        h('div', { class: 'card-sub' }, count != null ? `${count} songs` : (p.owner && p.owner.display_name) || 'Playlist'));
    }));
  }

  /* ---- playlist ---- */
  function resetPlaylistView() {
    Object.assign(state, { tracks: [], query: '', compat: null, analysed: 0, total: 0, meta: null, failed: false, failMsg: '', skipped: 0, sort: { key: 'idx', dir: 1 } });
    $('#trk-search').value = '';
    $('#pl-title').textContent = '\u00A0';
    $('#pl-meta').textContent = 'Loading…';
    $('#pl-cover').replaceChildren();
    $('#open-spotify').hidden = true;
    $('#csv-btn').disabled = true;
    $('#banner').hidden = true;
    $('#compat').hidden = true;
    $('#rows').replaceChildren();
    $('#empty').hidden = true;
    $('#pl-kind').textContent = 'Playlist';
    updateSortHeaders();
    updateStats();
  }

  function renderHeader(meta) {
    state.meta = meta;
    $('#pl-title').textContent = meta.name || 'Playlist';
    const img = bestImage(meta.images, 300);
    $('#pl-cover').replaceChildren(img ? h('img', { src: img, alt: '' }) : placeholderCover(meta.name, 188));
    const link = $('#open-spotify');
    if (meta.url) { link.href = meta.url; link.hidden = false; }
    document.title = `${meta.name || 'Playlist'} — Tempo & Key`;
  }

  function renderMeta() {
    const owner = state.meta && state.meta.owner;
    const parts = [];
    if (owner) parts.push(owner);
    parts.push(`${state.tracks.length} songs`);
    if (state.skipped) parts.push(`${state.skipped} skipped (local files or podcasts)`);
    $('#pl-meta').textContent = parts.join(' · ');
  }

  function paintRow(t) {
    const { bpm, key, cam, bar } = t.els;
    const f = t.feat;
    if (f === undefined) {
      bpm.replaceChildren(h('span', { class: 'skel-bit' })); bar.hidden = true;
      key.replaceChildren(h('span', { class: 'skel-bit w' }));
      cam.replaceChildren(h('span', { class: 'skel-bit' }));
      return;
    }
    const none = () => h('span', { class: 'none' }, '—');
    if (!f || f.t == null) { bpm.replaceChildren(none()); bar.hidden = true; } else {
      bpm.textContent = String(Math.round(f.t));
      bar.hidden = false;
      const [lo, hi] = bpmRange();
      const pct = hi > lo ? 18 + ((f.t - lo) / (hi - lo)) * 82 : 60;
      bar.firstChild.style.width = `${pct}%`;
    }
    const name = f && keyName(f.k, f.m);
    key.replaceChildren(name ? document.createTextNode(name) : none());
    const c = f && camelot(f.k, f.m);
    if (c) {
      const on = state.compat && state.compat.code === camText(c);
      cam.replaceChildren(h('button', {
        class: `chip${on ? ' on' : ''}`, style: `--h:${(c.n - 1) * 30}`, title: `Show tracks that mix well with ${camText(c)}`,
        onclick: () => setCompat(camText(c)),
      }, camText(c)));
    } else cam.replaceChildren(none());
  }

  function rowEl(t) {
    const bpm = h('span', { class: 'bpm' });
    const bar = h('span', { class: 'bpm-bar' }, h('i'));
    const key = h('span', { class: 'keyname' });
    const cam = h('span');
    t.els = { bpm, key, cam, bar };
    paintRow(t);
    return h('div', { class: 'row', role: 'row' },
      h('span', { class: 'idx' }, String(t.idx + 1)),
      h('div', { class: 'song' },
        t.img ? h('img', { class: 'thumb', src: t.img, alt: '', loading: 'lazy', width: 44, height: 44, onerror: (e) => e.target.replaceWith(h('div', { class: 'thumb' })) }) : h('div', { class: 'thumb' }),
        h('div', { class: 'meta' },
          h('a', { class: 'title', href: t.url, target: '_blank', rel: 'noopener', title: 'Open in Spotify' }, t.name),
          h('span', { class: 'artist' }, t.artists))),
      h('div', { class: 'c-bpm' }, bpm, bar),
      h('span', { class: 'c-key' }, key),
      h('span', { class: 'c-cam' }, cam),
      h('span', { class: 'c-dur' }, t.dur ? fmtTime(t.dur) : ''));
  }

  const bpmValues = () => state.tracks.filter((t) => t.feat && t.feat.t != null).map((t) => t.feat.t);
  function bpmRange() { const v = bpmValues(); return v.length ? [Math.min(...v), Math.max(...v)] : [0, 0]; }

  function sortValue(t, key) {
    const f = t.feat;
    switch (key) {
      case 'name': return t.name.toLowerCase();
      case 'dur': return t.dur;
      case 'bpm': return f && f.t != null ? f.t : null;
      case 'key': return f && f.k >= 0 ? f.k * 2 + (f.m ? 1 : 0) : null;
      case 'cam': { const c = f && camelot(f.k, f.m); return c ? camRank(c) : null; }
      default: return t.idx;
    }
  }

  function visibleTracks() {
    let list = state.tracks;
    const q = state.query.trim().toLowerCase();
    if (q) list = list.filter((t) => t.name.toLowerCase().includes(q) || t.artists.toLowerCase().includes(q));
    if (state.compat) {
      list = list.filter((t) => { const c = t.feat && camelot(t.feat.k, t.feat.m); return c && state.compat.set.includes(camText(c)); });
    }
    const { key, dir } = state.sort;
    if (key !== 'idx' || dir !== 1) {
      list = [...list].sort((a, b) => {
        const x = sortValue(a, key), y = sortValue(b, key);
        if (x == null && y == null) return a.idx - b.idx;
        if (x == null) return 1;           // unknowns always last
        if (y == null) return -1;
        return (x < y ? -1 : x > y ? 1 : a.idx - b.idx) * dir;
      });
    }
    return list;
  }

  function renderRows() {
    const list = visibleTracks();
    $('#rows').replaceChildren(...list.map(rowEl));
    $('#empty').hidden = list.length > 0 || state.tracks.length === 0;
  }

  function updateSortHeaders() {
    document.querySelectorAll('.th').forEach((b) => {
      const on = b.dataset.sort === state.sort.key && !(state.sort.key === 'idx' && state.sort.dir === 1);
      if (on) b.setAttribute('aria-sort', state.sort.dir === 1 ? 'ascending' : 'descending'); else b.removeAttribute('aria-sort');
    });
  }

  function updateStats() {
    const v = bpmValues();
    $('#st-avg').textContent = v.length ? String(Math.round(v.reduce((a, b) => a + b, 0) / v.length)) : '—';
    $('#st-range').textContent = v.length ? `${Math.round(Math.min(...v))}–${Math.round(Math.max(...v))}` : '—';
    const counts = new Map();
    for (const t of state.tracks) {
      const n = t.feat && keyName(t.feat.k, t.feat.m);
      if (n) counts.set(n, (counts.get(n) || 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    $('#st-key').textContent = top ? top[0] : '—';
    const found = state.tracks.filter((t) => t.feat).length;
    $('#st-done').textContent = state.tracks.length ? `${found} / ${state.tracks.length}` : '—';
    $('#csv-btn').disabled = found === 0;
  }

  function setCompat(code) {
    const box = $('#compat');
    if (!code || (state.compat && state.compat.code === code)) { state.compat = null; box.hidden = true; }
    else {
      const m = code.match(/^(\d+)([AB])$/);
      state.compat = { code, set: compatible({ n: Number(m[1]), l: m[2] }) };
      box.hidden = false;
      box.replaceChildren(`Mixes well with ${code}:`, ...state.compat.set.map((c) => {
        const n = parseInt(c, 10);
        return h('span', { class: 'chip', style: `--h:${(n - 1) * 30}` }, c);
      }), h('button', { onclick: () => setCompat(null) }, 'Clear'));
    }
    renderRows();
  }

  function showBanner(msg, kind, actionLabel, action) {
    const b = $('#banner');
    b.className = `banner${kind === 'err' ? ' err' : ''}`;
    b.replaceChildren(...[h('span', {}, msg), actionLabel ? h('button', { onclick: action }, actionLabel) : null].filter(Boolean));
    b.hidden = false;
  }

  /* ---- loading + analysis ---- */
  function parsePlaylistId(input) {
    const s = String(input || '').trim();
    const m = s.match(/playlist[/:]([A-Za-z0-9]{10,})/) || s.match(/^([A-Za-z0-9]{22})$/);
    return m ? m[1] : null;
  }

  function applyFeature(id, f) {
    for (const t of state.tracks) {
      if (t.id !== id) continue;
      t.feat = f;
      if (t.els) paintRow(t);
    }
  }

  async function analyse(token) {
    const cache = loadCache();
    const need = []; const seen = new Set();
    for (const t of state.tracks) {
      const c = cache[t.id];
      if (c && (c.f || Date.now() - c.at < MISS_TTL)) { t.feat = c.f; if (t.els) paintRow(t); }
      else if (!seen.has(t.id)) { seen.add(t.id); need.push(t.id); }
    }
    updateStats();
    const batches = chunk(need, BATCH);
    state.total = need.length; state.analysed = 0;
    setProgress(0, need.length);
    let next = 0;
    const worker = async () => {
      while (next < batches.length && token === runId && !state.failed) {
        const ids = batches[next++];
        try {
          const found = await lookup(ids);
          if (token !== runId) return;
          for (const id of ids) { const f = found.get(id) || null; cache[id] = { f, at: Date.now() }; applyFeature(id, f); }
          state.analysed += ids.length;
          saveCache(cache); updateStats(); setProgress(state.analysed, state.total);
        } catch (e) { state.failed = true; state.failMsg = e.message; }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    if (token !== runId) return;
    setProgress(1, 1);
    if (state.failed) {
      state.tracks.forEach((t) => { if (t.feat === undefined) { t.feat = null; if (t.els) paintRow(t); } });
      showBanner(`${state.failMsg || 'The tempo and key service could not be reached.'} Results so far are shown.`, 'err', 'Retry', () => openPlaylist(currentId));
    } else {
      const missing = state.tracks.filter((t) => !t.feat).length;
      if (missing) showBanner(`${missing} of ${state.tracks.length} songs aren’t in the tempo and key database yet. Newer or niche releases are often missing.`);
    }
    updateStats();
    if (state.sort.key !== 'idx') renderRows();   // re-sort now that data is complete
  }

  let currentId = null;
  async function openPlaylist(id) {
    const token = ++runId;
    currentId = id;
    show('playlist');
    resetPlaylistView();
    try {
      const m = await api(`/playlists/${id}?fields=id,name,images,owner(display_name),external_urls`);
      if (token !== runId) return;
      renderHeader({ name: m.name, images: m.images, owner: m.owner && m.owner.display_name, url: m.external_urls && m.external_urls.spotify });
      state.skipped = 0;
      let url = `/playlists/${id}/items?limit=50&additional_types=track`;
      while (url) {
        const page = await api(url);
        if (token !== runId) return;
        const fresh = [];
        for (const e of page.items || []) {
          const t = normTrack(e, state.tracks.length + state.skipped);
          if (t) { t.idx = state.tracks.length; state.tracks.push(t); fresh.push(t); } else state.skipped++;
        }
        if (state.query || state.compat || state.sort.key !== 'idx') renderRows();
        else $('#rows').append(...fresh.map(rowEl));
        renderMeta(); updateStats();
        url = page.next;
      }
      renderMeta();
      if (!state.tracks.length) { $('#empty').textContent = 'This playlist has no songs we can analyse.'; $('#empty').hidden = false; return; }
      await analyse(token);
    } catch (e) {
      if (token !== runId) return;
      $('#pl-meta').textContent = '';
      showBanner(e.message, 'err', 'Back to playlists', () => { location.hash = '#/'; });
    }
  }

  /* ---- demo (fictional songs, so the UI can be explored without signing in) ---- */
  function openDemo() {
    const token = ++runId; currentId = 'demo';
    show('playlist'); resetPlaylistView();
    const rows = [
      ['Neon Harbor', 'Glass Parade', 124, 9, 0, 214], ['Slow Orbit', 'Velvet Static', 92, 4, 1, 247], ['Paper Lanterns', 'Aya Moreau', 128, 11, 0, 201],
      ['Night Shift', 'Coastline Club', 118, 2, 0, 233], ['Open Windows', 'Marlow & Pine', 100, 7, 1, 189], ['Afterglow Drive', 'Glass Parade', 126, 9, 1, 256],
      ['Low Tide', 'Velvet Static', 84, 0, 0, 271], ['Kitchen Disco', 'The Lemon Set', 122, 5, 1, 198], ['Static Bloom', 'Aya Moreau', 140, 6, 0, 223],
      ['Golden Hour Loop', 'Coastline Club', 110, 10, 1, 207], ['Mirror Room', 'Marlow & Pine', 96, 3, 0, 245], ['Summer Static', 'The Lemon Set', 132, 7, 1, 192],
      ['Concrete Garden', 'Glass Parade', 128, 4, 0, 262], ['Soft Machine', 'Velvet Static', 104, 1, 0, 218], ['Last Train Home', 'Aya Moreau', 88, 9, 0, 284],
      ['Pink Noise', 'Coastline Club', 120, 8, 1, 205], ['Cardboard Moon', 'Marlow & Pine', 76, 2, 1, 231], ['Heatwave Radio', 'The Lemon Set', 136, 0, 1, 186],
    ];
    state.skipped = 0;
    state.tracks = rows.map((r, i) => ({
      id: `demo${i}`, name: r[0], artists: r[1], img: null, dur: r[5] * 1000, url: '#/demo', idx: i,
      feat: i === 14 ? null : { t: r[2] + (i % 3) * 0.4, k: r[3], m: r[4] },
    }));
    renderHeader({ name: 'Demo playlist', images: [], owner: 'Sample data', url: null });
    $('#pl-kind').textContent = 'Demo · fictional songs';
    renderMeta(); renderRows(); updateStats();
    showBanner('This is sample data with made-up songs. Connect Spotify to analyse your own playlists.');
    if (token !== runId) return;
  }

  /* -------------------------------------------------------------------- export */
  function exportCsv() {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [['#', 'Title', 'Artist', 'BPM', 'Key', 'Camelot', 'Duration', 'Spotify URL']];
    for (const t of visibleTracks()) {
      const f = t.feat; const c = f && camelot(f.k, f.m);
      rows.push([t.idx + 1, t.name, t.artists, f && f.t != null ? Math.round(f.t) : '', (f && keyName(f.k, f.m)) || '', c ? camText(c) : '', t.dur ? fmtTime(t.dur) : '', t.url]);
    }
    const csv = '\uFEFF' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
    const name = ((state.meta && state.meta.name) || 'playlist').replace(/[^\p{L}\p{N} ._-]+/gu, '').trim() || 'playlist';
    const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: `${name} - BPM and key.csv` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  /* ------------------------------------------------------------------- routing */
  async function loadUser() {
    const box = $('#user');
    if (!LS.get('tk.auth')) { box.hidden = true; return; }
    let me = LS.get('tk.me');
    if (!me) {
      try { const j = await api('/me'); me = { name: j.display_name || j.id, img: bestImage(j.images, 64) }; LS.set('tk.me', me); }
      catch { return; }
    }
    $('#user-name').textContent = me.name;
    const img = $('#user-img');
    if (me.img) { img.src = me.img; img.hidden = false; } else img.hidden = true;
    box.hidden = false;
  }

  async function route() {
    const hash = location.hash.replace(/^#/, '') || '/';
    document.title = 'Tempo & Key — BPM and key for your Spotify playlists';
    if (hash.startsWith('/demo')) { openDemo(); return; }
    if (!LS.get('tk.auth')) { runId++; show('connect'); return; }
    loadUser();
    const m = hash.match(/^\/playlist\/([A-Za-z0-9]+)/);
    if (m) { openPlaylist(m[1]); return; }
    runId++;
    openLibrary();
  }

  /* --------------------------------------------------------------------- setup */
  function openSetup() {
    $('#redirect-uri').textContent = redirectUri();
    $('#client-id').value = LS.get('tk.clientId') || '';
    const d = $('#setup');
    if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
  }

  /* ---------------------------------------------------------------------- init */
  function applyTheme(t) { document.documentElement.dataset.theme = t; $('meta[name="theme-color"]').setAttribute('content', t === 'light' ? '#f5f5f7' : '#0b0b0c'); }

  function init() {
    applyTheme(LS.get('tk.theme') || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
    $('#theme-btn').addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      applyTheme(next); LS.set('tk.theme', next);
    });

    $('#connect-btn').addEventListener('click', login);
    $('#signout').addEventListener('click', signOut);

    $('#copy-redirect').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(redirectUri()); toast('Redirect URI copied'); } catch { toast('Select and copy the address manually'); }
    });
    $('#setup-cancel').addEventListener('click', () => $('#setup').close());
    $('#setup-save').addEventListener('click', () => {
      const v = $('#client-id').value.trim();
      if (!/^[a-f0-9]{32}$/i.test(v)) { toast('That doesn’t look like a Client ID (32 letters and numbers).'); return; }
      LS.set('tk.clientId', v); $('#setup').close(); login();
    });

    $('#lib-search').addEventListener('input', (e) => renderLibrary(e.target.value));
    $('#paste-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = parsePlaylistId($('#paste-input').value);
      if (!id) { toast('Paste a Spotify playlist link, like open.spotify.com/playlist/…'); return; }
      location.hash = `#/playlist/${id}`;
    });

    $('#trk-search').addEventListener('input', (e) => { state.query = e.target.value; renderRows(); });
    $('#csv-btn').addEventListener('click', exportCsv);
    document.querySelectorAll('.th').forEach((b) => b.addEventListener('click', () => {
      // Click cycle: first direction → opposite → back to playlist order.
      // BPM and duration start high→low; everything else starts low→high.
      const key = b.dataset.sort;
      const first = key === 'bpm' || key === 'dur' ? -1 : 1;
      if (state.sort.key !== key) state.sort = { key, dir: first };
      else if (state.sort.dir === first) state.sort = { key, dir: -first };
      else state.sort = { key: 'idx', dir: 1 };
      updateSortHeaders(); renderRows();
    }));

    window.addEventListener('hashchange', route);
    handleRedirect().then(route);
  }

  init();
})();
