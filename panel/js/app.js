/*
 * Bol Studio Premiere Pro CEP Panel Controller.
 * Talks exclusively to the local Bol Engine HTTP/SSE server (127.0.0.1:47891)
 * and the thin ExtendScript host bridge (BolHost.*), so moving to UXP later
 * only swaps the bridge calls.
 */
(function () {
  'use strict';

  var ENGINE_URL = 'http://127.0.0.1:47891';
  var cs = new window.CSInterface();
  var CLIENT_ID = 'panel-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9);
  var heartbeatTimer = null;
  var leftSent = false;

  var state = {
    engineOnline: false,
    engineSleeping: false,
    lastEngineError: '',
    modelsDir: '',
    models: [],
    activeModelId: localStorage.getItem('bol.activeModelId') || 'hi-hinglish-swift',
    templates: [],
    templateFilter: 'all',
    selectedTemplateId: localStorage.getItem('bol.selectedTemplateId') || '',
    fontPostScript: localStorage.getItem('bol.fontPostScript') || '',
    fontPostScript2: localStorage.getItem('bol.fontPostScript2') || '',
    sequence: null,
    selectedClip: null,
    words: [],
    pages: [],
    selectedPageIds: {},
    placedStyles: {},
    lastCheckedIdx: -1,
    timelineStart: 0,
    activeJobId: null,
    eventSource: null
  };

  function $(id) { return document.getElementById(id); }

  function formatBytes(bytes) {
    var b = Number(bytes) || 0;
    if (b >= 1e9) return (b / 1e9).toFixed(2) + ' GB';
    if (b >= 1e6) return (b / 1e6).toFixed(1) + ' MB';
    return Math.round(b / 1024) + ' KB';
  }

  function formatSec(sec) {
    var s = Math.max(0, Number(sec) || 0);
    var m = Math.floor(s / 60);
    var rem = (s - m * 60).toFixed(2);
    return m + ':' + (Number(rem) < 10 ? '0' : '') + rem;
  }

  function showNotice(msg, kind) {
    var el = $('globalNotice');
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.className = 'notice ' + (kind || '');
    el.textContent = msg;
  }

  function evalHost(expr) {
    return new Promise(function (resolve) {
      cs.evalScript(expr, function (raw) {
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          resolve({ ok: false, error: raw || 'ExtendScript call failed.' });
        }
      });
    });
  }

  function getNodeRequire() {
    if (window.cep_node && typeof window.cep_node.require === 'function') {
      return window.cep_node.require;
    }
    if (typeof window.require === 'function') {
      return window.require;
    }
    return null;
  }

  function normalizeCepPath(raw) {
    var p = String(raw || '');
    if (p.indexOf('file://') === 0) {
      p = p.replace(/^file:\/\//, '');
      try { p = decodeURIComponent(p); } catch (e) {}
      // Windows file:///C:/... -> C:/...
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    }
    return p;
  }

  function trySpawnLocalEngine() {
    if (!cs.isInPremiere()) return { attempted: false, reason: 'Outside Premiere Pro' };
    var nodeRequire = getNodeRequire();
    if (!nodeRequire) {
      return { attempted: false, reason: 'CEP Node.js require() is unavailable' };
    }
    try {
      var childProcess = nodeRequire('child_process');
      var path = nodeRequire('path');
      var fs = nodeRequire('fs');
      var os = nodeRequire('os');
      var extPath = normalizeCepPath(cs.getSystemPath(window.CSInterface.SystemPath.EXTENSION));
      var candidates = [
        path.resolve(extPath, 'engine', 'server.mjs'),
        path.resolve(extPath, '..', 'engine', 'server.mjs')
      ];
      var scriptPath = candidates.find(function (p) { return fs.existsSync(p); });
      if (!scriptPath) {
        return { attempted: false, reason: 'engine/server.mjs not found near ' + extPath };
      }

      var engineDir = path.dirname(scriptPath);
      var binExe = os.platform() === 'win32' ? 'node.exe' : 'node';
      var nodeCandidates = [
        path.join(engineDir, 'bin', os.platform() + '-' + os.arch(), binExe),
        path.join(engineDir, 'bin', binExe),
        '/usr/local/bin/node',
        '/opt/homebrew/bin/node',
        'C:\\Program Files\\nodejs\\node.exe',
        'node'
      ];
      var nodeBin = nodeCandidates.find(function (n) { return n === 'node' || fs.existsSync(n); }) || 'node';

      var logDir = os.platform() === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Logs', 'CSXS')
        : path.join(os.homedir(), 'AppData', 'Local', 'BolStudio');
      try { fs.mkdirSync(logDir, { recursive: true }); } catch (e) {}
      var logPath = path.join(logDir, 'bol-engine.log');
      var outFd = 'ignore';
      try { outFd = fs.openSync(logPath, 'a'); } catch (e) {}

      var env = Object.assign({}, (window.process && window.process.env) || {}, {
        PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' +
          ((window.process && window.process.env && window.process.env.PATH) ? (':' + window.process.env.PATH) : '')
      });

      var child = childProcess.spawn(nodeBin, [scriptPath], {
        cwd: path.dirname(scriptPath),
        env: env,
        detached: true,
        stdio: ['ignore', outFd, outFd]
      });
      child.on('error', function (err) {
        state.lastEngineError = 'Spawn failed (' + nodeBin + '): ' + (err.message || err);
      });
      child.unref();
      return { attempted: true, nodeBin: nodeBin, scriptPath: scriptPath, logPath: logPath };
    } catch (e) {
      return { attempted: false, reason: e.message || String(e) };
    }
  }

  async function api(pathname, options) {
    var res = await fetch(ENGINE_URL + pathname, Object.assign({
      headers: { 'Content-Type': 'application/json' }
    }, options || {}));
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      throw new Error(data.error || ('Request failed: ' + res.status));
    }
    return data;
  }

  function setEngineStatus(online, text) {
    state.engineOnline = online;
    var pill = $('engineStatusBtn');
    pill.className = 'status-pill ' + (online ? 'online' : 'offline');
    $('engineStatusText').textContent = text;
  }

  function renderModelsOffline(reason) {
    var list = $('modelsList');
    list.innerHTML =
      '<div class="notice warn">' +
        'Local Bol Engine is offline (' + escapeHtml(reason || 'cannot reach 127.0.0.1:47891') + ').' +
      '</div>' +
      '<button id="retryEngineBtn" class="btn primary full" type="button">Start Local Engine</button>' +
      '<div class="muted">Or run in Terminal:<br/><code>node "' +
        escapeHtml(cs.isInPremiere() ? normalizeCepPath(cs.getSystemPath(window.CSInterface.SystemPath.EXTENSION)) + '/engine/server.mjs' : 'premiere-plugin/engine/server.mjs') +
      '"</code></div>';
    var retryBtn = $('retryEngineBtn');
    if (retryBtn) {
      retryBtn.addEventListener('click', function () {
        list.innerHTML = '<div class="muted">Starting local engine…</div>';
        connectEngine(true);
      });
    }
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function sendHeartbeat() {
    if (!state.engineOnline) return;
    fetch(ENGINE_URL + '/api/client/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: CLIENT_ID })
    }).then(function (res) {
      if (!res.ok) throw new Error('heartbeat failed');
    }).catch(function () {
      // Engine likely slept after 10 min of inactivity to free RAM.
      if (state.engineOnline) {
        stopHeartbeat();
        state.engineSleeping = true;
        setEngineStatus(false, 'Sleeping');
        updateActionButtons();
      }
    });
  }

  function startHeartbeat() {
    leftSent = false;
    stopHeartbeat();
    sendHeartbeat();
    heartbeatTimer = setInterval(sendHeartbeat, 10000);
  }

  function sendLeaveBeacon() {
    if (leftSent) return;
    leftSent = true;
    stopHeartbeat();
    var payload = JSON.stringify({ clientId: CLIENT_ID });
    try {
      if (navigator.sendBeacon) {
        var blob = new Blob([payload], { type: 'application/json' });
        navigator.sendBeacon(ENGINE_URL + '/api/client/leave', blob);
        return;
      }
    } catch (e) {}
    try {
      fetch(ENGINE_URL + '/api/client/leave', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }

  async function ensureEngineRunning() {
    if (state.engineOnline) return true;
    return connectEngine(true);
  }

  async function connectEngine(allowSpawn) {
    setEngineStatus(false, 'Connecting…');
    state.lastEngineError = '';
    try {
      var health = await api('/api/health');
      state.engineSleeping = false;
      setEngineStatus(true, health.ffmpegAvailable ? 'Local Ready' : 'No FFmpeg');
      state.modelsDir = health.modelsDir || '';
      $('modelsDirBox').textContent = state.modelsDir || '—';
      if (!health.ffmpegAvailable) {
        showNotice('FFmpeg not found. Install FFmpeg or bundle it inside engine/bin.', 'warn');
      } else {
        showNotice('', '');
      }
      startHeartbeat();
      await Promise.all([refreshModels(), refreshTemplates()]);
      checkForPluginUpdate();
      updateActionButtons();
      return true;
    } catch (err) {
      var spawnInfo = null;
      if (allowSpawn) {
        spawnInfo = trySpawnLocalEngine();
        for (var i = 0; i < 12; i++) {
          await new Promise(function (r) { setTimeout(r, 350); });
          try {
            var retry = await api('/api/health');
            state.engineSleeping = false;
            setEngineStatus(true, retry.ffmpegAvailable ? 'Local Ready' : 'No FFmpeg');
            state.modelsDir = retry.modelsDir || '';
            $('modelsDirBox').textContent = state.modelsDir || '—';
            showNotice('', '');
            startHeartbeat();
            await Promise.all([refreshModels(), refreshTemplates()]);
            checkForPluginUpdate();
            updateActionButtons();
            return true;
          } catch (e) { /* keep retrying */ }
        }
      }
      var reason = state.lastEngineError || (spawnInfo && spawnInfo.reason) || (err && err.message) || 'Port 47891 unreachable';
      setEngineStatus(false, 'Engine Offline');
      renderModelsOffline(reason);
      showNotice('Local Bol Engine offline: ' + reason, 'warn');
      updateActionButtons();
      return false;
    }
  }

  async function refreshModels() {
    var data = await api('/api/models');
    state.models = data.models || [];
    state.modelsDir = data.modelsDir || state.modelsDir;
    $('modelsDirBox').textContent = state.modelsDir || '—';

    // Prefer an already-ready model if current selection is not downloaded.
    var current = state.models.find(function (m) { return m.id === state.activeModelId; });
    if (!current || !current.ready) {
      var ready = state.models.find(function (m) { return m.ready; });
      if (ready) {
        state.activeModelId = ready.id;
        localStorage.setItem('bol.activeModelId', ready.id);
      }
    }
    renderModels();
    updateActiveModelChip();
  }

  async function checkForPluginUpdate() {
    try {
      var info = await api('/api/update/check');
      var banner = $('updateBanner');
      if (!banner) return;
      if (info && info.updateAvailable && info.downloadUrl) {
        $('updateBannerText').textContent = 'Update v' + info.latestVersion + ' available' + (info.notes ? (' · ' + info.notes) : '');
        $('updateDownloadBtn').onclick = function () { cs.openURLInDefaultBrowser(info.downloadUrl); };
        banner.classList.remove('hidden');
      } else {
        banner.classList.add('hidden');
      }
    } catch (e) { /* offline or unconfigured — stay silent */ }
  }

  async function syncRemoteStylesFromCdn() {
    if (!(await ensureEngineRunning())) return;
    try {
      var res = await api('/api/styles/sync', { method: 'POST' });
      if (!res.configured) {
        showNotice('Remote style CDN is not configured yet (set publicBaseUrl in cdn.config.json).', '');
      } else {
        await refreshTemplates();
        showNotice(res.addedCount > 0 ? ('Added ' + res.addedCount + ' new style(s) from CDN.') : 'All styles are up to date.', 'ok');
      }
    } catch (err) {
      showNotice(err.message || 'Could not sync remote styles.', 'error');
    }
  }

  async function refreshTemplates() {
    var data = await api('/api/templates');
    state.templates = data.templates || [];
    $('templateCount').textContent = String(state.templates.length);
    if (!state.templates.some(function (t) { return t.id === state.selectedTemplateId; }) && state.templates.length) {
      state.selectedTemplateId = state.templates[0].id;
      localStorage.setItem('bol.selectedTemplateId', state.selectedTemplateId);
    }
    renderTemplates();
    updateActiveStyleDisplay();
  }

  function activeModel() {
    return state.models.find(function (m) { return m.id === state.activeModelId; }) || null;
  }

  function selectedTemplate() {
    return state.templates.find(function (t) { return t.id === state.selectedTemplateId; }) || null;
  }

  function updateActiveModelChip() {
    var m = activeModel();
    var chip = $('activeModelChip');
    if (m && m.ready) {
      chip.textContent = m.id.indexOf('apex') !== -1 ? 'Apex Ready' : 'Swift Ready';
      chip.className = 'chip good';
    } else {
      chip.textContent = 'Model Needed';
      chip.className = 'chip warn';
    }
  }

  function tokenizePhrase(text) {
    return String(text || '').trim().split(/\s+/).filter(Boolean);
  }

  /**
   * Computes [field1, field2] for a caption given the selected MOGRT template.
   * Respects manual per-caption splits when set.
   * - 'contrast' templates (e.g. Rock Solidance: Condensed + Script, Slide Collide: Sans + Script):
   *   keeps the punchy last word alone in Field 2 (the script/accent font), rest in Field 1.
   * - 'balanced' templates (e.g. Ocean Waves, Coovetica Waving of, Spinning Butter):
   *   splits at an emphasized word when present, otherwise evenly at midpoint.
   */
  function computeLinesForTemplate(page, tpl) {
    if (!tpl || tpl.textFieldCount !== 2) {
      return [String(page.text || ''), ''];
    }
    if (page.manualSplit && page.lines && page.lines.length === 2) {
      return [String(page.lines[0] || ''), String(page.lines[1] || '')];
    }
    var tokens = tokenizePhrase(page.text || ((page.lines || []).join(' ')));
    if (tokens.length === 0) return ['', ''];
    if (tokens.length === 1) return [tokens[0], ''];
    if (tokens.length === 2) return [tokens[0], tokens[1]];

    var mode = tpl.splitMode || 'balanced';
    if (mode === 'contrast') {
      // Keep the accent/script field concise and readable: last 1 word (even if hero is earlier,
      // never reorder spoken words).
      return [tokens.slice(0, tokens.length - 1).join(' '), tokens[tokens.length - 1]];
    }

    var heroIdx = -1;
    if (Array.isArray(page.words) && page.words.length === tokens.length) {
      heroIdx = page.words.findIndex(function (w) { return w.spotlight || w.emphasis; });
    }
    if (heroIdx > 0 && heroIdx < tokens.length) {
      return [tokens.slice(0, heroIdx).join(' '), tokens.slice(heroIdx).join(' ')];
    }
    var mid = Math.ceil(tokens.length / 2);
    return [tokens.slice(0, mid).join(' '), tokens.slice(mid).join(' ')];
  }

  function updateFontControlsForTemplate() {
    var tpl = selectedTemplate();
    var f1Label = $('fontField1Label');
    var f2Wrap = $('fontField2Wrap');
    var f2Label = $('fontField2Label');
    if (tpl && tpl.textFieldCount === 2) {
      var f1 = tpl.textFields[0];
      var f2 = tpl.textFields[1];
      f1Label.textContent = 'Field 1 font · ' + f1.uiName.trim() + (f1.defaultFont ? (' (default: ' + f1.defaultFont + ')') : '');
      f2Label.textContent = 'Field 2 font · ' + f2.uiName.trim() + (f2.defaultFont ? (' (default: ' + f2.defaultFont + ')') : '');
      f2Wrap.classList.remove('hidden');
    } else {
      var single = tpl && tpl.textFields && tpl.textFields[0];
      f1Label.textContent = 'Choose font' + (single && single.defaultFont ? (' (default: ' + single.defaultFont + ')') : ' (PostScript name)');
      f2Wrap.classList.add('hidden');
    }
  }

  function updateActiveStyleDisplay() {
    var t = selectedTemplate();
    $('activeStyleDisplay').value = t ? (t.name + ' (' + t.aspect + ' · ' + t.textFieldCount + 'L)') : 'Select in Style tab';
    updateFontControlsForTemplate();
  }

  function getSelectedPages() {
    return state.pages.filter(function (p) { return Boolean(state.selectedPageIds[p.id]); });
  }

  function selectAllPages() {
    var map = {};
    state.pages.forEach(function (p) { map[p.id] = true; });
    state.selectedPageIds = map;
    state.lastCheckedIdx = -1;
  }

  function updateSelectionSummary() {
    var selected = getSelectedPages();
    var count = selected.length;
    var total = state.pages.length;
    var chip = $('selectedCountChip');
    if (chip) {
      chip.textContent = count + ' of ' + total + ' selected';
      chip.className = 'chip ' + (count > 0 ? 'good' : 'warn');
    }
    var styleNotice = $('styleTargetNotice');
    if (styleNotice) {
      if (total > 0) {
        var tpl = selectedTemplate();
        styleNotice.className = 'notice ' + (count > 0 ? 'ok' : 'warn');
        styleNotice.textContent = count > 0
          ? ('Target: ' + count + ' selected caption' + (count === 1 ? '' : 's') + (tpl ? (' → ' + tpl.name) : ''))
          : 'No captions selected — check 1 or more captions in the Captions tab.';
      } else {
        styleNotice.classList.add('hidden');
      }
    }
    var tplCur = selectedTemplate();
    var addBtn = $('addMogrtsBtn');
    var srtBtn = $('addSrtBtn');
    if (count > 0) {
      var isOverlay = Boolean(tplCur && tplCur.kind === 'overlay');
      if (isOverlay) {
        addBtn.textContent = count === 1 ? 'Add 1 Overlay' : ('Add ' + count + ' Overlays');
      } else {
        addBtn.textContent = count === 1 ? 'Add 1 MOGRT' : ('Add ' + count + ' MOGRTs');
      }
      srtBtn.textContent = count === total ? 'Add SRT Track' : ('Add SRT (' + count + ')');
      $('footerHint').textContent = (tplCur ? (tplCur.name + ' · ') : '') +
        (count === 1 ? '1 caption selected' : (count + ' captions selected')) +
        (isOverlay ? ' · Word-by-word Alpha .mov' : ' · Text & Font editable');
    } else {
      addBtn.textContent = 'Add MOGRTs';
      srtBtn.textContent = 'Add SRT Track';
      $('footerHint').textContent = total > 0
        ? 'Select 1 or more captions to place on timeline'
        : 'Motion & style locked · Edit Text & Font anytime';
    }
  }

  function updateActionButtons() {
    var m = activeModel();
    var hasClip = Boolean(state.selectedClip && state.selectedClip.mediaPath && !state.selectedClip.isNested);
    var busy = Boolean(state.activeJobId);
    var engineReadyOrCanWake = state.engineOnline || state.engineSleeping;
    $('generateBtn').disabled = !engineReadyOrCanWake || !m || !m.ready || !hasClip || busy;
    var hasCaptions = state.pages.length > 0;
    var selectedCount = getSelectedPages().length;
    $('regroupBtn').disabled = !hasCaptions || busy;
    $('addMogrtsBtn').disabled = selectedCount === 0 || !selectedTemplate() || !cs.isInPremiere() || busy;
    $('addSrtBtn').disabled = selectedCount === 0 || !engineReadyOrCanWake || !cs.isInPremiere() || busy;
    updateSelectionSummary();
  }

  async function refreshClip() {
    if (!cs.isInPremiere()) {
      $('clipName').textContent = 'Browser Preview Mode';
      $('clipMeta').innerHTML = '<span class="chip">Open inside Premiere Pro 26+ to read clips</span>';
      $('clipWarnings').classList.add('hidden');
      updateActionButtons();
      return;
    }
    var res = await evalHost('BolHost.getSequenceAndSelection()');
    if (!res.ok) {
      $('clipName').textContent = 'No active clip';
      $('clipMeta').innerHTML = '<span class="chip warn">' + escapeHtml(res.error) + '</span>';
      $('clipWarnings').classList.add('hidden');
      state.selectedClip = null;
      updateActionButtons();
      return;
    }
    state.sequence = res.data.sequence;
    state.selectedClip = res.data.selectedClip;
    if (!state.selectedClip) {
      $('clipName').textContent = res.data.sequence.name + ' — select a clip';
      $('clipMeta').innerHTML =
        '<span class="chip">' + res.data.sequence.width + '×' + res.data.sequence.height + '</span>' +
        '<span class="chip">' + res.data.sequence.fps + ' fps</span>';
      $('clipWarnings').classList.add('hidden');
      updateActionButtons();
      return;
    }

    var c = state.selectedClip;
    $('clipName').textContent = c.name || 'Selected Clip';
    $('clipMeta').innerHTML =
      '<span class="chip good">' + formatSec(c.duration) + '</span>' +
      '<span class="chip">Trim ' + formatSec(c.inPoint) + '–' + formatSec(c.outPoint) + '</span>' +
      '<span class="chip">' + state.sequence.width + '×' + state.sequence.height + '</span>';

    if (c.warnings && c.warnings.length) {
      $('clipWarnings').textContent = c.warnings.join(' ');
      $('clipWarnings').classList.remove('hidden');
    } else {
      $('clipWarnings').classList.add('hidden');
    }
    updateActionButtons();
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderModels() {
    var list = $('modelsList');
    if (!state.models.length) {
      list.innerHTML = '<div class="muted">No models configured.</div>';
      return;
    }
    list.innerHTML = '';
    state.models.forEach(function (m) {
      var card = document.createElement('div');
      card.className = 'model-card' + (state.activeModelId === m.id ? ' active' : '');

      var badges = '<span class="chip">' + formatBytes(m.totalBytes) + '</span>';
      if (m.recommended) badges += '<span class="chip good">Recommended</span>';
      if (m.ready) badges += '<span class="chip good">' + (m.verified ? 'Verified Offline' : 'Ready Offline') + '</span>';

      var actionsHtml = '';
      if (m.ready) {
        actionsHtml =
          '<button class="btn sm ' + (state.activeModelId === m.id ? 'primary' : '') + '" data-action="use" data-id="' + m.id + '">' +
          (state.activeModelId === m.id ? 'Active' : 'Use Model') +
          '</button>' +
          '<button class="btn sm danger" data-action="delete" data-id="' + m.id + '">Delete</button>';
      } else {
        var dlLabel = m.downloadedBytes > 0 ? ('Resume (' + formatBytes(m.downloadedBytes) + ')') : ('Download ' + formatBytes(m.totalBytes));
        actionsHtml = '<button class="btn sm primary" data-action="download" data-id="' + m.id + '">' + dlLabel + '</button>';
      }

      card.innerHTML =
        '<div class="model-head">' +
          '<div>' +
            '<div class="model-name">' + escapeHtml(m.name) + '</div>' +
            '<div class="muted">' + escapeHtml(m.description) + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="meta-row">' + badges + '</div>' +
        '<div class="row">' + actionsHtml + '</div>' +
        '<div class="progress-wrap hidden" id="dl-wrap-' + m.id + '">' +
          '<div class="muted" id="dl-stage-' + m.id + '"></div>' +
          '<div class="progress-track"><div class="progress-bar" id="dl-bar-' + m.id + '"></div></div>' +
        '</div>';

      card.querySelectorAll('button[data-action]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var action = btn.getAttribute('data-action');
          var id = btn.getAttribute('data-id');
          if (action === 'use') {
            state.activeModelId = id;
            localStorage.setItem('bol.activeModelId', id);
            renderModels();
            updateActiveModelChip();
            updateActionButtons();
          } else if (action === 'download') {
            startModelDownload(id);
          } else if (action === 'delete') {
            if (window.confirm('Delete cached model "' + m.name + '" from disk?')) {
              api('/api/models/' + encodeURIComponent(id), { method: 'DELETE' })
                .then(refreshModels)
                .catch(function (e) { showNotice(e.message, 'error'); });
            }
          }
        });
      });
      list.appendChild(card);
    });
  }

  function renderTemplates() {
    var grid = $('templateGrid');
    var filtered = state.templates.filter(function (t) {
      if (state.templateFilter === 'all') return true;
      if (state.templateFilter === 'overlay') return t.kind === 'overlay';
      if (state.templateFilter === '9:16' || state.templateFilter === '16:9') return t.aspect === state.templateFilter;
      if (state.templateFilter === '1' || state.templateFilter === '2') return String(t.textFieldCount) === state.templateFilter;
      return true;
    });
    grid.innerHTML = '';
    filtered.forEach(function (t) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'template-card' + (state.selectedTemplateId === t.id ? ' selected' : '');
      var thumbSrc = t.thumb ? (ENGINE_URL + '/api/thumbs/' + encodeURIComponent(t.thumb.replace(/^thumbs\//, ''))) : '';
      var metaHtml = t.kind === 'overlay'
        ? '<span class="chip good">Alpha .mov</span><span class="chip">Word-by-word</span>'
        : ('<span class="chip">' + escapeHtml(t.aspect) + '</span>' +
          '<span class="chip">' + t.textFieldCount + 'L</span>' +
          (t.responsiveTime ? '<span class="chip good">RT</span>' : ''));
      btn.innerHTML =
        (thumbSrc ? '<img class="template-thumb" src="' + thumbSrc + '" alt="' + escapeHtml(t.name) + '" />' : '') +
        '<div class="template-name">' + escapeHtml(t.name) + '</div>' +
        '<div class="template-meta">' + metaHtml + '</div>';
      btn.addEventListener('click', function () {
        state.selectedTemplateId = t.id;
        localStorage.setItem('bol.selectedTemplateId', t.id);
        renderTemplates();
        renderCaptions();
        updateActiveStyleDisplay();
        updateActionButtons();
      });
      grid.appendChild(btn);
    });
  }

  function renderCaptions() {
    var list = $('captionsList');
    var empty = $('captionsEmpty');
    var selectBar = $('captionSelectBar');
    $('captionCount').textContent = String(state.pages.length);
    if (!state.pages.length) {
      list.innerHTML = '';
      empty.classList.remove('hidden');
      if (selectBar) selectBar.classList.add('hidden');
      updateActionButtons();
      return;
    }
    empty.classList.add('hidden');
    if (selectBar) selectBar.classList.remove('hidden');
    list.innerHTML = '';
    var tpl = selectedTemplate();
    var twoLine = tpl && tpl.textFieldCount === 2;

    state.pages.forEach(function (page, idx) {
      var isSelected = Boolean(state.selectedPageIds[page.id]);
      var item = document.createElement('div');
      item.className = 'caption-item' + (isSelected ? ' selected' : '');

      var head = document.createElement('div');
      head.className = 'caption-item-head';

      var checkLabel = document.createElement('label');
      checkLabel.className = 'caption-check-label';
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = isSelected;
      cb.addEventListener('click', function (ev) {
        if (ev.shiftKey && state.lastCheckedIdx >= 0 && state.lastCheckedIdx < state.pages.length) {
          var lo = Math.min(state.lastCheckedIdx, idx);
          var hi = Math.max(state.lastCheckedIdx, idx);
          for (var k = lo; k <= hi; k++) {
            state.selectedPageIds[state.pages[k].id] = cb.checked;
          }
        } else {
          state.selectedPageIds[page.id] = cb.checked;
        }
        state.lastCheckedIdx = idx;
        renderCaptions();
      });
      var numSpan = document.createElement('span');
      numSpan.textContent = '#' + (idx + 1);
      checkLabel.appendChild(cb);
      checkLabel.appendChild(numSpan);

      var rightMeta = document.createElement('div');
      rightMeta.className = 'row';
      rightMeta.style.gap = '5px';
      var placedStyle = state.placedStyles[page.id];
      if (placedStyle) {
        var badge = document.createElement('span');
        badge.className = 'placed-badge';
        badge.title = 'Placed with ' + placedStyle;
        badge.textContent = placedStyle;
        rightMeta.appendChild(badge);
      }
      var timeSpan = document.createElement('span');
      timeSpan.textContent = formatSec(page.start) + ' → ' + formatSec(page.end);
      rightMeta.appendChild(timeSpan);

      head.appendChild(checkLabel);
      head.appendChild(rightMeta);
      item.appendChild(head);

      if (twoLine) {
        var computed = computeLinesForTemplate(page, tpl);
        page.lines = computed;
        var f1Meta = tpl.textFields[0] || { uiName: 'Field 1', defaultFont: '' };
        var f2Meta = tpl.textFields[1] || { uiName: 'Field 2', defaultFont: '' };

        var lbl1 = document.createElement('div');
        lbl1.className = 'field-label';
        lbl1.innerHTML = '<span>Line 1 · ' + escapeHtml(f1Meta.uiName.trim()) + '</span><span>' + escapeHtml(f1Meta.defaultFont || '') + '</span>';

        var l1 = document.createElement('input');
        l1.type = 'text';
        l1.value = computed[0];
        l1.placeholder = 'Line 1 (' + f1Meta.uiName.trim() + ')';

        var lbl2 = document.createElement('div');
        lbl2.className = 'field-label';
        lbl2.innerHTML = '<span>Line 2 · ' + escapeHtml(f2Meta.uiName.trim()) + '</span><span>' + escapeHtml(f2Meta.defaultFont || '') + '</span>';

        var l2 = document.createElement('input');
        l2.type = 'text';
        l2.value = computed[1];
        l2.placeholder = 'Line 2 (' + f2Meta.uiName.trim() + ')';

        var syncManual = function () {
          page.manualSplit = true;
          page.lines = [l1.value, l2.value];
          page.text = [l1.value.trim(), l2.value.trim()].filter(Boolean).join(' ');
        };
        l1.addEventListener('input', syncManual);
        l2.addEventListener('input', syncManual);

        var splitRow = document.createElement('div');
        splitRow.className = 'split-controls';

        var shiftLeft = document.createElement('button');
        shiftLeft.type = 'button';
        shiftLeft.className = 'split-btn';
        shiftLeft.title = 'Move 1 word from Line 2 to Line 1';
        shiftLeft.textContent = '◀';
        shiftLeft.addEventListener('click', function () {
          var a = tokenizePhrase(l1.value);
          var b = tokenizePhrase(l2.value);
          if (!b.length) return;
          a.push(b.shift());
          page.manualSplit = true;
          page.lines = [a.join(' '), b.join(' ')];
          page.text = a.concat(b).join(' ');
          renderCaptions();
        });

        var shiftRight = document.createElement('button');
        shiftRight.type = 'button';
        shiftRight.className = 'split-btn';
        shiftRight.title = 'Move 1 word from Line 1 to Line 2';
        shiftRight.textContent = '▶';
        shiftRight.addEventListener('click', function () {
          var a = tokenizePhrase(l1.value);
          var b = tokenizePhrase(l2.value);
          if (!a.length) return;
          b.unshift(a.pop());
          page.manualSplit = true;
          page.lines = [a.join(' '), b.join(' ')];
          page.text = a.concat(b).join(' ');
          renderCaptions();
        });

        var swapBtn = document.createElement('button');
        swapBtn.type = 'button';
        swapBtn.className = 'split-btn';
        swapBtn.title = 'Swap Line 1 and Line 2';
        swapBtn.textContent = '⇄';
        swapBtn.addEventListener('click', function () {
          page.manualSplit = true;
          page.lines = [l2.value, l1.value];
          page.text = [l2.value.trim(), l1.value.trim()].filter(Boolean).join(' ');
          renderCaptions();
        });

        var autoBtn = document.createElement('button');
        autoBtn.type = 'button';
        autoBtn.className = 'split-btn';
        autoBtn.title = 'Reset to automatic split for ' + tpl.name;
        autoBtn.textContent = 'Auto';
        autoBtn.addEventListener('click', function () {
          page.manualSplit = false;
          page.lines = computeLinesForTemplate(page, tpl);
          renderCaptions();
        });

        splitRow.appendChild(shiftLeft);
        splitRow.appendChild(shiftRight);
        splitRow.appendChild(swapBtn);
        splitRow.appendChild(autoBtn);

        item.appendChild(lbl1);
        item.appendChild(l1);
        item.appendChild(lbl2);
        item.appendChild(l2);
        item.appendChild(splitRow);
      } else {
        var input = document.createElement('input');
        input.type = 'text';
        input.value = page.text || '';
        input.addEventListener('input', function () {
          page.text = input.value;
          // Preserve per-word spoken timings when spelling changes keep word count identical.
          var editedTokens = tokenizePhrase(input.value);
          if (Array.isArray(page.words) && page.words.length === editedTokens.length) {
            editedTokens.forEach(function (tok, wi) { page.words[wi].text = tok; });
          }
          // Clear manualSplit so switching to a 2-line MOGRT splits the updated text cleanly.
          page.manualSplit = false;
          page.lines = computeLinesForTemplate(page, tpl);
        });
        item.appendChild(input);
      }
      list.appendChild(item);
    });
    updateActionButtons();
  }

  function watchJob(jobId, handlers) {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    state.activeJobId = jobId;
    updateActionButtons();

    var es = new EventSource(ENGINE_URL + '/api/jobs/' + encodeURIComponent(jobId) + '/events');
    state.eventSource = es;
    es.onmessage = function (ev) {
      var job;
      try { job = JSON.parse(ev.data); } catch (e) { return; }
      handlers.onUpdate(job);
      if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
        es.close();
        state.eventSource = null;
        state.activeJobId = null;
        updateActionButtons();
        handlers.onDone(job);
      }
    };
    es.onerror = function () {
      es.close();
      state.eventSource = null;
      state.activeJobId = null;
      updateActionButtons();
    };
  }

  async function startModelDownload(modelId) {
    showNotice('', '');
    try {
      var res = await api('/api/models/' + encodeURIComponent(modelId) + '/download', { method: 'POST' });
      var wrap = $('dl-wrap-' + modelId);
      var stage = $('dl-stage-' + modelId);
      var bar = $('dl-bar-' + modelId);
      if (wrap) wrap.classList.remove('hidden');

      watchJob(res.jobId, {
        onUpdate: function (job) {
          if (stage) stage.textContent = job.stage + ' (' + job.percent + '%)';
          if (bar) bar.style.width = job.percent + '%';
        },
        onDone: function (job) {
          if (job.status === 'done') {
            showNotice('Model downloaded & SHA-256 verified offline.', 'ok');
          } else if (job.status === 'error') {
            showNotice(job.error || 'Download failed.', 'error');
          }
          refreshModels();
        }
      });
    } catch (err) {
      showNotice(err.message, 'error');
    }
  }

  async function generateCaptions() {
    if (!state.selectedClip || !state.selectedClip.mediaPath) {
      showNotice('Select a clip in Premiere Pro first.', 'warn');
      return;
    }
    if (!(await ensureEngineRunning())) return;
    showNotice('', '');
    var glossary = $('glossaryInput').value
      .split(',')
      .map(function (s) { return s.trim(); })
      .filter(Boolean);
    var wordsPerPage = Number($('wordsPerPageSelect').value) || 3;

    $('jobProgressWrap').classList.remove('hidden');
    $('jobStageText').textContent = 'Starting local transcription…';
    $('jobProgressBar').style.width = '2%';

    try {
      var res = await api('/api/transcribe', {
        method: 'POST',
        body: JSON.stringify({
          mediaPath: state.selectedClip.mediaPath,
          inPoint: state.selectedClip.inPoint,
          outPoint: state.selectedClip.outPoint,
          timelineStart: state.selectedClip.start,
          modelId: state.activeModelId,
          glossary: glossary,
          wordsPerPage: wordsPerPage
        })
      });

      watchJob(res.jobId, {
        onUpdate: function (job) {
          $('jobStageText').textContent = job.stage + ' (' + job.percent + '%)';
          $('jobProgressBar').style.width = job.percent + '%';
          $('footerHint').textContent = job.stage + ' (' + job.percent + '%)';
        },
        onDone: function (job) {
          if (job.status === 'done' && job.result) {
            state.words = job.result.words || [];
            state.pages = job.result.pages || [];
            state.placedStyles = {};
            selectAllPages();
            state.timelineStart = Number(job.result.timelineStart) || state.selectedClip.start || 0;
            renderCaptions();
            showNotice('Generated ' + state.pages.length + ' captions locally (' + state.words.length + ' words).', 'ok');
          } else if (job.status === 'error') {
            showNotice(job.error || 'Transcription failed.', 'error');
          } else {
            showNotice('Cancelled.', '');
          }
          setTimeout(function () { $('jobProgressWrap').classList.add('hidden'); }, 800);
        }
      });
    } catch (err) {
      $('jobProgressWrap').classList.add('hidden');
      showNotice(err.message, 'error');
    }
  }

  async function regroupCaptions() {
    if (!state.words.length) return;
    try {
      var res = await api('/api/regroup', {
        method: 'POST',
        body: JSON.stringify({
          words: state.words,
          wordsPerPage: Number($('wordsPerPageSelect').value) || 3
        })
      });
      state.pages = res.pages || [];
      state.placedStyles = {};
      selectAllPages();
      renderCaptions();
    } catch (err) {
      showNotice(err.message, 'error');
    }
  }

  function currentFontPostScript() {
    var custom = $('customFontInput').value.trim();
    return custom || state.fontPostScript || '';
  }

  function currentFieldFonts(tpl) {
    var f1 = $('customFontInput').value.trim() || state.fontPostScript || '';
    if (tpl && tpl.textFieldCount === 2) {
      var f2 = state.fontPostScript2 || '';
      return [f1, f2];
    }
    return [f1];
  }

  async function addOverlayToTimeline(tpl, selected) {
    if (!(await ensureEngineRunning())) return;
    var seqW = (state.sequence && state.sequence.width) || 1080;
    var seqH = (state.sequence && state.sequence.height) || 1920;
    var seqFps = (state.sequence && state.sequence.fps) || 30;
    $('jobProgressWrap').classList.remove('hidden');
    $('jobStageText').textContent = 'Rendering ' + tpl.name + ' overlay…';
    $('jobProgressBar').style.width = '2%';
    showNotice('Rendering ' + selected.length + ' transparent ' + tpl.name + ' clip' + (selected.length === 1 ? '' : 's') + '…', '');

    try {
      var startRes = await api('/api/render/overlay', {
        method: 'POST',
        body: JSON.stringify({
          templateId: tpl.id,
          pages: selected,
          width: seqW,
          height: seqH,
          fps: seqFps,
          fontPostScriptName: currentFontPostScript(),
          timelineStart: state.timelineStart
        })
      });

      watchJob(startRes.jobId, {
        onUpdate: function (job) {
          $('jobStageText').textContent = job.stage + ' (' + job.percent + '%)';
          $('jobProgressBar').style.width = job.percent + '%';
          $('footerHint').textContent = job.stage + ' (' + job.percent + '%)';
        },
        onDone: async function (job) {
          setTimeout(function () { $('jobProgressWrap').classList.add('hidden'); }, 700);
          if (job.status !== 'done' || !job.result) {
            showNotice(job.error || 'Overlay render cancelled or failed.', job.status === 'error' ? 'error' : '');
            return;
          }
          var hostRes = await evalHost('BolHost.placeOverlayClips(' + JSON.stringify(JSON.stringify({
            clips: job.result.clips,
            timelineOffset: state.timelineStart
          })) + ')');
          if (hostRes.ok) {
            selected.forEach(function (p) { state.placedStyles[p.id] = tpl.name; });
            renderCaptions();
            var msg = 'Added ' + hostRes.data.placedCount + ' ' + tpl.name + ' overlay' + (hostRes.data.placedCount === 1 ? '' : 's') + ' on ' + hostRes.data.trackName + '.';
            if (hostRes.data.errors && hostRes.data.errors.length) {
              msg += ' Warnings: ' + hostRes.data.errors[0];
              showNotice(msg, 'warn');
            } else {
              showNotice(msg, 'ok');
            }
          } else {
            showNotice(hostRes.error || 'Could not place overlay clips.', 'error');
          }
        }
      });
    } catch (err) {
      $('jobProgressWrap').classList.add('hidden');
      showNotice(err.message, 'error');
    }
  }

  async function addMogrtsToTimeline() {
    var tpl = selectedTemplate();
    var selected = getSelectedPages();
    if (!tpl || !selected.length) return;
    if (tpl.kind === 'overlay') {
      return addOverlayToTimeline(tpl, selected);
    }
    showNotice('Placing ' + selected.length + ' locked MOGRT' + (selected.length === 1 ? '' : 's') + ' (' + tpl.name + ')…', '');
    var payload = {
      mogrtPath: tpl.absolutePath,
      mogrtWidth: tpl.width,
      mogrtHeight: tpl.height,
      textFieldNames: tpl.textFields.map(function (f) { return f.uiName; }),
      textFieldIds: tpl.textFields.map(function (f) { return f.id; }),
      fieldFonts: currentFieldFonts(tpl),
      captions: selected.map(function (p) {
        var lines = computeLinesForTemplate(p, tpl);
        return { start: p.start, end: p.end, text: p.text, lines: lines };
      }),
      timelineOffset: state.timelineStart,
      fontPostScriptName: currentFontPostScript()
    };
    var res = await evalHost('BolHost.placeCaptionMogrts(' + JSON.stringify(JSON.stringify(payload)) + ')');
    if (res.ok) {
      selected.forEach(function (p) { state.placedStyles[p.id] = tpl.name; });
      renderCaptions();
      var msg = 'Added ' + res.data.placedCount + ' editable MOGRT' + (res.data.placedCount === 1 ? '' : 's') +
        ' (' + tpl.name + ') on ' + res.data.trackName + '.';
      if (tpl.textFieldCount === 2 && res.data.clips && res.data.clips[0]) {
        msg += ' Fields set: ' + res.data.clips[0].fieldsApplied + '/' + res.data.clips[0].expectedFields + '.';
      }
      if (res.data.errors && res.data.errors.length) {
        msg += ' Warnings: ' + res.data.errors[0];
        showNotice(msg, 'warn');
      } else {
        showNotice(msg, 'ok');
      }
    } else {
      showNotice(res.error || 'Could not place MOGRTs.', 'error');
    }
  }

  async function addSrtCaptionTrack() {
    var selected = getSelectedPages();
    if (!selected.length) return;
    if (!(await ensureEngineRunning())) return;
    try {
      var srt = await api('/api/export/srt', {
        method: 'POST',
        body: JSON.stringify({ pages: selected, timelineStart: state.timelineStart })
      });
      var res = await evalHost('BolHost.addSrtCaptionTrack(' + JSON.stringify(JSON.stringify({ srtPath: srt.path })) + ')');
      if (res.ok) {
        showNotice('Added native Caption Track (' + srt.count + ' captions) — edit in Premiere’s Text panel.', 'ok');
      } else {
        showNotice(res.error || 'Could not import SRT track.', 'error');
      }
    } catch (err) {
      showNotice(err.message, 'error');
    }
  }

  function initFonts() {
    var sel = $('fontSelect');
    var sel2 = $('fontSelect2');
    (window.BOL_FONTS || []).forEach(function (f) {
      var text = f.label + (f.postscript ? (' (' + f.postscript + ')') : '');
      var opt = document.createElement('option');
      opt.value = f.postscript;
      opt.textContent = text;
      sel.appendChild(opt);
      if (sel2) {
        var opt2 = document.createElement('option');
        opt2.value = f.postscript;
        opt2.textContent = text;
        sel2.appendChild(opt2);
      }
    });
    sel.value = state.fontPostScript;
    sel.addEventListener('change', function () {
      state.fontPostScript = sel.value;
      $('customFontInput').value = '';
      localStorage.setItem('bol.fontPostScript', state.fontPostScript);
    });
    if (sel2) {
      sel2.value = state.fontPostScript2;
      sel2.addEventListener('change', function () {
        state.fontPostScript2 = sel2.value;
        localStorage.setItem('bol.fontPostScript2', state.fontPostScript2);
      });
    }
  }

  function initTabs() {
    document.querySelectorAll('.tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var target = btn.getAttribute('data-tab');
        document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
        document.querySelectorAll('.tab-pane').forEach(function (p) { p.classList.toggle('active', p.id === 'tab-' + target); });
        if (target === 'styles') renderCaptions();
        if (target === 'models' && !state.engineOnline) connectEngine(true);
      });
    });
  }

  function initEvents() {
    $('engineStatusBtn').addEventListener('click', function () { connectEngine(true); });
    $('refreshClipBtn').addEventListener('click', refreshClip);
    $('syncStylesBtn').addEventListener('click', syncRemoteStylesFromCdn);
    $('generateBtn').addEventListener('click', generateCaptions);
    $('regroupBtn').addEventListener('click', regroupCaptions);
    $('selectAllBtn').addEventListener('click', function () {
      selectAllPages();
      renderCaptions();
    });
    $('selectNoneBtn').addEventListener('click', function () {
      state.selectedPageIds = {};
      state.lastCheckedIdx = -1;
      renderCaptions();
    });
    $('addMogrtsBtn').addEventListener('click', addMogrtsToTimeline);
    $('addSrtBtn').addEventListener('click', addSrtCaptionTrack);

    $('cancelJobBtn').addEventListener('click', function () {
      if (!state.activeJobId) return;
      api('/api/jobs/' + encodeURIComponent(state.activeJobId) + '/cancel', { method: 'POST' }).catch(function () {});
    });

    $('templateFilters').querySelectorAll('.pill-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.templateFilter = btn.getAttribute('data-filter');
        $('templateFilters').querySelectorAll('.pill-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
        renderTemplates();
      });
    });

    $('readMogrtBtn').addEventListener('click', async function () {
      var res = await evalHost('BolHost.readSelectedMogrt()');
      if (!res.ok) return showNotice(res.error, 'warn');
      var f = res.data.fields && res.data.fields[0];
      if (f && f.font) {
        $('customFontInput').value = f.font;
        showNotice('Read selected MOGRT "' + res.data.clipName + '" — font: ' + f.font, 'ok');
      } else {
        showNotice('Read "' + res.data.clipName + '" (' + (res.data.fields || []).length + ' text fields).', 'ok');
      }
    });

    $('applyFontSelectedBtn').addEventListener('click', async function () {
      var font = currentFontPostScript();
      if (!font) return showNotice('Pick a font (or enter a PostScript name) first.', 'warn');
      var res = await evalHost('BolHost.updateSelectedMogrtsFont(' + JSON.stringify(JSON.stringify({ fontPostScriptName: font })) + ')');
      if (res.ok) {
        showNotice('Updated font to ' + res.data.fontPostScriptName + ' on ' + res.data.updatedClips + ' clip(s).', 'ok');
      } else {
        showNotice(res.error, 'error');
      }
    });
  }

  initTabs();
  initFonts();
  initEvents();
  window.addEventListener('pagehide', sendLeaveBeacon);
  window.addEventListener('beforeunload', sendLeaveBeacon);
  connectEngine(true);
  refreshClip();
})();
