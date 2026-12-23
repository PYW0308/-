/*!
 * 清印 ClearMark · 页面交互
 */
(function () {
  'use strict';

  const MAX_FILE_BYTES = 30 * 1024 * 1024;
  const MAX_SIDE = 4800;
  const WORK_SIDE = 1200;
  const MAX_HISTORY = 10;
  const ENGINE_SRC = 'assets/vendor/opencv.js';

  const SCOPE_LABEL = {
    auto: '自动扫描（底部 + 画面中间）',
    'bottom-left': '仅左下角',
    'bottom-right': '仅右下角',
    'bottom-center': '仅底部居中',
    center: '仅画面中间',
    bottom: '仅底部区域'
  };
  const SENS_LABEL = { 1: '保守', 2: '偏保守', 3: '标准', 4: '偏敏感', 5: '敏感' };

  const state = {
    engineReady: false,
    engineLoading: false,
    engineError: null,
    pendingAuto: false,

    sourceName: '',
    baseName: 'image',
    originalWidth: 0,
    originalHeight: 0,
    width: 0,
    height: 0,
    scaleApplied: false,

    originalCanvas: null,
    currentCanvas: null,
    workCanvas: null,
    maskCanvas: null,
    overlayCanvas: null,
    maskCtx: null,
    overlayCtx: null,
    workW: 0,
    workH: 0,

    tool: 'smart',
    scope: 'auto',
    sensitivity: 3,
    brushSize: 36,

    mode: 'empty', // empty | edit | compare | result
    hasResult: false,
    split: 0.5,
    maskCount: 0,
    coverage: 0,
    history: [],

    drawing: null, // paint | box | split
    lastPoint: null,
    boxStart: null,
    boxEnd: null,

    busy: false,
    detectToken: 0,

    _cssW: 0,
    _cssH: 0,
    _pr: 1
  };

  const els = {};
  const TOOL_BTNS = [];
  const STEP_CHIPS = [];

  function $(id) { return document.getElementById(id); }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

  function nextPaint() {
    return new Promise(function (resolve) {
      requestAnimationFrame(function () { setTimeout(resolve, 24); });
    });
  }

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function cacheDom() {
    [
      'siteHeader', 'navToggle', 'primaryNav', 'heroCompare', 'heroRange', 'heroSampleBtn',
      'studioShell', 'stepsBar', 'engineStatus', 'engineStatusText',
      'sidebarEmpty', 'sidebarEditor', 'scopeSelect', 'sensRange', 'sensVal', 'rerunBtn',
      'optSmart', 'optBox', 'optBrush', 'brushRange', 'brushVal', 'brushNote',
      'maskInfo', 'maskInfoText', 'applyBtn', 'applyBtnText', 'undoBtn', 'clearBtn',
      'viewport', 'dropzone', 'pickFileBtn', 'sampleBtn', 'canvasHolder', 'viewCanvas',
      'brushRing', 'cmpHint', 'boxSize', 'busyOverlay', 'busyTitle', 'busySub',
      'fileName', 'fileDims', 'changeImageBtn',
      'resultBar', 'resultMsgText', 'continueEditBtn', 'toggleCompareBtn', 'toggleCompareText',
      'formatSelect', 'downloadBtn', 'downloadBtnText', 'stageHint', 'toastRegion', 'fileInput'
    ].forEach(function (id) { els[id] = $(id); });

    document.querySelectorAll('.tool-btn').forEach(function (btn) { TOOL_BTNS.push(btn); });
    document.querySelectorAll('#stepsBar .step-chip').forEach(function (chip) { STEP_CHIPS.push(chip); });
  }

  /* ========================================================================
     通用 UI
     ======================================================================== */

  function setRangeFill(input) {
    const min = Number(input.min);
    const max = Number(input.max);
    const val = Number(input.value);
    const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    input.style.setProperty('--fill', pct + '%');
  }

  function formatPct(ratio) {
    const p = ratio * 100;
    if (p > 0 && p < 0.1) return '<0.1';
    return p.toFixed(p >= 10 ? 0 : 1);
  }

  function toast(message, type, duration) {
    type = type || 'info';
    duration = duration || 3800;
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'warn' ? ' toast-warn' : type === 'error' ? ' toast-error' : '');
    const iconId = type === 'ok' ? 'i-check' : 'i-info';
    el.innerHTML = '<svg class="icon"><use href="#' + iconId + '"></use></svg><span></span>';
    el.querySelector('span').textContent = message;
    els.toastRegion.appendChild(el);
    while (els.toastRegion.children.length > 3) {
      els.toastRegion.firstElementChild.remove();
    }
    let removed = false;
    function remove() {
      if (removed || !el.isConnected) return;
      removed = true;
      el.classList.add('is-out');
      setTimeout(function () { if (el.isConnected) el.remove(); }, 240);
    }
    const timer = setTimeout(remove, duration);
    el.addEventListener('click', function () { clearTimeout(timer); remove(); });
  }

  function setEngineUI(status, text) {
    els.engineStatus.dataset.engine = status;
    els.engineStatusText.textContent = text;
    els.engineStatus.title = status === 'error' ? '加载失败，点击重试' : '本地修复引擎状态';
  }

  function setBusy(on, title, sub) {
    state.busy = !!on;
    els.busyOverlay.classList.toggle('is-on', state.busy);
    els.studioShell.classList.toggle('is-busy', state.busy);
    if (title) els.busyTitle.textContent = title;
    if (sub !== undefined) els.busySub.textContent = sub;
    if (state.busy) els.brushRing.hidden = true;
    updateControls();
  }

  function updateSteps() {
    const step = state.mode === 'empty' ? 1 : (state.mode === 'edit' ? 2 : 3);
    STEP_CHIPS.forEach(function (chip) {
      const n = Number(chip.dataset.step);
      chip.classList.toggle('is-active', n === step);
      chip.classList.toggle('is-done', n < step);
    });
  }

  function hintForState() {
    if (!state.workCanvas || state.mode === 'empty') {
      return '支持 JPG / PNG / WebP，单张不超过 30MB。图片仅在本地处理。';
    }
    if (state.mode === 'compare') {
      return '拖动画面中的中线，对比原图与修复结果；遮罩外的像素保持原样。';
    }
    if (state.mode === 'result') {
      return '当前只显示修复结果；可切换导出格式并下载，或切回对比视图。';
    }
    switch (state.tool) {
      case 'smart':
        return '智能识别已扫描底部与画面中间；识别不完整时可用框选或画笔补充，多识别的部分用橡皮擦除。';
      case 'box':
        return '在图片上按住鼠标拖拽，框住水印后松开；系统只标记框内的水印像素。';
      case 'brush':
        return '用画笔完整覆盖水印（含半透明边缘与阴影），红色区域才会被修复。';
      case 'eraser':
        return '在红色选区上拖动，擦掉不想修复的部分；剩余红色区域才会参与修复。';
      default:
        return '图片仅在本地处理。';
    }
  }

  function updateCursor() {
    let cursor = 'default';
    if (state.mode === 'compare') {
      cursor = 'ew-resize';
    } else if (state.mode === 'edit') {
      if (state.tool === 'box') cursor = 'crosshair';
      else if (state.tool === 'brush' || state.tool === 'eraser') cursor = 'none';
    }
    els.viewCanvas.style.cursor = cursor;
  }

  function updateMaskUI() {
    const hasMask = state.maskCount > 0;
    els.maskInfo.classList.toggle('has-mask', hasMask);
    if (hasMask) {
      els.maskInfoText.innerHTML = '已标记 <strong>' + formatPct(state.coverage) + '%</strong> 画面，仅修复这部分';
    } else {
      els.maskInfoText.textContent = '尚未标记水印区域';
    }
  }

  function updateControls() {
    const loaded = !!state.workCanvas;
    const edit = loaded && state.mode === 'edit';

    let applyLabel = '开始去水印';
    if (!state.engineReady) {
      applyLabel = state.engineError ? '修复引擎不可用' : '修复引擎加载中…';
    }
    els.applyBtn.disabled = !(edit && state.maskCount > 0 && !state.busy && state.engineReady);
    els.applyBtnText.textContent = applyLabel;

    els.undoBtn.disabled = state.busy || !edit || state.history.length === 0;
    els.clearBtn.disabled = state.busy || !edit || state.maskCount === 0;
    els.rerunBtn.disabled = state.busy || !state.engineReady || !loaded;
    els.scopeSelect.disabled = state.busy || !loaded;
    els.sensRange.disabled = state.busy || !loaded;
    els.brushRange.disabled = state.busy || !loaded;
    els.formatSelect.disabled = state.busy || !state.hasResult;
    els.downloadBtn.disabled = state.busy || !state.hasResult;

    TOOL_BTNS.forEach(function (btn) {
      btn.disabled = state.busy || !loaded;
    });
  }

  function updateModeUI() {
    if (!state.workCanvas) {
      els.studioShell.dataset.state = 'empty';
      els.canvasHolder.dataset.mode = 'edit';
      els.resultBar.classList.remove('is-on');
      els.stageHint.textContent = hintForState();
      updateSteps();
      updateCursor();
      updateControls();
      return;
    }
    els.studioShell.dataset.state = state.mode;
    els.studioShell.dataset.tool = state.tool;
    els.canvasHolder.dataset.mode = state.mode;
    els.resultBar.classList.toggle('is-on', state.hasResult);
    els.continueEditBtn.hidden = state.mode === 'edit';
    els.toggleCompareText.textContent = state.mode === 'compare' ? '只看结果' : '对比原图';
    els.cmpHint.hidden = state.mode !== 'compare';
    if (state.mode !== 'edit') {
      els.brushRing.hidden = true;
      els.boxSize.hidden = true;
    }
    els.stageHint.textContent = hintForState();
    updateSteps();
    updateCursor();
    updateControls();
  }

  function updateToolUI() {
    TOOL_BTNS.forEach(function (btn) {
      const active = btn.dataset.tool === state.tool;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    els.optSmart.hidden = state.tool !== 'smart';
    els.optBox.hidden = state.tool !== 'box';
    els.optBrush.hidden = !(state.tool === 'brush' || state.tool === 'eraser');
    els.brushNote.textContent = state.tool === 'eraser'
      ? '擦掉识别过多的红色选区；剩余红色区域才会参与修复。'
      : '让红色选区完整盖住水印，包括半透明边缘与阴影。';

    els.sensRange.value = String(state.sensitivity);
    els.sensVal.textContent = SENS_LABEL[state.sensitivity] || '标准';
    setRangeFill(els.sensRange);

    els.scopeSelect.value = state.scope;

    els.brushRange.value = String(state.brushSize);
    els.brushVal.textContent = state.brushSize + ' px';
    setRangeFill(els.brushRange);

    els.brushRing.classList.toggle('is-eraser', state.tool === 'eraser');
    updateBrushRingSize();
    els.studioShell.dataset.tool = state.tool;
    els.stageHint.textContent = hintForState();
    updateCursor();
    updateControls();
  }

  /* ========================================================================
     遮罩与叠加层
     ======================================================================== */

  function rebuildOverlay() {
    if (!state.overlayCtx) return;
    const ctx = state.overlayCtx;
    const w = state.workW, h = state.workH;
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(state.maskCanvas, 0, 0);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = 'rgba(255, 92, 77, 0.62)';
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
  }

  function recountMask() {
    if (!state.maskCanvas) {
      state.maskCount = 0;
      state.coverage = 0;
      return;
    }
    const data = state.maskCtx.getImageData(0, 0, state.workW, state.workH).data;
    let count = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 16) count++;
    }
    state.maskCount = count;
    state.coverage = count / (state.workW * state.workH);
  }

  function snapshotMask() {
    return state.maskCtx.getImageData(0, 0, state.workW, state.workH);
  }

  function pushHistorySnapshot(snapshot) {
    const snap = snapshot || snapshotMask();
    state.history.push(snap);
    if (state.history.length > MAX_HISTORY) state.history.shift();
    updateControls();
  }

  function afterMaskChange() {
    rebuildOverlay();
    recountMask();
    updateMaskUI();
    updateControls();
    scheduleRender();
  }

  function applyDetectedMask(mask, w, h, merge) {
    if (w !== state.workW || h !== state.workH) {
      // 理论上不会发生；兜底保证尺寸一致
      w = state.workW;
      h = state.workH;
    }
    let img;
    if (merge) {
      img = state.maskCtx.getImageData(0, 0, w, h);
      const d = img.data;
      for (let i = 0, j = 0; i < mask.length; i++, j += 4) {
        if (mask[i]) {
          d[j] = 255; d[j + 1] = 255; d[j + 2] = 255; d[j + 3] = 255;
        }
      }
    } else {
      img = new ImageData(w, h);
      const d = img.data;
      for (let i = 0, j = 0; i < mask.length; i++, j += 4) {
        if (mask[i]) {
          d[j] = 255; d[j + 1] = 255; d[j + 2] = 255; d[j + 3] = 255;
        }
      }
    }
    state.maskCtx.putImageData(img, 0, 0);
    afterMaskChange();
  }

  /* ========================================================================
     画布渲染
     ======================================================================== */

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(function () {
      renderQueued = false;
      renderCurrent();
    });
  }

  let maskRefreshQueued = false;
  function scheduleMaskRefresh() {
    if (maskRefreshQueued) return;
    maskRefreshQueued = true;
    requestAnimationFrame(function () {
      maskRefreshQueued = false;
      rebuildOverlay();
      scheduleRender();
    });
  }

  function fitCanvas() {
    const vp = els.viewport;
    const pad = window.innerWidth <= 680 ? 12 : 26;
    const availW = Math.max(80, vp.clientWidth - pad * 2);
    const availH = Math.max(80, vp.clientHeight - pad * 2);
    const iw = state.width, ih = state.height;

    let scale = Math.min(availW / iw, availH / ih, 2);
    let cssW = Math.max(1, Math.round(iw * scale));
    let cssH = Math.max(1, Math.round(ih * scale));
    if (cssW > availW || cssH > availH) {
      scale = Math.min(availW / iw, availH / ih);
      cssW = Math.max(1, Math.floor(iw * scale));
      cssH = Math.max(1, Math.floor(ih * scale));
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pr = Math.max(1, Math.min(dpr, 1800 / Math.max(cssW, cssH)));
    const iwpx = Math.max(1, Math.round(cssW * pr));
    const ihpx = Math.max(1, Math.round(cssH * pr));

    const canvas = els.viewCanvas;
    if (canvas.width !== iwpx || canvas.height !== ihpx) {
      canvas.width = iwpx;
      canvas.height = ihpx;
    }
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    state._cssW = cssW;
    state._cssH = cssH;
    state._pr = pr;
  }

  function drawDivider(ctx, x, cw, ch) {
    const pr = state._pr || 1;
    const lw = Math.max(2, 2 * pr);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,.96)';
    ctx.lineWidth = lw;
    ctx.shadowColor = 'rgba(0,0,0,.38)';
    ctx.shadowBlur = 9 * pr;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, ch);
    ctx.stroke();
    ctx.restore();

    const r = 19 * pr;
    const cy = ch / 2;
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.shadowColor = 'rgba(0,0,0,.28)';
    ctx.shadowBlur = 12 * pr;
    ctx.shadowOffsetY = 3 * pr;
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.arc(x, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(13,107,88,.2)';
    ctx.lineWidth = 1 * pr;
    ctx.stroke();
    ctx.strokeStyle = '#0a5747';
    ctx.lineWidth = 2 * pr;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const a = 8 * pr;
    const off = 6 * pr;
    ctx.beginPath();
    ctx.moveTo(x - off + a / 2, cy - a);
    ctx.lineTo(x - off - a / 2, cy);
    ctx.lineTo(x - off + a / 2, cy + a);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x + off - a / 2, cy - a);
    ctx.lineTo(x + off + a / 2, cy);
    ctx.lineTo(x + off - a / 2, cy + a);
    ctx.stroke();
    ctx.restore();
  }

  function drawBoxPreview(ctx, cw, ch) {
    if (!state.boxStart || !state.boxEnd) return;
    const pr = state._pr || 1;
    const x = (Math.min(state.boxStart.x, state.boxEnd.x) / state.workW) * cw;
    const y = (Math.min(state.boxStart.y, state.boxEnd.y) / state.workH) * ch;
    const w = (Math.abs(state.boxEnd.x - state.boxStart.x) / state.workW) * cw;
    const h = (Math.abs(state.boxEnd.y - state.boxStart.y) / state.workH) * ch;
    ctx.save();
    ctx.fillStyle = 'rgba(255,106,77,.16)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,.95)';
    ctx.lineWidth = Math.max(1.5, 2.6 * pr);
    ctx.strokeRect(x, y, w, h);
    ctx.strokeStyle = '#ff5a43';
    ctx.lineWidth = Math.max(1.5, 2 * pr);
    ctx.setLineDash([7 * pr, 5 * pr]);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
  }

  function renderCurrent() {
    if (!state.originalCanvas || state.mode === 'empty') return;
    fitCanvas();
    const canvas = els.viewCanvas;
    const ctx = canvas.getContext('2d');
    const cw = canvas.width, ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    if (state.mode === 'compare') {
      ctx.drawImage(state.originalCanvas, 0, 0, cw, ch);
      const x = Math.round(clamp(state.split, 0.02, 0.98) * cw);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, 0, cw - x, ch);
      ctx.clip();
      ctx.drawImage(state.currentCanvas, 0, 0, cw, ch);
      ctx.restore();
      drawDivider(ctx, x, cw, ch);
    } else {
      ctx.drawImage(state.currentCanvas, 0, 0, cw, ch);
      if (state.mode === 'edit') {
        if (state.overlayCanvas) ctx.drawImage(state.overlayCanvas, 0, 0, cw, ch);
        if (state.drawing === 'box') drawBoxPreview(ctx, cw, ch);
      }
    }
  }

  /* ========================================================================
     图片载入
     ======================================================================== */

  function loadImageElement(src) {
    return new Promise(function (resolve, reject) {
      const img = new Image();
      img.decoding = 'async';
      img.onload = function () {
        if (!img.naturalWidth || !img.naturalHeight) {
          reject(new Error('图片尺寸无效'));
          return;
        }
        resolve(img);
      };
      img.onerror = function () { reject(new Error('无法解码该图片格式')); };
      img.src = src;
    });
  }

  function cloneCanvas(src) {
    const c = document.createElement('canvas');
    c.width = src.width;
    c.height = src.height;
    c.getContext('2d').drawImage(src, 0, 0);
    return c;
  }

  function scrollToStudio() {
    const el = document.getElementById('studio');
    if (!el) return;
    el.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
  }

  function buildSource(drawable, sw, sh, displayName, baseName, fromSample) {
    const scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
    const W = Math.max(1, Math.round(sw * scale));
    const H = Math.max(1, Math.round(sh * scale));

    const original = document.createElement('canvas');
    original.width = W;
    original.height = H;
    const octx = original.getContext('2d');
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    octx.drawImage(drawable, 0, 0, W, H);

    const current = cloneCanvas(original);

    const workLong = Math.min(WORK_SIDE, Math.max(W, H));
    const ws = workLong / Math.max(W, H);
    const ww = Math.max(1, Math.round(W * ws));
    const wh = Math.max(1, Math.round(H * ws));
    const work = document.createElement('canvas');
    work.width = ww;
    work.height = wh;
    const wctx = work.getContext('2d', { willReadFrequently: true });
    wctx.imageSmoothingEnabled = true;
    wctx.imageSmoothingQuality = 'high';
    wctx.drawImage(original, 0, 0, ww, wh);

    const mask = document.createElement('canvas');
    mask.width = ww;
    mask.height = wh;
    const overlay = document.createElement('canvas');
    overlay.width = ww;
    overlay.height = wh;

    state.detectToken++;
    state.originalCanvas = original;
    state.currentCanvas = current;
    state.workCanvas = work;
    state.maskCanvas = mask;
    state.overlayCanvas = overlay;
    state.maskCtx = mask.getContext('2d', { willReadFrequently: true });
    state.overlayCtx = overlay.getContext('2d');
    state.workW = ww;
    state.workH = wh;
    state.width = W;
    state.height = H;
    state.originalWidth = sw;
    state.originalHeight = sh;
    state.scaleApplied = scale < 1;
    state.sourceName = displayName;
    state.baseName = baseName;
    state.mode = 'edit';
    state.hasResult = false;
    state.split = 0.5;
    state.maskCount = 0;
    state.coverage = 0;
    state.history = [];
    state.drawing = null;
    state.lastPoint = null;
    state.boxStart = null;
    state.boxEnd = null;
    state.tool = 'smart';
    state.scope = 'auto';
    state.sensitivity = 3;
    state.pendingAuto = false;
    state._cssW = 0;
    state._cssH = 0;

    els.fileName.textContent = displayName;
    els.fileDims.textContent = W + ' × ' + H + ' px' + (state.scaleApplied ? ' · 已等比缩放' : '');
    els.fileDims.title = state.scaleApplied
      ? '原图 ' + sw + ' × ' + sh + ' px，长边超过 ' + MAX_SIDE + 'px，已等比缩小以保证浏览器处理流畅'
      : '原图分辨率';
    els.changeImageBtn.hidden = false;
    els.sidebarEmpty.hidden = true;
    els.sidebarEditor.hidden = false;
    els.canvasHolder.hidden = false;
    els.cmpHint.hidden = true;
    els.brushRing.hidden = true;
    els.boxSize.hidden = true;
    els.resultMsgText.textContent = '修复完成，选区外像素保持原样';

    rebuildOverlay();
    updateToolUI();
    updateMaskUI();
    updateModeUI();
    scheduleRender();

    if (state.scaleApplied) {
      toast('原图 ' + sw + '×' + sh + 'px 超过 4800px，已等比缩放为 ' + W + '×' + H + 'px。', 'warn', 4600);
    }

    if (state.engineReady) {
      setBusy(false);
      runAutoDetect('load');
    } else if (state.engineError) {
      state.pendingAuto = false;
      setBusy(false);
      updateControls();
      toast('修复引擎加载失败，请点击右上角引擎状态重试。', 'warn');
    } else {
      state.pendingAuto = true;
      setBusy(true, '正在准备本地修复引擎…', '首次加载需要几秒，完成后会自动识别水印');
    }
  }

  async function loadFile(file, opts) {
    opts = opts || {};
    if (state.busy) {
      toast('正在处理当前图片，请稍候…', 'warn');
      return;
    }
    if (!file) return;

    const typeOk = file.type && /^image\//i.test(file.type);
    const extOk = /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || '');
    if (!typeOk && !extOk) {
      toast('请选择 JPG、PNG 或 WebP 图片。', 'warn');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      toast('图片超过 30MB，请压缩后再试。', 'warn');
      return;
    }

    const isPaste = !!opts.fromPaste;
    const rawName = isPaste ? '剪贴板图片.png' : (file.name || 'image.png');
    const baseName = rawName.replace(/\.[^.]+$/, '') || 'image';

    setBusy(true, '正在读取图片…', '图片只在本机解码，不会上传');
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImageElement(url);
      buildSource(img, img.naturalWidth, img.naturalHeight, rawName, baseName, false);
    } catch (e) {
      setBusy(false);
      toast('图片读取失败：格式可能不受支持，请转换为 JPG 或 PNG 后重试。', 'error', 4600);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function drawSampleWatermarks(ctx, W, H) {
    // 画面中间的水印
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const fs = Math.round(W * 0.064);
    ctx.font = '800 ' + fs + 'px "Arial Black", "Segoe UI", "Microsoft YaHei", sans-serif';
    if ('letterSpacing' in ctx) ctx.letterSpacing = Math.round(W * 0.012) + 'px';
    ctx.fillStyle = 'rgba(255,255,255,0.52)';
    ctx.shadowColor = 'rgba(0,0,0,0.26)';
    ctx.shadowBlur = Math.max(2, Math.round(W * 0.005));
    ctx.shadowOffsetY = 2;
    ctx.fillText('SAMPLE', W * 0.5 + Math.round(W * 0.006), H * 0.44);
    ctx.restore();

    // 右下角的水印
    ctx.save();
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    const fs2 = Math.round(W * 0.0185);
    ctx.font = '700 ' + fs2 + 'px "Segoe UI", "Microsoft YaHei", sans-serif';
    if ('letterSpacing' in ctx) ctx.letterSpacing = Math.max(1, Math.round(W * 0.0018)) + 'px';
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = Math.max(2, Math.round(W * 0.004));
    ctx.shadowOffsetY = 1;
    ctx.fillText('© LAKE STUDIO', W - Math.round(W * 0.028), H - Math.round(H * 0.034));
    ctx.restore();
  }

  async function loadSample() {
    if (state.busy) {
      toast('正在处理当前图片，请稍候…', 'warn');
      return;
    }
    const dataUrl = window.CLEARMARK_SAMPLE;
    if (!dataUrl) {
      toast('示例图片不可用，请直接上传图片。', 'warn');
      return;
    }
    scrollToStudio();
    setBusy(true, '正在准备示例图片…', '示例水印由本地合成，仅用于演示');
    try {
      const img = await loadImageElement(dataUrl);
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      drawSampleWatermarks(ctx, c.width, c.height);
      buildSource(c, c.width, c.height, '示例图片 · 山湖风景.jpg', '山湖风景_示例', true);
    } catch (e) {
      setBusy(false);
      toast('示例图片加载失败，请直接上传图片。', 'error');
    }
  }

  /* ========================================================================
     引擎加载
     ======================================================================== */

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (typeof window.cv !== 'undefined' && window.cv && window.cv.Mat) {
        resolve();
        return;
      }
      const existing = document.querySelector('script[data-engine-src="opencv"]');
      if (existing) {
        // 脚本标签已存在但运行时尚未就绪，交给 ClearMarkEngine.init 继续轮询
        resolve();
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.dataset.engineSrc = 'opencv';
      s.onload = function () { resolve(); };
      s.onerror = function () {
        try { s.remove(); } catch (e) { /* ignore */ }
        reject(new Error('无法加载本地引擎脚本'));
      };
      document.head.appendChild(s);
    });
  }

  function startEngineLoad() {
    if (state.engineLoading || state.engineReady) return;
    state.engineLoading = true;
    state.engineError = null;
    setEngineUI('loading', '本地引擎加载中…');
    updateControls();

    loadScript(ENGINE_SRC)
      .then(function () { return window.ClearMarkEngine.init(); })
      .then(function () {
        state.engineReady = true;
        state.engineLoading = false;
        state.engineError = null;
        setEngineUI('ready', '本地引擎已就绪');
        updateControls();
        if (state.pendingAuto && state.workCanvas) {
          state.pendingAuto = false;
          runAutoDetect('engine-ready');
        } else if (state.busy) {
          setBusy(false);
        }
      })
      .catch(function (err) {
        state.engineLoading = false;
        state.engineReady = false;
        state.engineError = err || new Error('引擎加载失败');
        state.pendingAuto = false;
        setEngineUI('error', '引擎加载失败，点击重试');
        updateControls();
        if (state.workCanvas) {
          setBusy(false);
          toast('本地修复引擎加载失败，请检查网络或刷新页面后重试。', 'error', 5000);
        }
      });
  }

  /* ========================================================================
     识别与修复
     ======================================================================== */

  function ensureEditMode() {
    if (!state.workCanvas || state.mode === 'edit') return;
    state.mode = 'edit';
    state.drawing = null;
    state.boxStart = null;
    state.boxEnd = null;
    updateModeUI();
    scheduleRender();
  }

  async function runAutoDetect(reason) {
    if (!state.workCanvas || state.busy) return;
    if (!state.engineReady) {
      if (!state.engineError) {
        state.pendingAuto = true;
        if (!state.busy) {
          setBusy(true, '正在准备本地修复引擎…', '加载完成后会自动识别水印');
        }
      } else {
        toast('修复引擎尚未就绪，请点击右上角引擎状态重试。', 'warn');
      }
      return;
    }

    if (state.mode !== 'edit') ensureEditMode();
    if (!state.workCanvas) return;

    const token = ++state.detectToken;
    const previousMask = snapshotMask();
    const scope = state.scope;
    const sensitivity = state.sensitivity;

    setBusy(true, '正在扫描水印…', '识别范围：' + (SCOPE_LABEL[scope] || '自动扫描'));
    await nextPaint();
    if (token !== state.detectToken) return;

    let res;
    try {
      res = window.ClearMarkEngine.detectWatermark(state.workCanvas, {
        scope: scope,
        sensitivity: sensitivity
      });
    } catch (e) {
      if (token === state.detectToken) {
        setBusy(false);
        toast('自动识别失败：' + (e && e.message ? e.message : '未知错误'), 'error');
      }
      return;
    }
    if (token !== state.detectToken || !state.workCanvas) return;

    setBusy(false);

    if (res && res.count > 0) {
      state.history.push(previousMask);
      if (state.history.length > MAX_HISTORY) state.history.shift();
      applyDetectedMask(res.mask, res.width, res.height, false);
      const accepted = res.clusters ? res.clusters.filter(function (c) { return c.ok; }).length : 0;
      const prefix = accepted > 0 ? '识别到 ' + accepted + ' 处疑似水印' : '已标记疑似水印区域';
      toast(prefix + '，覆盖 ' + formatPct(state.coverage) + '% 画面。可直接修复，或用橡皮微调。', 'ok', 4600);
    } else {
      // 没找到时保留原有遮罩（如果有），避免误清空用户的手动标记
      updateControls();
      scheduleRender();
      toast('未发现明显水印。可切换「框选水印」或「涂抹选区」手动标记。', 'warn', 4600);
    }
  }

  async function runBoxDetect(box) {
    if (!state.workCanvas || state.busy) return;
    if (!state.engineReady) {
      toast('修复引擎尚未就绪，请稍候再试。', 'warn');
      return;
    }
    if (state.mode !== 'edit') ensureEditMode();

    const token = ++state.detectToken;
    setBusy(true, '正在识别框内水印…', '只标记框内的水印像素');
    await nextPaint();
    if (token !== state.detectToken) return;

    let res;
    try {
      res = window.ClearMarkEngine.detectWatermark(state.workCanvas, {
        scope: 'box',
        sensitivity: state.sensitivity,
        box: box
      });
    } catch (e) {
      if (token === state.detectToken) {
        setBusy(false);
        toast('框选识别失败：' + (e && e.message ? e.message : '未知错误'), 'error');
      }
      return;
    }
    if (token !== state.detectToken || !state.workCanvas) return;

    setBusy(false);

    if (!res || res.count <= 0) {
      toast('框内没有可标记的像素，请重新框选或用画笔涂抹。', 'warn');
      return;
    }

    pushHistorySnapshot();
    applyDetectedMask(res.mask, res.width, res.height, true);
    if (res.fallback) {
      toast('框内未检测到明显的水印像素，已覆盖整个选框；可用橡皮擦掉多余部分。', 'warn', 4800);
    } else {
      toast('已标记框内水印，当前选区覆盖 ' + formatPct(state.coverage) + '% 画面。', 'ok');
    }
  }

  async function applyRepair() {
    if (!state.workCanvas || state.busy) return;
    if (!state.engineReady) {
      toast('修复引擎尚未就绪，请稍候再试。', 'warn');
      return;
    }
    if (state.mode !== 'edit' || state.maskCount === 0) return;

    setBusy(true, '正在修复选区…', '只重建红色遮罩内的像素');
    await nextPaint();
    if (!state.workCanvas) return;

    let res;
    try {
      res = window.ClearMarkEngine.inpaintImage(state.currentCanvas, state.maskCanvas, {
        radius: 4,
        method: 'telea',
        maxProcSide: 1600
      });
    } catch (e) {
      setBusy(false);
      toast('修复失败：' + (e && e.message ? e.message : '未知错误'), 'error', 4600);
      return;
    }

    if (!res || res.empty || !res.canvas) {
      setBusy(false);
      toast('当前没有可修复的选区，请重新标记水印。', 'warn');
      return;
    }

    state.currentCanvas = res.canvas;
    state.hasResult = true;
    state.mode = 'compare';
    state.split = 0.5;
    state.drawing = null;
    state.boxStart = null;
    state.boxEnd = null;
    state.maskCtx.clearRect(0, 0, state.workW, state.workH);
    state.history = [];
    state.maskCount = 0;
    state.coverage = 0;
    rebuildOverlay();

    const changedPct = (res.stats.changed / (state.width * state.height)) * 100;
    const changedText = changedPct < 0.1 ? '<0.1' : changedPct.toFixed(2);
    els.resultMsgText.textContent = '修复完成 · 仅重建了 ' + changedText + '% 的画面像素，其余保持原样';

    setBusy(false);
    updateMaskUI();
    updateModeUI();
    updateControls();
    scheduleRender();
    toast('修复完成，已进入前后对比。拖动中线查看效果。', 'ok');
  }

  function enterContinueEdit() {
    if (!state.workCanvas || !state.hasResult || state.busy) return;
    state.mode = 'edit';
    state.drawing = null;
    state.boxStart = null;
    state.boxEnd = null;
    if (state.maskCount === 0) {
      state.tool = 'brush';
    }
    updateToolUI();
    updateModeUI();
    scheduleRender();
    toast('已回到编辑模式：用画笔或框选标记新的水印，可继续修复。', 'info');
  }

  function toggleCompareView() {
    if (!state.workCanvas || !state.hasResult || state.busy) return;
    if (state.mode === 'compare') {
      state.mode = 'result';
    } else {
      state.mode = 'compare';
      state.drawing = null;
    }
    updateModeUI();
    scheduleRender();
  }

  function handleUndo() {
    if (state.busy || state.mode !== 'edit' || state.history.length === 0) return;
    const snap = state.history.pop();
    state.maskCtx.putImageData(snap, 0, 0);
    afterMaskChange();
  }

  function handleClear() {
    if (state.busy || state.mode !== 'edit' || state.maskCount === 0) return;
    pushHistorySnapshot();
    state.maskCtx.clearRect(0, 0, state.workW, state.workH);
    afterMaskChange();
  }

  function setTool(tool) {
    if (state.busy || !state.workCanvas) return;
    if (state.mode !== 'edit') ensureEditMode();
    state.tool = tool;
    state.drawing = null;
    state.boxStart = null;
    state.boxEnd = null;
    els.boxSize.hidden = true;
    els.brushRing.hidden = true;
    updateToolUI();
    scheduleRender();
  }

  /* ========================================================================
     指针交互
     ======================================================================== */

  function eventToWork(e) {
    const rect = els.viewCanvas.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width;
    const ny = (e.clientY - rect.top) / rect.height;
    return {
      x: clamp(nx * state.workW, 0, state.workW),
      y: clamp(ny * state.workH, 0, state.workH)
    };
  }

  function updateBrushRingSize() {
    const s = state.brushSize;
    els.brushRing.style.width = s + 'px';
    els.brushRing.style.height = s + 'px';
    els.brushRing.style.marginLeft = (-s / 2) + 'px';
    els.brushRing.style.marginTop = (-s / 2) + 'px';
  }

  function moveBrushRing(e) {
    if (!state.workCanvas || state.mode !== 'edit' || !(state.tool === 'brush' || state.tool === 'eraser')) {
      els.brushRing.hidden = true;
      return;
    }
    const rect = els.canvasHolder.getBoundingClientRect();
    const x = clamp(e.clientX - rect.left, 0, rect.width);
    const y = clamp(e.clientY - rect.top, 0, rect.height);
    els.brushRing.hidden = false;
    els.brushRing.style.transform = 'translate(' + x + 'px, ' + y + 'px)';
  }

  function paintAt(p) {
    const ctx = state.maskCtx;
    const rect = els.viewCanvas.getBoundingClientRect();
    const cssW = Math.max(1, rect.width);
    const diameterWork = Math.max(2, state.brushSize * (state.workW / cssW));
    const erase = state.tool === 'eraser';

    ctx.save();
    ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = diameterWork;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (state.lastPoint) {
      ctx.beginPath();
      ctx.moveTo(state.lastPoint.x, state.lastPoint.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(p.x, p.y, diameterWork / 2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    state.lastPoint = { x: p.x, y: p.y };
  }

  function updateBoxSizeLabel() {
    if (!state.boxStart || !state.boxEnd) {
      els.boxSize.hidden = true;
      return;
    }
    const rect = els.viewCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.min(state.boxStart.x, state.boxEnd.x);
    const y = Math.min(state.boxStart.y, state.boxEnd.y);
    const w = Math.abs(state.boxEnd.x - state.boxStart.x);
    const h = Math.abs(state.boxEnd.y - state.boxStart.y);
    els.boxSize.hidden = false;
    els.boxSize.style.left = (x / state.workW * rect.width) + 'px';
    els.boxSize.style.top = (y / state.workH * rect.height) + 'px';
    const nw = Math.max(1, Math.round(w / state.workW * state.width));
    const nh = Math.max(1, Math.round(h / state.workH * state.height));
    els.boxSize.textContent = nw + ' × ' + nh;
  }

  function updateSplitFromEvent(e) {
    const rect = els.viewCanvas.getBoundingClientRect();
    if (!rect.width) return;
    const nx = (e.clientX - rect.left) / rect.width;
    state.split = clamp(nx, 0.02, 0.98);
    scheduleRender();
  }

  function releaseCapture(e) {
    try {
      if (els.viewCanvas.hasPointerCapture && els.viewCanvas.hasPointerCapture(e.pointerId)) {
        els.viewCanvas.releasePointerCapture(e.pointerId);
      }
    } catch (err) { /* ignore */ }
  }

  function onCanvasPointerDown(e) {
    if (!state.workCanvas || state.busy) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    if (state.mode === 'compare') {
      state.drawing = 'split';
      try { els.viewCanvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      updateSplitFromEvent(e);
      e.preventDefault();
      return;
    }
    if (state.mode !== 'edit') return;

    if (state.tool === 'smart') {
      toast('点击左侧「智能识别」重新扫描，或切换到「框选水印 / 涂抹选区」手动标记。', 'info', 3200);
      return;
    }

    const p = eventToWork(e);
    try { els.viewCanvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    e.preventDefault();

    if (state.tool === 'box') {
      state.drawing = 'box';
      state.boxStart = { x: p.x, y: p.y };
      state.boxEnd = { x: p.x, y: p.y };
      els.brushRing.hidden = true;
      updateBoxSizeLabel();
      scheduleRender();
      return;
    }

    // 画笔 / 橡皮
    state.drawing = 'paint';
    state.lastPoint = null;
    pushHistorySnapshot();
    paintAt(p);
    moveBrushRing(e);
    scheduleMaskRefresh();
  }

  function onCanvasPointerMove(e) {
    if (!state.workCanvas) return;

    if (state.mode === 'edit' && (state.tool === 'brush' || state.tool === 'eraser') && !state.busy) {
      moveBrushRing(e);
      if (state.drawing !== 'paint') return;
      const coalesced = (typeof e.getCoalescedEvents === 'function') ? e.getCoalescedEvents() : null;
      const events = (coalesced && coalesced.length) ? coalesced : [e];
      for (let i = 0; i < events.length; i++) {
        paintAt(eventToWork(events[i]));
      }
      scheduleMaskRefresh();
      return;
    }

    if (state.mode === 'edit' && state.tool === 'box' && state.drawing === 'box') {
      const p = eventToWork(e);
      state.boxEnd = { x: p.x, y: p.y };
      updateBoxSizeLabel();
      scheduleRender();
      return;
    }

    if (state.mode === 'compare' && state.drawing === 'split') {
      updateSplitFromEvent(e);
    }
  }

  function onCanvasPointerUp(e) {
    if (!state.workCanvas) return;

    if (state.drawing === 'split') {
      state.drawing = null;
      releaseCapture(e);
      return;
    }

    if (state.drawing === 'paint') {
      state.drawing = null;
      state.lastPoint = null;
      releaseCapture(e);
      afterMaskChange();
      return;
    }

    if (state.drawing === 'box') {
      const p = eventToWork(e);
      state.boxEnd = { x: p.x, y: p.y };
      const box = {
        x0: Math.min(state.boxStart.x, state.boxEnd.x),
        y0: Math.min(state.boxStart.y, state.boxEnd.y),
        x1: Math.max(state.boxStart.x, state.boxEnd.x),
        y1: Math.max(state.boxStart.y, state.boxEnd.y)
      };
      state.drawing = null;
      state.boxStart = null;
      state.boxEnd = null;
      els.boxSize.hidden = true;
      releaseCapture(e);
      scheduleRender();

      const rect = els.viewCanvas.getBoundingClientRect();
      const wCss = (box.x1 - box.x0) / state.workW * rect.width;
      const hCss = (box.y1 - box.y0) / state.workH * rect.height;
      if (wCss < 8 || hCss < 8) return;
      runBoxDetect(box);
    }
  }

  function onCanvasPointerCancel(e) {
    if (!state.workCanvas) return;
    const was = state.drawing;
    state.drawing = null;
    state.lastPoint = null;
    state.boxStart = null;
    state.boxEnd = null;
    els.boxSize.hidden = true;
    releaseCapture(e);
    if (was === 'paint') {
      afterMaskChange();
    } else {
      scheduleRender();
    }
  }

  /* ========================================================================
     下载
     ======================================================================== */

  function sanitizeName(name) {
    return (name || 'image').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'image';
  }

  function updateDownloadLabel() {
    const fmt = els.formatSelect.value === 'jpg' ? 'JPG' : 'PNG';
    els.downloadBtnText.textContent = '下载 ' + fmt;
  }

  function downloadResult() {
    if (!state.hasResult || !state.currentCanvas || state.busy) return;
    const fmt = els.formatSelect.value === 'jpg' ? 'jpg' : 'png';
    let canvas = state.currentCanvas;
    if (fmt === 'jpg') {
      const tmp = document.createElement('canvas');
      tmp.width = canvas.width;
      tmp.height = canvas.height;
      const tctx = tmp.getContext('2d');
      tctx.fillStyle = '#ffffff';
      tctx.fillRect(0, 0, tmp.width, tmp.height);
      tctx.drawImage(canvas, 0, 0);
      canvas = tmp;
    }
    const mime = fmt === 'jpg' ? 'image/jpeg' : 'image/png';
    const quality = fmt === 'jpg' ? 0.95 : undefined;

    els.downloadBtn.disabled = true;
    canvas.toBlob(function (blob) {
      els.downloadBtn.disabled = false;
      if (!blob) {
        toast('导出失败，请重试。', 'error');
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = sanitizeName(state.baseName) + '_去水印.' + fmt;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      toast('已开始下载 ' + fmt.toUpperCase() + ' 图片（' + state.width + '×' + state.height + '）。', 'ok');
    }, mime, quality);
  }

  /* ========================================================================
     事件绑定
     ======================================================================== */

  function initHeader() {
    function closeNav() {
      els.siteHeader.classList.remove('nav-open');
      els.navToggle.setAttribute('aria-expanded', 'false');
      els.navToggle.setAttribute('aria-label', '打开导航菜单');
    }
    els.navToggle.addEventListener('click', function (e) {
      e.stopPropagation();
      const open = els.siteHeader.classList.toggle('nav-open');
      els.navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      els.navToggle.setAttribute('aria-label', open ? '关闭导航菜单' : '打开导航菜单');
    });
    els.primaryNav.querySelectorAll('a').forEach(function (a) {
      a.addEventListener('click', closeNav);
    });
    document.addEventListener('click', function (e) {
      if (!els.siteHeader.classList.contains('nav-open')) return;
      if (!e.target.closest('#siteHeader')) closeNav();
    });
    const onScroll = function () {
      els.siteHeader.classList.toggle('is-scrolled', window.scrollY > 8);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  function initHeroCompare() {
    const range = els.heroRange;
    const box = els.heroCompare;
    const update = function () {
      box.style.setProperty('--pos', Number(range.value) + '%');
    };
    range.addEventListener('input', update);
    update();
  }

  function bindStudio() {
    // 工具按钮
    TOOL_BTNS.forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (state.busy || !state.workCanvas) return;
        const tool = btn.dataset.tool;
        if (tool === 'smart') {
          if (state.mode !== 'edit') ensureEditMode();
          state.tool = 'smart';
          state.drawing = null;
          updateToolUI();
          runAutoDetect('click');
        } else {
          setTool(tool);
        }
      });
    });

    els.rerunBtn.addEventListener('click', function () {
      if (state.busy || !state.workCanvas) return;
      if (state.mode !== 'edit') ensureEditMode();
      state.tool = 'smart';
      updateToolUI();
      runAutoDetect('click');
    });

    els.scopeSelect.addEventListener('change', function () {
      state.scope = els.scopeSelect.value;
      if (state.workCanvas && state.tool === 'smart' && !state.busy) {
        if (state.mode !== 'edit') ensureEditMode();
        runAutoDetect('scope');
      }
    });

    els.sensRange.addEventListener('input', function () {
      state.sensitivity = clamp(Number(els.sensRange.value) || 3, 1, 5);
      els.sensVal.textContent = SENS_LABEL[state.sensitivity] || '标准';
      setRangeFill(els.sensRange);
    });

    els.sensRange.addEventListener('change', function () {
      if (state.workCanvas && state.tool === 'smart' && !state.busy && state.engineReady) {
        if (state.mode !== 'edit') ensureEditMode();
        runAutoDetect('sensitivity');
      }
    });

    els.brushRange.addEventListener('input', function () {
      state.brushSize = clamp(Number(els.brushRange.value) || 36, 10, 96);
      els.brushVal.textContent = state.brushSize + ' px';
      setRangeFill(els.brushRange);
      updateBrushRingSize();
    });

    els.applyBtn.addEventListener('click', applyRepair);
    els.undoBtn.addEventListener('click', handleUndo);
    els.clearBtn.addEventListener('click', handleClear);

    // 画布指针事件
    els.viewCanvas.addEventListener('pointerdown', onCanvasPointerDown);
    els.viewCanvas.addEventListener('pointermove', onCanvasPointerMove);
    els.viewCanvas.addEventListener('pointerup', onCanvasPointerUp);
    els.viewCanvas.addEventListener('pointercancel', onCanvasPointerCancel);
    els.viewCanvas.addEventListener('pointerleave', function () {
      if (state.drawing !== 'paint') els.brushRing.hidden = true;
    });

    // 结果区
    els.continueEditBtn.addEventListener('click', enterContinueEdit);
    els.toggleCompareBtn.addEventListener('click', toggleCompareView);
    els.formatSelect.addEventListener('change', updateDownloadLabel);
    els.downloadBtn.addEventListener('click', downloadResult);

    // 上传入口
    els.dropzone.addEventListener('click', function (e) {
      if (e.target.closest('#sampleBtn')) return;
      if (state.busy) return;
      els.fileInput.click();
    });
    els.sampleBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      loadSample();
    });
    els.heroSampleBtn.addEventListener('click', function () {
      loadSample();
    });
    els.changeImageBtn.addEventListener('click', function () {
      if (state.busy) return;
      els.fileInput.click();
    });
    els.fileInput.addEventListener('change', function () {
      const file = els.fileInput.files && els.fileInput.files[0];
      els.fileInput.value = '';
      if (file) loadFile(file);
    });

    // 引擎状态重试
    els.engineStatus.addEventListener('click', function () {
      if (els.engineStatus.dataset.engine === 'error') {
        state.engineError = null;
        startEngineLoad();
      }
    });

    // 拖拽上传（整页可接收）
    let dragDepth = 0;
    function hasFiles(e) {
      if (!e.dataTransfer) return false;
      const types = e.dataTransfer.types;
      if (!types) return false;
      for (let i = 0; i < types.length; i++) if (types[i] === 'Files') return true;
      return false;
    }
    function clearDragUI() {
      dragDepth = 0;
      els.viewport.classList.remove('is-drag');
      els.dropzone.classList.remove('is-over');
    }
    window.addEventListener('dragenter', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      els.viewport.classList.add('is-drag');
      els.dropzone.classList.add('is-over');
    });
    window.addEventListener('dragover', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', function (e) {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) clearDragUI();
    });
    window.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      clearDragUI();
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) loadFile(file);
    });

    // 粘贴图片
    document.addEventListener('paste', function (e) {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.kind === 'file' && it.type && /^image\//i.test(it.type)) {
          const f = it.getAsFile();
          if (f) {
            e.preventDefault();
            loadFile(f, { fromPaste: true });
          }
          break;
        }
      }
    });

    // 快捷键：Ctrl/Cmd + Z 撤销选区操作
    window.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
        const t = e.target;
        const tag = t && t.tagName ? t.tagName.toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable)) return;
        if (state.mode === 'edit' && state.history.length > 0 && !state.busy) {
          e.preventDefault();
          handleUndo();
        }
      }
    });

    // 尺寸变化时重绘画布
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(function () {
        if (state.workCanvas && state.mode !== 'empty') scheduleRender();
      });
      ro.observe(els.viewport);
    }
    window.addEventListener('resize', function () {
      if (state.workCanvas) scheduleRender();
    });
  }

  function init() {
    cacheDom();
    initHeader();
    initHeroCompare();
    bindStudio();

    setRangeFill(els.sensRange);
    setRangeFill(els.brushRange);
    updateToolUI();
    updateModeUI();
    updateControls();
    updateDownloadLabel();
    setEngineUI('loading', '本地引擎加载中…');

    // 首屏绘制完成后，再在后台加载本地修复引擎，避免拖慢首屏
    setTimeout(startEngineLoad, 160);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
