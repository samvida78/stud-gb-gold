/*
 * Stud GB Gold — iOS / PWA / Desktop Offline Adapter
 * Uses IndexedDB (10,000+ birds + JPEG Blobs), HTML5 Canvas -> Binary PDF 1.4,
 * and native iOS WKWebView Share Sheet (UIActivityViewController) or Web Share API.
 */
(function (global) {
  'use strict';

  const DB_NAME = 'StudGBGoldDB';
  const DB_VER = 4;
  const SITUACOES = ['Plantel', 'Venda', 'Empréstimo', 'Transferência', 'Óbito'];

  let _dbPromise = null;
  const _blobUrls = new Map();

  function openDb() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('birds')) {
          const bs = db.createObjectStore('birds', { keyPath: 'id', autoIncrement: true });
          bs.createIndex('codigo_ind', 'codigo_ind', { unique: false });
          bs.createIndex('situacao', 'situacao', { unique: false });
          bs.createIndex('sexo', 'sexo', { unique: false });
          bs.createIndex('raca_linhagem', 'raca_linhagem', { unique: false });
          bs.createIndex('updated_at', 'updated_at', { unique: false });
        }
        if (!db.objectStoreNames.contains('fotos')) {
          const fs = db.createObjectStore('fotos', { keyPath: 'id', autoIncrement: true });
          fs.createIndex('bird_id', 'bird_id', { unique: false });
        }
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('users')) {
          db.createObjectStore('users', { keyPath: 'cpf' });
        }
        if (!db.objectStoreNames.contains('access_logs')) {
          const ls = db.createObjectStore('access_logs', { keyPath: 'id', autoIncrement: true });
          ls.createIndex('created_at', 'created_at', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Erro ao abrir IndexedDB'));
    });
    return _dbPromise;
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Erro na transação IndexedDB'));
      tx.onabort = () => reject(tx.error || new Error('Transação cancelada'));
    });
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function getAllStore(db, storeName) {
    const tx = db.transaction(storeName, 'readonly');
    return reqToPromise(tx.objectStore(storeName).getAll());
  }

  function isValidBlob(b) {
    return typeof Blob !== 'undefined' && b instanceof Blob && b.size > 0;
  }

  function isValidImageDataUrl(u) {
    return typeof u === 'string' && /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]{80,}$/i.test(u);
  }

  function cacheBlobUrl(key, blob) {
    if (!isValidBlob(blob)) return '';
    if (_blobUrls.has(key)) return _blobUrls.get(key);
    try {
      const url = URL.createObjectURL(blob);
      _blobUrls.set(key, url);
      return url;
    } catch (_e) {
      return '';
    }
  }

  function formatCodigo(prefix, seq) {
    const n = String(Math.max(1, parseInt(seq, 10) || 1)).padStart(5, '0');
    return (prefix || 'GBG-') + n;
  }

  function str(v) {
    return v == null ? '' : String(v).trim();
  }

  async function getSettings() {
    const db = await openDb();
    const rows = await getAllStore(db, 'settings');
    const map = {};
    rows.forEach((r) => { map[r.key] = r.value; });
    return {
      codigo_prefix: map.codigo_prefix != null ? map.codigo_prefix : 'GBG-',
      next_seq: map.next_seq != null ? map.next_seq : '1',
      default_raca: map.default_raca || 'Galo Mura',
      default_responsavel: map.default_responsavel || '',
      criatorio_cidade: map.criatorio_cidade || '',
      criatorio_telefone: map.criatorio_telefone || ''
    };
  }

  async function saveSettings(data) {
    const db = await openDb();
    const tx = db.transaction('settings', 'readwrite');
    const st = tx.objectStore('settings');
    const entries = {
      codigo_prefix: data.codigo_prefix != null ? str(data.codigo_prefix) : 'GBG-',
      next_seq: String(Math.max(1, parseInt(data.next_seq, 10) || 1)),
      default_raca: str(data.default_raca) || 'Galo Mura',
      default_responsavel: str(data.default_responsavel),
      criatorio_cidade: str(data.criatorio_cidade),
      criatorio_telefone: str(data.criatorio_telefone)
    };
    Object.keys(entries).forEach((k) => st.put({ key: k, value: entries[k] }));
    await txDone(tx);
    return getSettings();
  }

  async function peekNextCodigo() {
    const s = await getSettings();
    return formatCodigo(s.codigo_prefix, s.next_seq);
  }

  function recordPhotoUrl(f) {
    if (!f) return '';
    if (isValidImageDataUrl(f.data_url)) return f.data_url;
    return cacheBlobUrl('p_' + f.id, f.blob);
  }

  function recordThumbUrl(f) {
    if (!f) return '';
    if (isValidImageDataUrl(f.thumb_url)) return f.thumb_url;
    if (isValidImageDataUrl(f.data_url)) return f.data_url;
    return cacheBlobUrl('t_' + f.id, f.thumb_blob || f.blob);
  }

  function recordToBlob(f) {
    if (!f) return null;
    if (isValidBlob(f.blob)) return f.blob;
    if (isValidImageDataUrl(f.data_url)) {
      const parts = String(f.data_url).split(',');
      if (parts.length === 2) {
        const mimeMatch = /data:([^;]+);/.exec(parts[0]);
        return base64ToBlob(parts[1], mimeMatch ? mimeMatch[1] : 'image/jpeg');
      }
    }
    return null;
  }

  async function getPhotosForBird(db, birdId) {
    const bid = Number(birdId);
    const tx = db.transaction('fotos', 'readonly');
    const idx = tx.objectStore('fotos').index('bird_id');
    const rawArr = await reqToPromise(idx.getAll(bid));
    rawArr.sort((a, b) => (b.is_primary ? 1 : 0) - (a.is_primary ? 1 : 0) || a.id - b.id);

    const healthy = [];
    const deadIds = [];
    let healedAny = false;

    for (const f of rawArr) {
      let hasMain = isValidImageDataUrl(f.data_url);
      let hasThumb = isValidImageDataUrl(f.thumb_url);

      // Self-heal legacy v1.2.0 Blob records into persistent Data URLs
      if (!hasMain && !hasThumb && isValidBlob(f.blob)) {
        try {
          const conv = await processPhotoFileToDataUrls(f.blob);
          f.data_url = conv.mainDataUrl;
          f.thumb_url = conv.thumbDataUrl;
          delete f.blob;
          delete f.thumb_blob;
          const uTx = db.transaction('fotos', 'readwrite');
          uTx.objectStore('fotos').put(f);
          await txDone(uTx);
          hasMain = isValidImageDataUrl(f.data_url);
          hasThumb = isValidImageDataUrl(f.thumb_url);
          healedAny = true;
        } catch (_e) {
          // Will be treated as unrenderable below
        }
      }

      if (!hasMain && !hasThumb) {
        deadIds.push(f.id);
        continue;
      }

      // If only one of data_url/thumb_url is valid, mirror it safely
      if (!hasMain && hasThumb) {
        f.data_url = f.thumb_url;
      } else if (hasMain && !hasThumb) {
        f.thumb_url = f.data_url;
      }

      healthy.push({
        id: f.id,
        file_name: String(f.id),
        thumb_name: 't_' + f.id,
        caption: f.caption || '',
        is_primary: !!f.is_primary,
        created_at: f.created_at || 0,
        photo_url: recordPhotoUrl(f),
        thumb_url: recordThumbUrl(f)
      });
    }

    if (deadIds.length > 0) {
      const dTx = db.transaction('fotos', 'readwrite');
      const dSt = dTx.objectStore('fotos');
      deadIds.forEach((did) => dSt.delete(did));
      await txDone(dTx);
      await syncBirdPhotosMeta(db, bid);
    } else if (healedAny) {
      await syncBirdPhotosMeta(db, bid);
    }

    if (healthy.length > 0 && !healthy.some((x) => x.is_primary)) {
      healthy[0].is_primary = true;
    }

    return healthy;
  }

  function applyFilter(list, filter) {
    if (!filter) return list;
    const q = str(filter.query).toLowerCase();
    const sit = str(filter.situacao);
    const sx = str(filter.sexo);
    const raca = str(filter.raca);

    return list.filter((b) => {
      if (sit && sit !== 'Todas' && (b.situacao || 'Plantel') !== sit) return false;
      if (sx && sx !== 'Todos' && (b.sexo || '') !== sx) return false;
      if (raca && raca !== 'Todas' && (b.raca_linhagem || '') !== raca) return false;
      if (q) {
        const hay = [
          b.nome, b.codigo_ind, b.anilha_dedo, b.raca_linhagem,
          b.pai_nome, b.mae_nome, b.destino_comprador, b.cor_plumagem
        ].join(' ').toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function sortBirds(list, sortBy) {
    const arr = list.slice();
    arr.sort((a, b) => {
      if (sortBy === 'nome') return (a.nome || '').localeCompare(b.nome || '');
      if (sortBy === 'codigo') return (a.codigo_ind || '').localeCompare(b.codigo_ind || '') || a.id - b.id;
      if (sortBy === 'codigo_desc') return (b.codigo_ind || '').localeCompare(a.codigo_ind || '') || b.id - a.id;
      if (sortBy === 'nascimento') return (b.nascimento || '').localeCompare(a.nascimento || '') || b.id - a.id;
      return (b.updated_at || 0) - (a.updated_at || 0) || b.id - a.id;
    });
    return arr;
  }

  async function hydrateThumbMap(db, items) {
    const out = [];
    for (const b of items) {
      let thumbUrl = '';
      let primaryPhotoId = b.primary_photo_id || null;
      let photoCount = b.photo_count || 0;

      if (primaryPhotoId) {
        const f = await reqToPromise(db.transaction('fotos', 'readonly').objectStore('fotos').get(primaryPhotoId));
        if (f) thumbUrl = recordThumbUrl(f);
      }
      if (!thumbUrl) {
        const arr = await reqToPromise(db.transaction('fotos', 'readonly').objectStore('fotos').index('bird_id').getAll(Number(b.id)));
        arr.sort((a, c) => (c.is_primary ? 1 : 0) - (a.is_primary ? 1 : 0) || a.id - c.id);
        let validCount = 0;
        for (const f of arr) {
          const cand = recordThumbUrl(f);
          if (cand) {
            validCount++;
            if (!thumbUrl) {
              thumbUrl = cand;
              primaryPhotoId = f.id;
            }
          }
        }
        if (arr.length > 0 || photoCount > 0) {
          photoCount = validCount;
        }
      }
      out.push(Object.assign({}, b, {
        situacao: b.situacao || 'Plantel',
        photo_count: photoCount,
        thumb_url: thumbUrl,
        primary_thumb: thumbUrl ? String(primaryPhotoId || '') : ''
      }));
    }
    return out;
  }

  async function getDashboardStats() {
    const db = await openDb();
    await ensureInitialPlantelSeed(db);
    const birds = await getAllStore(db, 'birds');
    const fotos = await getAllStore(db, 'fotos');

    let machos = 0, femeas = 0;
    const bySituacao = {};
    SITUACOES.forEach((s) => { bySituacao[s] = 0; });
    const racaMap = {};
    const vaccines = [];

    for (const b of birds) {
      if (b.sexo === 'Macho') machos++;
      else if (b.sexo === 'Fêmea') femeas++;
      const sit = b.situacao || 'Plantel';
      bySituacao[sit] = (bySituacao[sit] || 0) + 1;
      if (b.raca_linhagem) racaMap[b.raca_linhagem] = (racaMap[b.raca_linhagem] || 0) + 1;
      if (sit !== 'Óbito' && Array.isArray(b.sanitario)) {
        for (const s of b.sanitario) {
          if (s && str(s.prox_dose)) {
            vaccines.push({
              bird_id: b.id,
              nome: b.nome || '',
              codigo_ind: b.codigo_ind || '',
              anilha_dedo: b.anilha_dedo || '',
              procedimento: s.procedimento || '',
              produto_lote: s.produto_lote || '',
              prox_dose: s.prox_dose
            });
          }
        }
      }
    }

    vaccines.sort((a, b) => a.prox_dose.localeCompare(b.prox_dose));
    const topRacas = Object.keys(racaMap)
      .map((r) => ({ raca: r, count: racaMap[r] }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const recentRaw = sortBirds(birds, 'updated').slice(0, 6);
    const recentBirds = await hydrateThumbMap(db, recentRaw);

    return {
      total: birds.length,
      machos,
      femeas,
      bySituacao,
      totalPhotos: fotos.length,
      topRacas,
      upcomingVaccines: vaccines.slice(0, 15),
      recentBirds
    };
  }

  async function listBirds(params) {
    const db = await openDb();
    await ensureInitialPlantelSeed(db);
    const all = await getAllStore(db, 'birds');
    const filtered = sortBirds(applyFilter(all, params), params.sortBy || 'updated');
    const offset = Math.max(0, params.offset || 0);
    const limit = Math.max(1, Math.min(200, params.limit || 50));
    const slice = await hydrateThumbMap(db, filtered.slice(offset, offset + limit));
    return { total: filtered.length, items: slice };
  }

  async function getBirdFull(id) {
    const db = await openDb();
    const b = await reqToPromise(db.transaction('birds', 'readonly').objectStore('birds').get(Number(id)));
    if (!b) return null;
    const fotos = await getPhotosForBird(db, b.id);
    const all = await getAllStore(db, 'birds');
    const filhos = all
      .filter((x) => Number(x.pai_id) === Number(b.id) || Number(x.mae_id) === Number(b.id))
      .slice(0, 100)
      .map((x) => ({
        id: x.id,
        codigo_ind: x.codigo_ind || '',
        nome: x.nome || '',
        sexo: x.sexo || '',
        raca_linhagem: x.raca_linhagem || '',
        situacao: x.situacao || 'Plantel',
        nascimento: x.nascimento || ''
      }));
    const primary = fotos.find((f) => f.is_primary) || fotos[0] || null;
    return Object.assign({}, b, {
      situacao: b.situacao || 'Plantel',
      sanitario: Array.isArray(b.sanitario) ? b.sanitario : [],
      pesagens: Array.isArray(b.pesagens) ? b.pesagens : [],
      fotos,
      filhos,
      photo_count: fotos.length,
      primary_photo: primary ? String(primary.id) : '',
      primary_thumb: primary ? String(primary.id) : '',
      primary_photo_url: primary ? primary.photo_url : ''
    });
  }

  async function saveBird(data) {
    const db = await openDb();
    const now = Date.now();
    let id = Number(data.id) || 0;
    let existing = null;
    if (id > 0) {
      existing = await reqToPromise(db.transaction('birds', 'readonly').objectStore('birds').get(id));
    }

    let codigo = str(data.codigo_ind);
    const settings = await getSettings();
    let bumpSeq = false;
    if (!existing && !codigo) {
      codigo = formatCodigo(settings.codigo_prefix, settings.next_seq);
      bumpSeq = true;
    }

    const record = {
      codigo_ind: codigo,
      nome: str(data.nome),
      raca_linhagem: str(data.raca_linhagem),
      sexo: str(data.sexo),
      nascimento: str(data.nascimento),
      anilha_dedo: str(data.anilha_dedo),
      postura_eclosao: str(data.postura_eclosao),
      cor_plumagem: str(data.cor_plumagem),
      pai_id: Number(data.pai_id) > 0 ? Number(data.pai_id) : null,
      pai_nome: str(data.pai_nome),
      avo_pat_m: str(data.avo_pat_m),
      avo_pat_f: str(data.avo_pat_f),
      mae_id: Number(data.mae_id) > 0 ? Number(data.mae_id) : null,
      mae_nome: str(data.mae_nome),
      avo_mat_m: str(data.avo_mat_m),
      avo_mat_f: str(data.avo_mat_f),
      situacao: str(data.situacao) || 'Plantel',
      mov_data: str(data.mov_data),
      destino_comprador: str(data.destino_comprador),
      assinatura_resp: str(data.assinatura_resp),
      observacoes: str(data.observacoes),
      sanitario: Array.isArray(data.sanitario) ? data.sanitario.filter((r) => str(r.data) || str(r.procedimento) || str(r.produto_lote) || str(r.prox_dose)) : [],
      pesagens: Array.isArray(data.pesagens) ? data.pesagens.filter((r) => str(r.data) || str(r.peso_kg) || str(r.manejo)) : [],
      photo_count: existing ? (existing.photo_count || 0) : 0,
      primary_photo_id: existing ? (existing.primary_photo_id || null) : null,
      created_at: existing ? (existing.created_at || now) : now,
      updated_at: now
    };
    if (existing) record.id = existing.id;

    const tx = db.transaction(['birds', 'settings'], 'readwrite');
    const putReq = tx.objectStore('birds').put(record);
    if (bumpSeq) {
      tx.objectStore('settings').put({
        key: 'next_seq',
        value: String((parseInt(settings.next_seq, 10) || 1) + 1)
      });
    }
    await txDone(tx);
    const newId = putReq.result;
    return { ok: true, id: newId, codigo_ind: codigo };
  }

  async function duplicateBird(sourceId) {
    const src = await getBirdFull(sourceId);
    if (!src) throw new Error('Ficha de origem não encontrada.');
    const settings = await getSettings();
    return saveBird({
      raca_linhagem: src.raca_linhagem,
      nascimento: src.nascimento,
      postura_eclosao: src.postura_eclosao,
      pai_id: src.pai_id,
      pai_nome: src.pai_nome,
      avo_pat_m: src.avo_pat_m,
      avo_pat_f: src.avo_pat_f,
      mae_id: src.mae_id,
      mae_nome: src.mae_nome,
      avo_mat_m: src.avo_mat_m,
      avo_mat_f: src.avo_mat_f,
      situacao: 'Plantel',
      assinatura_resp: src.assinatura_resp || settings.default_responsavel
    });
  }

  async function bulkCreateNinhada(spec) {
    const count = parseInt(spec.count, 10) || 0;
    if (count < 1 || count > 500) throw new Error('Quantidade deve estar entre 1 e 500 aves.');
    const db = await openDb();
    const settings = await getSettings();
    const startSeq = parseInt(settings.next_seq, 10) || 1;
    const now = Date.now();
    const raca = str(spec.raca_linhagem) || settings.default_raca || 'Galo Mura';
    const resp = str(spec.assinatura_resp) || settings.default_responsavel || '';

    const tx = db.transaction(['birds', 'settings'], 'readwrite');
    const st = tx.objectStore('birds');
    let firstCodigo = '', lastCodigo = '';

    for (let i = 0; i < count; i++) {
      const codigo = formatCodigo(settings.codigo_prefix, startSeq + i);
      if (i === 0) firstCodigo = codigo;
      if (i === count - 1) lastCodigo = codigo;
      st.add({
        codigo_ind: codigo,
        nome: str(spec.nome_prefix) ? (str(spec.nome_prefix) + ' ' + (i + 1)) : '',
        raca_linhagem: raca,
        sexo: str(spec.sexo),
        nascimento: str(spec.nascimento),
        anilha_dedo: str(spec.anilha_prefix) ? (str(spec.anilha_prefix) + String(i + 1).padStart(2, '0')) : '',
        postura_eclosao: str(spec.postura_eclosao),
        cor_plumagem: str(spec.cor_plumagem),
        pai_id: null,
        pai_nome: str(spec.pai_nome),
        avo_pat_m: str(spec.avo_pat_m),
        avo_pat_f: str(spec.avo_pat_f),
        mae_id: null,
        mae_nome: str(spec.mae_nome),
        avo_mat_m: str(spec.avo_mat_m),
        avo_mat_f: str(spec.avo_mat_f),
        situacao: 'Plantel',
        mov_data: '',
        destino_comprador: '',
        assinatura_resp: resp,
        observacoes: str(spec.observacoes),
        sanitario: [],
        pesagens: [],
        photo_count: 0,
        primary_photo_id: null,
        created_at: now,
        updated_at: now + i
      });
    }
    tx.objectStore('settings').put({ key: 'next_seq', value: String(startSeq + count) });
    await txDone(tx);
    return { ok: true, created: count, firstCodigo, lastCodigo };
  }

  async function deleteBird(id) {
    const db = await openDb();
    const fotos = await getPhotosForBird(db, id);
    const tx = db.transaction(['birds', 'fotos'], 'readwrite');
    tx.objectStore('birds').delete(Number(id));
    for (const f of fotos) {
      tx.objectStore('fotos').delete(f.id);
    }
    await txDone(tx);
    return { ok: true };
  }

  async function searchParents(sexo, query) {
    const db = await openDb();
    const all = await getAllStore(db, 'birds');
    const q = str(query).toLowerCase();
    return all
      .filter((b) => (!sexo || !b.sexo || b.sexo === sexo))
      .filter((b) => !q || [b.nome, b.codigo_ind, b.anilha_dedo, b.raca_linhagem].join(' ').toLowerCase().indexOf(q) !== -1)
      .sort((a, b) => (a.sexo === sexo ? -1 : 1) - (b.sexo === sexo ? -1 : 1) || (b.updated_at || 0) - (a.updated_at || 0))
      .slice(0, 25);
  }

  async function getDistinctRacas() {
    const db = await openDb();
    const all = await getAllStore(db, 'birds');
    const set = new Set();
    all.forEach((b) => { if (str(b.raca_linhagem)) set.add(str(b.raca_linhagem)); });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }

  async function countFilteredBirds(filter) {
    const db = await openDb();
    const all = await getAllStore(db, 'birds');
    return applyFilter(all, filter).length;
  }

  async function syncBirdPhotosMeta(db, birdId) {
    const bid = Number(birdId);
    const bird = await reqToPromise(db.transaction('birds', 'readonly').objectStore('birds').get(bid));
    const fotos = await reqToPromise(db.transaction('fotos', 'readonly').objectStore('fotos').index('bird_id').getAll(bid));
    fotos.sort((a, b) => (b.is_primary ? 1 : 0) - (a.is_primary ? 1 : 0) || a.id - b.id);

    let needFixPrimary = false;
    if (fotos.length > 0 && !fotos[0].is_primary) {
      fotos[0].is_primary = true;
      needFixPrimary = true;
    }
    if (bird) {
      bird.photo_count = fotos.length;
      bird.primary_photo_id = fotos.length > 0 ? fotos[0].id : null;
      bird.updated_at = Date.now();
    }

    const tx = db.transaction(['birds', 'fotos'], 'readwrite');
    if (needFixPrimary) {
      tx.objectStore('fotos').put(fotos[0]);
    }
    if (bird) {
      tx.objectStore('birds').put(bird);
    }
    await txDone(tx);
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(fr.error || new Error('Não foi possível ler o arquivo de foto.'));
      fr.readAsDataURL(file);
    });
  }

  function loadImageFromSrc(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Formato de imagem não suportado pelo navegador.'));
      img.src = src;
    });
  }

  function verifyRenderableDataUrl(dataUrl) {
    return new Promise((resolve) => {
      if (!isValidImageDataUrl(dataUrl)) return resolve(false);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; resolve(false); }
      }, 8000);
      const img = new Image();
      img.onload = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve((img.naturalWidth || img.width || 0) > 0 && (img.naturalHeight || img.height || 0) > 0);
        }
      };
      img.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
      };
      img.src = dataUrl;
    });
  }

  function drawScaledToCanvas(source, origW, origH, maxSide) {
    let w = origW || 1;
    let h = origH || 1;
    const longest = Math.max(w, h);
    if (longest > maxSide) {
      const ratio = maxSide / longest;
      w = Math.max(1, Math.round(w * ratio));
      h = Math.max(1, Math.round(h * ratio));
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D indisponível.');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(source, 0, 0, w, h);
    return canvas;
  }

  async function encodeSourceWithFallback(source, origW, origH) {
    if (!origW || !origH || origW <= 0 || origH <= 0) return null;
    const sides = [1280, 960, 720];
    for (const maxSide of sides) {
      try {
        const mainCanvas = drawScaledToCanvas(source, origW, origH, maxSide);
        const thumbCanvas = drawScaledToCanvas(mainCanvas, mainCanvas.width, mainCanvas.height, 320);
        const mainDataUrl = mainCanvas.toDataURL('image/jpeg', 0.82);
        const thumbDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.74);
        mainCanvas.width = 0; mainCanvas.height = 0;
        thumbCanvas.width = 0; thumbCanvas.height = 0;
        if (isValidImageDataUrl(mainDataUrl) && isValidImageDataUrl(thumbDataUrl)) {
          const ok = await verifyRenderableDataUrl(mainDataUrl);
          if (ok) return { mainDataUrl, thumbDataUrl };
        }
      } catch (_e) {
        // Try smaller canvas dimensions
      }
    }
    return null;
  }

  async function processPhotoFileToDataUrls(file) {
    if (!file || (typeof file.size === 'number' && file.size <= 0)) {
      throw new Error('Arquivo de imagem vazio.');
    }

    // Reject explicitly unsupported formats early if browser can't decode them
    const fileType = String(file.type || '').toLowerCase();

    // 1. Preferred on mobile: ObjectURL + <img> (lowest RAM, native EXIF orientation)
    let objUrl = '';
    try {
      objUrl = URL.createObjectURL(file);
      const img = await loadImageFromSrc(objUrl);
      const encoded = await encodeSourceWithFallback(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
      if (encoded) return encoded;
    } catch (_e) {
      // Try next decoder
    } finally {
      if (objUrl) {
        try { URL.revokeObjectURL(objUrl); } catch (_r) {}
      }
    }

    // 2. createImageBitmap fallback
    if (typeof createImageBitmap === 'function') {
      let bmp = null;
      try {
        bmp = await createImageBitmap(file);
        const encoded = await encodeSourceWithFallback(bmp, bmp.width, bmp.height);
        if (encoded) return encoded;
      } catch (_e) {
        // Try next decoder
      } finally {
        if (bmp && typeof bmp.close === 'function') {
          try { bmp.close(); } catch (_c) {}
        }
      }
    }

    // 3. FileReader -> Image -> Canvas fallback
    let rawDataUrl = '';
    try {
      rawDataUrl = await readFileAsDataUrl(file);
      const img = await loadImageFromSrc(rawDataUrl);
      const encoded = await encodeSourceWithFallback(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
      if (encoded) return encoded;
    } catch (_e) {
      // Fall through to strict safe pass-through check
    }

    // 4. Safe pass-through ONLY if format is browser-renderable (never HEIC/HEIF/RAW/"data:,")
    const isHeic = /heic|heif/.test(fileType) || /^data:image\/(heic|heif)/i.test(rawDataUrl);
    if (!isHeic && file.size <= 3 * 1024 * 1024 && isValidImageDataUrl(rawDataUrl)) {
      const renderable = await verifyRenderableDataUrl(rawDataUrl);
      if (renderable) {
        return { mainDataUrl: rawDataUrl, thumbDataUrl: rawDataUrl };
      }
    }

    throw new Error('Não foi possível carregar esta imagem (formato não suportado pelo navegador, como HEIC/RAW, ou arquivo corrompido). Use JPG/PNG ou tire uma foto pela câmera.');
  }

  async function addPhotoFiles(birdId, fileList) {
    const db = await openDb();
    const bid = Number(birdId);
    if (!bid || bid <= 0) throw new Error('Salve a ficha antes de adicionar fotos.');
    const files = Array.from(fileList || []);
    if (!files.length) return getPhotosForBird(db, bid);
    const existing = await getPhotosForBird(db, bid);
    let makePrimary = existing.length === 0;
    let added = 0;
    let lastErr = null;

    for (const file of files) {
      try {
        const { mainDataUrl, thumbDataUrl } = await processPhotoFileToDataUrls(file);
        if (!isValidImageDataUrl(mainDataUrl) || !isValidImageDataUrl(thumbDataUrl)) {
          throw new Error('Falha ao validar a imagem gerada.');
        }
        const tx = db.transaction('fotos', 'readwrite');
        tx.objectStore('fotos').add({
          bird_id: bid,
          data_url: mainDataUrl,
          thumb_url: thumbDataUrl,
          caption: '',
          is_primary: makePrimary,
          created_at: Date.now()
        });
        await txDone(tx);
        makePrimary = false;
        added++;
      } catch (err) {
        lastErr = err;
      }
    }
    await syncBirdPhotosMeta(db, bid);
    if (added === 0 && lastErr) {
      throw lastErr;
    }
    const list = await getPhotosForBird(db, bid);
    if (added > 0 && lastErr) {
      // Partial success: attach warning info via array property without breaking callers
      list._warning = 'Alguma foto não pôde ser adicionada: ' + (lastErr.message || lastErr);
    }
    return list;
  }

  async function setPrimaryPhoto(birdId, photoId) {
    const db = await openDb();
    const bid = Number(birdId);
    const pid = Number(photoId);
    const arr = await reqToPromise(db.transaction('fotos', 'readonly').objectStore('fotos').index('bird_id').getAll(bid));
    const tx = db.transaction('fotos', 'readwrite');
    const st = tx.objectStore('fotos');
    arr.forEach((f) => {
      f.is_primary = (Number(f.id) === pid);
      st.put(f);
    });
    await txDone(tx);
    await syncBirdPhotosMeta(db, bid);
    return getPhotosForBird(db, bid);
  }

  async function updatePhotoCaption(photoId, caption) {
    const db = await openDb();
    const pid = Number(photoId);
    const f = await reqToPromise(db.transaction('fotos', 'readonly').objectStore('fotos').get(pid));
    if (f) {
      f.caption = str(caption);
      const tx = db.transaction('fotos', 'readwrite');
      tx.objectStore('fotos').put(f);
      await txDone(tx);
    }
    return { ok: true };
  }

  async function deletePhoto(birdId, photoId) {
    const db = await openDb();
    const tx = db.transaction('fotos', 'readwrite');
    tx.objectStore('fotos').delete(Number(photoId));
    await txDone(tx);
    await syncBirdPhotosMeta(db, birdId);
    return getPhotosForBird(db, birdId);
  }

  function formatBirdWhatsAppText(bird) {
    const lines = [
      '*STUD GB GOLD — FICHA DE PEDIGREE*',
      '_Plantel Galo Mura_',
      '',
      '*1. IDENTIFICAÇÃO E NINHADA*'
    ];
    const push = (l, v) => { if (str(v)) lines.push(l + ': ' + str(v)); };
    push('Nome', bird.nome);
    push('Código Ind.', bird.codigo_ind);
    push('Raça/Linhagem', bird.raca_linhagem);
    push('Sexo', bird.sexo);
    push('Anilha/Dedo', bird.anilha_dedo);
    push('Nascimento', bird.nascimento);
    push('Postura/Eclosão', bird.postura_eclosao);
    push('Cor/Plumagem', bird.cor_plumagem);

    lines.push('', '*2. GENEALOGIA*');
    push('PAI', bird.pai_nome);
    push('  Avô Pat.', bird.avo_pat_m);
    push('  Avó Pat.', bird.avo_pat_f);
    push('MÃE', bird.mae_nome);
    push('  Avô Mat.', bird.avo_mat_m);
    push('  Avó Mat.', bird.avo_mat_f);

    if (bird.sanitario && bird.sanitario.length) {
      lines.push('', '*3. CONTROLE SANITÁRIO E VACINAÇÃO*');
      bird.sanitario.forEach((r) => {
        let ln = '• ' + (r.data || '-') + ' | ' + (r.procedimento || '');
        if (r.produto_lote) ln += ' (' + r.produto_lote + ')';
        if (r.prox_dose) ln += ' → Próx: ' + r.prox_dose;
        lines.push(ln);
      });
    }

    if (bird.pesagens && bird.pesagens.length) {
      lines.push('', '*4. PESAGEM E ACOMPANHAMENTO*');
      bird.pesagens.forEach((r) => {
        let ln = '• ' + (r.data || '-') + ' | ' + (r.peso_kg || '') + ' kg';
        if (r.manejo) ln += ' — ' + r.manejo;
        lines.push(ln);
      });
    }

    lines.push('', '*5. MOVIMENTAÇÃO*');
    push('Situação', bird.situacao || 'Plantel');
    push('Data', bird.mov_data);
    push('Destino/Comprador', bird.destino_comprador);
    push('Responsável', bird.assinatura_resp);
    push('Obs.', bird.observacoes);
    if (bird.photo_count > 0) lines.push('', 'Fotos na ficha: ' + bird.photo_count);
    lines.push('_Stud GB Gold • Livro de Registro_');
    return lines.join('\n');
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => {
        const res = String(fr.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  function base64ToBlob(b64, mime) {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  async function shareBlobOrDownload(blob, fileName, mimeType, text, target) {
    // 1. Native iOS Swift WKWebView bridge (opens native UIActivityViewController)
    if (global.webkit && global.webkit.messageHandlers && global.webkit.messageHandlers.studIos && target !== 'text_only') {
      const b64 = await blobToBase64(blob);
      global.webkit.messageHandlers.studIos.postMessage({
        action: 'shareFile',
        base64: b64,
        fileName,
        mimeType,
        text: text || ''
      });
      return { ok: true, message: 'Abrindo compartilhamento do iOS...' };
    }

    // 2. Web Share API with files (iPhone Safari / PWA)
    if (target !== 'downloads' && navigator.share && navigator.canShare) {
      try {
        const file = new File([blob], fileName, { type: mimeType });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: fileName, text: text || '' });
          return { ok: true, message: 'Compartilhamento aberto!' };
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return { ok: true, message: 'Envio cancelado.' };
      }
    }

    // 3. Fallback download
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1500);
    return { ok: true, message: 'Arquivo baixado: ' + fileName };
  }

  async function shareTextWhatsApp(text, phoneOptional) {
    const digits = String(phoneOptional || '').replace(/\D/g, '');
    if (digits.length >= 8) {
      const normalized = (digits.length <= 11 && !digits.startsWith('55')) ? ('55' + digits) : digits;
      const url = 'https://wa.me/' + normalized + '?text=' + encodeURIComponent(text);
      window.open(url, '_blank');
      return { ok: true, message: 'Abrindo WhatsApp...' };
    }
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Stud GB Gold', text });
        return { ok: true, message: 'Compartilhado!' };
      } catch (err) {
        if (err && err.name === 'AbortError') return { ok: true, message: 'Cancelado.' };
      }
    }
    window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank');
    return { ok: true, message: 'Abrindo WhatsApp...' };
  }

  // ==================== Pure JS Binary PDF 1.4 Generator ====================
  function concatUint8(chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }

  function ascii(s) {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0x7f;
    return out;
  }

  function buildPdfBlobFromPages(pages) {
    // pages: [{ jpegBytes: Uint8Array, imgW, imgH, ptW, ptH }]
    const objects = []; // 1-indexed via objects[id - 1]
    const pushObj = (parts) => {
      objects.push(parts);
      return objects.length;
    };

    const catalogId = pushObj([]);
    const pagesId = pushObj([]);
    const pageIds = [];

    for (const pg of pages) {
      const imgId = pushObj([
        ascii(`<< /Type /XObject /Subtype /Image /Width ${pg.imgW} /Height ${pg.imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pg.jpegBytes.length} >>\nstream\n`),
        pg.jpegBytes,
        ascii('\nendstream')
      ]);
      const contentStr = `q ${pg.ptW} 0 0 ${pg.ptH} 0 0 cm /Im0 Do Q\n`;
      const contentBytes = ascii(contentStr);
      const contentId = pushObj([
        ascii(`<< /Length ${contentBytes.length} >>\nstream\n`),
        contentBytes,
        ascii('endstream')
      ]);
      const pageId = pushObj([
        ascii(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pg.ptW} ${pg.ptH}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`)
      ]);
      pageIds.push(pageId);
    }

    objects[catalogId - 1] = [ascii(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`)];
    objects[pagesId - 1] = [ascii(`<< /Type /Pages /Kids [${pageIds.map((id) => id + ' 0 R').join(' ')}] /Count ${pageIds.length} >>`)];

    const parts = [ascii('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')];
    const offsets = [0];
    let pos = parts[0].length;

    for (let i = 0; i < objects.length; i++) {
      offsets.push(pos);
      const head = ascii(`${i + 1} 0 obj\n`);
      const tail = ascii('\nendobj\n');
      parts.push(head);
      pos += head.length;
      for (const seg of objects[i]) {
        parts.push(seg);
        pos += seg.length;
      }
      parts.push(tail);
      pos += tail.length;
    }

    const xrefPos = pos;
    const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
    for (let i = 1; i <= objects.length; i++) {
      xrefLines.push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    }
    const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    parts.push(ascii(xrefLines.join('') + trailer));
    return new Blob([concatUint8(parts)], { type: 'application/pdf' });
  }

  function loadImage(src) {
    return new Promise((resolve) => {
      if (!src) return resolve(null);
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  function canvasToJpegBytes(canvas, quality) {
    const dataUrl = canvas.toDataURL('image/jpeg', quality || 0.86);
    const b64 = dataUrl.split(',')[1];
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function drawDoubleGoldBorderCanvas(ctx, x, y, w, h) {
    ctx.strokeStyle = '#C5A028';
    ctx.lineWidth = 3.2;
    ctx.strokeRect(x, y, w, h);
    ctx.lineWidth = 1.2;
    ctx.strokeRect(x + 8, y + 8, w - 16, h - 16);
  }

  function drawFieldCanvas(ctx, label, value, x, y, w) {
    ctx.font = 'bold 17px -apple-system, Helvetica, Arial, sans-serif';
    ctx.fillStyle = '#0B192C';
    ctx.fillText(label, x, y);
    const lw = ctx.measureText(label).width + 10;
    ctx.strokeStyle = '#73767D';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(x + lw, y + 6);
    ctx.lineTo(x + w, y + 6);
    ctx.stroke();
    if (value) {
      ctx.font = '17px -apple-system, Helvetica, Arial, sans-serif';
      ctx.fillStyle = '#181C22';
      let t = String(value);
      while (t.length > 0 && ctx.measureText(t).width > (w - lw - 8)) t = t.slice(0, -1);
      ctx.fillText(t, x + lw + 5, y);
    }
  }

  function drawCheckCanvas(ctx, x, y, label, checked) {
    const box = 17;
    const top = y - box + 2;
    if (checked) {
      ctx.fillStyle = '#0B192C';
      ctx.fillRect(x, top, box, box);
      ctx.strokeStyle = '#D4AF37';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(x + 3.5, top + 9);
      ctx.lineTo(x + 7.2, top + 13.5);
      ctx.lineTo(x + 13.5, top + 4);
      ctx.stroke();
    } else {
      ctx.strokeStyle = '#73767D';
      ctx.lineWidth = 1.6;
      ctx.strokeRect(x, top, box, box);
    }
    ctx.font = (checked ? 'bold ' : '') + '17px -apple-system, Helvetica, Arial, sans-serif';
    ctx.fillStyle = '#181C22';
    ctx.fillText(label, x + box + 8, y);
    return x + box + 8 + ctx.measureText(label).width;
  }

  async function renderFichaCanvas(bird, logoImg, includePhotos) {
    const W = 1190, H = 1684; // 2x A4 595x842
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, W, H);
    drawDoubleGoldBorderCanvas(ctx, 36, 36, W - 72, H - 72);

    const lx = 76, rx = W - 76, cw = rx - lx, cx = W / 2;

    let photoDrawn = false;
    if (includePhotos && bird.primary_photo_url) {
      const pImg = await loadImage(bird.primary_photo_url);
      if (pImg) {
        const fx = rx - 172, fy = 68, fw = 172, fh = 172;
        ctx.fillStyle = '#F4F1EA';
        ctx.fillRect(fx, fy, fw, fh);
        const ratio = pImg.width / pImg.height;
        let sx = 0, sy = 0, sw = pImg.width, sh = pImg.height;
        if (ratio > 1) { sw = sh; sx = (pImg.width - sw) / 2; }
        else { sh = sw; sy = (pImg.height - sh) / 2; }
        ctx.drawImage(pImg, sx, sy, sw, sh, fx, fy, fw, fh);
        ctx.strokeStyle = '#C5A028';
        ctx.lineWidth = 3;
        ctx.strokeRect(fx, fy, fw, fh);
        photoDrawn = true;
      }
    }

    const headCx = photoDrawn ? cx - 22 : cx;
    let y = 66;
    if (logoImg) {
      ctx.drawImage(logoImg, headCx - 62, y, 124, 124);
    }
    y += 162;
    ctx.textAlign = 'center';
    ctx.font = 'bold 38px Georgia, serif';
    ctx.fillStyle = '#0B192C';
    ctx.fillText('STUD GB GOLD', headCx, y);
    y += 30;
    ctx.font = 'bold 18px -apple-system, Helvetica, Arial, sans-serif';
    ctx.fillStyle = '#4B5462';
    ctx.fillText('FICHA DE PEDIGREE E CONTROLE DE PLANTEL', headCx, y);
    ctx.textAlign = 'left';
    y += 44;

    const section = (title) => {
      ctx.font = 'bold 20px -apple-system, Helvetica, Arial, sans-serif';
      ctx.fillStyle = '#0B192C';
      ctx.fillText(title, lx, y);
      ctx.strokeStyle = '#C5A028';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(lx, y + 9);
      ctx.lineTo(rx, y + 9);
      ctx.stroke();
      y += 48;
    };

    const colW = (cw - 40) / 2;
    const c2 = lx + colW + 40;

    section('1. IDENTIFICAÇÃO E NINHADA');
    drawFieldCanvas(ctx, 'Nome:', bird.nome, lx, y, colW);
    drawFieldCanvas(ctx, 'Raça/Linhagem:', bird.raca_linhagem, c2, y, colW);
    y += 48;
    ctx.font = 'bold 17px -apple-system, Helvetica, Arial, sans-serif';
    ctx.fillStyle = '#0B192C';
    ctx.fillText('Sexo:', lx, y);
    let sxp = lx + ctx.measureText('Sexo:').width + 20;
    sxp = drawCheckCanvas(ctx, sxp, y, 'Macho', bird.sexo === 'Macho');
    drawCheckCanvas(ctx, sxp + 24, y, 'Fêmea', bird.sexo === 'Fêmea');
    drawFieldCanvas(ctx, 'Nasc.:', bird.nascimento, c2, y, colW);
    y += 48;
    drawFieldCanvas(ctx, 'Anilha/Dedo:', bird.anilha_dedo, lx, y, colW);
    drawFieldCanvas(ctx, 'Código Ind.:', bird.codigo_ind, c2, y, colW);
    y += 48;
    drawFieldCanvas(ctx, 'Postura/Eclosão:', bird.postura_eclosao, lx, y, colW);
    drawFieldCanvas(ctx, 'Cor/Plumagem:', bird.cor_plumagem, c2, y, colW);
    y += 46;

    section('2. GENEALOGIA');
    const gy = y;
    ctx.strokeStyle = '#C5A028';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(lx + colW, gy - 12);
    ctx.lineTo(lx + colW, gy + 150);
    ctx.stroke();
    drawFieldCanvas(ctx, 'PAI:', bird.pai_nome, lx, gy + 22, colW - 18);
    drawFieldCanvas(ctx, 'Avô Pat.:', bird.avo_pat_m, lx + colW + 20, gy, cw - colW - 20);
    drawFieldCanvas(ctx, 'Avó Pat.:', bird.avo_pat_f, lx + colW + 20, gy + 42, cw - colW - 20);
    drawFieldCanvas(ctx, 'MÃE:', bird.mae_nome, lx, gy + 112, colW - 18);
    drawFieldCanvas(ctx, 'Avô Mat.:', bird.avo_mat_m, lx + colW + 20, gy + 92, cw - colW - 20);
    drawFieldCanvas(ctx, 'Avó Mat.:', bird.avo_mat_f, lx + colW + 20, gy + 134, cw - colW - 20);
    y = gy + 178;

    const drawTable = (widths, headers, rows, keys, minRows) => {
      const hH = 42, rH = 42;
      ctx.fillStyle = '#F4F1EA';
      ctx.fillRect(lx, y, cw, hH);
      let tx = lx;
      ctx.strokeStyle = '#BAB4A6';
      ctx.lineWidth = 1.5;
      ctx.font = 'bold 16.5px -apple-system, Helvetica, Arial, sans-serif';
      for (let i = 0; i < widths.length; i++) {
        ctx.strokeRect(tx, y, widths[i], hH);
        ctx.fillStyle = '#0B192C';
        ctx.fillText(headers[i], tx + 10, y + 27);
        tx += widths[i];
      }
      y += hH;
      const count = Math.max(minRows, Math.min(7, (rows || []).length));
      ctx.font = '16px -apple-system, Helvetica, Arial, sans-serif';
      for (let r = 0; r < count; r++) {
        const obj = (rows && rows[r]) || null;
        tx = lx;
        for (let i = 0; i < widths.length; i++) {
          ctx.strokeRect(tx, y, widths[i], rH);
          if (obj && obj[keys[i]]) {
            ctx.fillStyle = '#181C22';
            let txt = String(obj[keys[i]]);
            while (txt.length > 0 && ctx.measureText(txt).width > widths[i] - 18) txt = txt.slice(0, -1);
            ctx.fillText(txt, tx + 9, y + 27);
          }
          tx += widths[i];
        }
        y += rH;
      }
    };

    section('3. CONTROLE SANITÁRIO E VACINAÇÃO');
    y -= 24;
    drawTable(
      [cw * 0.16, cw * 0.38, cw * 0.28, cw * 0.18],
      ['Data', 'Procedimento / Vacina', 'Produto / Lote', 'Próx. Dose'],
      bird.sanitario,
      ['data', 'procedimento', 'produto_lote', 'prox_dose'],
      4
    );
    y += 38;

    section('4. PESAGEM E ACOMPANHAMENTO');
    y -= 24;
    drawTable(
      [cw * 0.16, cw * 0.19, cw * 0.65],
      ['Data', 'Peso (Kg)', 'Manejo / Observações'],
      bird.pesagens,
      ['data', 'peso_kg', 'manejo'],
      4
    );
    y += 38;

    section('5. MOVIMENTAÇÃO E OBSERVAÇÕES');
    ctx.font = 'bold 17px -apple-system, Helvetica, Arial, sans-serif';
    ctx.fillStyle = '#0B192C';
    ctx.fillText('Situação:', lx, y);
    let stx = lx + ctx.measureText('Situação:').width + 20;
    const sit = bird.situacao || 'Plantel';
    for (const opt of SITUACOES) {
      stx = drawCheckCanvas(ctx, stx, y, opt, sit === opt) + 20;
    }
    y += 48;
    drawFieldCanvas(ctx, 'Data:', bird.mov_data, lx, y, cw * 0.32);
    drawFieldCanvas(ctx, 'Destino / Comprador:', bird.destino_comprador, lx + cw * 0.36, y, cw * 0.64);
    y += 48;
    drawFieldCanvas(ctx, 'Assinatura do Responsável:', bird.assinatura_resp, lx, y, cw);
    y += 48;
    drawFieldCanvas(ctx, 'Observações Adicionais:', bird.observacoes, lx, y, cw);

    // Footer
    ctx.strokeStyle = '#C5A028';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(lx, H - 72);
    ctx.lineTo(rx, H - 72);
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.font = 'bold 15px -apple-system, Helvetica, Arial, sans-serif';
    ctx.fillStyle = '#9A7B1C';
    ctx.fillText('STUD GB GOLD • LIVRO DE REGISTRO INDIVIDUAL DE PLANTEL', cx, H - 50);

    return canvas;
  }

  async function renderPhotoGalleryCanvas(bird, slice, logoImg, pageLabel) {
    const W = 1190, H = 1684;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, W, H);
    drawDoubleGoldBorderCanvas(ctx, 36, 36, W - 72, H - 72);
    if (logoImg) ctx.drawImage(logoImg, 84, 68, 80, 80);
    ctx.font = 'bold 30px Georgia, serif';
    ctx.fillStyle = '#0B192C';
    ctx.fillText('REGISTRO FOTOGRÁFICO', 188, 104);
    ctx.font = 'bold 20px -apple-system, Helvetica, Arial, sans-serif';
    ctx.fillStyle = '#9A7B1C';
    ctx.fillText((bird.nome || 'Ave') + (bird.codigo_ind ? ' (' + bird.codigo_ind + ')' : ''), 188, 136);
    ctx.strokeStyle = '#C5A028';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(76, 168);
    ctx.lineTo(W - 76, 168);
    ctx.stroke();

    const gap = 36, cellW = (W - 152 - gap) / 2, cellH = 636;
    for (let j = 0; j < slice.length; j++) {
      const f = slice[j];
      const x = 76 + (j % 2) * (cellW + gap);
      const y = 208 + Math.floor(j / 2) * (cellH + gap);
      ctx.fillStyle = '#F4F1EA';
      ctx.fillRect(x, y, cellW, cellH - 52);
      const img = await loadImage(f.photo_url);
      if (img) {
        const sc = Math.min(cellW / img.width, (cellH - 52) / img.height);
        const dw = img.width * sc, dh = img.height * sc;
        ctx.drawImage(img, x + (cellW - dw) / 2, y + ((cellH - 52) - dh) / 2, dw, dh);
      }
      ctx.strokeStyle = '#C5A028';
      ctx.lineWidth = 2.4;
      ctx.strokeRect(x, y, cellW, cellH - 52);
      ctx.textAlign = 'center';
      ctx.font = '18px -apple-system, Helvetica, Arial, sans-serif';
      ctx.fillStyle = '#181C22';
      ctx.fillText(f.caption || (f.is_primary ? 'Foto Principal' : 'Foto'), x + cellW / 2, y + cellH - 18);
      ctx.textAlign = 'left';
    }
    ctx.textAlign = 'center';
    ctx.font = 'bold 15px -apple-system, Helvetica, Arial, sans-serif';
    ctx.fillStyle = '#9A7B1C';
    ctx.fillText('STUD GB GOLD • ' + pageLabel, W / 2, H - 50);
    return canvas;
  }

  async function generateBirdPdfBlob(bird, includePhotos) {
    const logoImg = await loadImage('img/logo-emblema.png');
    const pages = [];
    const c1 = await renderFichaCanvas(bird, logoImg, includePhotos);
    pages.push({ jpegBytes: canvasToJpegBytes(c1, 0.85), imgW: c1.width, imgH: c1.height, ptW: 595, ptH: 842 });
    if (includePhotos && bird.fotos && bird.fotos.length > 0) {
      for (let i = 0; i < bird.fotos.length; i += 4) {
        const pc = await renderPhotoGalleryCanvas(bird, bird.fotos.slice(i, i + 4), logoImg, 'GALERIA DE FOTOS');
        pages.push({ jpegBytes: canvasToJpegBytes(pc, 0.82), imgW: pc.width, imgH: pc.height, ptW: 595, ptH: 842 });
      }
    }
    return buildPdfBlobFromPages(pages);
  }

  async function exportBookPdf(filter, includePhotos, mode, target, onProgress) {
    const db = await openDb();
    const all = await getAllStore(db, 'birds');
    const list = sortBirds(applyFilter(all, filter), 'codigo');
    if (!list.length) throw new Error('Nenhuma ficha encontrada para exportar.');

    const coverImg = await loadImage('img/capa-stud-gb-gold.jpg');
    const logoImg = await loadImage('img/logo-emblema.png');
    const pages = [];

    if (onProgress) onProgress(5, 'Gerando capa oficial...');
    // Cover page
    const cc = document.createElement('canvas');
    cc.width = 1190; cc.height = 1684;
    const cctx = cc.getContext('2d');
    cctx.fillStyle = '#0B192C';
    cctx.fillRect(0, 0, cc.width, cc.height);
    if (coverImg) {
      const sc = Math.max(cc.width / coverImg.width, cc.height / coverImg.height);
      const dw = coverImg.width * sc, dh = coverImg.height * sc;
      cctx.drawImage(coverImg, (cc.width - dw) / 2, (cc.height - dh) / 2, dw, dh);
    }
    cctx.fillStyle = 'rgba(11,25,44,0.9)';
    cctx.fillRect(72, cc.height - 190, cc.width - 144, 118);
    cctx.strokeStyle = '#C5A028'; cctx.lineWidth = 3;
    cctx.strokeRect(72, cc.height - 190, cc.width - 144, 118);
    cctx.textAlign = 'center';
    cctx.font = 'bold 26px Georgia, serif';
    cctx.fillStyle = '#E8C95A';
    cctx.fillText('TOTAL DE FICHAS: ' + list.length, cc.width / 2, cc.height - 140);
    cctx.font = '20px -apple-system, Helvetica, Arial, sans-serif';
    cctx.fillStyle = '#E6DCC0';
    cctx.fillText('Plantel Galo Mura • ' + new Date().toLocaleDateString('pt-BR'), cc.width / 2, cc.height - 102);
    pages.push({ jpegBytes: canvasToJpegBytes(cc, 0.85), imgW: cc.width, imgH: cc.height, ptW: 595, ptH: 842 });

    const maxPages = 250; // Safety limit for browser RAM on iOS Safari
    const cappedList = list.length > maxPages && !global.StudNative ? list.slice(0, maxPages) : list;
    const compact = mode === 'compact';

    if (compact) {
      for (let i = 0; i < cappedList.length; i += 2) {
        const b1 = await getBirdFull(cappedList[i].id);
        const f1 = await renderFichaCanvas(b1, logoImg, includePhotos);
        const land = document.createElement('canvas');
        land.width = 1684; land.height = 1190;
        const lctx = land.getContext('2d');
        lctx.fillStyle = '#FFFFFF';
        lctx.fillRect(0, 0, land.width, land.height);
        lctx.drawImage(f1, 0, 0, 842, 1190);
        if (i + 1 < cappedList.length) {
          const b2 = await getBirdFull(cappedList[i + 1].id);
          const f2 = await renderFichaCanvas(b2, logoImg, includePhotos);
          lctx.drawImage(f2, 842, 0, 842, 1190);
        }
        pages.push({ jpegBytes: canvasToJpegBytes(land, 0.78), imgW: land.width, imgH: land.height, ptW: 842, ptH: 595 });
        if (onProgress) onProgress(Math.round(((i + 2) / cappedList.length) * 90) + 5, `Gerando ficha ${Math.min(i + 2, cappedList.length)} de ${cappedList.length}...`);
      }
    } else {
      for (let i = 0; i < cappedList.length; i++) {
        const b = await getBirdFull(cappedList[i].id);
        const fc = await renderFichaCanvas(b, logoImg, includePhotos);
        pages.push({ jpegBytes: canvasToJpegBytes(fc, 0.80), imgW: fc.width, imgH: fc.height, ptW: 595, ptH: 842 });
        if (onProgress) onProgress(Math.round(((i + 1) / cappedList.length) * 90) + 5, `Gerando ficha ${i + 1} de ${cappedList.length}...`);
      }
    }

    const pdfBlob = buildPdfBlobFromPages(pages);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const fileName = `StudGBGold_Livro_${stamp}.pdf`;
    const msg = list.length > maxPages ? `Exportadas primeiras ${maxPages} fichas (use CSV ou app Android para livros de milhares).` : '';
    const res = await shareBlobOrDownload(pdfBlob, fileName, 'application/pdf', '*STUD GB GOLD* — Livro de Registro', target);
    if (msg) res.message = msg;
    return res;
  }

  async function exportBookCsv(filter, target, onProgress) {
    const db = await openDb();
    const all = await getAllStore(db, 'birds');
    const list = sortBirds(applyFilter(all, filter), 'codigo');
    const esc = (v) => {
      const s = String(v == null ? '' : v).replace(/"/g, '""').replace(/\r?\n/g, ' | ');
      return /[;",]/.test(s) ? '"' + s + '"' : s;
    };
    const lines = [
      'Codigo_Ind;Nome;Raca_Linhagem;Sexo;Nascimento;Anilha_Dedo;Postura_Eclosao;Cor_Plumagem;Pai;Avo_Pat_M;Avo_Pat_F;Mae;Avo_Mat_M;Avo_Mat_F;Situacao;Data_Mov;Destino_Comprador;Assinatura_Responsavel;Observacoes;Qtd_Fotos;Historico_Sanitario;Historico_Pesagens'
    ];
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const san = (b.sanitario || []).map((r) => `${r.data || ''} - ${r.procedimento || ''}${r.produto_lote ? ' [' + r.produto_lote + ']' : ''}${r.prox_dose ? ' (Próx: ' + r.prox_dose + ')' : ''}`).join(' || ');
      const pes = (b.pesagens || []).map((r) => `${r.data || ''}: ${r.peso_kg || ''} kg${r.manejo ? ' (' + r.manejo + ')' : ''}`).join(' || ');
      lines.push([
        b.codigo_ind, b.nome, b.raca_linhagem, b.sexo, b.nascimento, b.anilha_dedo,
        b.postura_eclosao, b.cor_plumagem, b.pai_nome, b.avo_pat_m, b.avo_pat_f,
        b.mae_nome, b.avo_mat_m, b.avo_mat_f, b.situacao || 'Plantel', b.mov_data,
        b.destino_comprador, b.assinatura_resp, b.observacoes, b.photo_count || 0, san, pes
      ].map(esc).join(';'));
      if (onProgress && i % 50 === 0) onProgress(Math.round((i / Math.max(1, list.length)) * 95), `Exportando ${i} de ${list.length}...`);
    }
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    return shareBlobOrDownload(blob, `StudGBGold_Planilha_${stamp}.csv`, 'text/csv', '*STUD GB GOLD* — Planilha de Plantel', target);
  }

  async function exportBackupJson(includePhotos, target, onProgress) {
    const db = await openDb();
    const birds = await getAllStore(db, 'birds');
    const settings = await getSettings();
    const fotosOut = [];
    if (includePhotos) {
      const fotos = await getAllStore(db, 'fotos');
      for (let i = 0; i < fotos.length; i++) {
        const f = fotos[i];
        const b64 = f.data_url ? String(f.data_url).split(',')[1] : (f.blob ? await blobToBase64(f.blob) : '');
        if (!b64) continue;
        fotosOut.push({
          id: f.id,
          bird_id: f.bird_id,
          caption: f.caption || '',
          is_primary: !!f.is_primary,
          created_at: f.created_at || 0,
          data_b64: b64
        });
        if (onProgress && i % 5 === 0) onProgress(Math.round((i / Math.max(1, fotos.length)) * 90), `Salvando foto ${i + 1} de ${fotos.length}...`);
      }
    }
    const payload = {
      app: 'Stud GB Gold',
      version: '1.5.0',
      exportedAt: new Date().toISOString(),
      settings,
      birds,
      users: await getAllStore(db, 'users'),
      fotos: fotosOut
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    return shareBlobOrDownload(blob, `StudGBGold_Backup_${stamp}.json`, 'application/json', '*STUD GB GOLD* — Backup', target);
  }

  async function restoreBackupJsonFile(file) {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.birds)) {
      throw new Error('Arquivo de backup JSON inválido.');
    }
    const db = await openDb();
    const tx = db.transaction(['birds', 'fotos', 'settings', 'users'], 'readwrite');
    tx.objectStore('birds').clear();
    tx.objectStore('fotos').clear();
    if (data.settings) {
      Object.keys(data.settings).forEach((k) => tx.objectStore('settings').put({ key: k, value: String(data.settings[k]) }));
    }
    if (Array.isArray(data.users) && data.users.length > 0) {
      tx.objectStore('users').clear();
      for (const u of data.users) tx.objectStore('users').put(u);
    }
    for (const b of data.birds) tx.objectStore('birds').put(b);
    if (Array.isArray(data.fotos)) {
      for (const f of data.fotos) {
        const dUrl = 'data:image/jpeg;base64,' + f.data_b64;
        tx.objectStore('fotos').put({
          id: f.id,
          bird_id: f.bird_id,
          data_url: dUrl,
          thumb_url: dUrl,
          caption: f.caption || '',
          is_primary: !!f.is_primary,
          created_at: f.created_at || Date.now()
        });
      }
    }
    await txDone(tx);
    return { ok: true, birdsRestored: data.birds.length, photosRestored: (data.fotos || []).length };
  }

  // ==================== Offline CPF + Alphanumeric Password Auth ====================
  function digitsOnly(raw) {
    return String(raw || '').replace(/\D/g, '');
  }

  function isValidCpf(raw) {
    const d = digitsOnly(raw);
    if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
    let sum1 = 0;
    for (let i = 0; i < 9; i++) sum1 += Number(d[i]) * (10 - i);
    let r1 = (sum1 * 10) % 11;
    if (r1 === 10) r1 = 0;
    if (r1 !== Number(d[9])) return false;
    let sum2 = 0;
    for (let i = 0; i < 10; i++) sum2 += Number(d[i]) * (11 - i);
    let r2 = (sum2 * 10) % 11;
    if (r2 === 10) r2 = 0;
    return r2 === Number(d[10]);
  }

  function formatCpf(raw) {
    const d = digitsOnly(raw);
    if (d.length !== 11) return String(raw || '');
    return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9, 11)}`;
  }

  function validateAlphanumericPassword(pwd) {
    const s = String(pwd || '');
    if (s.length < 6) return 'A senha deve ter pelo menos 6 caracteres.';
    if (s.length > 64) return 'A senha deve ter no máximo 64 caracteres.';
    if (!/[A-Za-z]/.test(s) || !/[0-9]/.test(s)) {
      return 'A senha deve ser alfanumérica (conter letras e números).';
    }
    return null;
  }

  function randomSaltHex() {
    const arr = new Uint8Array(16);
    if (global.crypto && global.crypto.getRandomValues) {
      global.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < 16; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Fallback pure-JS SHA-256 (for non-HTTPS local previews where crypto.subtle may be absent)
  function sha256FallbackHex(ascii) {
    const rightRotate = (value, amount) => (value >>> amount) | (value << (32 - amount));
    const maxWord = Math.pow(2, 32);
    let result = '';
    const words = [];
    const asciiBitLength = ascii.length * 8;
    const hash = [];
    const k = [];
    let primeCounter = 0;
    const isComposite = {};
    for (let candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
        hash[primeCounter] = (Math.pow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (Math.pow(candidate, 1 / 3) * maxWord) | 0;
      }
    }
    ascii += '\x80';
    while ((ascii.length % 64) - 56) ascii += '\x00';
    for (let i = 0; i < ascii.length; i++) {
      const j = ascii.charCodeAt(i);
      words[i >> 2] |= j << (((3 - i) % 4) * 8);
    }
    words[words.length] = (asciiBitLength / maxWord) | 0;
    words[words.length] = asciiBitLength;
    for (let j = 0; j < words.length;) {
      const w = words.slice(j, (j += 16));
      const oldHash = hash.slice(0);
      for (let i = 0; i < 64; i++) {
        const w15 = w[i - 15], w2 = w[i - 2];
        const a = hash[0], e = hash[4];
        const temp1 = hash[7]
          + (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25))
          + ((e & hash[5]) ^ (~e & hash[6]))
          + k[i]
          + (w[i] = i < 16 ? w[i] : (
            w[i - 16]
            + (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3))
            + w[i - 7]
            + (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))
          ) | 0);
        const temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22))
          + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash.unshift((temp1 + temp2) | 0);
        hash.pop();
        hash[4] = (hash[4] + temp1) | 0;
      }
      for (let i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
    }
    for (let i = 0; i < 8; i++) {
      for (let j = 3; j + 1; j--) {
        const b = (hash[i] >> (j * 8)) & 255;
        result += (b < 16 ? '0' : '') + b.toString(16);
      }
    }
    return result;
  }

  async function hashPasswordSalted(password, saltHex) {
    const enc = new TextEncoder();
    if (global.crypto && global.crypto.subtle) {
      try {
        const keyMat = await global.crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
        const bits = await global.crypto.subtle.deriveBits(
          { name: 'PBKDF2', salt: enc.encode(saltHex), iterations: 60000, hash: 'SHA-256' },
          keyMat,
          256
        );
        return 'pbkdf2:' + Array.from(new Uint8Array(bits)).map((b) => b.toString(16).padStart(2, '0')).join('');
      } catch (e) {}
    }
    let acc = saltHex + ':' + password;
    for (let i = 0; i < 64; i++) acc = sha256FallbackHex(acc + ':' + saltHex);
    return 'sha256:' + acc;
  }

  async function verifyPasswordSalted(password, saltHex, storedHash) {
    if (String(storedHash || '').startsWith('sha256:')) {
      let acc = saltHex + ':' + password;
      for (let i = 0; i < 64; i++) acc = sha256FallbackHex(acc + ':' + saltHex);
      return ('sha256:' + acc) === storedHash;
    }
    return (await hashPasswordSalted(password, saltHex)) === storedHash;
  }

  async function setActiveUserCpf(cpf) {
    const db = await openDb();
    const tx = db.transaction('settings', 'readwrite');
    tx.objectStore('settings').put({ key: 'active_user_cpf', value: digitsOnly(cpf) });
    await txDone(tx);
  }

  async function getActiveUserCpf() {
    const db = await openDb();
    const row = await reqToPromise(db.transaction('settings', 'readonly').objectStore('settings').get('active_user_cpf'));
    return row ? digitsOnly(row.value) : '';
  }

  const INITIAL_PLANTEL_29 = [
    ['GBG-00001', '802', 'Macho', '2026-10-21', 'Carijó', '22373', ''],
    ['GBG-00002', '803', 'Macho', '2026-10-21', 'Mucambo', '22611', ''],
    ['GBG-00003', '805', 'Fêmea', '2026-10-21', 'Batoque Quebrado', '22381', ''],
    ['GBG-00004', '808', 'Fêmea', '2026-10-21', 'Mucambo', '22611', ''],
    ['GBG-00005', '813', 'Macho', '2026-10-21', 'Irmão do Argo', 'Alan B - Olho de Tigre', ''],
    ['GBG-00006', '814', 'Macho', '2026-10-21', 'Batoque Quebrado', '22556', ''],
    ['GBG-00007', '815', 'Fêmea', '2026-10-21', 'Batoque Quebrado', '22381', ''],
    ['GBG-00008', '826', 'Macho', '2026-10-21', 'Batoque Quebrado', '22556', ''],
    ['GBG-00009', '827', 'Fêmea', '2026-10-21', 'Carijó', 'Bobo Olho de Tigre', ''],
    ['GBG-00010', '828', 'Fêmea', '2026-10-21', 'Pedalador', '22011', ''],
    ['GBG-00011', '835', 'Fêmea', '2026-10-21', 'Carijó', 'Bobo Olho de Tigre', ''],
    ['GBG-00012', '840', 'Macho', '2026-10-27', 'Pedalador', '1468', ''],
    ['GBG-00013', '843', 'Fêmea', '2026-10-21', 'Carijó x Calango', 'Ñ', ''],
    ['GBG-00014', '844', 'Fêmea', '2026-10-21', 'Pedalador', '606', ''],
    ['GBG-00015', '847', 'Fêmea', '2026-10-21', 'Batoque Quebrado', '22381', ''],
    ['GBG-00016', '850', 'Macho', '2026-10-21', 'Mucambo', '22611', ''],
    ['GBG-00017', '852', 'Fêmea', '2026-10-21', 'Pedalador', '22011', ''],
    ['GBG-00018', '855', 'Macho', '2026-10-21', 'Irmão do Argo', '22373', ''],
    ['GBG-00019', '856', 'Fêmea', '2026-10-21', 'Carijó', 'Bobo Olho de Tigre', ''],
    ['GBG-00020', '857', 'Macho', '2026-10-21', 'Carijó Irmão do Argo', '22373', ''],
    ['GBG-00021', '868', 'Macho', '2026-10-21', 'Carijó', 'Bobo Olho de Tigre', 'Conferir sexo na ficha física (marcação em Macho/Fêmea)'],
    ['GBG-00022', '871', 'Macho', '2026-10-21', 'Mucambo', '22611', ''],
    ['GBG-00023', '876', 'Macho', '2026-10-21', 'Mucambo', '22611', ''],
    ['GBG-00024', '877', 'Fêmea', '2026-10-21', 'Batoque Quebrado', '22381', ''],
    ['GBG-00025', '882', 'Macho', '2026-10-21', 'Batoque Quebrado', '22381', ''],
    ['GBG-00026', '897', 'Macho', '2026-10-21', 'Carijó', 'Bobo Olho de Tigre', ''],
    ['GBG-00027', '898', 'Fêmea', '2026-10-21', 'Mucambo', '22611', ''],
    ['GBG-00028', '899', 'Fêmea', '2026-10-21', 'Batoque Quebrado', '22556', ''],
    ['GBG-00029', '900', 'Macho', '2026-10-21', 'Pedalador', '22011', '']
  ];

  async function ensureInitialPlantelSeed(db) {
    const flag = await reqToPromise(db.transaction('settings', 'readonly').objectStore('settings').get('seed_lote_29_v120_done'));
    if (flag && flag.value === '1') return;

    const existingBirds = await getAllStore(db, 'birds');
    const existingAnilhas = new Set(existingBirds.map((b) => str(b.anilha_dedo)));
    const curSettings = await getSettings();
    const now = Date.now();

    const tx = db.transaction(['birds', 'settings'], 'readwrite');
    const bs = tx.objectStore('birds');
    const ss = tx.objectStore('settings');

    for (let i = 0; i < INITIAL_PLANTEL_29.length; i++) {
      const [codigo, anilha, sexo, nasc, pai, mae, obs] = INITIAL_PLANTEL_29[i];
      if (existingAnilhas.has(anilha)) continue;
      bs.add({
        codigo_ind: codigo,
        nome: '',
        raca_linhagem: 'Galo Mura',
        sexo,
        nascimento: nasc,
        anilha_dedo: anilha,
        postura_eclosao: '',
        cor_plumagem: '',
        pai_id: null,
        pai_nome: pai,
        avo_pat_m: '',
        avo_pat_f: '',
        mae_id: null,
        mae_nome: mae,
        avo_mat_m: '',
        avo_mat_f: '',
        situacao: 'Plantel',
        mov_data: '',
        destino_comprador: '',
        assinatura_resp: 'Alan',
        observacoes: obs,
        sanitario: [],
        pesagens: [],
        photo_count: 0,
        primary_photo_id: null,
        created_at: now + i,
        updated_at: now + i
      });
    }

    if ((parseInt(curSettings.next_seq, 10) || 1) < 30) {
      ss.put({ key: 'next_seq', value: '30' });
    }
    if (!curSettings.default_responsavel) {
      ss.put({ key: 'default_responsavel', value: 'Alan' });
    }
    ss.put({ key: 'seed_lote_29_v120_done', value: '1' });
    await txDone(tx);
  }

  function stripAccentsLower(s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
  }
  function isAlanName(nome) {
    return /\balan\b/.test(stripAccentsLower(nome));
  }
  function isDesignatedManagerName(nome) {
    return /\b(rhuana|gustavo)\b/.test(stripAccentsLower(nome));
  }

  async function normalizeUsersMigration(db) {
    const users = await getAllStore(db, 'users');
    if (!users.length) return users;
    let changed = false;
    users.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
    users.forEach((u) => {
      if (!u.role) {
        u.role = isAlanName(u.nome) ? 'MASTER' : (isDesignatedManagerName(u.nome) ? 'GERENTE' : 'OPERADOR');
        changed = true;
      } else if (u.role !== 'MASTER' && isDesignatedManagerName(u.nome) && u.role !== 'GERENTE') {
        u.role = 'GERENTE';
        changed = true;
      }
      if (typeof u.active !== 'boolean') {
        u.active = true;
        changed = true;
      }
    });
    const hasMaster = users.some((u) => u.role === 'MASTER');
    if (!hasMaster) {
      const alan = users.find((u) => isAlanName(u.nome));
      if (alan) {
        alan.role = 'MASTER';
        alan.active = true;
        changed = true;
      }
    }
    if (changed) {
      const tx = db.transaction('users', 'readwrite');
      const st = tx.objectStore('users');
      users.forEach((u) => st.put(u));
      await txDone(tx);
    }
    return users;
  }

  function normalizeManagedRole(role) {
    const r = String(role || 'OPERADOR').trim().toUpperCase();
    if (r === 'GERENTE' || r === 'OPERADOR' || r === 'VISUALIZADOR') return r;
    throw new Error('Perfil inválido. Escolha Gerente, Operador ou Visualizador.');
  }

  async function assertIsMaster(db, masterCpf) {
    const cpf = digitsOnly(masterCpf);
    const u = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(cpf));
    if (!u || u.role !== 'MASTER' || u.active === false) {
      throw new Error('Somente o Administrador Master (Alan) pode gerenciar usuários.');
    }
    return u;
  }

  async function getAuthStatus() {
    const db = await openDb();
    await ensureInitialPlantelSeed(db);
    const users = await normalizeUsersMigration(db);
    const hasMaster = users.some((u) => u.role === 'MASTER');
    const activeCpf = await getActiveUserCpf();
    const found = activeCpf ? users.find((u) => u.cpf === activeCpf && u.active !== false) : null;
    if (activeCpf && !found) await setActiveUserCpf('');
    return {
      hasUsers: users.length > 0,
      hasMaster,
      userCount: users.length,
      loggedIn: !!found,
      user: found ? {
        id: found.cpf, cpf: found.cpf, cpfFormatted: formatCpf(found.cpf),
        nome: found.nome, role: found.role || 'OPERADOR', active: found.active !== false
      } : null
    };
  }

  async function registerUser({ nome, cpf: rawCpf, password, keepLoggedIn }) {
    const cleanName = str(nome);
    if (cleanName.length < 3) return { ok: false, error: 'Informe o nome completo (mínimo 3 letras).' };
    const cpf = digitsOnly(rawCpf);
    if (!isValidCpf(cpf)) return { ok: false, error: 'CPF inválido. Verifique os 11 dígitos digitados.' };
    const pwdErr = validateAlphanumericPassword(password);
    if (pwdErr) return { ok: false, error: pwdErr };

    const db = await openDb();
    await ensureInitialPlantelSeed(db);
    const users = await normalizeUsersMigration(db);
    const hasMaster = users.some((u) => u.role === 'MASTER');
    const existsCpf = users.some((u) => u.cpf === cpf);
    if (existsCpf) return { ok: false, error: 'Este CPF já possui cadastro neste aparelho. Use Entrar.' };

    let assignedRole;
    if (isAlanName(cleanName) && !hasMaster) {
      assignedRole = 'MASTER';
    } else if (isDesignatedManagerName(cleanName)) {
      assignedRole = 'GERENTE';
    } else if (users.length === 0) {
      return { ok: false, error: 'O primeiro acesso Master é exclusivo de Alan (ou Gerentes Rhuana e Gustavo). Para outros usuários, solicite cadastro ao Master (Alan).' };
    } else {
      return { ok: false, error: 'Cadastro público desativado. Somente o Administrador Master (Alan) pode cadastrar outros usuários.' };
    }

    const salt = randomSaltHex();
    const hash = await hashPasswordSalted(password, salt);
    const now = Date.now();
    const tx = db.transaction(['users', 'settings'], 'readwrite');
    tx.objectStore('users').put({
      cpf, nome: cleanName, password_hash: hash, password_salt: salt,
      role: assignedRole, active: true, created_by: 'SETUP', created_at: now, last_login_at: now,
      login_count: 1
    });
    tx.objectStore('settings').put({ key: 'active_user_cpf', value: keepLoggedIn !== false ? cpf : '' });
    await txDone(tx);
    await recordAccessLog(db, { cpf, nome: cleanName, role: assignedRole, event: 'CADASTRO', detail: 'Primeiro cadastro no navegador/aparelho' });
    const s = await getSettings();
    if (assignedRole === 'MASTER' && !s.default_responsavel) {
      await saveSettings(Object.assign({}, s, { default_responsavel: cleanName }));
    }
    return { ok: true, user: { id: cpf, cpf, cpfFormatted: formatCpf(cpf), nome: cleanName, role: assignedRole, active: true } };
  }

  async function loginUser({ cpf: rawCpf, password, keepLoggedIn }) {
    const cpf = digitsOnly(rawCpf);
    if (!isValidCpf(cpf)) return { ok: false, error: 'CPF inválido. Verifique os 11 dígitos.' };
    if (!password) return { ok: false, error: 'Informe sua senha.' };

    const db = await openDb();
    await normalizeUsersMigration(db);
    const user = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(cpf));
    if (!user) return { ok: false, error: 'CPF não encontrado neste aparelho. Solicite acesso ao Master (Alan).' };
    if (user.active === false) {
      await recordAccessLog(db, { cpf, nome: user.nome, role: user.role || 'OPERADOR', event: 'ACESSO_BLOQUEADO', detail: 'Tentativa de login em conta bloqueada' });
      return { ok: false, error: 'Acesso bloqueado pelo Administrador Master.' };
    }
    const ok = await verifyPasswordSalted(password, user.password_salt, user.password_hash);
    if (!ok) return { ok: false, error: 'Senha incorreta. Tente novamente.' };

    user.last_login_at = Date.now();
    user.login_count = (user.login_count || 0) + 1;
    if (user.role !== 'MASTER' && isDesignatedManagerName(user.nome) && user.role !== 'GERENTE') {
      user.role = 'GERENTE';
    }
    const tx = db.transaction(['users', 'settings'], 'readwrite');
    tx.objectStore('users').put(user);
    tx.objectStore('settings').put({ key: 'active_user_cpf', value: keepLoggedIn !== false ? cpf : '' });
    await txDone(tx);
    await recordAccessLog(db, { cpf, nome: user.nome, role: user.role || 'OPERADOR', event: 'LOGIN', detail: 'Entrou no sistema' });
    return {
      ok: true,
      user: {
        id: user.cpf, cpf: user.cpf, cpfFormatted: formatCpf(user.cpf),
        nome: user.nome, role: user.role || 'OPERADOR', active: true
      }
    };
  }

  async function changePassword({ cpf: rawCpf, currentPassword, newPassword }) {
    const cpf = digitsOnly(rawCpf);
    const pwdErr = validateAlphanumericPassword(newPassword);
    if (pwdErr) return { ok: false, error: pwdErr };
    const db = await openDb();
    const user = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(cpf));
    if (!user) return { ok: false, error: 'Usuário não encontrado.' };
    const ok = await verifyPasswordSalted(currentPassword || '', user.password_salt, user.password_hash);
    if (!ok) return { ok: false, error: 'A senha atual está incorreta.' };

    const salt = randomSaltHex();
    user.password_salt = salt;
    user.password_hash = await hashPasswordSalted(newPassword, salt);
    const tx = db.transaction('users', 'readwrite');
    tx.objectStore('users').put(user);
    await txDone(tx);
    return { ok: true };
  }

  async function recordAccessLog(db, { cpf, nome, role, event, detail }) {
    try {
      if (!db || !db.objectStoreNames.contains('access_logs')) return;
      const tx = db.transaction('access_logs', 'readwrite');
      tx.objectStore('access_logs').add({
        cpf: digitsOnly(cpf || ''),
        nome: str(nome || ''),
        role: str(role || ''),
        event: str(event || ''),
        detail: str(detail || ''),
        created_at: Date.now()
      });
      await txDone(tx);
    } catch (_e) {
      // Never block auth flows if audit logging fails
    }
  }

  async function logoutUser() {
    try {
      const activeCpf = digitsOnly(await getActiveUserCpf());
      if (activeCpf) {
        const db = await openDb();
        const u = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(activeCpf));
        if (u) {
          await recordAccessLog(db, { cpf: activeCpf, nome: u.nome, role: u.role || 'OPERADOR', event: 'LOGOUT', detail: 'Saiu do sistema' });
        }
      }
    } catch (_e) {}
    await setActiveUserCpf('');
    return { ok: true };
  }

  async function deleteAccount({ cpf: rawCpf, currentPassword, wipeAllBirds }) {
    const cpf = digitsOnly(rawCpf);
    const db = await openDb();
    await normalizeUsersMigration(db);
    const user = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(cpf));
    if (!user) return { ok: false, error: 'Usuário não encontrado.' };
    const ok = await verifyPasswordSalted(currentPassword || '', user.password_salt, user.password_hash);
    if (!ok) return { ok: false, error: 'Senha incorreta. Conta não excluída.' };

    const allowWipe = !!wipeAllBirds && user.role === 'MASTER';
    const stores = allowWipe ? ['users', 'settings', 'birds', 'fotos'] : ['users', 'settings'];
    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore('users').delete(cpf);
    tx.objectStore('settings').put({ key: 'active_user_cpf', value: '' });
    if (allowWipe) {
      tx.objectStore('birds').clear();
      tx.objectStore('fotos').clear();
    }
    await txDone(tx);
    return { ok: true, wipedBirds: allowWipe };
  }

  async function listUsers(masterCpf) {
    const db = await openDb();
    await normalizeUsersMigration(db);
    await assertIsMaster(db, masterCpf);
    const users = await getAllStore(db, 'users');
    users.sort((a, b) => (a.role === 'MASTER' ? -1 : 1) - (b.role === 'MASTER' ? -1 : 1) || (a.nome || '').localeCompare(b.nome || ''));
    return users.map((u) => ({
      id: u.cpf,
      cpf: u.cpf,
      cpfFormatted: formatCpf(u.cpf),
      nome: u.nome || '',
      role: u.role || 'OPERADOR',
      active: u.active !== false,
      created_at: u.created_at || 0,
      last_login_at: u.last_login_at || 0,
      login_count: u.login_count || 0
    }));
  }

  async function listAccessLogs(masterCpf, limit) {
    const db = await openDb();
    await normalizeUsersMigration(db);
    await assertIsMaster(db, masterCpf);
    if (!db.objectStoreNames.contains('access_logs')) return [];
    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 100);
    const rows = await getAllStore(db, 'access_logs');
    rows.sort((a, b) => (b.created_at || 0) - (a.created_at || 0) || (b.id || 0) - (a.id || 0));
    return rows.slice(0, safeLimit).map((r) => ({
      id: r.id,
      cpf: r.cpf || '',
      cpfFormatted: r.cpf ? formatCpf(r.cpf) : '',
      nome: r.nome || '',
      role: r.role || '',
      event: r.event || '',
      detail: r.detail || '',
      created_at: r.created_at || 0
    }));
  }

  async function adminCreateUser({ masterCpf, nome, cpf: rawCpf, password, role }) {
    try {
      const db = await openDb();
      await normalizeUsersMigration(db);
      await assertIsMaster(db, masterCpf);
      const cleanName = str(nome);
      if (cleanName.length < 3) return { ok: false, error: 'Informe o nome completo (mínimo 3 letras).' };
      const cpf = digitsOnly(rawCpf);
      if (!isValidCpf(cpf)) return { ok: false, error: 'CPF inválido. Verifique os 11 dígitos.' };
      const pwdErr = validateAlphanumericPassword(password);
      if (pwdErr) return { ok: false, error: pwdErr };
      let safeRole = (!role && isDesignatedManagerName(cleanName)) ? 'GERENTE' : normalizeManagedRole(role);
      if (isDesignatedManagerName(cleanName) && safeRole === 'OPERADOR') safeRole = 'GERENTE';

      const exists = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(cpf));
      if (exists) return { ok: false, error: 'Este CPF já está cadastrado.' };

      const salt = randomSaltHex();
      const hash = await hashPasswordSalted(password, salt);
      const now = Date.now();
      const tx = db.transaction('users', 'readwrite');
      tx.objectStore('users').put({
        cpf, nome: cleanName, password_hash: hash, password_salt: salt,
        role: safeRole, active: true, created_by: digitsOnly(masterCpf), created_at: now, last_login_at: 0,
        login_count: 0
      });
      await txDone(tx);
      await recordAccessLog(db, { cpf, nome: cleanName, role: safeRole, event: 'USUARIO_CRIADO', detail: 'Cadastrado pelo Master' });
      return { ok: true, user: { id: cpf, cpf, cpfFormatted: formatCpf(cpf), nome: cleanName, role: safeRole, active: true } };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  async function adminSetUserActive({ masterCpf, targetCpf, active }) {
    try {
      const db = await openDb();
      await normalizeUsersMigration(db);
      await assertIsMaster(db, masterCpf);
      const tCpf = digitsOnly(targetCpf);
      const u = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(tCpf));
      if (!u) return { ok: false, error: 'Usuário não encontrado.' };
      if (u.role === 'MASTER') return { ok: false, error: 'A conta Master não pode ser bloqueada.' };
      u.active = !!active;
      const curActiveCpf = await getActiveUserCpf();
      const tx = db.transaction(['users', 'settings'], 'readwrite');
      tx.objectStore('users').put(u);
      if (!active && curActiveCpf === tCpf) {
        tx.objectStore('settings').put({ key: 'active_user_cpf', value: '' });
      }
      await txDone(tx);
      await recordAccessLog(db, {
        cpf: tCpf, nome: u.nome, role: u.role || 'OPERADOR',
        event: u.active ? 'USUARIO_ATIVADO' : 'USUARIO_BLOQUEADO',
        detail: u.active ? 'Acesso reativado pelo Master' : 'Acesso bloqueado pelo Master'
      });
      return { ok: true, active: u.active };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  async function adminSetUserRole({ masterCpf, targetCpf, role }) {
    try {
      const db = await openDb();
      await normalizeUsersMigration(db);
      await assertIsMaster(db, masterCpf);
      const safeRole = normalizeManagedRole(role);
      const tCpf = digitsOnly(targetCpf);
      const u = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(tCpf));
      if (!u) return { ok: false, error: 'Usuário não encontrado.' };
      if (u.role === 'MASTER') return { ok: false, error: 'O perfil da conta Master não pode ser alterado.' };
      u.role = safeRole;
      const tx = db.transaction('users', 'readwrite');
      tx.objectStore('users').put(u);
      await txDone(tx);
      await recordAccessLog(db, { cpf: tCpf, nome: u.nome, role: safeRole, event: 'PERFIL_ALTERADO', detail: 'Novo perfil: ' + safeRole });
      return { ok: true, role: safeRole };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  async function adminResetUserPassword({ masterCpf, targetCpf, newPassword }) {
    try {
      const db = await openDb();
      await normalizeUsersMigration(db);
      await assertIsMaster(db, masterCpf);
      const pwdErr = validateAlphanumericPassword(newPassword);
      if (pwdErr) return { ok: false, error: pwdErr };
      const tCpf = digitsOnly(targetCpf);
      const u = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(tCpf));
      if (!u) return { ok: false, error: 'Usuário não encontrado.' };
      if (u.role === 'MASTER') return { ok: false, error: 'Para trocar a senha Master use Ajustes → Alterar Senha.' };
      const salt = randomSaltHex();
      u.password_salt = salt;
      u.password_hash = await hashPasswordSalted(newPassword, salt);
      const tx = db.transaction('users', 'readwrite');
      tx.objectStore('users').put(u);
      await txDone(tx);
      await recordAccessLog(db, { cpf: tCpf, nome: u.nome, role: u.role || 'OPERADOR', event: 'SENHA_REDEFINIDA', detail: 'Senha redefinida pelo Master' });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  async function adminDeleteUser({ masterCpf, targetCpf }) {
    try {
      const db = await openDb();
      await normalizeUsersMigration(db);
      await assertIsMaster(db, masterCpf);
      const tCpf = digitsOnly(targetCpf);
      const u = await reqToPromise(db.transaction('users', 'readonly').objectStore('users').get(tCpf));
      if (!u) return { ok: false, error: 'Usuário não encontrado.' };
      if (u.role === 'MASTER') return { ok: false, error: 'A conta Master não pode ser excluída por aqui.' };
      const curActiveCpf = await getActiveUserCpf();
      const tx = db.transaction(['users', 'settings'], 'readwrite');
      tx.objectStore('users').delete(tCpf);
      if (curActiveCpf === tCpf) {
        tx.objectStore('settings').put({ key: 'active_user_cpf', value: '' });
      }
      await txDone(tx);
      await recordAccessLog(db, { cpf: tCpf, nome: u.nome, role: u.role || 'OPERADOR', event: 'USUARIO_EXCLUIDO', detail: 'Conta excluída pelo Master' });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  global.StudIosAdapter = {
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
    isValidCpf,
    formatCpf,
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
    formatBirdWhatsAppText,
    shareTextWhatsApp,
    shareBirdPdf: async (birdId, includePhotos, target) => {
      const bird = await getBirdFull(birdId);
      if (!bird) throw new Error('Ficha não encontrada.');
      const pdfBlob = await generateBirdPdfBlob(bird, includePhotos);
      const label = (bird.codigo_ind || bird.nome || ('ave_' + birdId)).replace(/[^a-zA-Z0-9._-]+/g, '_');
      return shareBlobOrDownload(pdfBlob, `StudGBGold_Ficha_${label}.pdf`, 'application/pdf', '*STUD GB GOLD* — Ficha de Pedigree', target);
    },
    shareBirdPhotoWithText: async (birdId, photoIdOrAll) => {
      const bird = await getBirdFull(birdId);
      if (!bird) throw new Error('Ficha não encontrada.');
      const text = formatBirdWhatsAppText(bird);
      if (!bird.fotos || !bird.fotos.length) return shareTextWhatsApp(text, '');
      const db = await openDb();
      const targetFoto = photoIdOrAll === 'all'
        ? bird.fotos
        : bird.fotos.filter((f) => String(f.id) === String(photoIdOrAll) || (photoIdOrAll === 'primary' && f.is_primary));
      const picked = targetFoto.length ? targetFoto : [bird.fotos[0]];
      const raw = await reqToPromise(db.transaction('fotos', 'readonly').objectStore('fotos').get(picked[0].id));
      const shareBlob = recordToBlob(raw);
      if (!shareBlob) return shareTextWhatsApp(text, '');
      return shareBlobOrDownload(shareBlob, `StudGBGold_${bird.codigo_ind || bird.id}.jpg`, 'image/jpeg', text, 'whatsapp');
    },
    exportBookPdf,
    exportBookCsv,
    exportBackupJson,
    restoreBackupJsonFile
  };
})(window);
