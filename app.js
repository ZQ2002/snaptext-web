'use strict';

/* 截图文字编辑 · 网页版
 * 识别 -> 逐行改写 -> 导出。全部在手机本地完成，图片不上传。
 * 合成算法与 iOS 版一致：背景重建 + 墨迹对齐 + 原图字号反推。
 */

const $ = (id) => document.getElementById(id);
const FONT_FAMILY = '-apple-system, "PingFang SC", "Helvetica Neue", Arial, sans-serif';

const state = {
  base: null,        // 原图 canvas（原始像素）
  baseData: null,    // 原图像素数据，用于取色
  lines: [],
  sel: -1,
  scale: 1
};

const view = $('view');
const vctx = view.getContext('2d', { willReadFrequently: true });
const probe = document.createElement('canvas').getContext('2d');

/* ---------------- 工具 ---------------- */

function fontFor(size, weight) {
  return (weight || 400) + ' ' + size + 'px ' + FONT_FAMILY;
}

function inkOf(ctx, text, size, weight) {
  ctx.font = fontFor(size, weight);
  const m = ctx.measureText(text);
  const w = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
  const h = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
  return { w: w, h: h, left: m.actualBoundingBoxLeft, asc: m.actualBoundingBoxAscent };
}

function fitSize(text, targetW, targetH) {
  if (!text) return Math.max(8, targetH);
  let lo = 4;
  let hi = Math.max(14, targetH * 2);
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    if (inkOf(probe, text, mid).w < targetW) lo = mid; else hi = mid;
  }
  return Math.max(6, Math.min((lo + hi) / 2, targetH * 1.5));
}

/* ---------------- 取色（底色众数 + 文字核心色） ---------------- */

function sampleColors(x0, y0, x1, y1) {
  const d = state.baseData.data;
  const W = state.baseData.width;
  const H = state.baseData.height;
  const bw = Math.max(1, x1 - x0);
  const bh = Math.max(1, y1 - y0);
  const px0 = Math.max(0, Math.floor(x0 - bw * 0.8));
  const px1 = Math.min(W, Math.ceil(x1 + bw * 0.8));
  const py0 = Math.max(0, Math.floor(y0 - bh * 0.6));
  const py1 = Math.min(H, Math.ceil(y1 + bh * 0.6));

  const counts = new Map();
  for (let y = py0; y < py1; y++) {
    for (let x = px0; x < px1; x++) {
      if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
      const i = (y * W + x) * 4;
      const k = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  let bestK = 0, bestC = -1;
  counts.forEach((c, k) => { if (c > bestC) { bestC = c; bestK = k; } });
  const bg = [((bestK >> 10) & 31) * 8 + 4, ((bestK >> 5) & 31) * 8 + 4, (bestK & 31) * 8 + 4];

  const picks = [];
  let maxDist = 0;
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(H, Math.ceil(y1)); y++) {
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(W, Math.ceil(x1)); x++) {
      const i = (y * W + x) * 4;
      const dr = d[i] - bg[0], dg = d[i + 1] - bg[1], db = d[i + 2] - bg[2];
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      if (dist > maxDist) maxDist = dist;
      picks.push([dist, d[i], d[i + 1], d[i + 2]]);
    }
  }
  picks.sort((a, b) => b[0] - a[0]);
  const take = Math.max(1, Math.floor(picks.length * 0.2));
  let sr = 0, sg = 0, sb = 0, n = 0;
  for (let i = 0; i < take; i++) { sr += picks[i][1]; sg += picks[i][2]; sb += picks[i][3]; n++; }
  const lum = (0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2]) / 255;

  let tr = n ? Math.round(sr / n) : bg[0];
  let tg = n ? Math.round(sg / n) : bg[1];
  let tb = n ? Math.round(sb / n) : bg[2];
  // 文字色与底色太接近（纯色区、误判）时，用反差色兜底，否则改完等于没字
  const dTxt = Math.sqrt((tr - bg[0]) ** 2 + (tg - bg[1]) ** 2 + (tb - bg[2]) ** 2);
  if (dTxt < 40) {
    if (lum > 0.55) { tr = 26; tg = 26; tb = 26; } else { tr = 255; tg = 255; tb = 255; }
  }
  const text = 'rgb(' + tr + ',' + tg + ',' + tb + ')';
  const bgCss = 'rgb(' + bg[0] + ',' + bg[1] + ',' + bg[2] + ')';
  return { text: text, bg: bgCss, bgRGB: bg, light: lum > 0.55 };
}

/* ---------------- 识别结果分组 ---------------- */

function extractWords(data) {
  const out = [];
  const push = (w) => {
    if (w && w.text && w.bbox && w.text.trim()) out.push(w);
  };
  if (Array.isArray(data.words) && data.words.length) {
    data.words.forEach(push);
  } else if (Array.isArray(data.blocks)) {
    data.blocks.forEach((b) => (b.paragraphs || []).forEach((p) => (p.lines || []).forEach((l) => (l.words || []).forEach(push))));
  } else if (Array.isArray(data.lines)) {
    data.lines.forEach((l) => (l.words || []).forEach(push));
  }
  return out;
}

function sameLine(a, b) {
  const ov = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  const h = Math.min(a.y1 - a.y0, b.y1 - b.y0);
  return h > 0 && ov > h * 0.6;
}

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
        if (g.some((k) => sameLine(k, ws[j]))) {
          g.push(ws[j]);
          used[j] = true;
          changed = true;
        }
      }
    }
    groups.push(g);
  }

  return groups.map((g) => {
    g.sort((a, b) => a.x0 - b.x0);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const w of g) {
      x0 = Math.min(x0, w.x0); y0 = Math.min(y0, w.y0);
      x1 = Math.max(x1, w.x1); y1 = Math.max(y1, w.y1);
    }
    const h = y1 - y0;
    let text = '';
    for (let i = 0; i < g.length; i++) {
      if (i > 0) {
        const gap = g[i].x0 - g[i - 1].x1;
        const isCJK = /[\u3400-\u9fff\uff00-\uff60]/.test(text.slice(-1) + g[i].t.slice(0, 1));
        if (gap > h * 0.3 || (gap > h * 0.12 && isCJK)) text += ' ';
      }
      text += g[i].t;
    }
    const size = fitSize(text, x1 - x0, h);
    const col = sampleColors(x0, y0, x1, y1);
    return {
      text: text,
      orig: text,
      size: size,
      origSize: size,
      weight: 400,
      rect: { x0: x0, y0: y0, x1: x1, y1: y1 },
      color: col.text,
      bg: col.bg,
      bgRGB: col.bgRGB,
      align: 'left',
      deleted: false,
      get dirty() { return this.deleted || this.text !== this.orig || this.size !== this.origSize; }
    };
  });
}

/* ---------------- 背景重建 ---------------- */

function rebuildBackground(ctx, box, erase, bgRGB) {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const x0 = Math.max(0, Math.floor(erase.x)), y0 = Math.max(0, Math.floor(erase.y));
  const x1 = Math.min(W, Math.ceil(erase.x + erase.w)), y1 = Math.min(H, Math.ceil(erase.y + erase.h));
  if (x1 <= x0 || y1 <= y0) return;

  const bandH = 5;
  const topC = Math.round(box.y - 3), botC = Math.round(box.y + box.h + 3);
  const topY0 = Math.max(0, Math.min(H - bandH, topC - 2));
  const botY0 = Math.max(0, Math.min(H - bandH, botC - 2));
  let topD, botD;
  try {
    topD = ctx.getImageData(x0, topY0, x1 - x0, Math.min(bandH, H - topY0)).data;
    botD = ctx.getImageData(x0, botY0, x1 - x0, Math.min(bandH, H - botY0)).data;
  } catch (e) { return; }

  const cols = x1 - x0;
  const bg = bgRGB || [255, 255, 255];
  const topRGB = new Float32Array(cols * 3);
  const botRGB = new Float32Array(cols * 3);

  for (let c = 0; c < cols; c++) {
    let bi = 0, bd = Infinity, ti = 0, td = Infinity;
    const rowsTop = Math.min(bandH, H - topY0);
    const rowsBot = Math.min(bandH, H - botY0);
    for (let r = 0; r < rowsTop; r++) {
      const i = (r * cols + c) * 4;
      const d = (topD[i] - bg[0]) ** 2 + (topD[i + 1] - bg[1]) ** 2 + (topD[i + 2] - bg[2]) ** 2;
      if (d < td) { td = d; ti = i; }
    }
    for (let r = 0; r < rowsBot; r++) {
      const i = (r * cols + c) * 4;
      const d = (botD[i] - bg[0]) ** 2 + (botD[i + 1] - bg[1]) ** 2 + (botD[i + 2] - bg[2]) ** 2;
      if (d < bd) { bd = d; bi = i; }
    }
    topRGB[c * 3] = topD[ti]; topRGB[c * 3 + 1] = topD[ti + 1]; topRGB[c * 3 + 2] = topD[ti + 2];
    botRGB[c * 3] = botD[bi]; botRGB[c * 3 + 1] = botD[bi + 1]; botRGB[c * 3 + 2] = botD[bi + 2];
  }

  // 水平中值滤波（去掉单列离群值，保留缓慢渐变）
  function medianFilter(src) {
    const out = new Float32Array(src.length);
    const half = 6;
    for (let c = 0; c < cols; c++) {
      for (let ch = 0; ch < 3; ch++) {
        const vals = [];
        for (let k = Math.max(0, c - half); k <= Math.min(cols - 1, c + half); k++) vals.push(src[k * 3 + ch]);
        vals.sort((a, b) => a - b);
        out[c * 3 + ch] = vals[vals.length >> 1];
      }
    }
    return out;
  }
  const t = medianFilter(topRGB);
  const b = medianFilter(botRGB);

  const region = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
  const rd = region.data;
  const span = Math.max(1, botC - topC);
  for (let y = y0; y < y1; y++) {
    const f = Math.min(1, Math.max(0, (y - topC) / span));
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

/* ---------------- 合成 ---------------- */

function composite(ctx, W, H, s) {
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(state.base, 0, 0, W, H);

  for (const ln of state.lines) {
    if (!ln.dirty) continue;
    const bx = ln.rect.x0 * s, by = ln.rect.y0 * s;
    const bw = Math.max(1, (ln.rect.x1 - ln.rect.x0) * s);
    const bh = Math.max(1, (ln.rect.y1 - ln.rect.y0) * s);
    const box = { x: bx, y: by, w: bw, h: bh };

    const padX = Math.min(Math.max(bw * 0.03, 1), bh * 0.3);
    const padY = Math.min(Math.max(bh * 0.16, 1.5), bh * 0.5);
    let ex = bx - padX, ey = by - padY, ew = bw + padX * 2, eh = bh + padY * 2;

    let plan = null;
    if (!ln.deleted && ln.text) {
      const size = Math.max(3, ln.size * s);
      ctx.font = fontFor(size, ln.weight);
      const m = ctx.measureText(ln.text);
      const inkW = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
      const inkH = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
      let tx = bx;
      if (ln.align === 'center') tx = bx + (bw - inkW) / 2;
      if (ln.align === 'right') tx = bx + bw - inkW;
      const ty = by + (bh - inkH) / 2;
      plan = { size: size, tx: tx, ty: ty, left: m.actualBoundingBoxLeft, asc: m.actualBoundingBoxAscent };
      const right0 = ex + ew, bottom0 = ey + eh;
      ex = Math.min(ex, tx - 1);
      ey = Math.min(ey, ty - 1);
      ew = Math.max(right0, tx + inkW + 1) - ex;
      eh = Math.max(bottom0, ty + inkH + 1) - ey;
    }

    rebuildBackground(ctx, box, { x: ex, y: ey, w: ew, h: eh }, ln.bgRGB);

    if (plan) {
      ctx.font = fontFor(plan.size, ln.weight);
      ctx.fillStyle = ln.color;
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      ctx.fillText(ln.text, plan.tx + plan.left, plan.ty + plan.asc);
    }
  }
}

/* ---------------- 视图 ---------------- */

function layoutHits() {
  const hits = $('hits');
  hits.innerHTML = '';
  const s = state.scale;
  state.lines.forEach((ln, i) => {
    const el = document.createElement('button');
    el.className = 'hit' + (i === state.sel ? ' on' : '');
    el.style.left = (ln.rect.x0 * s) + 'px';
    el.style.top = (ln.rect.y0 * s) + 'px';
    el.style.width = Math.max(26, (ln.rect.x1 - ln.rect.x0) * s) + 'px';
    el.style.height = Math.max(20, (ln.rect.y1 - ln.rect.y0) * s) + 'px';
    el.addEventListener('click', () => select(i));
    hits.appendChild(el);
  });
}

function render() {
  if (!state.base) return;
  const wrap = $('canvasWrap');
  const avail = wrap.clientWidth || 360;
  const s = Math.min(1, avail / state.base.width);
  state.scale = s;
  const W = Math.round(state.base.width * s), H = Math.round(state.base.height * s);
  view.width = W; view.height = H;
  view.style.width = W + 'px'; view.style.height = H + 'px';
  composite(vctx, W, H, s);
  layoutHits();
}

function select(i) {
  state.sel = i;
  const ln = state.lines[i];
  $('panel').hidden = false;
  $('txt').value = ln.text;
  $('meta').textContent = Math.round(ln.size) + 'px · ' + state.lines.length + ' 行';
  layoutHits();
  $('txt').focus();
  $('txt').select();
}

function selectOff() {
  state.sel = -1;
  $('panel').hidden = true;
  layoutHits();
}

/* ---------------- 识别 ---------------- */

let ocrBusy = false;

async function runOCR() {
  ocrBusy = true;
  busy(true, '正在加载识别引擎（首次约 15MB）…', 0);
  try {
    const worker = await Tesseract.createWorker('chi_sim+eng', 1, {
      workerPath: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js',
      corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0',
      langPath: 'https://tessdata.projectnaptha.com/4.0.0',
      logger: (m) => {
        if (m && m.status) busy(true, m.status, m.progress || 0);
      }
    });
    const res = await worker.recognize(state.base);
    await worker.terminate();
    const words = extractWords(res.data);
    state.lines = buildLines(words);
    if (!state.lines.length) alert('没识别到文字。可以换一张更清晰、文字更大的截图。');
  } catch (e) {
    alert('识别失败：' + (e && e.message ? e.message : e) + '\n（第一次使用需要联网下载中文识别模型）');
  }
  busy(false);
  ocrBusy = false;
  render();
}

function busy(on, text, pct) {
  const el = $('busy');
  el.hidden = !on;
  if (on) {
    $('busyText').textContent = text || '处理中…';
    $('bar').style.width = Math.round((pct || 0) * 100) + '%';
  }
}

/* ---------------- 载入图片 ---------------- */

async function loadFile(file) {
  if (!file) return;
  const url = URL.createObjectURL(file);
  const im = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error('图片读取失败'));
    i.src = url;
  });

  const base = document.createElement('canvas');
  base.width = im.naturalWidth;
  base.height = im.naturalHeight;
  const bctx = base.getContext('2d');
  bctx.drawImage(im, 0, 0);
  state.base = base;
  state.baseData = bctx.getImageData(0, 0, base.width, base.height);
  state.lines = [];
  state.sel = -1;
  $('panel').hidden = true;
  $('empty').hidden = true;
  $('canvasWrap').hidden = false;
  render();
  await runOCR();
  URL.revokeObjectURL(url);
}

/* ---------------- 导出 ---------------- */

async function exportPNG() {
  if (!state.base) { alert('先选一张截图'); return; }
  const W = state.base.width, H = state.base.height;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  composite(ctx, W, H, 1);

  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  const file = new File([blob], 'edited.png', { type: 'image/png' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: '编辑后的截图' }); return; } catch (e) { /* 用户取消 */ }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'edited.png';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ---------------- 事件 ---------------- */

$('file').addEventListener('change', (e) => {
  loadFile(e.target.files && e.target.files[0]);
});

$('txt').addEventListener('input', (e) => {
  if (state.sel < 0) return;
  state.lines[state.sel].text = e.target.value;
  render();
});

$('minus').addEventListener('click', () => {
  if (state.sel < 0) return;
  const ln = state.lines[state.sel];
  ln.size = Math.max(5, ln.size * 0.94);
  $('meta').textContent = Math.round(ln.size) + 'px';
  render();
});

$('plus').addEventListener('click', () => {
  if (state.sel < 0) return;
  const ln = state.lines[state.sel];
  ln.size = Math.min(400, ln.size * 1.06);
  $('meta').textContent = Math.round(ln.size) + 'px';
  render();
});

$('del').addEventListener('click', () => {
  if (state.sel < 0) return;
  state.lines[state.sel].deleted = true;
  render();
});

$('reset').addEventListener('click', () => {
  if (state.sel < 0) return;
  const ln = state.lines[state.sel];
  ln.text = ln.orig;
  ln.size = ln.origSize;
  ln.deleted = false;
  $('txt').value = ln.text;
  $('meta').textContent = Math.round(ln.size) + 'px';
  render();
});

$('done').addEventListener('click', selectOff);
$('save').addEventListener('click', exportPNG);

document.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const it of items) {
    if (it.type && it.type.indexOf('image') === 0) {
      loadFile(it.getAsFile());
      break;
    }
  }
});

let rTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(rTimer);
  rTimer = setTimeout(render, 150);
});
