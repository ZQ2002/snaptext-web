'use strict';

/* =========================================================================
 * 截图文字编辑 · 网页版
 * 识别（自托管 Tesseract WASM）→ 逐行改写 → 背景重建 + 墨迹对齐合成 → 导出
 * 全部在本地完成；图片不上传。
 * ========================================================================= */

const $ = (id) => document.getElementById(id);
const FONT = '-apple-system, "PingFang SC", "Hiragino Sans GB", "Helvetica Neue", Arial, sans-serif';
const WEIGHTS = [300, 400, 500, 600, 700];
const WEIGHT_LABEL = { 300: '细', 400: '常规', 500: '中', 600: '半粗', 700: '粗' };
const ALIGNS = ['left', 'center', 'right'];
const ALIGN_LABEL = { left: '左对齐', center: '居中', right: '右对齐' };

const S = {
  nat: { w: 0, h: 0 },
  baseCanvas: null,
  baseData: null,
  lines: [],
  sel: -1,
  zoom: 1,
  scale: 1,
  showOriginal: false,
  worker: null,
  ocrScale: 1,
  history: [],
  sessionSnap: null,
  typedThisSession: false
};

const view = $('view');
const vctx = view.getContext('2d', { willReadFrequently: true });
const mix = document.createElement('canvas');
const mixCtx = mix.getContext('2d', { willReadFrequently: true });

/* ----------------------------- 基础工具 ----------------------------- */

function fontFor(size, weight) {
  return (weight || 400) + ' ' + Math.max(1, size) + 'px ' + FONT;
}

function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

function toast(msg, ms) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('on'), ms || 1900);
}

function busy(on, text, pct) {
  $('busy').hidden = !on;
  if (on) {
    $('busyText').textContent = text || '处理中…';
    $('busyBar').style.width = clamp(Math.round((pct || 0) * 100), 0, 100) + '%';
  }
}

function raf(fn) {
  let queued = false;
  return function () {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fn(); });
  };
}

/* ----------------------------- 墨迹度量 ----------------------------- */

function inkOf(ctx, text, size, weight) {
  ctx.font = fontFor(size, weight);
  const m = ctx.measureText(text);
  return {
    w: (m.actualBoundingBoxLeft || 0) + (m.actualBoundingBoxRight || 0),
    h: (m.actualBoundingBoxAscent || 0) + (m.actualBoundingBoxDescent || 0),
    left: m.actualBoundingBoxLeft || 0,
    asc: m.actualBoundingBoxAscent || 0
  };
}

/** 真实渲染一次，扫 alpha 得出墨迹宽高与「半强度覆盖率」 */
function inkScan(text, size, weight) {
  const m = inkOf(mixCtx, text, size, weight);
  if (m.w < 1 || m.h < 1) return { w: m.w, h: m.h, cov: 0 };
  const pad = Math.ceil(size * 0.4) + 4;
  const w = Math.ceil(m.w) + pad * 2;
  const h = Math.ceil(m.h) + pad * 2;
  if (w > 3000 || h > 1200 || w < 2 || h < 2) return { w: m.w, h: m.h, cov: 0 };

  mix.width = w; mix.height = h;
  mixCtx.clearRect(0, 0, w, h);
  mixCtx.font = fontFor(size, weight);
  mixCtx.textBaseline = 'alphabetic';
  mixCtx.textAlign = 'left';
  mixCtx.fillStyle = '#000';
  mixCtx.fillText(text, pad + m.left, pad + m.asc);

  let data;
  try { data = mixCtx.getImageData(0, 0, w, h).data; } catch (e) { return { w: m.w, h: m.h, cov: 0 }; }
  let hard = 0, minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const a = data[(row + x) * 4 + 3];
      if (a > 24) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if (a >= 127) hard++;
    }
  }
  if (maxX < minX) return { w: m.w, h: m.h, cov: 0 };
  const iw = maxX - minX + 1;
  const ih = maxY - minY + 1;
  return { w: iw, h: ih, cov: hard / (iw * ih) };
}

/** 只按墨迹宽度定字号（廉价版，加载时用；完整拟合留到用户第一次编辑时） */
function fitSizeWidth(text, targetW, targetH) {
  if (!text || targetW < 1 || targetH < 1) return Math.max(8, targetH || 12);
  let lo = 4;
  let hi = Math.max(14, targetH * 2);
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) / 2;
    if (inkOf(mixCtx, text, mid, 400).w < targetW) lo = mid; else hi = mid;
  }
  return clamp((lo + hi) / 2, 6, targetH * 1.5);
}
/** 两段式拟合：先用墨迹宽度定字号，再在附近用 宽/高/覆盖率 联合评分选字重 */
function fitLine(text, targetW, targetH, targetCov) {
  if (!text || targetW < 1 || targetH < 1) {
    return { size: Math.max(8, targetH || 12), weight: 400 };
  }
  let lo = 4;
  let hi = Math.max(14, targetH * 2);
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) / 2;
    if (inkOf(mixCtx, text, mid, 400).w < targetW) lo = mid; else hi = mid;
  }
  const center = clamp((lo + hi) / 2, 6, targetH * 1.5);
  const cov = Math.max(0.02, targetCov || 0.2);

  let best = { score: Infinity, size: center, weight: 400 };
  const factors = [0.94, 0.97, 1, 1.03, 1.06];
  for (const weight of WEIGHTS) {
    for (const f of factors) {
      const size = Math.max(4, Math.round(center * f));
      const ink = inkOf(mixCtx, text, size, weight);
      const scan = inkScan(text, size, weight);
      const prior = Math.abs(weight - 400) / 400 * 0.06;   // 轻微偏向常规，防止误判成更细的字重
      const score =
        Math.abs(ink.w - targetW) / Math.max(1, targetW) +
        0.5 * Math.abs(ink.h - targetH) / Math.max(1, targetH) +
        0.8 * Math.abs((scan.cov || 0) - cov) / cov +
        prior;
      if (score < best.score) best = { score: score, size: size, weight: weight };
    }
  }
  return { size: best.size, weight: best.weight };
}

/* ----------------------------- 取色 ----------------------------- */

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r, g, b) {
  const h = (v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return '#' + h(r) + h(g) + h(b);
}

/** 外圈是底色众数；内圈离底色最远的 20% 像素取均值当文字色；同时算墨迹覆盖率 */
function sampleLine(x0, y0, x1, y1) {
  const D = S.baseData;
  const W = D.width, H = D.height;
  const d = D.data;
  const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);
  const rx0 = clamp(Math.floor(x0 - bw * 0.8), 0, W), rx1 = clamp(Math.ceil(x1 + bw * 0.8), 0, W);
  const ry0 = clamp(Math.floor(y0 - bh * 0.6), 0, H), ry1 = clamp(Math.ceil(y1 + bh * 0.6), 0, H);

  const counts = new Map();
  for (let y = ry0; y < ry1; y++) {
    for (let x = rx0; x < rx1; x++) {
      if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
      const i = (y * W + x) * 4;
      const k = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  let bestK = 0, bestC = -1;
  counts.forEach((c, k) => { if (c > bestC) { bestC = c; bestK = k; } });
  const bg = [((bestK >> 10) & 31) * 8 + 4, ((bestK >> 5) & 31) * 8 + 4, (bestK & 31) * 8 + 4];

  const lum = (0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2]) / 255;
  const picks = [];
  let maxD = 0;
  let ink = 0, total = 0;
  const ix0 = clamp(Math.floor(x0), 0, W), ix1 = clamp(Math.ceil(x1), 0, W);
  const iy0 = clamp(Math.floor(y0), 0, H), iy1 = clamp(Math.ceil(y1), 0, H);
  for (let y = iy0; y < iy1; y++) {
    for (let x = ix0; x < ix1; x++) {
      const i = (y * W + x) * 4;
      const dr = d[i] - bg[0], dg = d[i + 1] - bg[1], db = d[i + 2] - bg[2];
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      if (dist > maxD) maxD = dist;
      picks.push([dist, d[i], d[i + 1], d[i + 2]]);
      total++;
    }
  }
  // 半强度覆盖率（与原图侧口径一致）
  if (maxD > 0) {
    const half = maxD * 0.5;
    for (let i = 0; i < picks.length; i++) if (picks[i][0] >= half) ink++;
  }
  picks.sort((a, b) => b[0] - a[0]);
  const take = Math.max(1, Math.floor(picks.length * 0.2));
  let sr = 0, sg = 0, sb = 0, n = 0;
  for (let i = 0; i < take; i++) { sr += picks[i][1]; sg += picks[i][2]; sb += picks[i][3]; n++; }

  let tr = n ? Math.round(sr / n) : bg[0];
  let tg = n ? Math.round(sg / n) : bg[1];
  let tb = n ? Math.round(sb / n) : bg[2];
  const dTxt = Math.sqrt((tr - bg[0]) ** 2 + (tg - bg[1]) ** 2 + (tb - bg[2]) ** 2);
  if (dTxt < 40) {
    if (lum > 0.55) { tr = 26; tg = 26; tb = 26; } else { tr = 255; tg = 255; tb = 255; }
  }

  return {
    fg: rgbToHex(tr, tg, tb),
    bg: rgbToHex(bg[0], bg[1], bg[2]),
    bgRGB: bg,
    cov: total ? ink / total : 0.2,
    light: lum > 0.55
  };
}

/* ----------------------------- 识别结果 -> 行 ----------------------------- */

function extractWords(data) {
  const out = [];
  const push = (w) => { if (w && w.text && w.bbox && w.text.trim()) out.push(w); };
  if (Array.isArray(data.words) && data.words.length) data.words.forEach(push);
  else if (Array.isArray(data.blocks)) data.blocks.forEach((b) => (b.paragraphs || []).forEach((p) => (p.lines || []).forEach((l) => (l.words || []).forEach(push))));
  else if (Array.isArray(data.lines)) data.lines.forEach((l) => (l.words || []).forEach(push));
  return out;
}

function isCJK(ch) { return /[\u3400-\u9fff\uff00-\uff60\u3000-\u303f]/.test(ch || ''); }

function buildLines(words) {
  const ws = words.map((w) => ({
    t: w.text.trim(),
    x0: Math.min(w.bbox.x0, w.bbox.x1),
    x1: Math.max(w.bbox.x0, w.bbox.x1),
    y0: Math.min(w.bbox.y0, w.bbox.y1),
    y1: Math.max(w.bbox.y0, w.bbox.y1)
  })).filter((w) => w.x1 - w.x0 > 1 && w.y1 - w.y0 > 1);

  ws.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const used = new Array(ws.length).fill(false);
  const groups = [];
  for (let i = 0; i < ws.length; i++) {
    if (used[i]) continue;
    const g = [ws[i]];
    used[i] = true;
    let changed = true;
    while (changed) {
      changed = false;
      for (let j = 0; j < ws.length; j++) {
        if (used[j]) continue;
        const cand = ws[j];
        const hit = g.some((k) => {
          const ov = Math.min(k.y1, cand.y1) - Math.max(k.y0, cand.y0);
          const h = Math.min(k.y1 - k.y0, cand.y1 - cand.y0);
          return h > 0 && ov > h * 0.6;
        });
        if (hit) { g.push(cand); used[j] = true; changed = true; }
      }
    }
    groups.push(g);
  }

  const lines = [];
  for (const g of groups) {
    g.sort((a, b) => a.x0 - b.x0);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const w of g) {
      x0 = Math.min(x0, w.x0); y0 = Math.min(y0, w.y0);
      x1 = Math.max(x1, w.x1); y1 = Math.max(y1, w.y1);
    }
    if (!(x1 > x0 && y1 > y0)) continue;
    const h = y1 - y0;
    let text = '';
    for (let i = 0; i < g.length; i++) {
      if (i > 0) {
        const gap = g[i].x0 - g[i - 1].x1;
        if (gap > h * 0.3 || (gap > h * 0.12 && isCJK(text.slice(-1)) && isCJK(g[i].t.slice(0, 1)))) text += ' ';
      }
      text += g[i].t;
    }
    const col = sampleLine(x0, y0, x1, y1);
    const size = fitSizeWidth(text, x1 - x0, h);
    lines.push({
      text: text,
      orig: text,
      size: size,
      origSize: size,
      weight: 400,
      origWeight: 400,
      color: col.fg,
      bg: col.bg,
      bgRGB: col.bgRGB,
      align: 'left',
      rect: { x0: x0, y0: y0, x1: x1, y1: y1 },
      dx: 0,
      dy: 0,
      deleted: false,
      fitted: false,
      userAdded: false,
      cov: col.cov
    });
  }
  lines.sort((a, b) => a.rect.y0 - b.rect.y0 || a.rect.x0 - b.rect.x0);
  return lines;
}

function isDirty(ln) {
  return ln.deleted || ln.userAdded ||
    ln.text !== ln.orig || ln.size !== ln.origSize || ln.weight !== ln.origWeight ||
    ln.dx !== 0 || ln.dy !== 0;
}

/* ----------------------------- 背景重建 ----------------------------- */

function rebuildBackground(ctx, box, erase, bgRGB) {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const x0 = clamp(Math.floor(erase.x), 0, W);
  const y0 = clamp(Math.floor(erase.y), 0, H);
  const x1 = clamp(Math.ceil(erase.x + erase.w), 0, W);
  const y1 = clamp(Math.ceil(erase.y + erase.h), 0, H);
  if (x1 <= x0 || y1 <= y0) return;

  const cols = x1 - x0;
  const bandH = 5;
  const topC = Math.round(box.y - 3);
  const botC = Math.round(box.y + box.h + 3);
  const topY0 = clamp(topC - 2, 0, Math.max(0, H - bandH));
  const botY0 = clamp(botC - 2, 0, Math.max(0, H - bandH));
  const topRows = Math.min(bandH, H - topY0);
  const botRows = Math.min(bandH, H - botY0);
  if (topRows < 1 || botRows < 1) return;

  let topD, botD, region;
  try {
    topD = ctx.getImageData(x0, topY0, cols, topRows).data;
    botD = ctx.getImageData(x0, botY0, cols, botRows).data;
    region = ctx.getImageData(x0, y0, cols, y1 - y0);
  } catch (e) { return; }

  const bg = bgRGB || [255, 255, 255];
  const topRGB = new Float32Array(cols * 3);
  const botRGB = new Float32Array(cols * 3);

  for (let c = 0; c < cols; c++) {
    let ti = -1, td = Infinity, bi = -1, bd = Infinity;
    for (let r = 0; r < topRows; r++) {
      const i = (r * cols + c) * 4;
      const dd = (topD[i] - bg[0]) ** 2 + (topD[i + 1] - bg[1]) ** 2 + (topD[i + 2] - bg[2]) ** 2;
      if (dd < td) { td = dd; ti = i; }
    }
    for (let r = 0; r < botRows; r++) {
      const i = (r * cols + c) * 4;
      const dd = (botD[i] - bg[0]) ** 2 + (botD[i + 1] - bg[1]) ** 2 + (botD[i + 2] - bg[2]) ** 2;
      if (dd < bd) { bd = dd; bi = i; }
    }
    if (ti < 0) ti = 0;
    if (bi < 0) bi = 0;
    topRGB[c * 3] = topD[ti]; topRGB[c * 3 + 1] = topD[ti + 1]; topRGB[c * 3 + 2] = topD[ti + 2];
    botRGB[c * 3] = botD[bi]; botRGB[c * 3 + 1] = botD[bi + 1]; botRGB[c * 3 + 2] = botD[bi + 2];
  }

  const half = 6;
  const filt = (src) => {
    const out = new Float32Array(src.length);
    const win = [];
    for (let c = 0; c < cols; c++) {
      for (let ch = 0; ch < 3; ch++) {
        win.length = 0;
        for (let k = Math.max(0, c - half); k <= Math.min(cols - 1, c + half); k++) win.push(src[k * 3 + ch]);
        win.sort((a, b) => a - b);
        out[c * 3 + ch] = win[win.length >> 1];
      }
    }
    return out;
  };
  const t = filt(topRGB);
  const b = filt(botRGB);

  const rd = region.data;
  const span = Math.max(1, botC - topC);
  for (let y = y0; y < y1; y++) {
    const f = clamp((y - topC) / span, 0, 1);
    const row = (y - y0) * cols * 4;
    for (let c = 0; c < cols; c++) {
      const i = row + c * 4;
      rd[i] = t[c * 3] + (b[c * 3] - t[c * 3]) * f;
      rd[i + 1] = t[c * 3 + 1] + (b[c * 3 + 1] - t[c * 3 + 1]) * f;
      rd[i + 2] = t[c * 3 + 2] + (b[c * 3 + 2] - t[c * 3 + 2]) * f;
    }
  }
  ctx.putImageData(region, x0, y0);
}

/* ----------------------------- 合成 ----------------------------- */

function drawLine(ctx, ln, s) {
  const bx = ln.rect.x0 * s;
  const by = ln.rect.y0 * s;
  const bw = Math.max(1, (ln.rect.x1 - ln.rect.x0) * s);
  const bh = Math.max(1, (ln.rect.y1 - ln.rect.y0) * s);

  const padX = Math.min(Math.max(bw * 0.03, 1), bh * 0.3);
  const padY = Math.min(Math.max(bh * 0.16, 1.2), bh * 0.5);
  let ex = bx - padX, ey = by - padY, ew = bw + padX * 2, eh = bh + padY * 2;

  let plan = null;
  if (!ln.deleted && ln.text) {
    const size = Math.max(3, ln.size * s);
    ctx.font = fontFor(size, ln.weight);
    const m = ctx.measureText(ln.text);
    const inkW = (m.actualBoundingBoxLeft || 0) + (m.actualBoundingBoxRight || 0);
    const inkH = (m.actualBoundingBoxAscent || 0) + (m.actualBoundingBoxDescent || 0);
    let tx = bx;
    if (ln.align === 'center') tx = bx + (bw - inkW) / 2;
    if (ln.align === 'right') tx = bx + bw - inkW;
    let ty = by + (bh - inkH) / 2;
    tx += ln.dx * s;
    ty += ln.dy * s;
    plan = {
      size: size,
      x: tx + (m.actualBoundingBoxLeft || 0),
      y: ty + (m.actualBoundingBoxAscent || 0)
    };
    const right0 = ex + ew, bottom0 = ey + eh;
    ex = Math.min(ex, tx - 1);
    ey = Math.min(ey, ty - 1);
    ew = Math.max(right0, tx + inkW + 1) - ex;
    eh = Math.max(bottom0, ty + inkH + 1) - ey;
  }

  rebuildBackground(ctx, { x: bx, y: by, w: bw, h: bh }, { x: ex, y: ey, w: ew, h: eh }, ln.bgRGB);

  if (plan) {
    ctx.font = fontFor(plan.size, ln.weight);
    ctx.fillStyle = ln.color;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillText(ln.text, plan.x, plan.y);
  }
}

function drawComposite(ctx, outW, outH) {
  const s = outW / S.nat.w;
  ctx.clearRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(S.baseCanvas, 0, 0, outW, outH);
  if (S.showOriginal) return;
  for (const ln of S.lines) {
    if (!isDirty(ln)) continue;
    drawLine(ctx, ln, s);
  }
}

/* ----------------------------- 视图渲染 ----------------------------- */

function renderView() {
  if (!S.baseCanvas) return;
  const vp = $('viewport');
  const avail = Math.max(180, (vp.clientWidth || 390) - 24);
  const cssW = Math.round(avail * S.zoom);
  const cssH = Math.round(cssW * S.nat.h / S.nat.w);
  const dpr = Math.min(3, window.devicePixelRatio || 2);

  let pxW = Math.min(S.nat.w, Math.ceil(cssW * dpr));
  let pxH = Math.round(pxW * S.nat.h / S.nat.w);
  const MAX = 12e6;
  if (pxW * pxH > MAX) {
    const k = Math.sqrt(MAX / (pxW * pxH));
    pxW = Math.max(1, Math.floor(pxW * k));
    pxH = Math.max(1, Math.floor(pxH * k));
  }

  view.width = pxW;
  view.height = pxH;
  view.style.width = cssW + 'px';
  view.style.height = cssH + 'px';
  S.scale = cssW / S.nat.w;

  drawComposite(vctx, pxW, pxH);
  layoutHits();
}

const scheduleRender = raf(renderView);

function layoutHits() {
  const hits = $('hits');
  hits.innerHTML = '';
  const sc = S.scale;
  S.lines.forEach((ln, i) => {
    const el = document.createElement('button');
    el.className = 'hit' + (i === S.sel ? ' on' : '');
    el.style.left = (ln.rect.x0 * sc) + 'px';
    el.style.top = (ln.rect.y0 * sc) + 'px';
    el.style.width = Math.max(24, (ln.rect.x1 - ln.rect.x0) * sc) + 'px';
    el.style.height = Math.max(18, (ln.rect.y1 - ln.rect.y0) * sc) + 'px';
    el.addEventListener('click', (ev) => { ev.preventDefault(); selectLine(i); });
    hits.appendChild(el);
  });
}

/* ----------------------------- 交互 ----------------------------- */

function snapshot() {
  return JSON.stringify(S.lines.map((l) => Object.assign({}, l)));
}

function pushHistory() {
  S.history.push(snapshot());
  if (S.history.length > 40) S.history.shift();
}

function selectLine(i) {
  S.sel = i;
  const ln = S.lines[i];
  S.sessionSnap = snapshot();
  S.typedThisSession = false;
  $('sheet').hidden = false;
  $('textInput').value = ln.text;
  $('fgColor').value = ln.color;
  $('bgColor').value = ln.bg;
  syncSheet();
  layoutHits();
  try { $('textInput').focus(); } catch (e) {}
}

function syncSheet() {
  const ln = S.sel >= 0 ? S.lines[S.sel] : null;
  if (!ln) { $('sheet').hidden = true; return; }
  $('weightBtn').textContent = WEIGHT_LABEL[ln.weight] || '常规';
  $('alignBtn').textContent = ALIGN_LABEL[ln.align] || '左对齐';
  $('meta').textContent = Math.round(ln.size) + 'px · 第 ' + (S.sel + 1) + '/' + S.lines.length + ' 行';
  $('delBtn').classList.toggle('on', ln.deleted);
}

function closeSheet() {
  S.sel = -1;
  $('sheet').hidden = true;
  layoutHits();
}

function ensureFitted(i) {
  const ln = S.lines[i];
  if (!ln || ln.fitted || ln.userAdded) return;
  const r = ln.rect;
  const covv = (typeof ln.cov === 'number' && ln.cov > 0) ? ln.cov : sampleLine(r.x0, r.y0, r.x1, r.y1).cov;
  const fit = fitLine(ln.orig, r.x1 - r.x0, r.y1 - r.y0, covv);
  ln.size = fit.size;
  ln.origSize = fit.size;
  ln.weight = fit.weight;
  ln.origWeight = fit.weight;
  ln.fitted = true;
}

/* ---------- 编辑动作 ---------- */

function applyEdit(fn) {
  if (S.sel < 0) return;
  if (!S.typedThisSession) { pushHistory(); S.typedThisSession = true; }
  fn(S.lines[S.sel]);
  syncSheet();
  scheduleRender();
}

$('textInput').addEventListener('input', (e) => {
  if (S.sel < 0) return;
  ensureFitted(S.sel);
  applyEdit((ln) => { ln.text = e.target.value; });
});

$('sizeMinus').addEventListener('click', () => applyEdit((ln) => { ln.size = Math.max(4, ln.size * 0.94); }));
$('sizePlus').addEventListener('click', () => applyEdit((ln) => { ln.size = Math.min(400, ln.size * 1.06); }));

$('weightBtn').addEventListener('click', () => applyEdit((ln) => {
  const idx = WEIGHTS.indexOf(ln.weight);
  ln.weight = WEIGHTS[(idx + 1) % WEIGHTS.length];
}));

$('alignBtn').addEventListener('click', () => applyEdit((ln) => {
  const idx = ALIGNS.indexOf(ln.align);
  ln.align = ALIGNS[(idx + 1) % ALIGNS.length];
}));

$('fgColor').addEventListener('input', (e) => applyEdit((ln) => { ln.color = e.target.value; }));
$('bgColor').addEventListener('input', (e) => applyEdit((ln) => {
  ln.bg = e.target.value;
  ln.bgRGB = hexToRgb(e.target.value);
}));

$('nudgeLeft').addEventListener('click', () => applyEdit((ln) => { ln.dx -= 1; }));
$('nudgeRight').addEventListener('click', () => applyEdit((ln) => { ln.dx += 1; }));
$('nudgeUp').addEventListener('click', () => applyEdit((ln) => { ln.dy -= 1; }));
$('nudgeDown').addEventListener('click', () => applyEdit((ln) => { ln.dy += 1; }));

$('delBtn').addEventListener('click', () => applyEdit((ln) => { ln.deleted = !ln.deleted; }));

$('resetBtn').addEventListener('click', () => applyEdit((ln) => {
  ln.text = ln.orig;
  ln.size = ln.origSize;
  ln.weight = ln.origWeight;
  ln.deleted = false;
  ln.dx = 0;
  ln.dy = 0;
  $('textInput').value = ln.text;
}));

$('doneBtn').addEventListener('click', closeSheet);

$('undoBtn').addEventListener('click', () => {
  if (!S.history.length) { toast('没有可撤销的操作'); return; }
  const prev = S.history.pop();
  try { S.lines = JSON.parse(prev); } catch (e) { return; }
  if (S.sel >= S.lines.length) S.sel = S.lines.length - 1;
  if (S.sel >= 0) {
    $('textInput').value = S.lines[S.sel].text;
    $('fgColor').value = S.lines[S.sel].color;
    $('bgColor').value = S.lines[S.sel].bg;
    syncSheet();
  }
  scheduleRender();
  toast('已撤销');
});

$('addBtn').addEventListener('click', () => {
  pushHistory();
  const h = Math.max(18, Math.round(S.nat.h * 0.03));
  const rect = {
    x0: Math.round(S.nat.w * 0.18),
    y0: Math.round(S.nat.h * 0.45),
    x1: Math.round(S.nat.w * 0.82),
    y1: Math.round(S.nat.h * 0.45) + h
  };
  const col = sampleLine(rect.x0, rect.y0, rect.x1, rect.y1);
  S.lines.push({
    text: '新文字',
    orig: '新文字',
    size: Math.round(h * 0.9),
    origSize: Math.round(h * 0.9),
    weight: 400,
    origWeight: 400,
    color: col.light ? '#111111' : '#ffffff',
    bg: col.bg,
    bgRGB: col.bgRGB,
    align: 'left',
    rect: rect,
    dx: 0, dy: 0,
    deleted: false,
    fitted: true,
    userAdded: true
  });
  selectLine(S.lines.length - 1);
  scheduleRender();
});

/* ---------- 按住看原图 ---------- */

let pressTimer = null;
function pressStart() {
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => {
    S.showOriginal = true;
    $('badge').classList.add('on');
    scheduleRender();
  }, 260);
}
function pressEnd() {
  clearTimeout(pressTimer);
  if (S.showOriginal) {
    S.showOriginal = false;
    $('badge').classList.remove('on');
    scheduleRender();
  }
}
['pointerdown', 'touchstart'].forEach((ev) => $('stage').addEventListener(ev, pressStart, { passive: true }));
['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'pointerleave'].forEach((ev) =>
  $('stage').addEventListener(ev, pressEnd, { passive: true }));

$('compareBtn').addEventListener('pointerdown', (e) => { e.preventDefault(); pressStart(); });
$('compareBtn').addEventListener('pointerup', pressEnd);
$('compareBtn').addEventListener('pointerleave', pressEnd);

/* ---------- 缩放 ---------- */

document.querySelectorAll('[data-zoom]').forEach((btn) => {
  btn.addEventListener('click', () => {
    S.zoom = parseFloat(btn.getAttribute('data-zoom')) || 1;
    document.querySelectorAll('[data-zoom]').forEach((b) => b.classList.toggle('on', b === btn));
    renderView();
    $('viewport').scrollTo({ top: 0, left: 0, behavior: 'smooth' });
  });
});

/* ---------- 取图 ---------- */

function readFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => setupImage(img);
    img.onerror = () => toast('这张图读不出来');
    img.src = reader.result;
  };
  reader.onerror = () => toast('读取文件失败');
  reader.readAsDataURL(file);
}

function setupImage(img) {
  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  const MAX = 6000;
  if (Math.max(w, h) > MAX) {
    const k = MAX / Math.max(w, h);
    w = Math.round(w * k);
    h = Math.round(h * k);
  }
  const base = document.createElement('canvas');
  base.width = w; base.height = h;
  const bctx = base.getContext('2d', { willReadFrequently: true });
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(img, 0, 0, w, h);

  S.nat = { w: w, h: h };
  S.baseCanvas = base;
  try { S.baseData = bctx.getImageData(0, 0, w, h); } catch (e) { S.baseData = null; }
  S.lines = [];
  S.sel = -1;
  S.history = [];
  S.zoom = 1;
  $('empty').hidden = true;
  $('stage').hidden = false;
  $('sheet').hidden = true;
  $('exportBtn').disabled = false;
  document.querySelectorAll('[data-zoom]').forEach((b) => b.classList.toggle('on', b.getAttribute('data-zoom') === '1'));
  renderView();
  runOCR();
}

$('file').addEventListener('change', (e) => readFile(e.target.files && e.target.files[0]));
$('file2').addEventListener('change', (e) => readFile(e.target.files && e.target.files[0]));
$('camera').addEventListener('change', (e) => readFile(e.target.files && e.target.files[0]));

$('pasteBtn').addEventListener('click', async () => {
  try {
    if (navigator.clipboard && navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      for (const it of items) {
        const type = (it.types || []).find((t) => t.indexOf('image') === 0);
        if (type) {
          const blob = await it.getType(type);
          readFile(new File([blob], 'paste.png', { type: type }));
          return;
        }
      }
    }
    toast('剪贴板里没有图片，试试长按输入框粘贴');
  } catch (e) {
    toast('读取剪贴板被拒绝，试试长按输入框粘贴');
  }
});

document.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const it of items) {
    if (it.type && it.type.indexOf('image') === 0) {
      const f = it.getAsFile();
      if (f) { readFile(f); return; }
    }
  }
});

/* ---------- 识别 ---------- */

function preprocessForOCR(src) {
  const k = Math.min(2, Math.max(1, 1800 / src.width));
  const w = Math.round(src.width * k);
  const h = Math.round(src.height * k);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, w, h);
  try {
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      let g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      g = (g - 128) * 1.3 + 128;
      g = g < 0 ? 0 : (g > 255 ? 255 : g);
      d[i] = d[i + 1] = d[i + 2] = g;
    }
    ctx.putImageData(img, 0, 0);
  } catch (e) { /* 取不到像素就用原图，不影响识别 */ }
  return { canvas: c, k: k };
}

async function getWorker() {
  if (S.worker) return S.worker;
  S.worker = await Tesseract.createWorker('chi_sim+eng', 1, {
    workerPath: './assets/worker.min.js',
    corePath: './assets/core',
    langPath: './assets/lang',
    gzip: false,
    cacheMethod: 'write',
    logger: (m) => {
      if (!m || !m.status) return;
      const map = {
        'loading tesseract core': '加载识别内核…',
        'initializing tesseract': '初始化…',
        'loading language traineddata': '下载中文模型（首次约 6MB）…',
        'initializing api': '准备识别…',
        'recognizing text': '识别中…'
      };
      busy(true, map[m.status] || m.status, m.progress || 0);
    }
  });
  try { await S.worker.setParameters({ preserve_interword_spaces: '1' }); } catch (e) {}
  return S.worker;
}

async function runOCR() {
  if (!S.baseCanvas) return;
  busy(true, '准备识别…', 0.02);
  try {
    const pre = preprocessForOCR(S.baseCanvas);
    const worker = await getWorker();
    const res = await worker.recognize(pre.canvas);
    const words = extractWords(res.data).map((w) => ({
      text: w.text,
      bbox: {
        x0: w.bbox.x0 / pre.k, x1: w.bbox.x1 / pre.k,
        y0: w.bbox.y0 / pre.k, y1: w.bbox.y1 / pre.k
      }
    }));
    S.lines = buildLines(words);
    S.sel = -1;
    $('sheet').hidden = true;
    if (!S.lines.length) {
      toast('没识别到文字，换一张更清晰的图，或放大后再试');
    } else {
      toast('识别到 ' + S.lines.length + ' 行，点任意一行开始改');
    }
    $('subtitle').textContent = S.lines.length ? (S.lines.length + ' 行 · 已就绪') : '未识别到文字';
  } catch (e) {
    console.error(e);
    toast('识别失败：' + (e && e.message ? e.message : e));
  }
  busy(false);
  renderView();
}

$('reocrBtn').addEventListener('click', () => {
  if (!S.baseCanvas) return;
  if (!confirm('重新识别会丢弃当前的修改，确定吗？')) return;
  S.lines = [];
  runOCR();
});

/* ---------- 导出 ---------- */

async function exportPNG() {
  if (!S.baseCanvas) { toast('先选一张截图'); return; }
  busy(true, '正在合成原分辨率图片…', 0.5);
  try {
    const W = S.nat.w, H = S.nat.h;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    drawComposite(ctx, W, H);

    const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
    if (!blob) throw new Error('合成失败');
    const file = new File([blob], 'edited.png', { type: 'image/png' });

    busy(false);
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: '编辑后的截图' });
        return;
      } catch (e) { /* 用户取消，继续走下载 */ }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'edited.png';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    toast('已导出，去「文件」或相册查看');
  } catch (e) {
    busy(false);
    console.error(e);
    toast('导出失败：' + (e && e.message ? e.message : e));
  }
}

$('exportBtn').addEventListener('click', exportPNG);

/* ---------- 其它 ---------- */

$('helpBtn').addEventListener('click', () => { $('help').hidden = false; });
$('helpClose').addEventListener('click', () => { $('help').hidden = true; });
$('help').addEventListener('click', (e) => { if (e.target === $('help')) $('help').hidden = true; });

let rzTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(rzTimer);
  rzTimer = setTimeout(renderView, 160);
});

window.addEventListener('orientationchange', () => setTimeout(renderView, 260));

// PWA：离线可用
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

// 拖拽载入（桌面浏览器）
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) readFile(f);
});
/* ---------------- 调试/自动化钩子（不影响正常使用） ---------------- */
window.__snaptext = {
  state: S,
  /** 返回原分辨率合成结果的 dataURL，供自动化测试与排错使用 */
  exportDataURL: function () {
    return new Promise(function (resolve) {
      const W = S.nat.w, H = S.nat.h;
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      drawComposite(c.getContext('2d', { willReadFrequently: true }), W, H);
      resolve(c.toDataURL('image/png'));
    });
  }
};
