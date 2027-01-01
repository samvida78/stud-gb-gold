/* Stud GB Gold — Livro de Registro (Android Native + iOS PWA / WKWebView) */
(function () {
  'use strict';

  const useCloud = !!(window.StudIosAdapter && window.StudIosAdapter.__cloudEnabled);
  const isAndroid = !useCloud && !!(window.StudNative && typeof window.StudNative.getDashboardStats === 'function');
  const isIosNative = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.studIos);
  const DEFAULT_RACAS = ['Galo Mura', 'Mura Puro', 'Mura Linhagem Stud GB Gold', 'Mura Nacional'];

  let currentTab = 'home';
  let prevTabBeforeFicha = 'home';
  let currentUser = null;
  let appSettings = { default_raca: 'Galo Mura', default_responsavel: '', codigo_prefix: 'GBG-', next_seq: '1' };

  // Book pagination state
  let bookState = {
    query: '',
    situacao: 'Todas',
    sexo: 'Todos',
    raca: 'Todas',
    sortBy: 'updated',
    offset: 0,
    limit: 50,
    total: 0,
    items: []
  };

  // Current editing ficha state
  let ficha = {
    id: 0,
    sexo: '',
    situacao: 'Plantel',
    pai_id: null,
    mae_id: null,
    lastPaiText: '',
    lastMaeText: '',
    fotos: [],
    filhos: []
  };

  let parentPickerSexo = 'Macho';
  let activePhotoObj = null;
  let searchTimer = null;
  let pendingWebPhotoAction = null;

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function parseJsonSafe(raw, fallback) {
    try { return JSON.parse(raw); } catch (e) { return fallback; }
  }

  function toast(msg, ms) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), ms || 2800);
  }

  function openModal(id) { $(id).classList.add('open'); }
  function closeModal(id) { $(id).classList.remove('open'); }
  window.openModal = openModal;
  window.closeModal = closeModal;
  window.backdropClose = (e, id) => { if (e.target && e.target.id === id) closeModal(id); };

  function showProgress(pct, msg) {
    $('progressFill').style.width = Math.max(0, Math.min(100, pct || 0)) + '%';
    $('progressMsg').textContent = msg || 'Aguarde...';
    openModal('progressModal');
  }
  function hideProgress() { closeModal('progressModal'); }

  // Native callbacks for Android Java
  window.__onExportProgress = (pct, msg) => showProgress(pct, msg);
  window.__onExportDone = (res) => {
    hideProgress();
    if (res && res.message) toast(res.message, 3600);
  };
  window.__onExportError = (msg) => {
    hideProgress();
    toast(msg || 'Erro durante a exportação.', 4000);
  };
  window.__onPhotosUpdated = (res) => {
    if (res && Array.isArray(res.fotos) && Number(res.birdId) === Number(ficha.id)) {
      ficha.fotos = res.fotos;
      renderFichaPhotos();
      toast(res.added > 1 ? `${res.added} fotos adicionadas!` : 'Foto adicionada com sucesso!');
    }
  };
  window.__onPhotoError = (msg) => toast(msg || 'Erro ao adicionar foto.', 3600);
  window.__onBackupRestored = async (res) => {
    hideProgress();
    if (res && res.ok) {
      toast(`Backup restaurado! ${res.birdsRestored} fichas e ${res.photosRestored} fotos.`, 4200);
      await loadRacas();
      await refreshHome();
      await refreshBook(true);
    } else {
      toast('Falha ao restaurar backup.', 3600);
    }
  };

  window.__handleBack = () => {
    const openModals = Array.from(document.querySelectorAll('.modal-backdrop.open'));
    if (openModals.length > 0) {
      const last = openModals[openModals.length - 1];
      if (last.id !== 'progressModal') last.classList.remove('open');
      return true;
    }
    if (currentTab === 'ficha') {
      closeFicha();
      return true;
    }
    if (currentTab !== 'home') {
      switchTab('home');
      return true;
    }
    return false;
  };

  // ==================== Unified API (Android Native vs iOS IndexedDB) ====================
  const Api = {
    async getAuthStatus() {
      if (isAndroid) return parseJsonSafe(window.StudNative.getAuthStatus(), { loggedIn: false, hasUsers: false });
      return window.StudIosAdapter.getAuthStatus();
    },
    async registerUser(payload) {
      if (isAndroid) return parseJsonSafe(window.StudNative.registerUser(JSON.stringify(payload)), { ok: false, error: 'Erro no cadastro.' });
      return window.StudIosAdapter.registerUser(payload);
    },
    async loginUser(payload) {
      if (isAndroid) return parseJsonSafe(window.StudNative.loginUser(JSON.stringify(payload)), { ok: false, error: 'Erro no login.' });
      return window.StudIosAdapter.loginUser(payload);
    },
    async changePassword(payload) {
      if (isAndroid) return parseJsonSafe(window.StudNative.changePassword(JSON.stringify(payload)), { ok: false, error: 'Erro ao alterar senha.' });
      return window.StudIosAdapter.changePassword(payload);
    },
    async logoutUser() {
      if (isAndroid) return parseJsonSafe(window.StudNative.logoutUser(), { ok: true });
      return window.StudIosAdapter.logoutUser();
    },
    async deleteAccount(payload) {
      if (isAndroid) return parseJsonSafe(window.StudNative.deleteAccount(JSON.stringify(payload)), { ok: false, error: 'Erro ao excluir conta.' });
      return window.StudIosAdapter.deleteAccount(payload);
    },
    async listUsers(masterCpf) {
      if (isAndroid) return parseJsonSafe(window.StudNative.listUsers(masterCpf), []);
      return window.StudIosAdapter.listUsers(masterCpf);
    },
    async listAccessLogs(masterCpf, limit) {
      if (isAndroid) return parseJsonSafe(window.StudNative.listAccessLogs(masterCpf, limit || 50), []);
      return window.StudIosAdapter.listAccessLogs(masterCpf, limit || 50);
    },
    async adminCreateUser(payload) {
      if (isAndroid) return parseJsonSafe(window.StudNative.adminCreateUser(JSON.stringify(payload)), { ok: false, error: 'Erro ao cadastrar usuário.' });
      return window.StudIosAdapter.adminCreateUser(payload);
    },
    async adminSetUserActive(payload) {
      if (isAndroid) return parseJsonSafe(window.StudNative.adminSetUserActive(JSON.stringify(payload)), { ok: false, error: 'Erro ao alterar status.' });
      return window.StudIosAdapter.adminSetUserActive(payload);
    },
    async adminSetUserRole(payload) {
      if (isAndroid) return parseJsonSafe(window.StudNative.adminSetUserRole(JSON.stringify(payload)), { ok: false, error: 'Erro ao alterar perfil.' });
      return window.StudIosAdapter.adminSetUserRole(payload);
    },
    async adminResetUserPassword(payload) {
      if (isAndroid) return parseJsonSafe(window.StudNative.adminResetUserPassword(JSON.stringify(payload)), { ok: false, error: 'Erro ao redefinir senha.' });
      return window.StudIosAdapter.adminResetUserPassword(payload);
    },
    async adminDeleteUser(payload) {
      if (isAndroid) return parseJsonSafe(window.StudNative.adminDeleteUser(JSON.stringify(payload)), { ok: false, error: 'Erro ao excluir usuário.' });
      return window.StudIosAdapter.adminDeleteUser(payload);
    },
    async getDashboardStats() {
      if (isAndroid) return parseJsonSafe(window.StudNative.getDashboardStats(), {});
      return window.StudIosAdapter.getDashboardStats();
    },
    async listBirds(params) {
      if (isAndroid) return parseJsonSafe(window.StudNative.listBirds(JSON.stringify(params)), { total: 0, items: [] });
      return window.StudIosAdapter.listBirds(params);
    },
    async getBirdFull(id) {
      if (isAndroid) return parseJsonSafe(window.StudNative.getBirdFull(Number(id)), null);
      return window.StudIosAdapter.getBirdFull(Number(id));
    },
    async saveBird(data) {
      if (isAndroid) return parseJsonSafe(window.StudNative.saveBird(JSON.stringify(data)), { ok: false });
      return window.StudIosAdapter.saveBird(data);
    },
    async duplicateBird(id) {
      if (isAndroid) return parseJsonSafe(window.StudNative.duplicateBird(Number(id)), { ok: false });
      return window.StudIosAdapter.duplicateBird(Number(id));
    },
    async bulkCreateNinhada(spec) {
      if (isAndroid) return parseJsonSafe(window.StudNative.bulkCreateNinhada(JSON.stringify(spec)), { ok: false });
      return window.StudIosAdapter.bulkCreateNinhada(spec);
    },
    async deleteBird(id) {
      if (isAndroid) return parseJsonSafe(window.StudNative.deleteBird(Number(id)), { ok: false });
      return window.StudIosAdapter.deleteBird(Number(id));
    },
    async searchParents(sexo, query) {
      if (isAndroid) return parseJsonSafe(window.StudNative.searchParents(sexo, query), []);
      return window.StudIosAdapter.searchParents(sexo, query);
    },
    async getDistinctRacas() {
      if (isAndroid) return parseJsonSafe(window.StudNative.getDistinctRacas(), []);
      return window.StudIosAdapter.getDistinctRacas();
    },
    async getSettings() {
      if (isAndroid) return parseJsonSafe(window.StudNative.getSettings(), {});
      return window.StudIosAdapter.getSettings();
    },
    async saveSettings(data) {
      if (isAndroid) return parseJsonSafe(window.StudNative.saveSettings(JSON.stringify(data)), {});
      return window.StudIosAdapter.saveSettings(data);
    },
    async peekNextCodigo() {
      if (isAndroid) return window.StudNative.peekNextCodigo();
      return window.StudIosAdapter.peekNextCodigo();
    },
    async countFilteredBirds(filter) {
      if (isAndroid) return parseInt(window.StudNative.countFilteredBirds(JSON.stringify(filter)), 10) || 0;
      return window.StudIosAdapter.countFilteredBirds(filter);
    },
    async setPrimaryPhoto(birdId, photoId) {
      if (isAndroid) return parseJsonSafe(window.StudNative.setPrimaryPhoto(Number(birdId), Number(photoId)), []);
      return window.StudIosAdapter.setPrimaryPhoto(Number(birdId), Number(photoId));
    },
    async updatePhotoCaption(photoId, caption) {
      if (isAndroid) return parseJsonSafe(window.StudNative.updatePhotoCaption(Number(photoId), caption), {});
      return window.StudIosAdapter.updatePhotoCaption(Number(photoId), caption);
    },
    async deletePhoto(birdId, photoId) {
      if (isAndroid) return parseJsonSafe(window.StudNative.deletePhoto(Number(birdId), Number(photoId)), []);
      return window.StudIosAdapter.deletePhoto(Number(birdId), Number(photoId));
    }
  };

  function thumbSrcFor(item) {
    if (!item) return '';
    if (isAndroid) return item.primary_thumb ? ('/media/thumb/' + item.primary_thumb) : '';
    return item.thumb_url || '';
  }

  function photoSrcFor(f) {
    if (!f) return '';
    if (isAndroid) return f.file_name ? ('/media/photo/' + f.file_name) : '';
    return f.photo_url || f.thumb_url || '';
  }

  function photoThumbSrcFor(f) {
    if (!f) return '';
    if (isAndroid) return f.thumb_name ? ('/media/thumb/' + f.thumb_name) : '';
    return f.thumb_url || f.photo_url || '';
  }

  // ==================== Navigation ====================
  window.switchTab = function (tab) {
    if (tab === 'users' && !isMaster()) {
      tab = 'home';
    }
    currentTab = tab;
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    const viewEl = $('view-' + tab);
    if (viewEl) viewEl.classList.add('active');

    document.querySelectorAll('.nav-item, .side-nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });

    $('fabNew').style.display = (canEditBirds() && (tab === 'home' || tab === 'book')) ? 'flex' : 'none';
    window.scrollTo(0, 0);

    if (tab === 'home') refreshHome();
    if (tab === 'book') refreshBook(true);
    if (tab === 'export') refreshExportView();
    if (tab === 'settings') loadSettingsForm();
    if (tab === 'users') loadMasterUsersView();
  };

  window.filterAndOpenBook = function (situacao) {
    bookState.situacao = situacao;
    document.querySelectorAll('#sitChips .chip-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.sit === situacao);
    });
    switchTab('book');
  };

  // ==================== Home / Dashboard ====================
  async function refreshHome() {
    const stats = await Api.getDashboardStats();
    const total = stats.total || 0;
    const bySit = stats.bySituacao || {};

    $('heroTotalPill').textContent = total === 1 ? '1 ave registrada' : `${total.toLocaleString('pt-BR')} aves registradas`;
    $('kpiTotal').textContent = total.toLocaleString('pt-BR');
    $('kpiPlantel').textContent = (bySit['Plantel'] || 0).toLocaleString('pt-BR');
    $('kpiMachos').textContent = (stats.machos || 0).toLocaleString('pt-BR');
    $('kpiFemeas').textContent = (stats.femeas || 0).toLocaleString('pt-BR');
    $('sitVenda').textContent = (bySit['Venda'] || 0).toLocaleString('pt-BR');
    $('sitEmprestimo').textContent = (bySit['Empréstimo'] || 0).toLocaleString('pt-BR');
    $('sitTransferencia').textContent = (bySit['Transferência'] || 0).toLocaleString('pt-BR');
    const tp = stats.totalPhotos || 0;
    $('kpiPhotosLabel').textContent = tp === 1 ? '1 foto salva' : `${tp.toLocaleString('pt-BR')} fotos salvas`;

    const vacList = stats.upcomingVaccines || [];
    const vacWrap = $('upcomingVaccinesList');
    if (!vacList.length) {
      vacWrap.innerHTML = '<p class="helper-text">Nenhuma próxima dose registrada ainda.</p>';
    } else {
      vacWrap.innerHTML = vacList.map((v) => `
        <div class="vac-item" onclick="openBird(${v.bird_id})">
          <div style="min-width:0;">
            <strong style="font-size:13px;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ${esc(v.nome || v.codigo_ind || 'Ave')} — ${esc(v.procedimento || 'Vacina')}
            </strong>
            <span style="font-size:11px;color:#a5b4c8;">${esc(v.codigo_ind || '')}${v.produto_lote ? ' • ' + esc(v.produto_lote) : ''}</span>
          </div>
          <span class="vac-date">${esc(v.prox_dose)}</span>
        </div>
      `).join('');
    }

    const recent = stats.recentBirds || [];
    const rWrap = $('recentBirdsList');
    if (!recent.length) {
      rWrap.innerHTML = `
        <div class="empty-state">
          <img src="img/logo-emblema.png" alt="Stud GB Gold" />
          <p>Seu Livro de Registro está pronto!<br>Toque em <strong>+ Nova Ficha</strong> ou <strong>Lote / Ninhada</strong> para começar.</p>
        </div>`;
    } else {
      rWrap.innerHTML = recent.map(renderBirdCardHtml).join('');
    }
  }

  function renderBirdCardHtml(b) {
    const thumb = thumbSrcFor(b);
    const title = b.nome || (b.anilha_dedo ? ('Anilha ' + b.anilha_dedo) : (b.codigo_ind || 'Ave sem nome'));
    const subParts = [];
    if (b.codigo_ind) subParts.push(b.codigo_ind);
    if (b.anilha_dedo && b.nome) subParts.push('Anilha: ' + b.anilha_dedo);
    if (b.sexo) subParts.push(b.sexo);
    if (b.cor_plumagem) subParts.push(b.cor_plumagem);
    const pedParts = [];
    if (b.pai_nome) pedParts.push('Pai: ' + b.pai_nome);
    if (b.mae_nome) pedParts.push('Mãe: ' + b.mae_nome);
    const sit = b.situacao || 'Plantel';
    const sitClass = 'st-' + sit;

    return `
      <div class="bird-card" onclick="openBird(${b.id})">
        <div class="bird-thumb-wrap">
          ${thumb
            ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.onerror=null;this.src='img/logo-emblema.png';this.classList.add('bird-thumb-placeholder');" />`
            : `<img src="img/logo-emblema.png" alt="" class="bird-thumb-placeholder" />`}
          ${(b.photo_count || 0) > 0 ? `<span class="photo-count-badge">📷 ${b.photo_count}</span>` : ''}
        </div>
        <div class="bird-info">
          <div class="bird-top">
            <div class="bird-name">${esc(title)}</div>
            <span class="status-pill ${esc(sitClass)}">${esc(sit)}</span>
          </div>
          <div class="bird-sub">${esc(subParts.join(' • ') || (b.raca_linhagem || 'Galo Mura'))}</div>
          ${pedParts.length ? `<div class="bird-pedigree-line">${esc(pedParts.join(' | '))}</div>` : ''}
        </div>
        <button class="bird-wa-btn" type="button" title="Enviar no WhatsApp" onclick="event.stopPropagation(); quickWhatsApp(${b.id})">💬</button>
      </div>
    `;
  }

  // ==================== Book / Paginated Plantel List ====================
  async function loadRacas() {
    const dbRacas = await Api.getDistinctRacas();
    const merged = Array.from(new Set(DEFAULT_RACAS.concat(dbRacas || [])));

    $('listRacas').innerHTML = merged.map((r) => `<option value="${esc(r)}"></option>`).join('');

    const curFilter = $('filterRaca').value || 'Todas';
    $('filterRaca').innerHTML = '<option value="Todas">Todas linhagens</option>' +
      (dbRacas || []).map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
    if (Array.from($('filterRaca').options).some((o) => o.value === curFilter)) $('filterRaca').value = curFilter;

    const curExp = $('expRaca').value || 'Todas';
    $('expRaca').innerHTML = '<option value="Todas">Todas as linhagens</option>' +
      (dbRacas || []).map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
    if (Array.from($('expRaca').options).some((o) => o.value === curExp)) $('expRaca').value = curExp;
  }

  async function refreshBook(reset) {
    if (reset) {
      bookState.offset = 0;
      bookState.items = [];
    }
    const res = await Api.listBirds({
      query: bookState.query,
      situacao: bookState.situacao,
      sexo: bookState.sexo,
      raca: bookState.raca,
      sortBy: bookState.sortBy,
      limit: bookState.limit,
      offset: bookState.offset
    });
    bookState.total = res.total || 0;
    const batch = res.items || [];
    bookState.items = reset ? batch : bookState.items.concat(batch);
    bookState.offset = bookState.items.length;

    $('bookCountLabel').textContent = `${bookState.total.toLocaleString('pt-BR')} fichas encontradas` +
      (bookState.items.length < bookState.total ? ` (exibindo ${bookState.items.length})` : '');

    const wrap = $('bookList');
    if (!bookState.items.length) {
      wrap.innerHTML = `
        <div class="empty-state">
          <img src="img/logo-emblema.png" alt="" />
          <p>Nenhuma ficha encontrada com os filtros atuais.</p>
        </div>`;
    } else {
      wrap.innerHTML = bookState.items.map(renderBirdCardHtml).join('');
    }
    $('btnLoadMore').style.display = bookState.items.length < bookState.total ? 'inline-flex' : 'none';
  }

  window.loadMoreBirds = () => refreshBook(false);
  window.clearBookSearch = () => {
    $('bookSearch').value = '';
    $('bookSearchClear').style.display = 'none';
    bookState.query = '';
    refreshBook(true);
  };

  // ==================== Ficha Editor ====================
  window.openNewFicha = async function () {
    prevTabBeforeFicha = (currentTab === 'ficha') ? prevTabBeforeFicha : currentTab;
    appSettings = await Api.getSettings();
    const nextCode = await Api.peekNextCodigo();

    ficha = {
      id: 0,
      sexo: '',
      situacao: 'Plantel',
      pai_id: null,
      mae_id: null,
      lastPaiText: '',
      lastMaeText: '',
      fotos: [],
      filhos: []
    };

    $('fNome').value = '';
    $('fRaca').value = appSettings.default_raca || 'Galo Mura';
    $('fNasc').value = '';
    $('fAnilha').value = '';
    $('fCodigo').value = nextCode || '';
    $('fPostura').value = '';
    $('fCor').value = '';
    $('fPai').value = '';
    $('fAvoPatM').value = '';
    $('fAvoPatF').value = '';
    $('fMae').value = '';
    $('fAvoMatM').value = '';
    $('fAvoMatF').value = '';
    $('fMovData').value = '';
    $('fDestino').value = '';
    $('fResp').value = appSettings.default_responsavel || '';
    $('fObs').value = '';

    selectSexo('');
    selectSituacao('Plantel');
    renderSanitarioRows([]);
    renderPesagensRows([]);
    renderFichaPhotos();
    renderFilhos([]);
    $('btnDeleteFicha').style.display = 'none';
    $('btnDuplicateSibling').disabled = true;

    switchTab('ficha');
    applyFichaEditability();
  };

  window.openBird = async function (id) {
    const b = await Api.getBirdFull(id);
    if (!b || b.ok === false) {
      toast('Ficha não encontrada.');
      return;
    }
    prevTabBeforeFicha = (currentTab === 'ficha') ? prevTabBeforeFicha : currentTab;
    ficha = {
      id: b.id,
      sexo: b.sexo || '',
      situacao: b.situacao || 'Plantel',
      pai_id: b.pai_id || null,
      mae_id: b.mae_id || null,
      lastPaiText: b.pai_nome || '',
      lastMaeText: b.mae_nome || '',
      fotos: b.fotos || [],
      filhos: b.filhos || []
    };

    $('fNome').value = b.nome || '';
    $('fRaca').value = b.raca_linhagem || '';
    $('fNasc').value = b.nascimento || '';
    $('fAnilha').value = b.anilha_dedo || '';
    $('fCodigo').value = b.codigo_ind || '';
    $('fPostura').value = b.postura_eclosao || '';
    $('fCor').value = b.cor_plumagem || '';
    $('fPai').value = b.pai_nome || '';
    $('fAvoPatM').value = b.avo_pat_m || '';
    $('fAvoPatF').value = b.avo_pat_f || '';
    $('fMae').value = b.mae_nome || '';
    $('fAvoMatM').value = b.avo_mat_m || '';
    $('fAvoMatF').value = b.avo_mat_f || '';
    $('fMovData').value = b.mov_data || '';
    $('fDestino').value = b.destino_comprador || '';
    $('fResp').value = b.assinatura_resp || '';
    $('fObs').value = b.observacoes || '';

    selectSexo(ficha.sexo);
    selectSituacao(ficha.situacao);
    renderSanitarioRows(b.sanitario || []);
    renderPesagensRows(b.pesagens || []);
    renderFichaPhotos();
    renderFilhos(b.filhos || []);
    $('btnDeleteFicha').style.display = canDeleteBirds() ? 'inline-flex' : 'none';
    $('btnDuplicateSibling').disabled = false;

    switchTab('ficha');
    applyFichaEditability();
  };

  window.closeFicha = function () {
    switchTab(prevTabBeforeFicha || 'home');
  };

  window.selectSexo = function (val) {
    ficha.sexo = val;
    document.querySelectorAll('#fSexoGroup .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.val === val);
    });
  };

  window.selectSituacao = function (val) {
    ficha.situacao = val || 'Plantel';
    document.querySelectorAll('#fSituacaoGroup .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.val === ficha.situacao);
    });
  };

  window.clearParentIdIfChanged = function (which) {
    if (which === 'pai' && $('fPai').value.trim() !== ficha.lastPaiText) {
      ficha.pai_id = null;
    }
    if (which === 'mae' && $('fMae').value.trim() !== ficha.lastMaeText) {
      ficha.mae_id = null;
    }
  };

  function todayIso() {
    const d = new Date();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${m}-${day}`;
  }

  // Dynamic Rows: Sanitário
  function collectSanitario() {
    return Array.from(document.querySelectorAll('#sanitarioRows .dyn-row')).map((row) => ({
      data: row.querySelector('.s-data').value.trim(),
      procedimento: row.querySelector('.s-proc').value.trim(),
      produto_lote: row.querySelector('.s-lote').value.trim(),
      prox_dose: row.querySelector('.s-prox').value.trim()
    }));
  }

  function renderSanitarioRows(rows) {
    const wrap = $('sanitarioRows');
    if (!rows || !rows.length) {
      wrap.innerHTML = '<p style="font-size:12px;color:#5d6675;margin:0 0 6px;">Toque em um procedimento rápido acima ou em <strong>+ Linha</strong>.</p>';
      return;
    }
    wrap.innerHTML = rows.map((r, i) => `
      <div class="dyn-row">
        <div class="dyn-row-head">
          <span>Registro #${i + 1}</span>
          <button class="row-del-btn" type="button" onclick="removeSanitarioRow(${i})">Remover</button>
        </div>
        <div class="dyn-grid-2">
          <input class="s-data" type="date" value="${esc(r.data)}" />
          <input class="s-prox" type="date" value="${esc(r.prox_dose)}" placeholder="Próx. dose" title="Próxima dose" />
        </div>
        <div class="dyn-grid-1" style="margin-bottom:7px;">
          <input class="s-proc" type="text" placeholder="Procedimento / Vacina" value="${esc(r.procedimento)}" />
        </div>
        <div class="dyn-grid-1">
          <input class="s-lote" type="text" placeholder="Produto / Lote" value="${esc(r.produto_lote)}" />
        </div>
      </div>
    `).join('');
  }

  window.addSanitarioRow = function (procPreset) {
    const rows = collectSanitario();
    rows.push({
      data: todayIso(),
      procedimento: procPreset || '',
      produto_lote: '',
      prox_dose: ''
    });
    renderSanitarioRows(rows);
  };

  window.removeSanitarioRow = function (idx) {
    const rows = collectSanitario();
    rows.splice(idx, 1);
    renderSanitarioRows(rows);
  };

  // Dynamic Rows: Pesagens
  function collectPesagens() {
    return Array.from(document.querySelectorAll('#pesagensRows .dyn-row')).map((row) => ({
      data: row.querySelector('.p-data').value.trim(),
      peso_kg: row.querySelector('.p-peso').value.trim(),
      manejo: row.querySelector('.p-manejo').value.trim()
    }));
  }

  function updateLatestWeightBadge(rows) {
    const filled = (rows || []).filter((r) => r.peso_kg);
    $('latestWeightBadge').textContent = filled.length ? `Último: ${filled[filled.length - 1].peso_kg} kg` : '';
  }

  function renderPesagensRows(rows) {
    const wrap = $('pesagensRows');
    updateLatestWeightBadge(rows);
    if (!rows || !rows.length) {
      wrap.innerHTML = '<p style="font-size:12px;color:#5d6675;margin:0 0 8px;">Nenhuma pesagem registrada.</p>';
      return;
    }
    wrap.innerHTML = rows.map((r, i) => `
      <div class="dyn-row">
        <div class="dyn-row-head">
          <span>Pesagem #${i + 1}</span>
          <button class="row-del-btn" type="button" onclick="removePesagemRow(${i})">Remover</button>
        </div>
        <div class="dyn-grid-2">
          <input class="p-data" type="date" value="${esc(r.data)}" />
          <input class="p-peso" type="number" step="0.01" min="0" placeholder="Peso (Kg)" value="${esc(r.peso_kg)}" oninput="refreshWeightBadge()" />
        </div>
        <div class="dyn-grid-1">
          <input class="p-manejo" type="text" list="listManejo" placeholder="Manejo / Observações (ex.: Recria, Muda...)" value="${esc(r.manejo)}" />
        </div>
      </div>
    `).join('');
  }

  window.refreshWeightBadge = () => updateLatestWeightBadge(collectPesagens());
  window.addPesagemRow = function () {
    const rows = collectPesagens();
    rows.push({ data: todayIso(), peso_kg: '', manejo: '' });
    renderPesagensRows(rows);
  };
  window.removePesagemRow = function (idx) {
    const rows = collectPesagens();
    rows.splice(idx, 1);
    renderPesagensRows(rows);
  };

  function renderFilhos(list) {
    const wrap = $('fichaFilhosWrap');
    if (!list || !list.length) {
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = 'block';
    $('fichaFilhosCount').textContent = list.length;
    $('fichaFilhosList').innerHTML = list.map((ch) => `
      <div class="child-item" onclick="openBird(${ch.id})">
        <div>
          <strong style="color:#0b192c;font-size:13px;">${esc(ch.nome || ch.codigo_ind || 'Ave')}</strong>
          <div style="font-size:11px;color:#5d6675;">${esc(ch.codigo_ind || '')}${ch.sexo ? ' • ' + esc(ch.sexo) : ''}</div>
        </div>
        <span class="status-pill st-${esc(ch.situacao || 'Plantel')}">${esc(ch.situacao || 'Plantel')}</span>
      </div>
    `).join('');
  }

  function gatherFichaPayload() {
    return {
      id: ficha.id || 0,
      codigo_ind: $('fCodigo').value.trim(),
      nome: $('fNome').value.trim(),
      raca_linhagem: $('fRaca').value.trim(),
      sexo: ficha.sexo,
      nascimento: $('fNasc').value.trim(),
      anilha_dedo: $('fAnilha').value.trim(),
      postura_eclosao: $('fPostura').value.trim(),
      cor_plumagem: $('fCor').value.trim(),
      pai_id: ficha.pai_id,
      pai_nome: $('fPai').value.trim(),
      avo_pat_m: $('fAvoPatM').value.trim(),
      avo_pat_f: $('fAvoPatF').value.trim(),
      mae_id: ficha.mae_id,
      mae_nome: $('fMae').value.trim(),
      avo_mat_m: $('fAvoMatM').value.trim(),
      avo_mat_f: $('fAvoMatF').value.trim(),
      situacao: ficha.situacao || 'Plantel',
      mov_data: $('fMovData').value.trim(),
      destino_comprador: $('fDestino').value.trim(),
      assinatura_resp: $('fResp').value.trim(),
      observacoes: $('fObs').value.trim(),
      sanitario: collectSanitario(),
      pesagens: collectPesagens()
    };
  }

  window.saveCurrentFicha = async function (silent) {
    const payload = gatherFichaPayload();
    const res = await Api.saveBird(payload);
    if (!res || !res.ok) {
      toast((res && res.error) || 'Erro ao salvar ficha.');
      return null;
    }
    ficha.id = res.id;
    ficha.lastPaiText = payload.pai_nome;
    ficha.lastMaeText = payload.mae_nome;
    if (res.codigo_ind) $('fCodigo').value = res.codigo_ind;
    $('btnDeleteFicha').style.display = 'inline-flex';
    $('btnDuplicateSibling').disabled = false;
    await loadRacas();
    if (!silent) toast(`Ficha ${res.codigo_ind || ''} salva!`);
    return res.id;
  };

  window.duplicateCurrentAsSibling = async function () {
    const id = ficha.id > 0 ? ficha.id : await saveCurrentFicha(true);
    if (!id) return;
    const res = await Api.duplicateBird(id);
    if (res && res.ok) {
      toast(`Irmão criado: ${res.codigo_ind}! Preencha nome/anilha.`);
      openBird(res.id);
    } else {
      toast('Erro ao duplicar ficha.');
    }
  };

  window.deleteCurrentFicha = async function () {
    if (!ficha.id) return;
    if (!confirm('Deseja realmente excluir esta ficha e todas as fotos dela? Essa ação não pode ser desfeita.')) return;
    const res = await Api.deleteBird(ficha.id);
    if (res && res.ok) {
      toast('Ficha excluída.');
      closeFicha();
    } else {
      toast('Erro ao excluir ficha.');
    }
  };

  // ==================== Photos ====================
  function renderFichaPhotos() {
    const fotos = ficha.fotos || [];
    $('fichaPhotoCount').textContent = fotos.length === 1 ? '1 foto' : `${fotos.length} fotos`;
    const primary = fotos.find((f) => f.is_primary) || fotos[0] || null;
    const mainBox = $('fichaMainPhotoBox');
    mainBox.innerHTML = '';
    if (primary) {
      const pSrc = photoSrcFor(primary);
      if (pSrc) {
        const img = document.createElement('img');
        img.alt = 'Foto principal';
        img.onerror = function () {
          mainBox.innerHTML = '<span class="ph-broken">⚠️ Erro na imagem<br>Toque para gerenciar</span>';
        };
        img.src = pSrc;
        mainBox.appendChild(img);
      } else {
        mainBox.innerHTML = '<span class="ph-broken">⚠️ Erro na imagem<br>Toque para gerenciar</span>';
      }
    } else {
      mainBox.innerHTML = '<span class="ph-empty">📷 Sem foto principal</span>';
    }

    const strip = $('fichaPhotoStrip');
    strip.innerHTML = '';
    fotos.forEach((f) => {
      const item = document.createElement('div');
      item.className = 'photo-thumb-item' + (f.is_primary ? ' primary' : '');
      item.onclick = () => window.openPhotoLightbox(f.id);

      const tSrc = photoThumbSrcFor(f);
      if (tSrc) {
        const img = document.createElement('img');
        img.alt = 'Foto';
        img.onerror = function () {
          item.innerHTML = '<span class="ph-broken">⚠️</span>' + (f.is_primary ? '<span class="photo-star">★</span>' : '');
        };
        img.src = tSrc;
        item.appendChild(img);
      } else {
        const sp = document.createElement('span');
        sp.className = 'ph-broken';
        sp.textContent = '⚠️';
        item.appendChild(sp);
      }
      if (f.is_primary) {
        const star = document.createElement('span');
        star.className = 'photo-star';
        star.textContent = '★';
        item.appendChild(star);
      }
      strip.appendChild(item);
    });
  }

  async function ensureSavedForPhoto() {
    if (ficha.id > 0) return ficha.id;
    const id = await saveCurrentFicha(true);
    if (id) toast('Ficha criada para anexar fotos.');
    return id;
  }

  window.triggerCapturePhoto = async function () {
    if (!isAndroid) {
      // Trigger picker synchronously inside user gesture (required by iOS Safari!)
      pendingWebPhotoAction = ficha.id > 0 ? ficha.id : 'unsaved';
      $('webCameraInput').value = '';
      $('webCameraInput').click();
      return;
    }
    const id = await ensureSavedForPhoto();
    if (!id) return;
    window.StudNative.capturePhoto(Number(id));
  };

  window.triggerPickPhotos = async function () {
    if (!isAndroid) {
      // Trigger picker synchronously inside user gesture (required by iOS Safari!)
      pendingWebPhotoAction = ficha.id > 0 ? ficha.id : 'unsaved';
      $('webGalleryInput').value = '';
      $('webGalleryInput').click();
      return;
    }
    const id = await ensureSavedForPhoto();
    if (!id) return;
    window.StudNative.pickPhotos(Number(id));
  };

  window.openPrimaryPhotoLightbox = function () {
    const fotos = ficha.fotos || [];
    const primary = fotos.find((f) => f.is_primary) || fotos[0];
    if (primary) openPhotoLightbox(primary.id);
    else triggerPickPhotos();
  };

  window.openPhotoLightbox = function (photoId) {
    const f = (ficha.fotos || []).find((x) => Number(x.id) === Number(photoId));
    if (!f) return;
    activePhotoObj = f;
    $('lightboxImg').src = photoSrcFor(f);
    $('photoCaptionInput').value = f.caption || '';
    $('photoModalTitle').textContent = f.is_primary ? '★ Foto Principal' : 'Foto da Ave';
    $('btnSetPrimaryPhoto').style.display = f.is_primary ? 'none' : 'inline-flex';
    openModal('photoModal');
  };

  window.savePhotoCaption = async function () {
    if (!activePhotoObj) return;
    const cap = $('photoCaptionInput').value.trim();
    await Api.updatePhotoCaption(activePhotoObj.id, cap);
    activePhotoObj.caption = cap;
    toast('Legenda salva!');
  };

  window.makeCurrentPhotoPrimary = async function () {
    if (!activePhotoObj || !ficha.id) return;
    ficha.fotos = await Api.setPrimaryPhoto(ficha.id, activePhotoObj.id);
    renderFichaPhotos();
    closeModal('photoModal');
    toast('Foto principal atualizada!');
  };

  window.shareCurrentPhotoWa = async function () {
    if (!activePhotoObj || !ficha.id) return;
    if (isAndroid) {
      window.StudNative.shareSinglePhotoWhatsApp(Number(ficha.id), activePhotoObj.file_name);
    } else {
      const r = await window.StudIosAdapter.shareBirdPhotoWithText(ficha.id, activePhotoObj.id);
      if (r && r.message) toast(r.message);
    }
  };

  window.deleteCurrentPhoto = async function () {
    if (!activePhotoObj || !ficha.id) return;
    if (!confirm('Excluir esta foto da ficha?')) return;
    ficha.fotos = await Api.deletePhoto(ficha.id, activePhotoObj.id);
    renderFichaPhotos();
    closeModal('photoModal');
    toast('Foto excluída.');
  };

  // ==================== Parent Picker ====================
  window.openParentPicker = function (sexo) {
    parentPickerSexo = sexo;
    $('parentModalTitle').textContent = sexo === 'Macho' ? 'Buscar Reprodutor (Pai)' : 'Buscar Matriz (Mãe)';
    $('parentSearchInput').value = '';
    openModal('parentModal');
    runParentSearch();
  };

  window.runParentSearch = async function () {
    const q = $('parentSearchInput').value.trim();
    const list = await Api.searchParents(parentPickerSexo, q);
    const wrap = $('parentSearchResults');
    if (!list || !list.length) {
      wrap.innerHTML = '<p class="helper-text">Nenhuma ave encontrada. Você pode digitar o nome manualmente na ficha.</p>';
      return;
    }
    wrap.innerHTML = list.map((p) => `
      <div class="share-option" onclick="selectParent(${p.id}, ${esc(JSON.stringify(p))})">
        <span class="so-ic">${parentPickerSexo === 'Macho' ? '🐓' : '🐔'}</span>
        <div>
          <strong>${esc(p.nome || p.codigo_ind || 'Ave')}</strong>
          <span>${esc([p.codigo_ind, p.anilha_dedo, p.raca_linhagem].filter(Boolean).join(' • '))}</span>
        </div>
      </div>
    `).join('');
  };

  window.selectParent = function (id, p) {
    const display = p.nome || p.codigo_ind || '';
    if (parentPickerSexo === 'Macho') {
      ficha.pai_id = id;
      ficha.lastPaiText = display;
      $('fPai').value = display;
      if (p.pai_nome) $('fAvoPatM').value = p.pai_nome;
      if (p.mae_nome) $('fAvoPatF').value = p.mae_nome;
      toast('Reprodutor e avós paternos preenchidos!');
    } else {
      ficha.mae_id = id;
      ficha.lastMaeText = display;
      $('fMae').value = display;
      if (p.pai_nome) $('fAvoMatM').value = p.pai_nome;
      if (p.mae_nome) $('fAvoMatF').value = p.mae_nome;
      toast('Matriz e avós maternos preenchidos!');
    }
    closeModal('parentModal');
  };

  // ==================== WhatsApp Share Sheet ====================
  let shareBirdId = 0;

  window.quickWhatsApp = function (birdId) {
    shareBirdId = Number(birdId);
    $('shareBirdLabel').textContent = 'Escolha o formato de envio desta ficha:';
    $('sharePhone').value = '';
    openModal('shareModal');
  };

  window.openShareSheet = async function () {
    const id = ficha.id > 0 ? ficha.id : await saveCurrentFicha(true);
    if (!id) return;
    shareBirdId = id;
    const label = ($('fNome').value.trim() || $('fCodigo').value.trim() || ('Ave #' + id));
    $('shareBirdLabel').textContent = `Ficha: ${label}`;
    $('sharePhone').value = '';
    openModal('shareModal');
  };

  window.shareBirdAction = async function (action) {
    if (!shareBirdId) return;
    const phone = $('sharePhone').value.trim();
    closeModal('shareModal');

    if (isAndroid) {
      if (action === 'pdf_photos') window.StudNative.shareBirdWhatsAppPdf(shareBirdId, true, 'whatsapp');
      else if (action === 'pdf_only') window.StudNative.shareBirdWhatsAppPdf(shareBirdId, false, 'whatsapp');
      else if (action === 'save_pdf') window.StudNative.shareBirdWhatsAppPdf(shareBirdId, true, 'downloads');
      else if (action === 'text_photo') {
        const r = parseJsonSafe(window.StudNative.shareBirdWhatsAppText(shareBirdId, true, ''), {});
        if (r && r.ok === false) toast(r.error);
      } else if (action === 'text_only') {
        const r = parseJsonSafe(window.StudNative.shareBirdWhatsAppText(shareBirdId, false, phone), {});
        if (r && r.ok === false) toast(r.error);
      } else if (action === 'all_photos') {
        const r = parseJsonSafe(window.StudNative.shareBirdAllPhotosWhatsApp(shareBirdId), {});
        if (r && r.ok === false) toast(r.error || 'Nenhuma foto encontrada.');
      }
      return;
    }

    // iOS / PWA / Desktop fallback
    try {
      if (action === 'pdf_photos') {
        showProgress(40, 'Gerando PDF oficial + fotos...');
        const r = await window.StudIosAdapter.shareBirdPdf(shareBirdId, true, 'whatsapp');
        hideProgress(); toast(r.message);
      } else if (action === 'pdf_only') {
        showProgress(40, 'Gerando PDF oficial...');
        const r = await window.StudIosAdapter.shareBirdPdf(shareBirdId, false, 'whatsapp');
        hideProgress(); toast(r.message);
      } else if (action === 'save_pdf') {
        showProgress(40, 'Gerando PDF para salvar...');
        const r = await window.StudIosAdapter.shareBirdPdf(shareBirdId, true, 'downloads');
        hideProgress(); toast(r.message);
      } else if (action === 'text_photo') {
        const r = await window.StudIosAdapter.shareBirdPhotoWithText(shareBirdId, 'primary');
        toast(r.message);
      } else if (action === 'text_only') {
        const bird = await Api.getBirdFull(shareBirdId);
        const text = window.StudIosAdapter.formatBirdWhatsAppText(bird);
        const r = await window.StudIosAdapter.shareTextWhatsApp(text, phone);
        toast(r.message);
      } else if (action === 'all_photos') {
        const r = await window.StudIosAdapter.shareBirdPhotoWithText(shareBirdId, 'all');
        toast(r.message);
      }
    } catch (e) {
      hideProgress();
      toast('Erro ao compartilhar: ' + (e.message || e), 3800);
    }
  };

  // ==================== Bulk Ninhada ====================
  window.openBulkModal = async function () {
    appSettings = await Api.getSettings();
    $('bRaca').value = appSettings.default_raca || 'Galo Mura';
    $('bNasc').value = todayIso();
    openModal('bulkModal');
  };

  window.submitBulkNinhada = async function () {
    const count = parseInt($('bCount').value, 10) || 0;
    if (count < 1 || count > 500) {
      toast('Informe uma quantidade entre 1 e 500 aves.');
      return;
    }
    closeModal('bulkModal');
    showProgress(35, `Criando ${count} fichas do lote...`);
    try {
      const res = await Api.bulkCreateNinhada({
        count,
        sexo: $('bSexo').value,
        raca_linhagem: $('bRaca').value.trim(),
        nascimento: $('bNasc').value.trim(),
        postura_eclosao: $('bPostura').value.trim(),
        cor_plumagem: $('bCor').value.trim(),
        nome_prefix: $('bNomePrefix').value.trim(),
        anilha_prefix: $('bAnilhaPrefix').value.trim(),
        pai_nome: $('bPai').value.trim(),
        avo_pat_m: $('bAvoPatM').value.trim(),
        avo_pat_f: $('bAvoPatF').value.trim(),
        mae_nome: $('bMae').value.trim(),
        avo_mat_m: $('bAvoMatM').value.trim(),
        avo_mat_f: $('bAvoMatF').value.trim()
      });
      hideProgress();
      if (res && res.ok) {
        toast(`${res.created} fichas criadas (${res.firstCodigo} até ${res.lastCodigo})!`, 4200);
        await loadRacas();
        refreshHome();
        if (currentTab === 'book') refreshBook(true);
      } else {
        toast((res && res.error) || 'Erro ao criar lote.');
      }
    } catch (e) {
      hideProgress();
      toast('Erro: ' + (e.message || e));
    }
  };

  // ==================== Export Book ====================
  function currentExportFilter() {
    return {
      situacao: $('expSituacao').value,
      raca: $('expRaca').value
    };
  }

  async function refreshExportView() {
    await loadRacas();
    await refreshExportCount();
  }

  window.refreshExportCount = async function () {
    const cnt = await Api.countFilteredBirds(currentExportFilter());
    $('exportCountPill').textContent = cnt === 1 ? '1 ficha selecionada' : `${cnt.toLocaleString('pt-BR')} fichas selecionadas`;
  };

  window.runExportBookPdf = async function (target) {
    const filter = currentExportFilter();
    const includePhotos = $('expIncludePhotos').checked;
    const mode = $('expCompact').checked ? 'compact' : 'full';
    if (isAndroid) {
      window.StudNative.exportBookPdf(JSON.stringify(filter), includePhotos, mode, target);
      return;
    }
    try {
      showProgress(5, 'Preparando Livro em PDF...');
      const r = await window.StudIosAdapter.exportBookPdf(filter, includePhotos, mode, target, (pct, msg) => showProgress(pct, msg));
      hideProgress();
      toast(r.message || 'Livro exportado!', 3800);
    } catch (e) {
      hideProgress();
      toast(e.message || 'Erro ao exportar PDF.', 3800);
    }
  };

  window.runExportCsv = async function (target) {
    const filter = currentExportFilter();
    if (isAndroid) {
      window.StudNative.exportBookCsv(JSON.stringify(filter), target);
      return;
    }
    try {
      showProgress(10, 'Gerando planilha Excel/CSV...');
      const r = await window.StudIosAdapter.exportBookCsv(filter, target, (pct, msg) => showProgress(pct, msg));
      hideProgress();
      toast(r.message || 'Planilha gerada!');
    } catch (e) {
      hideProgress();
      toast(e.message || 'Erro ao exportar planilha.');
    }
  };

  window.runExportBackup = async function (target) {
    const includePhotos = $('expBackupPhotos').checked;
    if (isAndroid) {
      window.StudNative.exportBackupZip(includePhotos, target);
      return;
    }
    try {
      showProgress(10, 'Gerando backup completo (.JSON)...');
      const r = await window.StudIosAdapter.exportBackupJson(includePhotos, target, (pct, msg) => showProgress(pct, msg));
      hideProgress();
      toast(r.message || 'Backup salvo!');
    } catch (e) {
      hideProgress();
      toast(e.message || 'Erro ao gerar backup.');
    }
  };

  window.runImportBackup = function () {
    if (isAndroid) {
      window.StudNative.importBackupZip();
    } else {
      $('webBackupInput').value = '';
      $('webBackupInput').click();
    }
  };

  // ==================== CPF + Alphanumeric Auth Gate ====================
  function maskCpfDigits(raw) {
    const d = String(raw || '').replace(/\D/g, '').slice(0, 11);
    if (d.length <= 3) return d;
    if (d.length <= 6) return d.slice(0, 3) + '.' + d.slice(3);
    if (d.length <= 9) return d.slice(0, 3) + '.' + d.slice(3, 6) + '.' + d.slice(6);
    return d.slice(0, 3) + '.' + d.slice(3, 6) + '.' + d.slice(6, 9) + '-' + d.slice(9, 11);
  }

  function isValidCpfClient(raw) {
    const d = String(raw || '').replace(/\D/g, '');
    if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
    let s1 = 0;
    for (let i = 0; i < 9; i++) s1 += Number(d[i]) * (10 - i);
    let r1 = (s1 * 10) % 11; if (r1 === 10) r1 = 0;
    if (r1 !== Number(d[9])) return false;
    let s2 = 0;
    for (let i = 0; i < 10; i++) s2 += Number(d[i]) * (11 - i);
    let r2 = (s2 * 10) % 11; if (r2 === 10) r2 = 0;
    return r2 === Number(d[10]);
  }

  function maskCpfForDisplay(raw) {
    const d = String(raw || '').replace(/\D/g, '');
    if (d.length !== 11) return String(raw || '—');
    return `${d.slice(0, 3)}.***.***-${d.slice(9, 11)}`;
  }

  function showAuthError(msg, elId) {
    const el = $(elId || 'authError');
    if (!el) return;
    if (msg) {
      el.textContent = msg;
      el.classList.add('show');
    } else {
      el.textContent = '';
      el.classList.remove('show');
    }
  }

  window.onCpfInput = function (input, statusId) {
    input.value = maskCpfDigits(input.value);
    if (!statusId) return;
    const st = $(statusId);
    const digits = input.value.replace(/\D/g, '');
    if (digits.length === 0) {
      st.textContent = '';
      st.className = 'cpf-status';
    } else if (digits.length < 11) {
      st.textContent = `Digite os 11 dígitos (${digits.length}/11)`;
      st.className = 'cpf-status';
    } else if (isValidCpfClient(digits)) {
      st.textContent = '✓ CPF válido';
      st.className = 'cpf-status ok';
    } else {
      st.textContent = '✕ CPF inválido — verifique os números';
      st.className = 'cpf-status err';
    }
  };

  window.togglePwdVisibility = function (inputId, btn) {
    const inp = $(inputId);
    if (!inp) return;
    if (inp.type === 'password') {
      inp.type = 'text';
      btn.textContent = '🙈';
    } else {
      inp.type = 'password';
      btn.textContent = '👁';
    }
  };

  window.updateRegPwdRules = function () {
    const p1 = $('regPwd').value || '';
    const p2 = $('regPwdConfirm').value || '';
    const setRule = (id, ok, txt) => {
      const el = $(id);
      if (!el) return;
      el.classList.toggle('ok', ok);
      el.textContent = (ok ? '✓ ' : '○ ') + txt;
    };
    setRule('ruleLen', p1.length >= 6 && p1.length <= 64, 'Mínimo de 6 caracteres');
    setRule('ruleLetter', /[A-Za-z]/.test(p1), 'Contém letras (A–Z)');
    setRule('ruleDigit', /[0-9]/.test(p1), 'Contém números (0–9)');
    setRule('ruleMatch', p1.length > 0 && p1 === p2, 'Senhas conferem');
  };

  window.switchAuthTab = function (tab) {
    showAuthError('');
    const isLogin = (tab === 'login');
    $('authTabLogin').classList.toggle('active', isLogin);
    $('authTabRegister').classList.toggle('active', !isLogin);
    $('authLoginForm').style.display = isLogin ? 'block' : 'none';
    $('authRegisterForm').style.display = isLogin ? 'none' : 'block';
  };

  function isMaster() { return !!(currentUser && currentUser.role === 'MASTER'); }
  function canEditBirds() { return !!(currentUser && (currentUser.role === 'MASTER' || currentUser.role === 'GERENTE' || currentUser.role === 'OPERADOR')); }
  function canDeleteBirds() { return !!(currentUser && (currentUser.role === 'MASTER' || currentUser.role === 'GERENTE')); }
  function roleLabel(role) {
    if (role === 'MASTER') return '👑 MASTER';
    if (role === 'GERENTE') return 'GERENTE';
    if (role === 'VISUALIZADOR') return 'VISUALIZADOR';
    return 'OPERADOR';
  }

  function applyRoleUi() {
    const master = isMaster();
    const canEdit = canEditBirds();
    const canDel = canDeleteBirds();
    const setShow = (id, show, disp) => {
      const el = $(id);
      if (el) el.style.display = show ? (disp || '') : 'none';
    };

    setShow('panelMasterShortcut', master, 'block');
    setShow('btnHomeMasterUsers', master, 'inline-flex');
    setShow('sideBtnUsers', master, 'flex');
    setShow('navBtnUsers', master, 'flex');
    const bNav = document.querySelector('.bottom-nav');
    if (bNav) bNav.classList.toggle('has-5', master);
    setShow('delAccWipeWrap', master, 'flex');

    setShow('btnHomeNew', canEdit, 'flex');
    setShow('btnHomeBulk', canEdit, 'flex');
    setShow('sideBtnNew', canEdit, 'inline-flex');
    setShow('sideBtnBulk', canEdit, 'inline-flex');
    setShow('fabNew', canEdit && (currentTab === 'home' || currentTab === 'book'), 'flex');
    setShow('btnTopSaveFicha', canEdit, 'inline-flex');
    setShow('btnSaveFicha', canEdit, 'inline-flex');
    setShow('btnDuplicateSibling', canEdit, 'inline-flex');
    setShow('fichaReadOnlyBanner', !canEdit, 'block');
    setShow('btnImportBackup', canDel, 'inline-flex');

    if (currentUser && currentUser.role === 'MASTER') {
      $('platformBadge').textContent = '👑 MASTER';
    } else if (currentUser) {
      $('platformBadge').textContent = currentUser.role || 'OPERADOR';
    }
    updateAccountPanel();
  }

  function applyFichaEditability() {
    const readOnly = !canEditBirds();
    const sheet = document.querySelector('.ficha-sheet');
    if (sheet) {
      sheet.querySelectorAll('input, select, textarea').forEach((el) => {
        el.disabled = readOnly;
      });
      sheet.querySelectorAll('.seg-btn, .q-light-chip, .row-del-btn, .photo-actions button').forEach((btn) => {
        btn.disabled = readOnly;
        btn.style.opacity = readOnly ? '0.6' : '';
      });
    }
    const delBtn = $('btnDeleteFicha');
    if (delBtn) delBtn.style.display = (ficha.id > 0 && canDeleteBirds()) ? 'inline-flex' : 'none';
    const dupBtn = $('btnDuplicateSibling');
    if (dupBtn) dupBtn.style.display = canEditBirds() ? 'inline-flex' : 'none';
  }

  function showAuthGate(hasUsers) {
    currentUser = null;
    document.body.classList.add('auth-locked');
    $('authGate').classList.remove('hidden');
    showAuthError('');
    const tabs = $('authTabs');
    const banner = $('authMasterBanner');
    const restr = $('authRestrictedNote');
    const btnDes = $('btnAuthDesignatedAccess');
    const btnBack = $('btnBackToLogin');
    if (hasUsers === true || hasUsers === 'login') {
      if (tabs) tabs.style.display = 'none';
      if (banner) banner.style.display = 'none';
      if (restr) restr.style.display = 'block';
      if (btnDes) btnDes.style.display = 'inline-flex';
      if (btnBack) btnBack.style.display = 'inline-flex';
      $('authLoginForm').style.display = 'block';
      $('authRegisterForm').style.display = 'none';
    } else {
      if (tabs) tabs.style.display = 'none';
      if (banner) {
        banner.style.display = 'block';
        banner.textContent = '👑 CONFIGURAÇÃO INICIAL • MASTER (ALAN) OU GERENTES (RHUANA/GUSTAVO)';
      }
      if (restr) restr.style.display = 'none';
      if (btnDes) btnDes.style.display = 'none';
      if (btnBack) btnBack.style.display = 'inline-flex';
      if (!$('regNome').value.trim()) $('regNome').value = 'Alan';
      $('authLoginForm').style.display = 'none';
      $('authRegisterForm').style.display = 'block';
    }
  }

  window.openDesignatedFirstAccess = function () {
    showAuthError('');
    const banner = $('authMasterBanner');
    if (banner) {
      banner.style.display = 'block';
      banner.textContent = '👑 PRIMEIRO ACESSO • ALAN (MASTER) / RHUANA & GUSTAVO (GERENTES)';
    }
    $('regNome').value = '';
    $('authLoginForm').style.display = 'none';
    $('authRegisterForm').style.display = 'block';
    $('regNome').focus();
  };

  window.backToLoginForm = function () {
    showAuthGate(true);
  };

  window.autoSuggestUserRole = function (val) {
    const clean = String(val || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (/\b(rhuana|gustavo)\b/.test(clean)) {
      const sel = $('cuRole');
      if (sel) sel.value = 'GERENTE';
    }
  };

  async function unlockAppForUser(user) {
    currentUser = user;
    $('authGate').classList.add('hidden');
    document.body.classList.remove('auth-locked');
    applyRoleUi();
    appSettings = await Api.getSettings();
    await loadRacas();
    switchTab('home');
    if (isMaster()) await loadMasterUsersView();
  }

  function updateAccountPanel() {
    if (!currentUser) return;
    const masked = 'CPF: ' + maskCpfForDisplay(currentUser.cpf);
    const r = currentUser.role || 'OPERADOR';
    const rTxt = roleLabel(r);
    $('accUserName').textContent = currentUser.nome || 'Usuário';
    $('accUserCpf').textContent = masked;
    const ar = $('accUserRole');
    if (ar) {
      ar.textContent = rTxt;
      ar.className = 'role-badge role-' + r;
    }
    const sn = $('sideUserName');
    const sc = $('sideUserCpf');
    const sr = $('sideUserRole');
    if (sn) sn.textContent = currentUser.nome || 'Usuário';
    if (sc) sc.textContent = masked;
    if (sr) {
      sr.textContent = rTxt;
      sr.className = 'role-badge role-' + r;
    }
  }

  window.submitLogin = async function (e) {
    e.preventDefault();
    showAuthError('');
    const cpf = $('loginCpf').value;
    const password = $('loginPwd').value;
    const keepLoggedIn = $('loginKeep').checked;
    const res = await Api.loginUser({ cpf, password, keepLoggedIn });
    if (!res || !res.ok) {
      showAuthError((res && res.error) || 'Falha ao entrar.');
      return;
    }
    $('loginPwd').value = '';
    toast(`Bem-vindo, ${res.user.nome.split(' ')[0]}!`);
    await unlockAppForUser(res.user);
  };

  window.submitRegister = async function (e) {
    e.preventDefault();
    showAuthError('');
    const nome = $('regNome').value.trim();
    const cpf = $('regCpf').value;
    const password = $('regPwd').value;
    const confirmPwd = $('regPwdConfirm').value;
    const keepLoggedIn = $('regKeep').checked;

    if (nome.length < 3) { showAuthError('Informe seu nome completo.'); return; }
    if (!isValidCpfClient(cpf)) { showAuthError('Informe um CPF válido (11 dígitos).'); return; }
    if (password.length < 6 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      showAuthError('A senha deve ter no mínimo 6 caracteres, com letras e números.');
      return;
    }
    if (password !== confirmPwd) { showAuthError('As senhas digitadas não conferem.'); return; }

    const res = await Api.registerUser({ nome, cpf, password, keepLoggedIn });
    if (!res || !res.ok) {
      showAuthError((res && res.error) || 'Erro ao criar conta.');
      return;
    }
    $('regPwd').value = '';
    $('regPwdConfirm').value = '';
    toast(`Conta criada (${roleLabel(res.user.role)})!`);
    await unlockAppForUser(res.user);
  };

  window.doLogout = async function () {
    await Api.logoutUser();
    toast('Você saiu da sua conta.');
    showAuthGate('login');
  };

  window.openChangePwdModal = function () {
    $('chgCurPwd').value = '';
    $('chgNewPwd').value = '';
    $('chgConfPwd').value = '';
    showAuthError('', 'chgPwdError');
    openModal('changePwdModal');
  };

  window.submitChangePassword = async function () {
    if (!currentUser) return;
    showAuthError('', 'chgPwdError');
    const currentPassword = $('chgCurPwd').value;
    const newPassword = $('chgNewPwd').value;
    const conf = $('chgConfPwd').value;
    if (newPassword !== conf) {
      showAuthError('A confirmação da nova senha não confere.', 'chgPwdError');
      return;
    }
    const res = await Api.changePassword({ cpf: currentUser.cpf, currentPassword, newPassword });
    if (!res || !res.ok) {
      showAuthError((res && res.error) || 'Não foi possível alterar a senha.', 'chgPwdError');
      return;
    }
    closeModal('changePwdModal');
    toast('Senha alterada com sucesso!');
  };

  window.openDeleteAccountModal = function () {
    $('delAccPwd').value = '';
    $('delAccWipeBirds').checked = false;
    showAuthError('', 'delAccError');
    openModal('deleteAccModal');
  };

  window.submitDeleteAccount = async function () {
    if (!currentUser) return;
    showAuthError('', 'delAccError');
    const currentPassword = $('delAccPwd').value;
    const wipeAllBirds = $('delAccWipeBirds').checked;
    const res = await Api.deleteAccount({ cpf: currentUser.cpf, currentPassword, wipeAllBirds });
    if (!res || !res.ok) {
      showAuthError((res && res.error) || 'Não foi possível excluir a conta.', 'delAccError');
      return;
    }
    closeModal('deleteAccModal');
    toast(wipeAllBirds ? 'Conta e dados excluídos do aparelho.' : 'Conta excluída com sucesso.', 3600);
    const st = await Api.getAuthStatus();
    showAuthGate(st.hasUsers ? 'login' : 'register');
  };

  // ==================== Master (Alan) User Management & Access Logs ====================
  let editingTargetCpf = '';
  let editingTargetName = '';
  let masterUsersCache = [];
  let userSearchQuery = '';
  let userFilterMode = 'ALL';

  function rolePermissionDesc(role) {
    if (role === 'MASTER') return 'Controle total do criatório, fichas, backup e gestão de usuários.';
    if (role === 'GERENTE') return 'Cria, edita, exclui fichas, exporta livro e restaura backups.';
    if (role === 'VISUALIZADOR') return 'Somente consulta fichas e relatórios (não altera registros).';
    return 'Cria e edita fichas, fotos, vacinas e pesagens do plantel.';
  }

  function formatDateTimeBr(ms) {
    const n = Number(ms || 0);
    if (!n) return '';
    try {
      const d = new Date(n);
      if (isNaN(d.getTime())) return '';
      return d.toLocaleString('pt-BR', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      });
    } catch (_e) {
      return '';
    }
  }

  function logEventLabel(ev) {
    const map = {
      LOGIN: 'Login',
      LOGOUT: 'Logout',
      CADASTRO: 'Cadastro',
      USUARIO_CRIADO: 'Usuário Criado',
      USUARIO_ATIVADO: 'Ativado',
      USUARIO_BLOQUEADO: 'Bloqueado',
      ACESSO_BLOQUEADO: 'Tentativa Bloqueada',
      PERFIL_ALTERADO: 'Perfil Alterado',
      SENHA_REDEFINIDA: 'Senha Redefinida',
      USUARIO_EXCLUIDO: 'Excluído'
    };
    return map[ev] || ev || 'Evento';
  }

  function renderFilteredMasterUsers() {
    const wrap = $('masterUsersList');
    if (!wrap) return;
    const q = (userSearchQuery || '').trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    const filtered = masterUsersCache.filter((u) => {
      if (userFilterMode === 'ACTIVE' && !u.active) return false;
      if (userFilterMode === 'BLOCKED' && u.active) return false;
      if (['GERENTE', 'OPERADOR', 'VISUALIZADOR'].includes(userFilterMode) && u.role !== userFilterMode) return false;
      if (q) {
        const nameMatch = (u.nome || '').toLowerCase().includes(q);
        const cpfMatch = qDigits && String(u.cpf || '').includes(qDigits);
        const cpfFmtMatch = String(u.cpfFormatted || '').toLowerCase().includes(q);
        if (!nameMatch && !cpfMatch && !cpfFmtMatch) return false;
      }
      return true;
    });

    if (!filtered.length) {
      wrap.innerHTML = '<p class="helper-text" style="text-align:center;padding:12px 0;">Nenhum usuário encontrado para o filtro selecionado.</p>';
      return;
    }

    wrap.innerHTML = filtered.map((u) => {
      const isMe = u.role === 'MASTER';
      const stCls = u.active ? 'active' : 'blocked';
      const stTxt = u.active ? 'Ativo' : 'Bloqueado';
      const safeName = esc(u.nome);
      const safeCpf = esc(u.cpf);
      const createdTxt = formatDateTimeBr(u.created_at) || '—';
      const lastLoginTxt = formatDateTimeBr(u.last_login_at) || 'Nunca acessou';
      const loginCount = Number(u.login_count || 0);
      return `
        <div class="user-row-card ${isMe ? 'master' : ''}">
          <div class="user-row-top">
            <div style="min-width:0;">
              <strong>${safeName}</strong>
              <span class="user-row-cpf">CPF: ${esc(u.cpfFormatted || maskCpfForDisplay(u.cpf))}</span>
              <span class="role-badge role-${esc(u.role)}">${esc(roleLabel(u.role))}</span>
              <span class="user-role-desc">${esc(rolePermissionDesc(u.role))}</span>
            </div>
            <span class="user-status-pill ${stCls}">${stTxt}</span>
          </div>
          <div class="user-meta-grid">
            <div class="user-meta-cell">
              <span>Cadastrado em</span>
              <strong>${esc(createdTxt)}</strong>
            </div>
            <div class="user-meta-cell">
              <span>Último acesso</span>
              <strong>${esc(lastLoginTxt)}</strong>
            </div>
            <div class="user-meta-cell">
              <span>Total de acessos</span>
              <strong>${loginCount}</strong>
            </div>
          </div>
          ${isMe ? '' : `
          <div class="user-actions-row">
            <button class="btn ${u.active ? 'btn-danger' : 'btn-wa'} btn-sm" type="button" onclick="toggleUserActive('${safeCpf}', ${!u.active})">${u.active ? 'Bloquear' : 'Ativar'}</button>
            <button class="btn btn-navy btn-sm" type="button" onclick="openEditRoleModalByCpf('${safeCpf}')">Perfil</button>
            <button class="btn btn-outline-gold btn-sm" type="button" onclick="openResetPwdModalByCpf('${safeCpf}')">Senha</button>
            <button class="btn btn-danger btn-sm" type="button" onclick="confirmDeleteUserByCpf('${safeCpf}')">Excluir</button>
          </div>`}
        </div>`;
    }).join('');
  }

  function renderAccessLogs(logs) {
    const wrap = $('accessLogsList');
    if (!wrap) return;
    if (!logs || !logs.length) {
      wrap.innerHTML = '<p class="helper-text" style="text-align:center;padding:10px 0;">Nenhum registro de acesso ainda. Novos logins e ações aparecerão aqui.</p>';
      return;
    }
    wrap.innerHTML = logs.map((l) => {
      const ev = esc(l.event || '');
      const lbl = esc(logEventLabel(l.event));
      const dt = esc(formatDateTimeBr(l.created_at) || '—');
      const cpfTxt = l.cpfFormatted ? ` • CPF: ${esc(l.cpfFormatted)}` : '';
      const roleTxt = l.role ? ` (${esc(l.role)})` : '';
      return `
        <div class="log-item">
          <div class="log-item-top">
            <span class="log-badge ev-${ev}">${lbl}</span>
            <span class="log-time">${dt}</span>
          </div>
          <div class="log-body">
            <strong>${esc(l.nome || 'Sistema')}</strong>${roleTxt}${cpfTxt}
            ${l.detail ? `<br><small>${esc(l.detail)}</small>` : ''}
          </div>
        </div>`;
    }).join('');
  }

  window.clearUserSearch = function () {
    const inp = $('userSearch');
    if (inp) inp.value = '';
    userSearchQuery = '';
    const clr = $('userSearchClear');
    if (clr) clr.style.display = 'none';
    renderFilteredMasterUsers();
  };

  window.openMasterUsersView = function () {
    if (!isMaster()) return;
    switchTab('users');
  };

  async function loadMasterUsersView() {
    if (!isMaster()) return;
    const [users, logs] = await Promise.all([
      Api.listUsers(currentUser.cpf),
      Api.listAccessLogs(currentUser.cpf, 50)
    ]);
    masterUsersCache = Array.isArray(users) ? users : [];

    const total = masterUsersCache.length;
    const ativos = masterUsersCache.filter((u) => u.active).length;
    const bloqueados = masterUsersCache.filter((u) => !u.active).length;
    const gerentes = masterUsersCache.filter((u) => u.role === 'GERENTE').length;
    if ($('uKpiTotal')) $('uKpiTotal').textContent = String(total);
    if ($('uKpiAtivos')) $('uKpiAtivos').textContent = String(ativos);
    if ($('uKpiBloqueados')) $('uKpiBloqueados').textContent = String(bloqueados);
    if ($('uKpiGerentes')) $('uKpiGerentes').textContent = String(gerentes);

    renderFilteredMasterUsers();
    renderAccessLogs(Array.isArray(logs) ? logs : []);
  }
  const loadMasterUsers = loadMasterUsersView;
  window.loadMasterUsersView = loadMasterUsersView;

  window.openEditRoleModalByCpf = function (cpf) {
    const u = masterUsersCache.find((x) => x.cpf === cpf);
    if (!u) return;
    window.openEditRoleModal(u.cpf, u.nome, u.role);
  };
  window.openResetPwdModalByCpf = function (cpf) {
    const u = masterUsersCache.find((x) => x.cpf === cpf);
    if (!u) return;
    window.openResetPwdModal(u.cpf, u.nome);
  };
  window.confirmDeleteUserByCpf = function (cpf) {
    const u = masterUsersCache.find((x) => x.cpf === cpf);
    if (!u) return;
    window.confirmDeleteUser(u.cpf, u.nome);
  };

  window.openCreateUserModal = function () {
    if (!isMaster()) return;
    $('cuNome').value = '';
    $('cuCpf').value = '';
    $('cuCpfStatus').textContent = '';
    $('cuCpfStatus').className = 'cpf-status';
    $('cuRole').value = 'OPERADOR';
    $('cuPwd').value = '';
    $('cuPwdConfirm').value = '';
    showAuthError('', 'cuError');
    openModal('createUserModal');
  };

  window.submitCreateUser = async function () {
    if (!isMaster()) return;
    showAuthError('', 'cuError');
    const nome = $('cuNome').value.trim();
    const cpf = $('cuCpf').value;
    const role = $('cuRole').value;
    const password = $('cuPwd').value;
    const confirmPwd = $('cuPwdConfirm').value;
    if (nome.length < 3) { showAuthError('Informe o nome completo.', 'cuError'); return; }
    if (!isValidCpfClient(cpf)) { showAuthError('Informe um CPF válido (11 dígitos).', 'cuError'); return; }
    if (password.length < 6 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      showAuthError('A senha deve ter mín. 6 caracteres, com letras e números.', 'cuError');
      return;
    }
    if (password !== confirmPwd) { showAuthError('As senhas não conferem.', 'cuError'); return; }

    const res = await Api.adminCreateUser({ masterCpf: currentUser.cpf, nome, cpf, password, role });
    if (!res || !res.ok) {
      showAuthError((res && res.error) || 'Erro ao cadastrar usuário.', 'cuError');
      return;
    }
    closeModal('createUserModal');
    toast(`Usuário ${res.user.nome} cadastrado!`);
    await loadMasterUsers();
  };

  window.toggleUserActive = async function (targetCpf, nextActive) {
    if (!isMaster()) return;
    const res = await Api.adminSetUserActive({ masterCpf: currentUser.cpf, targetCpf, active: nextActive });
    if (!res || !res.ok) { toast((res && res.error) || 'Erro ao atualizar status.'); return; }
    toast(nextActive ? 'Usuário ativado!' : 'Usuário bloqueado.');
    await loadMasterUsers();
  };

  window.openEditRoleModal = function (cpf, nome, curRole) {
    if (!isMaster()) return;
    editingTargetCpf = cpf;
    editingTargetName = nome;
    $('erUserLabel').textContent = `Usuário: ${nome}`;
    $('erRoleSelect').value = curRole || 'OPERADOR';
    openModal('editUserRoleModal');
  };

  window.submitEditUserRole = async function () {
    if (!isMaster() || !editingTargetCpf) return;
    const role = $('erRoleSelect').value;
    const res = await Api.adminSetUserRole({ masterCpf: currentUser.cpf, targetCpf: editingTargetCpf, role });
    if (!res || !res.ok) { toast((res && res.error) || 'Erro ao alterar perfil.'); return; }
    closeModal('editUserRoleModal');
    toast(`Perfil de ${editingTargetName} atualizado para ${role}!`);
    await loadMasterUsers();
  };

  window.openResetPwdModal = function (cpf, nome) {
    if (!isMaster()) return;
    editingTargetCpf = cpf;
    editingTargetName = nome;
    $('rpUserLabel').textContent = `Redefinir senha de: ${nome}`;
    $('rpNewPwd').value = '';
    $('rpConfPwd').value = '';
    showAuthError('', 'rpError');
    openModal('resetPwdModal');
  };

  window.submitResetUserPwd = async function () {
    if (!isMaster() || !editingTargetCpf) return;
    showAuthError('', 'rpError');
    const newPassword = $('rpNewPwd').value;
    const conf = $('rpConfPwd').value;
    if (newPassword !== conf) { showAuthError('As senhas não conferem.', 'rpError'); return; }
    const res = await Api.adminResetUserPassword({ masterCpf: currentUser.cpf, targetCpf: editingTargetCpf, newPassword });
    if (!res || !res.ok) { showAuthError((res && res.error) || 'Erro ao redefinir senha.', 'rpError'); return; }
    closeModal('resetPwdModal');
    toast(`Senha de ${editingTargetName} redefinida!`);
    await loadMasterUsersView();
  };

  window.confirmDeleteUser = async function (cpf, nome) {
    if (!isMaster()) return;
    if (!confirm(`Deseja realmente excluir o acesso de "${nome}"?`)) return;
    const res = await Api.adminDeleteUser({ masterCpf: currentUser.cpf, targetCpf: cpf });
    if (!res || !res.ok) { toast((res && res.error) || 'Erro ao excluir usuário.'); return; }
    toast(`Usuário ${nome} removido.`);
    await loadMasterUsers();
  };

  // ==================== Settings ====================
  async function loadSettingsForm() {
    updateAccountPanel();
    appSettings = await Api.getSettings();
    $('setPrefix').value = appSettings.codigo_prefix || 'GBG-';
    $('setNextSeq').value = appSettings.next_seq || '1';
    $('setRaca').value = appSettings.default_raca || 'Galo Mura';
    $('setResp').value = appSettings.default_responsavel || '';
    $('setCidade').value = appSettings.criatorio_cidade || '';
    $('setTelefone').value = appSettings.criatorio_telefone || '';
    $('nextCodigoPreview').textContent = await Api.peekNextCodigo();
  }

  window.saveSettingsForm = async function () {
    appSettings = await Api.saveSettings({
      codigo_prefix: $('setPrefix').value.trim(),
      next_seq: $('setNextSeq').value.trim(),
      default_raca: $('setRaca').value.trim() || 'Galo Mura',
      default_responsavel: $('setResp').value.trim(),
      criatorio_cidade: $('setCidade').value.trim(),
      criatorio_telefone: $('setTelefone').value.trim()
    });
    $('nextCodigoPreview').textContent = await Api.peekNextCodigo();
    toast('Configurações salvas!');
  };

  // ==================== Events & Boot ====================
  function bindEvents() {
    $('bookSearch').addEventListener('input', (e) => {
      const val = e.target.value;
      $('bookSearchClear').style.display = val ? 'inline-block' : 'none';
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        bookState.query = val.trim();
        refreshBook(true);
      }, 220);
    });

    document.querySelectorAll('#sitChips .chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        bookState.situacao = btn.dataset.sit;
        document.querySelectorAll('#sitChips .chip-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        refreshBook(true);
      });
    });

    $('filterSexo').addEventListener('change', (e) => { bookState.sexo = e.target.value; refreshBook(true); });
    $('filterRaca').addEventListener('change', (e) => { bookState.raca = e.target.value; refreshBook(true); });
    $('filterSort').addEventListener('change', (e) => { bookState.sortBy = e.target.value; refreshBook(true); });

    const uSearch = $('userSearch');
    if (uSearch) {
      uSearch.addEventListener('input', (e) => {
        userSearchQuery = e.target.value || '';
        const clr = $('userSearchClear');
        if (clr) clr.style.display = userSearchQuery ? 'inline-block' : 'none';
        renderFilteredMasterUsers();
      });
    }
    document.querySelectorAll('#userFilterChips .chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        userFilterMode = btn.dataset.ufilter || 'ALL';
        document.querySelectorAll('#userFilterChips .chip-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        renderFilteredMasterUsers();
      });
    });

    // Web/iOS file inputs for camera, gallery, backup restore
    const handlePhotoInput = async (e) => {
      const pickedFiles = Array.from((e && e.target && e.target.files) || []);
      if (!pickedFiles.length) return;
      try {
        let targetBirdId = pendingWebPhotoAction || (ficha.id > 0 ? ficha.id : 'unsaved');
        if (targetBirdId === 'unsaved' || !Number(targetBirdId)) {
          targetBirdId = await ensureSavedForPhoto();
          if (!targetBirdId) return;
        }
        showProgress(40, 'Otimizando e salvando foto...');
        const list = await window.StudIosAdapter.addPhotoFiles(targetBirdId, pickedFiles);
        hideProgress();
        ficha.fotos = Array.isArray(list) ? list : [];
        renderFichaPhotos();
        if (list && list._warning) {
          toast(list._warning, 4500);
        } else if (ficha.fotos.length > 0) {
          toast(pickedFiles.length > 1 ? `${pickedFiles.length} fotos adicionadas!` : 'Foto adicionada com sucesso!');
        } else {
          toast('Não foi possível exibir a foto selecionada. Tente outro arquivo JPG/PNG.', 4500);
        }
      } catch (err) {
        hideProgress();
        toast('Erro ao salvar foto: ' + (err.message || err), 4500);
      } finally {
        pendingWebPhotoAction = null;
        if (e && e.target) e.target.value = '';
      }
    };
    $('webCameraInput').addEventListener('change', handlePhotoInput);
    $('webGalleryInput').addEventListener('change', handlePhotoInput);

    $('webBackupInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        showProgress(35, 'Restaurando backup...');
        const res = await window.StudIosAdapter.restoreBackupJsonFile(file);
        window.__onBackupRestored(res);
      } catch (err) {
        hideProgress();
        toast('Erro ao restaurar: ' + (err.message || err), 3800);
      }
    });
  }

  let _swReg = null;
  let _reloadingForSw = false;

  window.forceAppRefresh = async function () {
    const btn = $('btnHeaderRefresh');
    if (btn) btn.classList.add('spinning');
    try {
      if (_swReg && typeof _swReg.update === 'function') {
        await _swReg.update().catch(() => {});
        if (_swReg.waiting) {
          _swReg.waiting.postMessage('SKIP_WAITING');
        }
      }
      await loadRacas();
      const stats = await Api.getDashboardStats();
      if (currentTab === 'home') await refreshHome();
      else if (currentTab === 'book') await refreshBook(true);
      else if (currentTab === 'export') await refreshExportCount();
      else if (currentTab === 'settings') await loadSettingsForm();
      else if (currentTab === 'users' && isMaster()) await loadMasterUsersView();
      toast(`Atualizado! ${(stats.total || 0).toLocaleString('pt-BR')} fichas no livro.`);
    } catch (e) {
      toast('Erro ao atualizar: ' + (e.message || e));
    } finally {
      setTimeout(() => { if (btn) btn.classList.remove('spinning'); }, 500);
    }
  };

  function setupPullToRefresh() {
    const ind = $('ptrIndicator');
    if (!ind) return;
    let startY = 0;
    let pulling = false;
    let dist = 0;
    const THRESHOLD = 72;

    document.addEventListener('touchstart', (e) => {
      if (document.body.classList.contains('auth-locked')) return;
      if (document.querySelector('.modal-backdrop.open')) return;
      if ((window.scrollY || document.documentElement.scrollTop || 0) <= 0 && e.touches && e.touches.length === 1) {
        startY = e.touches[0].clientY;
        pulling = true;
        dist = 0;
      } else {
        pulling = false;
      }
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (!pulling || !e.touches || !e.touches.length) return;
      const dy = e.touches[0].clientY - startY;
      if (dy <= 0) {
        ind.classList.remove('visible');
        ind.style.transform = 'translate(-50%, -120%)';
        dist = 0;
        return;
      }
      dist = Math.min(110, dy * 0.65);
      ind.classList.add('visible');
      ind.style.transform = `translate(-50%, ${Math.min(54, dist - 28)}px)`;
      ind.textContent = dist >= THRESHOLD ? '↻ Solte para atualizar agora' : '↓ Puxe para atualizar';
    }, { passive: true });

    document.addEventListener('touchend', () => {
      if (!pulling) return;
      pulling = false;
      if (dist >= THRESHOLD) {
        ind.textContent = '↻ Atualizando...';
        ind.style.transform = 'translate(-50%, 16px)';
        window.forceAppRefresh().finally(() => {
          setTimeout(() => {
            ind.classList.remove('visible');
            ind.style.transform = 'translate(-50%, -120%)';
          }, 350);
        });
      } else {
        ind.classList.remove('visible');
        ind.style.transform = 'translate(-50%, -120%)';
      }
      dist = 0;
    }, { passive: true });
  }

  async function init() {
    $('platformBadge').textContent = isAndroid ? 'ANDROID' : (isIosNative ? 'iOS APP' : 'iOS / WEB');
    if (!isAndroid) {
      $('backupFormatHint').textContent = 'Backup completo em arquivo .JSON (inclui fichas, configurações, usuários e opcionalmente todas as fotos).';
    }
    bindEvents();
    setupPullToRefresh();

    // Register Service Worker with active update check (Network-First v1.5.0)
    if (!isAndroid && !isIosNative && 'serviceWorker' in navigator &&
        (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js?v=1.6.0').then((reg) => {
        _swReg = reg;
        reg.update().catch(() => {});
      }).catch(() => {});
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!_reloadingForSw) {
          _reloadingForSw = true;
          window.location.reload();
        }
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && _swReg) {
          _swReg.update().catch(() => {});
        }
      });
    }

    const auth = await Api.getAuthStatus();
    if (auth && auth.loggedIn && auth.user) {
      await unlockAppForUser(auth.user);
    } else {
      showAuthGate(!!(auth && auth.hasUsers));
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
