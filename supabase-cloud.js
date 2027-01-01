/*
 * Plantel Cloud Sync — Supabase Overlay Adapter
 * Connects Stud GB Gold & Criatório Sam to Supabase Auth, PostgREST (RLS),
 * and private Storage (signed URLs) for real-time cross-device sync (PC + Android + iOS).
 */
(function (global) {
  'use strict';

  const cfg = global.PLANTEL_CLOUD_CONFIG || {};
  const SUPABASE_URL = String(cfg.url || '').replace(/\/+$/, '');
  const API_KEY = String(cfg.publishableKey || '');
  const CRIATORIO = String(cfg.criatorio || '');
  if (!SUPABASE_URL || !API_KEY || !CRIATORIO) {
    console.warn('[PlantelCloud] Missing PLANTEL_CLOUD_CONFIG; running local offline only.');
    return;
  }

  const base = global.StudIosAdapter || {};
  const SESSION_KEY = 'plantel_sb_session_' + CRIATORIO;
  const CACHE_BIRDS_KEY = 'plantel_sb_birds_cache_' + CRIATORIO;
  const CACHE_SETTINGS_KEY = 'plantel_sb_settings_cache_' + CRIATORIO;
  const SITUACOES = ['Plantel', 'Venda', 'Empréstimo', 'Transferência', 'Óbito'];
  const BUCKET = 'plantel-fotos';

  const _signedUrlCache = new Map(); // path -> { url, exp }

  function str(v) { return v == null ? '' : String(v).trim(); }
  function digitsOnly(v) { return String(v || '').replace(/\D+/g, ''); }

  function loadSession() {
    try {
      const raw = global.localStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  function saveSession(obj) {
    try {
      if (!obj) global.localStorage.removeItem(SESSION_KEY);
      else global.localStorage.setItem(SESSION_KEY, JSON.stringify(obj));
    } catch {}
  }

  function readJsonCache(key, fallback) {
    try {
      const raw = global.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  }

  function writeJsonCache(key, val) {
    try { global.localStorage.setItem(key, JSON.stringify(val)); } catch {}
  }

  async function callAuthFn(payload, withToken) {
    const headers = { 'Content-Type': 'application/json', apikey: API_KEY };
    if (withToken) {
      const tok = await ensureFreshToken();
      if (tok) headers.Authorization = 'Bearer ' + tok;
    }
    const res = await fetch(SUPABASE_URL + '/functions/v1/plantel-auth', {
      method: 'POST',
      headers,
      body: JSON.stringify(Object.assign({}, payload, { criatorio: CRIATORIO }))
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Resposta inválida do servidor.' }));
    if (res.status === 401 && withToken) saveSession(null);
    return data;
  }

  async function ensureFreshToken() {
    const sess = loadSession();
    if (!sess || !sess.access_token) return '';
    const nowSec = Math.floor(Date.now() / 1000);
    if (sess.expires_at && nowSec < sess.expires_at - 90) return sess.access_token;
    if (!sess.refresh_token) return '';
    try {
      const res = await fetch(SUPABASE_URL + '/functions/v1/plantel-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: API_KEY },
        body: JSON.stringify({ action: 'refresh', criatorio: CRIATORIO, refresh_token: sess.refresh_token })
      });
      const data = await res.json();
      if (data && data.ok && data.session) {
        const merged = {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
          expires_at: data.session.expires_at,
          user: data.user || sess.user
        };
        saveSession(merged);
        return merged.access_token;
      }
      if (res.status === 401 || res.status === 403) saveSession(null);
    } catch {}
    return sess.access_token || '';
  }

  async function restFetch(pathWithQuery, opts) {
    const tok = await ensureFreshToken();
    if (!tok) throw new Error('Sessão expirada. Entre novamente com seu CPF e senha.');
    const o = Object.assign({ method: 'GET' }, opts || {});
    const headers = Object.assign({
      apikey: API_KEY,
      Authorization: 'Bearer ' + tok
    }, o.headers || {});
    if (o.body && typeof o.body === 'object' && !(o.body instanceof Blob) && !(o.body instanceof Uint8Array)) {
      headers['Content-Type'] = 'application/json';
      o.body = JSON.stringify(o.body);
    }
    const res = await fetch(SUPABASE_URL + '/rest/v1/' + pathWithQuery, Object.assign({}, o, { headers }));
    if (res.status === 204) return null;
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) {
      const msg = (json && (json.message || json.error || json.hint)) || ('Erro HTTP ' + res.status);
      throw new Error(msg);
    }
    return json;
  }

  async function signPathsBatch(paths) {
    const uniq = Array.from(new Set((paths || []).filter(Boolean)));
    const out = {};
    const need = [];
    const now = Date.now();
    for (const p of uniq) {
      const hit = _signedUrlCache.get(p);
      if (hit && hit.exp > now) out[p] = hit.url;
      else need.push(p);
    }
    if (!need.length) return out;
    const tok = await ensureFreshToken();
    if (!tok) return out;
    try {
      const res = await fetch(SUPABASE_URL + '/storage/v1/object/sign/' + BUCKET, {
        method: 'POST',
        headers: { apikey: API_KEY, Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresIn: 3600, paths: need })
      });
      if (!res.ok) return out;
      const arr = await res.json();
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (item && item.path && item.signedURL) {
            const full = item.signedURL.startsWith('http')
              ? item.signedURL
              : (SUPABASE_URL + '/storage/v1' + (item.signedURL.startsWith('/') ? '' : '/') + item.signedURL);
            _signedUrlCache.set(item.path, { url: full, exp: now + 50 * 60 * 1000 });
            out[item.path] = full;
          }
        }
      }
    } catch {}
    return out;
  }

  async function uploadStorageBlob(objectPath, blob) {
    const tok = await ensureFreshToken();
    if (!tok) throw new Error('Sessão expirada. Entre novamente.');
    const res = await fetch(SUPABASE_URL + '/storage/v1/object/' + BUCKET + '/' + objectPath, {
      method: 'POST',
      headers: {
        apikey: API_KEY,
        Authorization: 'Bearer ' + tok,
        'Content-Type': blob.type || 'image/jpeg',
        'x-upsert': 'true'
      },
      body: blob
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error('Falha no envio da foto (' + res.status + '): ' + txt.slice(0, 140));
    }
  }

  async function removeStoragePaths(paths) {
    const clean = (paths || []).filter(Boolean);
    if (!clean.length) return;
    const tok = await ensureFreshToken();
    if (!tok) return;
    await fetch(SUPABASE_URL + '/storage/v1/object/' + BUCKET, {
      method: 'DELETE',
      headers: { apikey: API_KEY, Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: clean })
    }).catch(() => {});
  }

  // ==================== Image compression helper (blocks HEIC / "data:,") ====================
  function loadImg(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => (img.naturalWidth > 0 ? resolve(img) : reject(new Error('Imagem vazia')));
      img.onerror = () => reject(new Error('Formato não suportado'));
      img.src = src;
    });
  }
  function canvasToJpegBlob(source, srcW, srcH, maxSide, quality) {
    return new Promise((resolve, reject) => {
      let w = srcW || 1, h = srcH || 1;
      if (w > maxSide || h > maxSide) {
        if (w >= h) { h = Math.max(1, Math.round((h * maxSide) / w)); w = maxSide; }
        else { w = Math.max(1, Math.round((w * maxSide) / h)); h = maxSide; }
      }
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(source, 0, 0, w, h);
      c.toBlob((b) => (b && b.size > 200 ? resolve(b) : reject(new Error('Falha ao codificar JPEG'))), 'image/jpeg', quality);
    });
  }
  async function compressToJpegBlobs(file) {
    const ftype = String(file.type || '').toLowerCase();
    const fname = String(file.name || '').toLowerCase();
    if (/heic|heif/.test(ftype) || /\.(heic|heif|raw|dng|cr2|nef)$/i.test(fname)) {
      throw new Error('Formato HEIC/RAW não suportado pelo navegador. Envie JPG/PNG ou tire a foto pela câmera.');
    }
    let src = null, w = 0, h = 0, objUrl = '';
    try {
      objUrl = URL.createObjectURL(file);
      const img = await loadImg(objUrl);
      src = img; w = img.naturalWidth; h = img.naturalHeight;
    } catch {
      if (typeof createImageBitmap === 'function') {
        try {
          const bmp = await createImageBitmap(file);
          src = bmp; w = bmp.width; h = bmp.height;
        } catch {}
      }
    }
    if (!src) {
      if (objUrl) try { URL.revokeObjectURL(objUrl); } catch {}
      throw new Error('Não foi possível abrir esta imagem (arquivo inválido ou formato não suportado). Use JPG/PNG ou câmera.');
    }
    try {
      let mainBlob = null;
      for (const side of [1280, 960, 720]) {
        try { mainBlob = await canvasToJpegBlob(src, w, h, side, 0.82); break; } catch {}
      }
      if (!mainBlob) throw new Error('Falha ao processar a imagem.');
      const thumbBlob = await canvasToJpegBlob(src, w, h, 360, 0.72);
      return { mainBlob, thumbBlob };
    } finally {
      if (objUrl) try { URL.revokeObjectURL(objUrl); } catch {}
      if (src && typeof src.close === 'function') try { src.close(); } catch {}
    }
  }

  // ==================== Auth & User Management ====================
  async function getAuthStatus() {
    let status = { hasUsers: false, hasMaster: false, userCount: 0 };
    try {
      const r = await callAuthFn({ action: 'status' }, false);
      if (r && r.ok) status = { hasUsers: !!r.hasUsers, hasMaster: !!r.hasMaster, userCount: Number(r.userCount || 0) };
    } catch {}
    const sess = loadSession();
    if (sess && sess.access_token && sess.user) {
      const tok = await ensureFreshToken();
      const freshSess = loadSession();
      if (tok && freshSess && freshSess.user) {
        return Object.assign({}, status, { loggedIn: true, user: freshSess.user });
      }
    }
    return Object.assign({}, status, { loggedIn: false, user: null });
  }

  async function registerUser({ nome, cpf, password, keepLoggedIn }) {
    const r = await callAuthFn({ action: 'register', nome, cpf, password }, false);
    if (r && r.ok && r.session) {
      saveSession({
        access_token: r.session.access_token,
        refresh_token: r.session.refresh_token,
        expires_at: r.session.expires_at,
        user: r.user
      });
      if (keepLoggedIn === false) saveSession(null);
      return { ok: true, user: r.user };
    }
    return r || { ok: false, error: 'Erro ao criar conta na nuvem.' };
  }

  async function loginUser({ cpf, password, keepLoggedIn }) {
    const r = await callAuthFn({ action: 'login', cpf, password }, false);
    if (r && r.ok && r.session) {
      saveSession({
        access_token: r.session.access_token,
        refresh_token: r.session.refresh_token,
        expires_at: r.session.expires_at,
        user: r.user
      });
      if (keepLoggedIn === false) {
        // Keep token for active tab session only
        try { global.localStorage.setItem(SESSION_KEY, JSON.stringify({
          access_token: r.session.access_token, refresh_token: r.session.refresh_token,
          expires_at: r.session.expires_at, user: r.user
        })); } catch {}
      }
      return { ok: true, user: r.user };
    }
    return r || { ok: false, error: 'Erro ao entrar na nuvem.' };
  }

  async function logoutUser() {
    saveSession(null);
    return { ok: true };
  }

  async function changePassword({ currentPassword, newPassword }) {
    return callAuthFn({ action: 'change_password', currentPassword, newPassword }, true);
  }

  async function deleteAccount({ password, wipeData }) {
    const r = await callAuthFn({ action: 'delete_self', password, wipeData: !!wipeData }, true);
    if (r && r.ok) saveSession(null);
    return r;
  }

  async function listUsers() {
    const rows = await restFetch('plantel_users?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&order=created_at.asc');
    return (rows || []).map((u) => ({
      cpf: u.cpf,
      cpfFormatted: base.formatCpf ? base.formatCpf(u.cpf) : u.cpf,
      nome: u.nome,
      role: u.role,
      active: u.active !== false,
      created_by: u.created_by || '',
      created_at: u.created_at ? new Date(u.created_at).getTime() : 0,
      last_login_at: u.last_login_at ? new Date(u.last_login_at).getTime() : 0,
      login_count: Number(u.login_count || 0)
    }));
  }

  async function listAccessLogs(_masterCpf, limit) {
    const lim = Math.min(200, Number(limit) || 80);
    const rows = await restFetch('plantel_access_logs?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&order=created_at.desc&limit=' + lim);
    return (rows || []).map((l) => ({
      id: l.id,
      cpf: l.cpf,
      cpfFormatted: base.formatCpf ? base.formatCpf(l.cpf) : l.cpf,
      nome: l.nome || '',
      role: l.role || '',
      event: l.event || '',
      detail: l.detail || '',
      created_at: l.created_at ? new Date(l.created_at).getTime() : 0
    }));
  }

  async function adminCreateUser({ nome, cpf, password, role }) {
    return callAuthFn({ action: 'admin_create_user', nome, cpf, password, role }, true);
  }
  async function adminSetUserActive({ targetCpf, active }) {
    return callAuthFn({ action: 'admin_set_active', targetCpf, active: !!active }, true);
  }
  async function adminSetUserRole({ targetCpf, role }) {
    return callAuthFn({ action: 'admin_set_role', targetCpf, role }, true);
  }
  async function adminResetUserPassword({ targetCpf, newPassword }) {
    return callAuthFn({ action: 'admin_reset_password', targetCpf, newPassword }, true);
  }
  async function adminDeleteUser({ targetCpf }) {
    return callAuthFn({ action: 'admin_delete_user', targetCpf }, true);
  }

  // ==================== Settings ====================
  const DEFAULT_PREFIX = CRIATORIO === 'stud-gb-gold' ? 'GBG-' : 'SAM-';
  function formatCodigo(prefix, seq) {
    return (prefix || DEFAULT_PREFIX) + String(Math.max(1, parseInt(seq, 10) || 1)).padStart(5, '0');
  }

  async function getSettings() {
    try {
      const rows = await restFetch('plantel_settings?criatorio=eq.' + encodeURIComponent(CRIATORIO));
      const map = {};
      (rows || []).forEach((r) => { map[r.key] = r.value; });
      const out = {
        default_raca: map.default_raca || 'Galo Mura',
        default_responsavel: map.default_responsavel || 'Alan',
        codigo_prefix: map.codigo_prefix != null ? map.codigo_prefix : DEFAULT_PREFIX,
        next_seq: map.next_seq || '1'
      };
      writeJsonCache(CACHE_SETTINGS_KEY, out);
      return out;
    } catch {
      return readJsonCache(CACHE_SETTINGS_KEY, {
        default_raca: 'Galo Mura', default_responsavel: 'Alan', codigo_prefix: DEFAULT_PREFIX, next_seq: '1'
      });
    }
  }

  async function saveSettings(data) {
    const entries = [
      { key: 'default_raca', value: str(data.default_raca) || 'Galo Mura' },
      { key: 'default_responsavel', value: str(data.default_responsavel) || 'Alan' },
      { key: 'codigo_prefix', value: data.codigo_prefix != null ? str(data.codigo_prefix) : DEFAULT_PREFIX },
      { key: 'next_seq', value: String(Math.max(1, parseInt(data.next_seq, 10) || 1)) }
    ];
    await restFetch('plantel_settings?on_conflict=criatorio,key', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates' },
      body: entries.map((e) => ({ criatorio: CRIATORIO, key: e.key, value: e.value, updated_at: new Date().toISOString() }))
    });
    return getSettings();
  }

  async function peekNextCodigo() {
    const s = await getSettings();
    return formatCodigo(s.codigo_prefix, s.next_seq);
  }

  // ==================== Birds CRUD ====================
  function normalizeBirdRow(row) {
    return Object.assign({}, row, {
      id: Number(row.id),
      situacao: row.situacao || 'Plantel',
      sanitario: Array.isArray(row.sanitario) ? row.sanitario : [],
      pesagens: Array.isArray(row.pesagens) ? row.pesagens : [],
      photo_count: Number(row.photo_count || 0),
      created_at: row.created_at ? new Date(row.created_at).getTime() : 0,
      updated_at: row.updated_at ? new Date(row.updated_at).getTime() : 0
    });
  }

  async function fetchAllBirds() {
    try {
      const rows = await restFetch('plantel_birds?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&order=updated_at.desc&limit=10000');
      const norm = (rows || []).map(normalizeBirdRow);
      writeJsonCache(CACHE_BIRDS_KEY, norm);
      return norm;
    } catch (e) {
      const cached = readJsonCache(CACHE_BIRDS_KEY, null);
      if (cached) return cached;
      throw e;
    }
  }

  async function hydrateThumbs(birds) {
    const ids = birds.filter((b) => b.photo_count > 0 || b.primary_photo_id).map((b) => b.id);
    if (!ids.length) return birds.map((b) => Object.assign({}, b, { thumb_url: '', primary_thumb: '' }));
    let fotos = [];
    try {
      fotos = await restFetch('plantel_fotos?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&bird_id=in.(' + ids.join(',') + ')&order=is_primary.desc,id.asc');
    } catch {}
    const byBird = new Map();
    const paths = [];
    for (const f of fotos || []) {
      const bid = Number(f.bird_id);
      if (!byBird.has(bid)) byBird.set(bid, f);
      if (f.thumb_path) paths.push(f.thumb_path);
    }
    const signed = await signPathsBatch(paths);
    return birds.map((b) => {
      const pf = byBird.get(Number(b.id));
      const tUrl = pf ? (signed[pf.thumb_path] || '') : '';
      return Object.assign({}, b, { thumb_url: tUrl, primary_thumb: pf ? String(pf.id) : '' });
    });
  }

  function applyFilter(list, params) {
    const p = params || {};
    const q = str(p.query).toLowerCase();
    const sit = str(p.situacao);
    const sexo = str(p.sexo);
    const raca = str(p.raca);
    const onlyPhoto = !!p.onlyWithPhotos;
    return list.filter((b) => {
      if (sit && sit !== 'Todos' && (b.situacao || 'Plantel') !== sit) return false;
      if (sexo && sexo !== 'Todos' && b.sexo !== sexo) return false;
      if (raca && raca !== 'Todos' && b.raca_linhagem !== raca) return false;
      if (onlyPhoto && !(b.photo_count > 0)) return false;
      if (q) {
        const hay = [b.codigo_ind, b.nome, b.anilha_dedo, b.raca_linhagem, b.cor_plumagem, b.pai_nome, b.mae_nome, b.observacoes].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function sortBirds(list, sortBy) {
    const arr = list.slice();
    if (sortBy === 'codigo') arr.sort((a, b) => str(a.codigo_ind).localeCompare(str(b.codigo_ind)));
    else if (sortBy === 'nome') arr.sort((a, b) => str(a.nome).localeCompare(str(b.nome)));
    else if (sortBy === 'nascimento') arr.sort((a, b) => str(b.nascimento).localeCompare(str(a.nascimento)));
    else arr.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
    return arr;
  }

  async function getDashboardStats() {
    const birds = await fetchAllBirds();
    let machos = 0, femeas = 0, totalPhotos = 0;
    const bySituacao = {};
    SITUACOES.forEach((s) => { bySituacao[s] = 0; });
    const racaMap = {};
    const vaccines = [];
    for (const b of birds) {
      if (b.sexo === 'Macho') machos++;
      else if (b.sexo === 'Fêmea') femeas++;
      totalPhotos += Number(b.photo_count || 0);
      const sit = b.situacao || 'Plantel';
      bySituacao[sit] = (bySituacao[sit] || 0) + 1;
      if (b.raca_linhagem) racaMap[b.raca_linhagem] = (racaMap[b.raca_linhagem] || 0) + 1;
      if (sit !== 'Óbito' && Array.isArray(b.sanitario)) {
        for (const s of b.sanitario) {
          if (s && str(s.prox_dose)) {
            vaccines.push({
              bird_id: b.id, nome: b.nome || '', codigo_ind: b.codigo_ind || '',
              anilha_dedo: b.anilha_dedo || '', procedimento: s.procedimento || '',
              produto_lote: s.produto_lote || '', prox_dose: s.prox_dose
            });
          }
        }
      }
    }
    vaccines.sort((a, b) => a.prox_dose.localeCompare(b.prox_dose));
    const topRacas = Object.keys(racaMap).map((r) => ({ raca: r, count: racaMap[r] })).sort((a, b) => b.count - a.count).slice(0, 10);
    const recentBirds = await hydrateThumbs(sortBirds(birds, 'updated').slice(0, 6));
    return { total: birds.length, machos, femeas, bySituacao, totalPhotos, topRacas, upcomingVaccines: vaccines.slice(0, 15), recentBirds };
  }

  async function listBirds(params) {
    const p = params || {};
    const all = await fetchAllBirds();
    const filtered = sortBirds(applyFilter(all, p), p.sortBy || 'updated');
    const offset = Math.max(0, p.offset || 0);
    const limit = Math.max(1, Math.min(200, p.limit || 50));
    const items = await hydrateThumbs(filtered.slice(offset, offset + limit));
    return { total: filtered.length, items };
  }

  async function countFilteredBirds(filter) {
    const all = await fetchAllBirds();
    return applyFilter(all, filter || {}).length;
  }

  async function getPhotosForBird(birdId) {
    const rows = await restFetch('plantel_fotos?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&bird_id=eq.' + Number(birdId) + '&order=is_primary.desc,id.asc');
    const paths = [];
    (rows || []).forEach((f) => { if (f.storage_path) paths.push(f.storage_path); if (f.thumb_path) paths.push(f.thumb_path); });
    const signed = await signPathsBatch(paths);
    return (rows || []).map((f) => ({
      id: Number(f.id),
      file_name: f.storage_path,
      thumb_name: f.thumb_path,
      caption: f.caption || '',
      is_primary: !!f.is_primary,
      created_at: f.created_at ? new Date(f.created_at).getTime() : 0,
      photo_url: signed[f.storage_path] || '',
      thumb_url: signed[f.thumb_path] || signed[f.storage_path] || ''
    }));
  }

  async function syncBirdPhotoMeta(birdId) {
    const rows = await restFetch('plantel_fotos?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&bird_id=eq.' + Number(birdId) + '&order=is_primary.desc,id.asc');
    const list = rows || [];
    const primary = list.find((f) => f.is_primary) || list[0] || null;
    await restFetch('plantel_birds?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&id=eq.' + Number(birdId), {
      method: 'PATCH',
      body: { photo_count: list.length, primary_photo_id: primary ? Number(primary.id) : null, updated_at: new Date().toISOString() }
    });
  }

  async function getBirdFull(id) {
    const rows = await restFetch('plantel_birds?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&id=eq.' + Number(id) + '&limit=1');
    if (!rows || !rows.length) return null;
    const b = normalizeBirdRow(rows[0]);
    const fotos = await getPhotosForBird(b.id);
    const filhosRows = await restFetch('plantel_birds?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&or=(pai_id.eq.' + b.id + ',mae_id.eq.' + b.id + ')&limit=100');
    const filhos = (filhosRows || []).map((x) => ({
      id: Number(x.id), codigo_ind: x.codigo_ind || '', nome: x.nome || '',
      sexo: x.sexo || '', raca_linhagem: x.raca_linhagem || '', situacao: x.situacao || 'Plantel', nascimento: x.nascimento || ''
    }));
    const primary = fotos.find((f) => f.is_primary) || fotos[0] || null;
    return Object.assign({}, b, {
      fotos, filhos, photo_count: fotos.length,
      primary_photo: primary ? String(primary.id) : '',
      primary_thumb: primary ? String(primary.id) : '',
      primary_photo_url: primary ? primary.photo_url : ''
    });
  }

  function birdPayloadFromData(data, codigo) {
    return {
      criatorio: CRIATORIO,
      codigo_ind: codigo,
      nome: str(data.nome),
      raca_linhagem: str(data.raca_linhagem) || 'Galo Mura',
      sexo: str(data.sexo),
      nascimento: str(data.nascimento),
      anilha_dedo: str(data.anilha_dedo),
      postura_eclosao: str(data.postura_eclosao),
      cor_plumagem: str(data.cor_plumagem),
      pai_id: data.pai_id ? Number(data.pai_id) : null,
      pai_nome: str(data.pai_nome),
      avo_pat_m: str(data.avo_pat_m),
      avo_pat_f: str(data.avo_pat_f),
      mae_id: data.mae_id ? Number(data.mae_id) : null,
      mae_nome: str(data.mae_nome),
      avo_mat_m: str(data.avo_mat_m),
      avo_mat_f: str(data.avo_mat_f),
      situacao: str(data.situacao) || 'Plantel',
      mov_data: str(data.mov_data),
      destino_comprador: str(data.destino_comprador),
      assinatura_resp: str(data.assinatura_resp),
      observacoes: str(data.observacoes),
      sanitario: Array.isArray(data.sanitario) ? data.sanitario : [],
      pesagens: Array.isArray(data.pesagens) ? data.pesagens : [],
      updated_at: new Date().toISOString()
    };
  }

  async function saveBird(data) {
    const id = Number(data.id) || 0;
    const settings = await getSettings();
    let codigo = str(data.codigo_ind);
    let bumped = false;
    if (!codigo) {
      codigo = formatCodigo(settings.codigo_prefix, settings.next_seq);
      bumped = true;
    }
    const payload = birdPayloadFromData(data, codigo);
    if (id > 0) {
      const updated = await restFetch('plantel_birds?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&id=eq.' + id, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: payload
      });
      if (!updated || !updated.length) return { ok: false, error: 'Ficha não encontrada ou sem permissão.' };
      return { ok: true, id: Number(updated[0].id), codigo_ind: updated[0].codigo_ind };
    }
    const inserted = await restFetch('plantel_birds', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: payload
    });
    if (bumped) {
      const nextNum = (parseInt(settings.next_seq, 10) || 1) + 1;
      await saveSettings(Object.assign({}, settings, { next_seq: String(nextNum) })).catch(() => {});
    }
    const row = Array.isArray(inserted) ? inserted[0] : inserted;
    return { ok: true, id: Number(row.id), codigo_ind: row.codigo_ind };
  }

  async function duplicateBird(id) {
    const orig = await getBirdFull(id);
    if (!orig) return { ok: false, error: 'Ficha não encontrada.' };
    const clone = Object.assign({}, orig, {
      id: 0, codigo_ind: '', anilha_dedo: '', nome: orig.nome ? (orig.nome + ' (Cópia)') : ''
    });
    return saveBird(clone);
  }

  async function bulkCreateNinhada(spec) {
    const qty = Math.max(1, Math.min(500, parseInt(spec.quantidade, 10) || 1));
    const settings = await getSettings();
    const startSeq = Math.max(1, parseInt(settings.next_seq, 10) || 1);
    const rows = [];
    for (let i = 0; i < qty; i++) {
      const codigo = formatCodigo(settings.codigo_prefix, startSeq + i);
      rows.push(birdPayloadFromData({
        nome: str(spec.nome_prefix) ? (str(spec.nome_prefix) + ' ' + (i + 1)) : '',
        raca_linhagem: str(spec.raca_linhagem) || settings.default_raca || 'Galo Mura',
        sexo: str(spec.sexo),
        nascimento: str(spec.nascimento),
        anilha_dedo: str(spec.anilha_prefix) ? (str(spec.anilha_prefix) + String(i + 1).padStart(2, '0')) : '',
        postura_eclosao: str(spec.postura_eclosao),
        cor_plumagem: str(spec.cor_plumagem),
        pai_id: spec.pai_id || null, pai_nome: str(spec.pai_nome),
        avo_pat_m: str(spec.avo_pat_m), avo_pat_f: str(spec.avo_pat_f),
        mae_id: spec.mae_id || null, mae_nome: str(spec.mae_nome),
        avo_mat_m: str(spec.avo_mat_m), avo_mat_f: str(spec.avo_mat_f),
        situacao: str(spec.situacao) || 'Plantel',
        assinatura_resp: str(spec.assinatura_resp) || settings.default_responsavel || 'Alan',
        observacoes: str(spec.observacoes)
      }, codigo));
    }
    await restFetch('plantel_birds', { method: 'POST', body: rows });
    await saveSettings(Object.assign({}, settings, { next_seq: String(startSeq + qty) })).catch(() => {});
    return { ok: true, count: qty };
  }

  async function deleteBird(id) {
    const fotos = await restFetch('plantel_fotos?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&bird_id=eq.' + Number(id)).catch(() => []);
    const paths = [];
    (fotos || []).forEach((f) => { if (f.storage_path) paths.push(f.storage_path); if (f.thumb_path) paths.push(f.thumb_path); });
    await removeStoragePaths(paths);
    await restFetch('plantel_birds?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&id=eq.' + Number(id), { method: 'DELETE' });
    return { ok: true };
  }

  async function searchParents(sexo, query) {
    const all = await fetchAllBirds();
    const q = str(query).toLowerCase();
    return all
      .filter((b) => (!sexo || b.sexo === sexo))
      .filter((b) => !q || [b.codigo_ind, b.nome, b.anilha_dedo, b.raca_linhagem].join(' ').toLowerCase().includes(q))
      .slice(0, 40)
      .map((b) => ({
        id: b.id, codigo_ind: b.codigo_ind, nome: b.nome, anilha_dedo: b.anilha_dedo,
        raca_linhagem: b.raca_linhagem, pai_nome: b.pai_nome, mae_nome: b.mae_nome
      }));
  }

  async function getDistinctRacas() {
    const all = await fetchAllBirds();
    return Array.from(new Set(all.map((b) => b.raca_linhagem).filter(Boolean))).sort();
  }

  // ==================== Photos (Supabase Private Storage) ====================
  async function addPhotoFiles(birdId, fileList) {
    const bid = Number(birdId);
    if (!bid || bid <= 0) throw new Error('Salve a ficha antes de adicionar fotos.');
    const files = Array.from(fileList || []);
    if (!files.length) return getPhotosForBird(bid);
    const existing = await getPhotosForBird(bid);
    let makePrimary = existing.length === 0;
    let added = 0, lastErr = null;
    for (const file of files) {
      try {
        const { mainBlob, thumbBlob } = await compressToJpegBlobs(file);
        const uid = Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        const mainPath = CRIATORIO + '/' + bid + '/' + uid + '.jpg';
        const thumbPath = CRIATORIO + '/' + bid + '/t_' + uid + '.jpg';
        await uploadStorageBlob(mainPath, mainBlob);
        await uploadStorageBlob(thumbPath, thumbBlob);
        await restFetch('plantel_fotos', {
          method: 'POST',
          body: { criatorio: CRIATORIO, bird_id: bid, storage_path: mainPath, thumb_path: thumbPath, caption: '', is_primary: makePrimary }
        });
        makePrimary = false;
        added++;
      } catch (err) {
        lastErr = err;
      }
    }
    await syncBirdPhotoMeta(bid);
    if (added === 0 && lastErr) throw lastErr;
    const list = await getPhotosForBird(bid);
    if (added > 0 && lastErr) list._warning = 'Alguma foto não pôde ser adicionada: ' + (lastErr.message || lastErr);
    return list;
  }

  async function setPrimaryPhoto(birdId, photoId) {
    const bid = Number(birdId), pid = Number(photoId);
    await restFetch('plantel_fotos?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&bird_id=eq.' + bid, {
      method: 'PATCH', body: { is_primary: false }
    });
    await restFetch('plantel_fotos?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&id=eq.' + pid, {
      method: 'PATCH', body: { is_primary: true }
    });
    await syncBirdPhotoMeta(bid);
    return getPhotosForBird(bid);
  }

  async function updatePhotoCaption(photoId, caption) {
    await restFetch('plantel_fotos?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&id=eq.' + Number(photoId), {
      method: 'PATCH', body: { caption: str(caption) }
    });
    return { ok: true };
  }

  async function deletePhoto(birdId, photoId) {
    const bid = Number(birdId), pid = Number(photoId);
    const rows = await restFetch('plantel_fotos?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&id=eq.' + pid + '&limit=1');
    if (rows && rows.length) {
      await removeStoragePaths([rows[0].storage_path, rows[0].thumb_path]);
    }
    await restFetch('plantel_fotos?criatorio=eq.' + encodeURIComponent(CRIATORIO) + '&id=eq.' + pid, { method: 'DELETE' });
    await syncBirdPhotoMeta(bid);
    return getPhotosForBird(bid);
  }

  // ==================== Export helpers (CSV & JSON from live cloud) ====================
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(() => { try { URL.revokeObjectURL(url); a.remove(); } catch {} }, 1000);
    return { ok: true, fileName: filename };
  }

  async function exportBookCsv(filter) {
    const all = applyFilter(await fetchAllBirds(), filter || {});
    const cols = ['codigo_ind', 'anilha_dedo', 'nome', 'raca_linhagem', 'sexo', 'nascimento', 'cor_plumagem', 'postura_eclosao', 'pai_nome', 'mae_nome', 'avo_pat_m', 'avo_pat_f', 'avo_mat_m', 'avo_mat_f', 'situacao', 'mov_data', 'destino_comprador', 'assinatura_resp', 'observacoes'];
    const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [cols.join(';')];
    all.forEach((b) => lines.push(cols.map((c) => esc(b[c])).join(';')));
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    return downloadBlob(blob, `${CRIATORIO}_planilha_${new Date().toISOString().slice(0, 10)}.csv`);
  }

  async function exportBackupJson() {
    const birds = await fetchAllBirds();
    const settings = await getSettings();
    const blob = new Blob([JSON.stringify({ app: CRIATORIO, exported_at: new Date().toISOString(), settings, birds }, null, 2)], { type: 'application/json' });
    return downloadBlob(blob, `${CRIATORIO}_backup_${new Date().toISOString().slice(0, 10)}.json`);
  }

  async function restoreBackupJsonFile(file) {
    const text = await file.text();
    const data = JSON.parse(text);
    const list = Array.isArray(data.birds) ? data.birds : [];
    let imported = 0;
    for (const b of list) {
      if (!b || !b.codigo_ind) continue;
      await restFetch('plantel_birds?on_conflict=criatorio,codigo_ind', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates' },
        body: birdPayloadFromData(b, b.codigo_ind)
      });
      imported++;
    }
    return { ok: true, imported };
  }

  // Override StudIosAdapter methods with live Supabase Cloud Sync
  global.StudIosAdapter = Object.assign({}, base, {
    __cloudEnabled: true,
    __criatorio: CRIATORIO,
    getAuthStatus,
    registerUser,
    loginUser,
    changePassword,
    logoutUser,
    deleteAccount,
    listUsers,
    listAccessLogs,
    adminCreateUser,
    adminSetUserActive,
    adminSetUserRole,
    adminResetUserPassword,
    adminDeleteUser,
    getDashboardStats,
    listBirds,
    getBirdFull,
    saveBird,
    duplicateBird,
    bulkCreateNinhada,
    deleteBird,
    searchParents,
    getDistinctRacas,
    getSettings,
    saveSettings,
    peekNextCodigo,
    countFilteredBirds,
    addPhotoFiles,
    setPrimaryPhoto,
    updatePhotoCaption,
    deletePhoto,
    exportBookCsv,
    exportBackupJson,
    restoreBackupJsonFile
  });
})(window);
