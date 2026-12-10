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
  ops: [],              // 区域操作栈（擦除/填色/换色/贴图/复制/马赛克）
  mode: 'text',         // 'text' | 'region'
  region: null,         // 当前选区 {x0,y0,x1,y1}（原图像素）
  regionRadius: 0,      // 选区的圆角（来自自动元素检测）
  clip: null,           // 复制的像素 canvas
  // 默认走服务器高精度识别（自己的服务器）；用户手动关掉才用本地
  useServerOcr: (typeof localStorage === 'undefined') || (localStorage.getItem('snaptext.serverOcr') !== '0'),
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
      const prior = Math.abs(weight - 400) / 400 * 0.25;   // 偏向常规：只有覆盖率明显更接近时才换档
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

/** 两个框的 IoU（交集 / 并集），用来判断"是不是同一行" */
function boxIoU(a, b) {
  const x0 = Math.max(a.x0, b.x0), y0 = Math.max(a.y0, b.y0);
  const x1 = Math.min(a.x1, b.x1), y1 = Math.min(a.y1, b.y1);
  const iw = x1 - x0, ih = y1 - y0;
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  const areaA = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
  const areaB = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
  return inter / (areaA + areaB - inter);
}

/** 两遍识别的结果取并集：以主结果为准，第二遍只补"主结果里完全没有的行"。
    既保证不漏行（实测某模式下会整段丢掉超大号金额），也不会篡改已有行的文本。 */
function boxCover(a, b) {
  // 交集 / 较小面积：能识别"一方把另一方包住"的情况
  const x0 = Math.max(a.x0, b.x0), y0 = Math.max(a.y0, b.y0);
  const x1 = Math.min(a.x1, b.x1), y1 = Math.min(a.y1, b.y1);
  const iw = x1 - x0, ih = y1 - y0;
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  const areaA = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
  const areaB = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
  return inter / Math.min(areaA, areaB);
}

function unionLines(primary, extra) {
  const out = primary.slice();
  for (const ln of extra) {
    let dup = false;
    for (const base of out) {
      if (boxIoU(base.rect, ln.rect) > 0.28 || boxCover(base.rect, ln.rect) >= 0.6) { dup = true; break; }
    }
    if (!dup) out.push(ln);
  }
  out.sort((a, b) => a.rect.y0 - b.rect.y0 || a.rect.x0 - b.rect.x0);
  return out;
}

function extractWords(data) {
  const out = [];
  const push = (w) => { if (w && w.text && w.bbox && w.text.trim()) out.push(w); };
  if (Array.isArray(data.words) && data.words.length) data.words.forEach(push);
  else if (Array.isArray(data.blocks)) data.blocks.forEach((b) => (b.paragraphs || []).forEach((p) => (p.lines || []).forEach((l) => (l.words || []).forEach(push))));
  else if (Array.isArray(data.lines)) data.lines.forEach((l) => (l.words || []).forEach(push));
  return out;
}

function isCJK(ch) { return /[\u3400-\u9fff\uff00-\uff60\u3000-\u303f]/.test(ch || ''); }

function colorGap(a, b) {
  const A = hexToRgb(a), B = hexToRgb(b);
  return Math.max(Math.abs(A[0] - B[0]), Math.abs(A[1] - B[1]), Math.abs(A[2] - B[2]));
}

function buildLines(words) {
  const ws = words.map((w) => ({
    t: w.text.trim(),
    x0: Math.min(w.bbox.x0, w.bbox.x1),
    x1: Math.max(w.bbox.x0, w.bbox.x1),
    y0: Math.min(w.bbox.y0, w.bbox.y1),
    y1: Math.max(w.bbox.y0, w.bbox.y1)
  })).filter((w) => w.x1 - w.x0 > 1 && w.y1 - w.y0 > 1 && w.t);

  ws.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);

  // ---- 1) 按 y 重叠聚成行 ----
  function sameRow(a, b) {
    const ov = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    const h = Math.min(a.y1 - a.y0, b.y1 - b.y0);
    return h > 0 && ov > h * 0.6;
  }

  const used = new Array(ws.length).fill(false);
  const rows = [];
  for (let i = 0; i < ws.length; i++) {
    if (used[i]) continue;
    const g = [ws[i]];
    used[i] = true;
    let changed = true;
    while (changed) {
      changed = false;
      for (let j = 0; j < ws.length; j++) {
        if (used[j]) continue;
        if (g.some((k) => sameRow(k, ws[j]))) {
          g.push(ws[j]);
          used[j] = true;
          changed = true;
        }
      }
    }
    rows.push(g);
  }

  const lines = [];
  for (const row of rows) {
    row.sort((a, b) => a.x0 - b.x0);

    // ---- 2) 行内按「稳健的逐词颜色」分段 ----
    const colors = [];
    for (let i = 0; i < row.length; i++) {
      const w = row[i];
      const bw = w.x1 - w.x0;
      const bh = w.y1 - w.y0;
      if (bw < bh * 0.4) {
        colors.push(null);                       // 太窄，采样不可靠，先留空
      } else {
        colors.push(sampleLine(w.x0, w.y0, w.x1, w.y1).fg);
      }
    }
    // 用邻居颜色补空
    for (let i = 0; i < colors.length; i++) {
      if (colors[i]) continue;
      let c = null;
      for (let j = i - 1; j >= 0 && !c; j--) if (colors[j]) c = colors[j];
      for (let j = i + 1; j < colors.length && !c; j++) if (colors[j]) c = colors[j];
      colors[i] = c || '#808080';
    }

    const runs = [];
    let cur = { idx: [0] };
    for (let i = 1; i < row.length; i++) {
      const prev = row[i - 1];
      const w = row[i];
      const gap = w.x0 - prev.x1;
      const hRef = Math.max(prev.y1 - prev.y0, w.y1 - w.y0);
      const dc = colorGap(colors[i], colors[cur.idx[0]]);
      if (dc >= 34 || gap > hRef * 1.2) {
        runs.push(cur);
        cur = { idx: [i] };
      } else {
        cur.idx.push(i);
      }
    }
    runs.push(cur);

    // ---- 3) 每段成一条可编辑行 ----
    for (const run of runs) {
      const words2 = run.idx.map((k) => row[k]);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const w of words2) {
        x0 = Math.min(x0, w.x0); y0 = Math.min(y0, w.y0);
        x1 = Math.max(x1, w.x1); y1 = Math.max(y1, w.y1);
      }
      if (!(x1 > x0 && y1 > y0)) continue;
      const h = y1 - y0;

      // 拼接：不自动插空格。OCR 的词框边界不可靠，插出来的空格几乎都是错的
      //（"2026年10 月28 日"），用户真需要空格可以自己输入。
      let text = '';
      for (let i = 0; i < words2.length; i++) text += words2[i].t;
      text = text.replace(/\s+/g, '').trim();
      // 英文单词之间保留一个空格（否则一串英文会粘在一起）
      if (/[A-Za-z]{2,}/.test(text) && /[A-Za-z]\s[A-Za-z]/.test(words2.map((w) => w.t).join(' '))) {
        text = words2.map((w) => w.t).join(' ').replace(/\s+/g, ' ').trim();
      }
      if (!text) continue;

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
  }
  lines.sort((a, b) => a.rect.y0 - b.rect.y0 || a.rect.x0 - b.rect.x0);
  return lines;
}


/* ---------------- 合并段自动拆分（灰标签 + 黑取值这类） ---------------- */

/** 找该段内部最宽的"空白列连续段"，并用两侧墨色差确认是不是标签/取值的分界 */
function findColorSplitX(rect) {
  if (!S.baseData) return null;
  const x0 = Math.max(0, Math.floor(rect.x0));
  const x1 = Math.min(S.baseData.width, Math.ceil(rect.x1));
  const y0 = Math.max(0, Math.floor(rect.y0));
  const y1 = Math.min(S.baseData.height, Math.ceil(rect.y1));
  const w = x1 - x0, h = y1 - y0;
  if (w < 30 || h < 8) return null;

  const data = S.baseData.data;
  const W = S.baseData.width;
  const inkLum = new Float32Array(w);
  const hasInk = new Uint8Array(w);
  for (let x = x0; x < x1; x++) {
    let darkest = 999;
    for (let y = y0; y < y1; y++) {
      const i = (y * W + x) * 4;
      const l = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      if (l < darkest) darkest = l;
    }
    inkLum[x - x0] = darkest;
    hasInk[x - x0] = darkest < 190 ? 1 : 0;
  }

  // ---- 双峰门禁：段内必须同时存在"浅色墨"和"深色墨"，否则不拆 ----
  // （纯黑的时间串、纯灰的标签都不该被拆）
  let lightInk = 0, darkInk = 0, inkCols = 0;
  for (let k = 0; k < w; k++) {
    if (!hasInk[k]) continue;
    inkCols++;
    if (inkLum[k] > 90) lightInk++;
    else if (inkLum[k] < 60) darkInk++;
  }
  if (inkCols < 8) return null;
  if (lightInk / inkCols < 0.25 || darkInk / inkCols < 0.25) return null;

  // 收集所有"够宽"的空白列段作为候选
  const minGap = Math.max(6, h * 0.22);
  const span = Math.max(8, Math.round(h * 0.4));
  const cands = [];
  let i = 0;
  while (i < w) {
    if (hasInk[i]) { i++; continue; }
    let j = i;
    while (j < w && !hasInk[j]) j++;
    const len = j - i;
    const center = i + Math.round(len / 2);
    if (len >= minGap && center > w * 0.08 && center < w * 0.92) {
      let lSum = 0, lCnt = 0, rSum = 0, rCnt = 0;
      for (let k = Math.max(0, i - span); k < i; k++) {
        if (hasInk[k]) { lSum += inkLum[k]; lCnt++; }
      }
      for (let k = j; k < Math.min(w, j + span); k++) {
        if (hasInk[k]) { rSum += inkLum[k]; rCnt++; }
      }
      if (lCnt >= 3 && rCnt >= 3) {
        const diff = Math.abs(lSum / lCnt - rSum / rCnt);
        cands.push({ center: center, len: len, diff: diff });
      }
    }
    i = j;
  }
  if (!cands.length) return null;

  // 择优：颜色差最大的那个（颜色差相近时取更宽的空白）
  cands.sort((a, b) => (b.diff - a.diff) || (b.len - a.len));
  const best = cands[0];
  if (best.diff < 45) return null;
  return x0 + best.center;
}


/** 按 x 位置把文本切成两段（用字符宽度累加） */
function splitTextAt(text, font, xSplitRatio) {
  const widths = [];
  let total = 0;
  for (const ch of text) {
    const w = mixCtx.measureText(ch).width || 1;
    widths.push(w);
    total += w;
  }
  if (!text.length) return [text, ''];
  const target = total * xSplitRatio;
  let acc = 0;
  let idx = 0;
  while (idx < widths.length - 1 && acc + widths[idx] * 0.5 < target) {
    acc += widths[idx];
    idx++;
  }
  idx = Math.max(1, Math.min(text.length - 1, idx));
  return [text.slice(0, idx), text.slice(idx)];
}

/** 把一条"标签+取值"合并段拆成两条；拆不动就返回原样 */
function splitMergedSegment(ln) {
  const w = ln.rect.x1 - ln.rect.x0;
  const h = ln.rect.y1 - ln.rect.y0;
  if (w < h * 2.2 || ln.text.length < 6) return [ln];   // 只有明显的长行才尝试
  const xSplit = findColorSplitX(ln.rect);
  if (xSplit == null) return [ln];

  const ratio = (xSplit - ln.rect.x0) / w;
  mixCtx.font = fontFor(Math.max(6, ln.size), ln.weight);
  const parts = splitTextAt(ln.text, mixCtx.font, ratio);
  if (!parts[0] || !parts[1]) return [ln];

  const out = [];
  const boxes = [
    { x0: ln.rect.x0, y0: ln.rect.y0, x1: xSplit - 1, y1: ln.rect.y1, text: parts[0].trim() },
    { x0: xSplit + 1, y0: ln.rect.y0, x1: ln.rect.x1, y1: ln.rect.y1, text: parts[1].trim() }
  ];
  for (const b of boxes) {
    if (!b.text || b.x1 - b.x0 < 6) continue;
    const col = sampleLine(b.x0, b.y0, b.x1, b.y1);
    const size = fitSizeWidth(b.text, b.x1 - b.x0, b.y1 - b.y0);
    out.push({
      text: b.text,
      orig: b.text,
      size: size,
      origSize: size,
      weight: 400,
      origWeight: 400,
      color: col.fg,
      bg: col.bg,
      bgRGB: col.bgRGB,
      align: 'left',
      rect: { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 },
      dx: 0, dy: 0,
      deleted: false,
      fitted: false,
      userAdded: false,
      cov: col.cov
    });
  }
  return out.length === 2 ? out : [ln];
}

function isDirty(ln) {
  return ln.deleted || ln.userAdded || ln.force === true ||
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


/* ==================== 区域编辑（图标 / 图片 / 气泡 / 背景） ==================== */

/** 通用矩形背景重建：用上下（或左右）参考带做双线性插值，不是刷死色 */
function rebuildRect(ctx, r) {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(W, Math.ceil(r.x + r.w)), y1 = Math.min(H, Math.ceil(r.y + r.h));
  const w = x1 - x0, h = y1 - y0;
  if (w < 2 || h < 2) return;

  const band = Math.max(2, Math.round(Math.min(h, 40) * 0.15));
  const topY = Math.max(0, y0 - band);
  const botY = Math.min(H - 1, y1);
  let region;
  try {
    region = ctx.getImageData(x0, y0, w, h);
  } catch (e) { return; }

  const readRow = (y) => {
    const out = new Float32Array(w * 3);
    if (y < 0 || y >= H) return out;
    const d = ctx.getImageData(x0, y, w, 1).data;
    for (let i = 0; i < w; i++) {
      out[i * 3] = d[i * 4]; out[i * 3 + 1] = d[i * 4 + 1]; out[i * 3 + 2] = d[i * 4 + 2];
    }
    return out;
  };
  const topRGB = readRow(topY);
  const botRGB = readRow(botY);

  // 水平中值滤波，去掉单列离群值
  const filt = (arr) => {
    const out = new Float32Array(arr.length);
    for (let c = 0; c < w; c++) {
      for (let ch = 0; ch < 3; ch++) {
        const vals = [];
        for (let k = Math.max(0, c - 6); k <= Math.min(w - 1, c + 6); k++) vals.push(arr[k * 3 + ch]);
        vals.sort((a, b) => a - b);
        out[c * 3 + ch] = vals[vals.length >> 1];
      }
    }
    return out;
  };
  const t = filt(topRGB), b = filt(botRGB);

  const rd = region.data;
  const span = Math.max(1, botY - topY);
  for (let y = y0; y < y1; y++) {
    const f = Math.min(1, Math.max(0, (y - topY) / span));
    const row = (y - y0) * w * 4;
    for (let c = 0; c < w; c++) {
      const i = row + c * 4;
      rd[i] = t[c * 3] + (b[c * 3] - t[c * 3]) * f;
      rd[i + 1] = t[c * 3 + 1] + (b[c * 3 + 1] - t[c * 3 + 1]) * f;
      rd[i + 2] = t[c * 3 + 2] + (b[c * 3 + 2] - t[c * 3 + 2]) * f;
    }
  }
  ctx.putImageData(region, x0, y0);
}

/** 换背景色但保留文字/线条：只重映射"接近底色"的像素，深色墨迹不动 */
function colorizeRect(ctx, r, hex, radiusPx) {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(W, Math.ceil(r.x + r.w)), y1 = Math.min(H, Math.ceil(r.y + r.h));
  const w = x1 - x0, h = y1 - y0;
  if (w < 2 || h < 2) return;
  let img;
  try { img = ctx.getImageData(x0, y0, w, h); } catch (e) { return; }
  const d = img.data;

  // 底色：取矩形内像素的众数（量化到 4bit）
  const counts = new Map();
  for (let i = 0; i < d.length; i += 4) {
    const k = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let bestK = 0, bestC = -1;
  counts.forEach((c, k) => { if (c > bestC) { bestC = c; bestK = k; } });
  const bg = [((bestK >> 8) & 15) * 16 + 8, ((bestK >> 4) & 15) * 16 + 8, (bestK & 15) * 16 + 8];
  const bgLum = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
  const target = hexToRgb(hex);
  const tLum = Math.max(1, 0.299 * target[0] + 0.587 * target[1] + 0.114 * target[2]);

  const rr = Math.max(0, Math.min(radiusPx || 0, Math.min(w, h) / 2));
  const inRound = (px, py) => {
    if (rr <= 0.5) return true;
    const cx = Math.min(Math.max(px, rr), w - rr);
    const cy = Math.min(Math.max(py, rr), h - rr);
    const dx = px - cx, dy = py - cy;
    return dx * dx + dy * dy <= rr * rr;
  };
  for (let i = 0; i < d.length; i += 4) {
    const px = (i / 4) % w, py = Math.floor((i / 4) / w);
    if (!inRound(px, py)) continue;
    const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const dist = Math.abs(l - bgLum);
    // 离底色足够近 → 认为属于背景，按亮度比例映射到目标色；否则视为墨迹，保留
    if (dist < Math.max(26, bgLum * 0.28)) {
      const k = Math.min(1.6, l / Math.max(1, bgLum));
      d[i] = Math.min(255, target[0] * k);
      d[i + 1] = Math.min(255, target[1] * k);
      d[i + 2] = Math.min(255, target[2] * k);
    }
  }
  ctx.putImageData(img, x0, y0);
}

/** 马赛克 */
function mosaicRect(ctx, r, block) {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(W, Math.ceil(r.x + r.w)), y1 = Math.min(H, Math.ceil(r.y + r.h));
  const w = x1 - x0, h = y1 - y0;
  if (w < 2 || h < 2) return;
  const b = Math.max(4, Math.round(block || 12));
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(w / b));
  small.height = Math.max(1, Math.round(h / b));
  const sctx = small.getContext('2d');
  sctx.imageSmoothingEnabled = true;
  sctx.drawImage(ctx.canvas, x0, y0, w, h, 0, 0, small.width, small.height);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(small, 0, 0, small.width, small.height, x0, y0, w, h);
  ctx.restore();
}

/** 贴图（等比裁切铺满），支持圆角 */
function pasteImageRect(ctx, r, op) {
  if (!op.image) return;
  const x0 = r.x, y0 = r.y, w = r.w, h = r.h;
  const iw = op.image.naturalWidth || op.image.width;
  const ih = op.image.naturalHeight || op.image.height;
  if (!iw || !ih) return;
  const scale = Math.max(w / iw, h / ih);          // cover
  const dw = iw * scale, dh = ih * scale;
  const dx = x0 - (dw - w) / 2, dy = y0 - (dh - h) / 2;

  ctx.save();
  const radius = Math.min(op.radius || 0, Math.min(w, h) / 2);
  if (radius > 0.5) {
    const p = new Path2D();
    p.moveTo(x0 + radius, y0);
    p.lineTo(x0 + w - radius, y0);
    p.quadraticCurveTo(x0 + w, y0, x0 + w, y0 + radius);
    p.lineTo(x0 + w, y0 + h - radius);
    p.quadraticCurveTo(x0 + w, y0 + h, x0 + w - radius, y0 + h);
    p.lineTo(x0 + radius, y0 + h);
    p.quadraticCurveTo(x0, y0 + h, x0, y0 + h - radius);
    p.lineTo(x0, y0 + radius);
    p.quadraticCurveTo(x0, y0, x0 + radius, y0);
    p.closePath();
    ctx.clip(p);
  } else {
    ctx.beginPath();
    ctx.rect(x0, y0, w, h);
    ctx.clip();
  }
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(op.image, dx, dy, dw, dh);
  ctx.restore();
}

/** 把区域操作画到目标 ctx 上（s = 输出宽度 / 原图宽度） */
function drawRegions(ctx, s) {
  if (!S.ops.length) return;
  for (const op of S.ops) {
    const r = {
      x: op.rect.x0 * s, y: op.rect.y0 * s,
      w: (op.rect.x1 - op.rect.x0) * s, h: (op.rect.y1 - op.rect.y0) * s
    };
    if (r.w < 1 || r.h < 1) continue;
    if (op.type === 'erase') rebuildRect(ctx, r);
    else if (op.type === 'fill') {
      ctx.fillStyle = op.color || '#ffffff';
      const rr = Math.max(0, Math.min(op.radius || 0, Math.min(r.w, r.h) / 2));
      if (rr > 0.5) {
        ctx.save(); ctx.beginPath();
        if (ctx.roundRect) { ctx.roundRect(r.x, r.y, r.w, r.h, rr); } else { ctx.rect(r.x, r.y, r.w, r.h); }
        ctx.fill(); ctx.restore();
      } else {
        ctx.fillRect(r.x, r.y, r.w, r.h);
      }
    }
    else if (op.type === 'colorize') colorizeRect(ctx, r, op.color || '#ffffff', (op.radius || 0) * s);
    else if (op.type === 'mosaic') mosaicRect(ctx, r, op.block);
    else if (op.type === 'image') pasteImageRect(ctx, r, op);
    else if (op.type === 'pixel' && op.pixels) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.w, r.h);
      ctx.clip();
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(op.pixels, r.x, r.y, r.w, r.h);
      ctx.restore();
    }
  }
}

function drawComposite(ctx, outW, outH) {
  const s = outW / S.nat.w;
  ctx.clearRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(S.baseCanvas, 0, 0, outW, outH);
  if (S.showOriginal) return;
  drawRegions(ctx, s);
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
  // ops 里可能有 canvas 引用，不能 JSON 序列化，用浅拷贝（引用的画布本身不可变）
  return { lines: S.lines.map((l) => Object.assign({}, l)), ops: S.ops.map((o) => Object.assign({}, o)) };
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
  // 截图里的界面文字不会比 Regular 更细：权重下限锁 400，避免度量噪声把字重判成"细"
  const w = Math.max(400, fit.weight);
  ln.weight = w;
  ln.origWeight = w;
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
  if (!prev || !prev.lines) return;
  S.lines = prev.lines;
  S.ops = prev.ops || [];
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

/** 服务器高精度识别（RapidOCR）。失败由调用方回退到本地引擎。 */
async function serverOcrLines() {
  const blob = await new Promise((res) => S.baseCanvas.toBlob(res, 'image/png'));
  if (!blob) throw new Error('图片编码失败');
  const resp = await fetch('./ocr', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: blob
  });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const data = await resp.json();
  const raw = Array.isArray(data.lines) ? data.lines : [];
  const out = [];
  for (const it of raw) {
    const rect = { x0: it.x0, y0: it.y0, x1: it.x1, y1: it.y1 };
    if (!(rect.x1 > rect.x0 && rect.y1 > rect.y0)) continue;
    const text = String(it.text || '').trim();
    if (!text) continue;
    const col = sampleLine(rect.x0, rect.y0, rect.x1, rect.y1);
    const size = fitSizeWidth(text, rect.x1 - rect.x0, rect.y1 - rect.y0);
    out.push({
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
      rect: rect,
      dx: 0,
      dy: 0,
      deleted: false,
      fitted: false,
      userAdded: false,
      cov: col.cov,
      score: it.score
    });
  }
  out.sort((a, b) => a.rect.y0 - b.rect.y0 || a.rect.x0 - b.rect.x0);
  return out;
}

async function runOCR() {
  if (!S.baseCanvas) return;
  busy(true, '准备识别…', 0.02);
  let viaServer = false;
  try {
    if (S.useServerOcr) {
      busy(true, '高精度识别中…（服务器）', 0.35);
      const t0 = performance.now();
      try {
        const lines = await serverOcrLines();
        S.lines = lines;
        viaServer = true;
        toast('高精度识别完成：' + lines.length + ' 段，' + Math.round(performance.now() - t0) + 'ms');
      } catch (err) {
        console.warn('[ocr] server failed:', err);
        toast('服务器识别不可用，已切回本地引擎');
      }
    }

    if (!viaServer) {
      const pre = preprocessForOCR(S.baseCanvas);
      const worker = await getWorker();

      // 两轮识别取并集：单通道一定会漏——实测 PSM 6 会整段丢掉"超大号金额"，
      // PSM 3 反过来会把"支付停车费"读成 SUF。两个都要。
      const passes = [
        { psm: '3', label: '识别中…（第一遍：细分词框）', p: 0.15 },
        { psm: '6', label: '识别中…（第二遍：补漏）', p: 0.55 }
      ];
      let linesResult = null;
      for (const pass of passes) {
        busy(true, pass.label, pass.p);
        await worker.setParameters({ tessedit_pageseg_mode: pass.psm, preserve_interword_spaces: '1' });
        const res = await worker.recognize(pre.canvas);
        const words = extractWords(res.data).map((w) => ({
          text: w.text,
          conf: typeof w.confidence === 'number' ? w.confidence : 50,
          bbox: {
            x0: w.bbox.x0 / pre.k, x1: w.bbox.x1 / pre.k,
            y0: w.bbox.y0 / pre.k, y1: w.bbox.y1 / pre.k
          }
        }));
        const lines = buildLines(words);
        linesResult = linesResult ? unionLines(linesResult, lines) : lines;
      }
      S.lines = linesResult || [];
    }

    // 把"标签+取值"被合成一条的段尽量拆开（拆分后改取值不会碰到标签）
    if (S.lines.length) {
      const split = [];
      let budget = 14;
      for (const ln of S.lines) {
        if (budget > 0) {
          const parts = splitMergedSegment(ln);
          if (parts.length > 1) budget--;
          split.push(...parts);
        } else {
          split.push(ln);
        }
      }
      S.lines = split;
    }

    S.sel = -1;
    $('sheet').hidden = true;
    if (!S.lines.length) {
      toast('没识别到文字，换一张更清晰的图，或放大后再试');
    } else if (!viaServer) {
      toast('识别到 ' + S.lines.length + ' 段，点任意一段开始改');
    }
    $('subtitle').textContent = S.lines.length
      ? (S.lines.length + ' 段 · ' + (viaServer ? '高精度' : '本地'))
      : '未识别到文字';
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
  },
  /** 样式保真自检：把所有行按「原文字、原字号、原字重、原颜色」重绘一遍，
   *  再与原图逐像素比较。差值越小，说明重绘样式越贴近原图。 */
  fidelityCheck: function () {
    return new Promise(function (resolve) {
      const W = S.nat.w, H = S.nat.h;
      const a = document.createElement('canvas');
      a.width = W; a.height = H;
      a.getContext('2d', { willReadFrequently: true }).drawImage(S.baseCanvas, 0, 0);

      S.lines.forEach(function (l) { l.force = true; });
      const b = document.createElement('canvas');
      b.width = W; b.height = H;
      const bctx = b.getContext('2d', { willReadFrequently: true });
      drawComposite(bctx, W, H);
      S.lines.forEach(function (l) { delete l.force; });

      const da = a.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
      const db = bctx.getImageData(0, 0, W, H).data;
      let sum = 0, max = 0, over8 = 0, over24 = 0;
      for (let i = 0; i < da.length; i += 4) {
        const d = Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2]));
        sum += d;
        if (d > max) max = d;
        if (d > 8) over8++;
        if (d > 24) over24++;
      }
      const n = W * H;
      resolve({ mean: Math.round((sum / n) * 100) / 100, max: max, over8: over8, over24: over24, pixels: n, lines: S.lines.length });
    });
  }
};

/* ---------------- 识别引擎切换（本地 / 服务器高精度） ---------------- */
(function __ocrModeInit() {
  const btn = $('ocrModeBtn');
  if (!btn) return;
  const sync = () => {
    btn.textContent = S.useServerOcr ? '高精度' : '本地';
    btn.classList.toggle('on', S.useServerOcr);
    btn.title = S.useServerOcr ? '当前：服务器高精度识别' : '当前：本地离线识别';
  };
  sync();
  btn.addEventListener('click', () => {
    S.useServerOcr = !S.useServerOcr;
    try { localStorage.setItem('snaptext.serverOcr', S.useServerOcr ? '1' : '0'); } catch (e) {}
    sync();
    if (S.lines.length) {
      toast(S.useServerOcr ? '已切到高精度，点「重新识别」生效' : '已切到本地识别，点「重新识别」生效');
    } else {
      toast(S.useServerOcr ? '已切到高精度：图片会上传到你自己的服务器识别' : '已切到本地：完全离线');
    }
  });
})();

/* ==================== 区域编辑 UI ==================== */
(function __regionUIInit() {
  const modeBtn = $('modeBtn');
  const selLayer = $('selLayer');
  const bar = $('regionBar');
  const hits = $('hits');
  if (!modeBtn || !selLayer || !bar) return;

  let box = null;
  let drag = null;

  function ensureBox() {
    if (box) return box;
    box = document.createElement('div');
    box.className = 'selBox';
    ['nw', 'ne', 'sw', 'se'].forEach((c) => {
      const hd = document.createElement('div');
      hd.className = 'h';
      hd.dataset.corner = c;
      box.appendChild(hd);
    });
    selLayer.appendChild(box);
    return box;
  }

  function toImage(ev) {
    const rect = view.getBoundingClientRect();
    const sc = S.scale || 1;
    return {
      x: Math.max(0, Math.min(S.nat.w, (ev.clientX - rect.left) / sc)),
      y: Math.max(0, Math.min(S.nat.h, (ev.clientY - rect.top) / sc))
    };
  }

  function normalize(r) {
    const x0 = Math.max(0, Math.min(r.x0, r.x1));
    const x1 = Math.min(S.nat.w, Math.max(r.x0, r.x1));
    const y0 = Math.max(0, Math.min(r.y0, r.y1));
    const y1 = Math.min(S.nat.h, Math.max(r.y0, r.y1));
    return { x0: x0, y0: y0, x1: x1, y1: y1 };
  }

  function paintBox() {
    const el = ensureBox();
    if (!S.region) { el.style.display = 'none'; return; }
    const sc = S.scale || 1;
    const r = S.region;
    el.style.display = 'block';
    el.style.left = (Math.min(r.x0, r.x1) * sc) + 'px';
    el.style.top = (Math.min(r.y0, r.y1) * sc) + 'px';
    el.style.width = Math.max(1, Math.abs(r.x1 - r.x0) * sc) + 'px';
    el.style.height = Math.max(1, Math.abs(r.y1 - r.y0) * sc) + 'px';
    const w = Math.abs(r.x1 - r.x0), h = Math.abs(r.y1 - r.y0);
    $('selInfo').textContent = (w > 2 && h > 2)
      ? ('选区 ' + Math.round(w) + '×' + Math.round(h) + ' px（原图坐标）')
      : '拖出要修改的区域';
  }

  function enterRegion() {
    S.mode = 'region';
    S.region = null;
    modeBtn.textContent = '区域';
    modeBtn.classList.add('on');
    selLayer.hidden = false;
    bar.hidden = false;
    $('sheet').hidden = true;
    hits.style.display = 'none';
    paintBox();
    toast('拖出要修改的区域（图标 / 气泡 / 背景都能选）');
  }

  function exitRegion() {
    S.mode = 'text';
    S.region = null;
    modeBtn.textContent = '文字';
    modeBtn.classList.remove('on');
    selLayer.hidden = true;
    bar.hidden = true;
    hits.style.display = '';
    if (box) box.style.display = 'none';
    layoutHits();
    renderView();
  }

  modeBtn.addEventListener('click', () => {
    if (S.mode === 'region') exitRegion(); else enterRegion();
  });

  selLayer.addEventListener('pointerdown', (ev) => {
    if (!S.baseCanvas) return;
    const p = toImage(ev);
    const corner = ev.target && ev.target.dataset ? ev.target.dataset.corner : null;
    if (corner && S.region) {
      drag = { mode: 'resize', corner: corner, base: Object.assign({}, S.region) };
    } else if (S.region && p.x >= Math.min(S.region.x0, S.region.x1) &&
               p.x <= Math.max(S.region.x0, S.region.x1) &&
               p.y >= Math.min(S.region.y0, S.region.y1) &&
               p.y <= Math.max(S.region.y0, S.region.y1)) {
      drag = { mode: 'move', start: p, base: Object.assign({}, S.region) };
    } else {
      drag = { mode: 'new', start: p };
      S.regionRadius = 0;
      S.region = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    }
    try { selLayer.setPointerCapture(ev.pointerId); } catch (e) {}
    ev.preventDefault();
    paintBox();
  });

  selLayer.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const p = toImage(ev);
    if (drag.mode === 'new') {
      S.region = normalize({ x0: drag.start.x, y0: drag.start.y, x1: p.x, y1: p.y });
    } else if (drag.mode === 'move') {
      const dx = p.x - drag.start.x;
      const dy = p.y - drag.start.y;
      const b = drag.base;
      const w = b.x1 - b.x0, h = b.y1 - b.y0;
      let nx = Math.max(0, Math.min(S.nat.w - w, b.x0 + dx));
      let ny = Math.max(0, Math.min(S.nat.h - h, b.y0 + dy));
      S.region = { x0: nx, y0: ny, x1: nx + w, y1: ny + h };
    } else if (drag.mode === 'resize') {
      const b = Object.assign({}, drag.base);
      if (drag.corner.indexOf('n') >= 0) b.y0 = p.y;
      if (drag.corner.indexOf('s') >= 0) b.y1 = p.y;
      if (drag.corner.indexOf('w') >= 0) b.x0 = p.x;
      if (drag.corner.indexOf('e') >= 0) b.x1 = p.x;
      S.region = normalize(b);
    }
    paintBox();
    ev.preventDefault();
  });

  ['pointerup', 'pointercancel'].forEach((e) =>
    selLayer.addEventListener(e, () => { drag = null; }));

  function needRegion() {
    const r = S.region;
    if (!r) { toast('先拖出一个区域'); return false; }
    if (Math.abs(r.x1 - r.x0) < 4 || Math.abs(r.y1 - r.y0) < 4) { toast('选区太小了'); return false; }
    return true;
  }

  function addOp(op) {
    pushHistory();
    S.ops.push(op);
    renderView();
  }

  $('rErase').addEventListener('click', () => {
    if (!needRegion()) return;
    addOp({ type: 'erase', rect: Object.assign({}, S.region) });
    toast('已擦除并用周围背景重填');
  });

  $('rFill').addEventListener('click', () => {
    if (!needRegion()) return;
    addOp({ type: 'fill', rect: Object.assign({}, S.region), radius: S.regionRadius || 0, color: $('rColor').value });
    toast('已填充颜色');
  });

  $('rColorize').addEventListener('click', () => {
    if (!needRegion()) return;
    addOp({ type: 'colorize', rect: Object.assign({}, S.region), radius: S.regionRadius || 0, color: $('rColor').value });
    toast('已换底色（文字/线条保留）');
  });

  $('rMosaic').addEventListener('click', () => {
    if (!needRegion()) return;
    addOp({ type: 'mosaic', rect: Object.assign({}, S.region), block: 12 });
    toast('已打码');
  });

  $('rCopy').addEventListener('click', () => {
    if (!needRegion()) return;
    const r = S.region;
    const W = Math.round(Math.abs(r.x1 - r.x0));
    const H = Math.round(Math.abs(r.y1 - r.y0));
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    // 从"当前合成结果"里取样（含已有修改）
    const full = document.createElement('canvas');
    full.width = S.nat.w; full.height = S.nat.h;
    drawComposite(full.getContext('2d', { willReadFrequently: true }), S.nat.w, S.nat.h);
    ctx.drawImage(full, Math.min(r.x0, r.x1), Math.min(r.y0, r.y1), W, H, 0, 0, W, H);
    S.clip = c;
    toast('已复制 ' + W + '×' + H + ' 的区域');
  });

  $('rPaste').addEventListener('click', () => {
    if (!S.clip) { toast('先复制一块区域'); return; }
    if (!needRegion()) return;
    addOp({ type: 'pixel', rect: Object.assign({}, S.region), pixels: S.clip });
    toast('已粘贴到选区');
  });

  $('rImage').addEventListener('click', () => {
    if (!needRegion()) return;
    $('imgFile').click();
  });

  $('imgFile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const r = S.region;
        const radius = (parseFloat($('rRadius').value) || 0) / 100 * Math.min(Math.abs(r.x1 - r.x0), Math.abs(r.y1 - r.y0));
        addOp({ type: 'image', rect: Object.assign({}, r), image: img, radius: radius });
        toast('已贴入图片（等比铺满）');
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(f);
    e.target.value = '';
  });

  $('rUndoOp').addEventListener('click', () => {
    if (!S.ops.length) { toast('没有可撤销的区域操作'); return; }
    pushHistory();
    S.ops.pop();
    renderView();
    toast('已撤销上一步区域操作');
  });

  /* ---- 自动元素：服务器端检测色块/气泡/图标，点一下即选中 ---- */
  function renderElChips(list) {
    const wrap = $('elList');
    wrap.innerHTML = '';
    if (!list.length) { wrap.style.display = 'none'; return; }
    list.forEach((el, i) => {
      const b = document.createElement('button');
      b.className = 'tool';
      const w = el.x1 - el.x0, h = el.y1 - el.y0;
      const col = 'rgb(' + el.color[0] + ',' + el.color[1] + ',' + el.color[2] + ')';
      b.style.flex = '0 0 auto';
      b.style.padding = '7px 10px';
      b.innerHTML = '<span style="display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;' +
                    'background:' + col + ';border:1px solid rgba(255,255,255,.3);"></span>' +
                    w + '×' + h;
      b.title = (el.kind === 'shape' ? '色块/气泡' : '图标/图片') + ' 圆角≈' + el.radius + 'px';
      b.addEventListener('click', () => {
        S.region = { x0: el.x0, y0: el.y0, x1: el.x1, y1: el.y1 };
        S.regionRadius = el.radius || 0;
        const pct = Math.round((el.radius || 0) / Math.max(1, Math.min(w, h)) * 100);
        $('rRadius').value = Math.max(0, Math.min(60, pct));
        paintBox();
        toast('已选中 ' + w + '×' + h + ' 的' + (el.kind === 'shape' ? '色块/气泡' : '图标/图片'));
      });
      wrap.appendChild(b);
    });
    wrap.style.display = 'flex';
  }

  $('rAuto').addEventListener('click', async () => {
    if (!S.baseCanvas) { toast('先选一张截图'); return; }
    busy(true, '正在识别图中的元素…', 0.4);
    try {
      const blob = await new Promise((r) => S.baseCanvas.toBlob(r, 'image/png'));
      const resp = await fetch('./elements', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: blob });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      const list = Array.isArray(data.elements) ? data.elements : [];
      renderElChips(list);
      toast(list.length ? ('找到 ' + list.length + ' 个元素，点标签选中') : '没找到明显的色块/图标');
    } catch (e) {
      console.warn('[elements]', e);
      toast('元素识别不可用（需要高精度服务在线）');
    }
    busy(false);
  });

  $('rClear').addEventListener('click', () => {
    S.region = null;
    paintBox();
  });

  $('rDone').addEventListener('click', exitRegion);

  window.addEventListener('resize', () => { if (S.mode === 'region') paintBox(); });
})();
