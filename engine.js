/*!
 * 清印 ClearMark · 本地图像修复引擎
 * 依赖同目录下的 OpenCV.js（assets/vendor/opencv.js）
 *
 * 设计原则：
 * 1. 去水印只在遮罩内进行，遮罩外的像素直接沿用底图像素，不做整图重绘、滤镜或压缩。
 * 2. 自动识别采用多尺度形态学顶帽/黑帽响应 + 连通域聚类（角标近邻聚合、文字行聚类），偏保守，误检可由用户擦除。
 */
(function (global) {
  'use strict';

  let cvInstance = null;
  let initPromise = null;

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function odd(n) {
    n = Math.max(3, Math.round(n));
    return n % 2 === 0 ? n + 1 : n;
  }

  function median(values) {
    if (!values.length) return 0;
    const arr = values.slice().sort(function (a, b) { return a - b; });
    const mid = arr.length >> 1;
    return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
  }

  function toError(err) {
    if (err instanceof Error) return err;
    return new Error('图像引擎运行异常（错误码 ' + String(err) + '）');
  }

  // 注意：运行时未初始化完成前调用 new cv.Mat() 会阻塞主线程，
  // 必须通过 OpenCV.js 自带的 Module.then() 等待 calledRun 后再使用。
  // 注意：OpenCV.js 的 Module 本身是 thenable（带 then 方法），
  // 若把它作为 Promise 的 resolve 值会触发无限 thenable 同化，卡死主线程，
  // 因此这里 Promise 只返回 true，实例保存在闭包变量 cvInstance 中。
  function waitForOpenCV(timeoutMs) {
    timeoutMs = timeoutMs || 45000;
    if (cvInstance) return Promise.resolve(true);
    if (initPromise) return initPromise;

    initPromise = new Promise(function (resolve, reject) {
      let settled = false;
      const timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        initPromise = null;
        reject(new Error('本地修复引擎加载超时，请刷新页面重试'));
      }, timeoutMs);

      function finishWith(candidate) {
        if (settled) return;
        if (!candidate || !candidate.Mat) return;
        settled = true;
        clearTimeout(timer);
        cvInstance = candidate;
        resolve(true);
      }

      function attach() {
        if (settled) return;
        const candidate = global.cv;
        if (!candidate) {
          setTimeout(attach, 60);
          return;
        }
        if (typeof candidate.then === 'function') {
          try {
            candidate.then(function (mod) { finishWith(mod || candidate); });
          } catch (e) {
            setTimeout(attach, 80);
          }
        } else if (candidate.Mat) {
          finishWith(candidate);
        } else {
          setTimeout(attach, 80);
        }
      }

      attach();
    });

    return initPromise;
  }

  function init() {
    return waitForOpenCV();
  }

  function isReady() {
    return !!cvInstance;
  }

  function buildZones(scope, W, H, box) {
    function rect(fx0, fy0, fx1, fy1, kind, name) {
      return {
        x0: clamp(Math.round(fx0 * W), 0, W),
        y0: clamp(Math.round(fy0 * H), 0, H),
        x1: clamp(Math.round(fx1 * W), 0, W),
        y1: clamp(Math.round(fy1 * H), 0, H),
        kind: kind,
        name: name
      };
    }

    if (scope === 'box' && box) {
      const x0 = clamp(Math.floor(Math.min(box.x0, box.x1)), 0, W - 1);
      const y0 = clamp(Math.floor(Math.min(box.y0, box.y1)), 0, H - 1);
      const x1 = clamp(Math.ceil(Math.max(box.x0, box.x1)), x0 + 1, W);
      const y1 = clamp(Math.ceil(Math.max(box.y0, box.y1)), y0 + 1, H);
      return [{ x0: x0, y0: y0, x1: x1, y1: y1, kind: 'box', name: '框选区域' }];
    }

    switch (scope) {
      case 'bottom-left':
        // 同一角落按“文字行”与“紧凑角标”两种方式各判定一次，重叠时文字行结果优先
        return [rect(0, 0.84, 0.34, 1, 'corner', '左下角'), rect(0, 0.84, 0.34, 1, 'bottom', '左下角')];
      case 'bottom-right':
        return [rect(0.66, 0.84, 1, 1, 'corner', '右下角'), rect(0.66, 0.84, 1, 1, 'bottom', '右下角')];
      case 'bottom-center':
        return [rect(0.2, 0.70, 0.8, 1, 'center', '底部居中')];
      case 'bottom':
        return [rect(0, 0.68, 1, 1, 'bottom', '底部区域')];
      case 'center':
        return [rect(0.12, 0.18, 0.88, 0.82, 'center', '画面中间')];
      case 'auto':
      default:
        // 底部文字带 + 两个下角（角标）+ 画面中间文字带
        return [
          rect(0, 0.72, 1, 1, 'bottom', '底部区域'),
          rect(0, 0.84, 0.34, 1, 'corner', '左下角'),
          rect(0.66, 0.84, 1, 1, 'corner', '右下角'),
          rect(0.14, 0.20, 0.86, 0.80, 'center', '画面中间')
        ];
    }
  }

  function groupComponents(comps, sameFn) {
    const n = comps.length;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    function find(a) {
      while (parent[a] !== a) {
        parent[a] = parent[parent[a]];
        a = parent[a];
      }
      return a;
    }
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (!sameFn(comps[i], comps[j])) continue;
        const ra = find(i), rb = find(j);
        if (ra !== rb) parent[rb] = ra;
      }
    }
    const map = new Map();
    for (let i = 0; i < n; i++) {
      const root = find(i);
      if (!map.has(root)) map.set(root, []);
      map.get(root).push(comps[i]);
    }
    const groups = [];
    map.forEach(function (g) { groups.push(g); });
    return groups;
  }

  function analyzeZone(candData, W, H, zone, cfg) {
    const zw = zone.x1 - zone.x0;
    const zh = zone.y1 - zone.y0;
    const empty = { mask: new Uint8Array(W * H), clusters: [], count: 0, fallback: false };
    if (zw <= 2 || zh <= 2) return empty;

    const visited = new Uint8Array(zw * zh);
    const raw = [];

    // 8 邻域连通域提取
    for (let y = zone.y0; y < zone.y1; y++) {
      for (let x = zone.x0; x < zone.x1; x++) {
        const li = (y - zone.y0) * zw + (x - zone.x0);
        if (visited[li] || !candData[y * W + x]) continue;
        const pixels = [];
        const stack = [y * W + x];
        visited[li] = 1;
        let minX = x, maxX = x, minY = y, maxY = y;

        while (stack.length) {
          const idx = stack.pop();
          const cy = (idx / W) | 0;
          const cx = idx - cy * W;
          pixels.push(idx);
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          for (let dy = -1; dy <= 1; dy++) {
            const ny = cy + dy;
            if (ny < zone.y0 || ny >= zone.y1) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (!dx && !dy) continue;
              const nx = cx + dx;
              if (nx < zone.x0 || nx >= zone.x1) continue;
              const ni = (ny - zone.y0) * zw + (nx - zone.x0);
              if (visited[ni] || !candData[ny * W + nx]) continue;
              visited[ni] = 1;
              stack.push(ny * W + nx);
            }
          }
        }

        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        raw.push({
          pixels: pixels,
          area: pixels.length,
          x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1,
          w: bw, h: bh,
          cx: (minX + maxX + 1) / 2,
          cy: (minY + maxY + 1) / 2
        });
      }
    }

    const zoneArea = zw * zh;
    const out = new Uint8Array(W * H);
    const clusterList = [];
    let count = 0;
    let fallback = false;

    function selectComp(c) {
      for (let k = 0; k < c.pixels.length; k++) {
        const idx = c.pixels[k];
        if (!out[idx]) {
          out[idx] = 255;
          count++;
        }
      }
    }

    function selectRect(rx0, ry0, rx1, ry1) {
      const ax0 = Math.max(0, rx0 - 2);
      const ay0 = Math.max(0, ry0 - 2);
      const ax1 = Math.min(W, rx1 + 2);
      const ay1 = Math.min(H, ry1 + 2);
      for (let y = ay0; y < ay1; y++) {
        const row = y * W;
        for (let x = ax0; x < ax1; x++) {
          const idx = row + x;
          if (!out[idx]) {
            out[idx] = 255;
            count++;
          }
        }
      }
    }

    // 收集一簇水印的真实笔画像素：簇内各连通域像素，加上行带延伸段（核心框之外）里补回的字形像素。
    // 只修这些像素而不是整块外接矩形，能避免把水印周围大片正常背景一起抹平。
    function clusterPixels(comps, ex0, ex1, cx0, cx1, by0, by1) {
      const list = [];
      const lx0 = Math.max(0, Math.min(ex0, cx0));
      const rx1 = Math.min(W, Math.max(ex1, cx1));
      for (let i = 0; i < comps.length; i++) {
        const px = comps[i].pixels;
        for (let k = 0; k < px.length; k++) {
          const idx = px[k];
          const y = (idx / W) | 0;
          const x = idx - y * W;
          // 只取落在水印行带与横向范围内的笔画像素，聚类时并入的外围亮块（如山脊高光）不参与修复
          if (y >= by0 && y < by1 && x >= lx0 && x < rx1) list.push(idx);
        }
      }
      for (let y = by0; y < by1; y++) {
        const row = y * W;
        for (let x = lx0; x < cx0; x++) if (candData[row + x]) list.push(row + x);
        for (let x = cx1; x < rx1; x++) if (candData[row + x]) list.push(row + x);
      }
      return list;
    }

    if (cfg.isBox) {
      const keptBox = [];
      let keptArea = 0;
      for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (c.area < Math.max(3, cfg.minArea - 4)) continue;
        keptBox.push(c);
        keptArea += c.area;
      }
      // 框内检测到的水印像素极少时，退化为整框覆盖，保证框选工具始终有效
      if (keptBox.length && keptArea >= Math.max(8, 0.004 * zoneArea)) {
        for (let i = 0; i < keptBox.length; i++) selectComp(keptBox[i]);
      } else {
        fallback = true;
        for (let y = zone.y0; y < zone.y1; y++) {
          for (let x = zone.x0; x < zone.x1; x++) {
            const idx = y * W + x;
            if (!out[idx]) {
              out[idx] = 255;
              count++;
            }
          }
        }
      }
      return { mask: out, clusters: clusterList, count: count, fallback: fallback };
    }

    // 单个连通域过滤：过大、过长的通常是自然景物而非文字/标识笔画
    const compMaxArea = zone.kind === 'corner' ? 0.05 * zoneArea : 0.012 * W * H;
    const kept = [];
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (c.area < cfg.minArea) continue;
      if (c.area > compMaxArea) continue;
      if (c.w > 0.42 * W || c.h > 0.2 * H) continue;
      kept.push(c);
    }

    // 汇总一簇连通域的统计信息，并挑出“核心部件”：
    // 与中位字高、中位行中线一致的连通域，视为水印本体笔画；
    // 聚类时顺带并入的孤立小块（背景亮点、粘连的景物）不参与外接框计算。
    function summarize(comps) {
      let gx0 = Infinity, gy0 = Infinity, gx1 = -Infinity, gy1 = -Infinity, area = 0;
      const heights = [];
      const cys = [];
      for (let i = 0; i < comps.length; i++) {
        const c = comps[i];
        if (c.x0 < gx0) gx0 = c.x0;
        if (c.y0 < gy0) gy0 = c.y0;
        if (c.x1 > gx1) gx1 = c.x1;
        if (c.y1 > gy1) gy1 = c.y1;
        area += c.area;
        heights.push(c.h);
        cys.push(c.cy);
      }
      const gn = comps.length;
      const medH = median(heights);
      const medCy = median(cys);
      let aligned = 0;
      let similarH = 0;
      let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, coreArea = 0, coreCount = 0;
      for (let i = 0; i < comps.length; i++) {
        const c = comps[i];
        if (Math.abs(c.cy - medCy) <= Math.max(0.55 * medH, 0.5 * c.h) && c.h >= 0.28 * medH && c.h <= 3.4 * medH) aligned++;
        if (c.h >= 0.5 * medH && c.h <= 2.0 * medH) similarH++;
        if (c.h >= 0.45 * medH && c.h <= 2.2 * medH && Math.abs(c.cy - medCy) <= 0.35 * medH &&
          c.area >= 0.27 * c.w * c.h) {
          coreCount++;
          coreArea += c.area;
          if (c.x0 < cx0) cx0 = c.x0;
          if (c.y0 < cy0) cy0 = c.y0;
          if (c.x1 > cx1) cx1 = c.x1;
          if (c.y1 > cy1) cy1 = c.y1;
        }
      }
      return {
        gn: gn, gx0: gx0, gy0: gy0, gx1: gx1, gy1: gy1, area: area,
        gw: gx1 - gx0, gh: gy1 - gy0,
        medH: medH, medCy: medCy,
        alignRatio: gn ? aligned / gn : 0,
        hSpread: gn ? similarH / gn : 0,
        coreCount: coreCount, coreArea: coreArea,
        cx0: cx0, cy0: cy0, cx1: cx1, cy1: cy1,
        coreW: coreCount ? cx1 - cx0 : 0,
        coreH: coreCount ? cy1 - cy0 : 0
      };
    }

    // 在 [by0, by1) 行带内沿水平方向延伸外接框：
    // 小字水印常与背景纹理粘连导致部分笔画丢失，按列墨迹把整条文字带补齐。
    function bandExtend(x0, x1, by0, by1, maxExt, minGap) {
      const h = by1 - by0;
      // 文字列墨迹通常占行带高度的三成以上；低于该密度视为背景纹理，不作为延伸依据
      const colMin = Math.max(2, Math.round(0.32 * h));
      // 字母间距与行高成正比（约半倍字高），行带越高能容忍的列间空隙越大
      const gapTol = Math.max(4, Math.round(0.28 * h), minGap || 0);
      let rx = x1, gap = 0;
      const rEnd = Math.min(W - 1, x1 + maxExt);
      for (let x = x1; x < rEnd; x++) {
        let c = 0;
        for (let y = by0; y < by1; y++) if (candData[y * W + x]) c++;
        if (c >= colMin) {
          rx = x + 1;
          gap = 0;
        } else if (++gap > gapTol) {
          break;
        }
      }
      let lx = x0;
      gap = 0;
      const lEnd = Math.max(0, x0 - maxExt);
      for (let x = x0 - 1; x >= lEnd; x--) {
        let c = 0;
        for (let y = by0; y < by1; y++) if (candData[y * W + x]) c++;
        if (c >= colMin) {
          lx = x;
          gap = 0;
        } else if (++gap > gapTol) {
          break;
        }
      }
      return { x0: lx, x1: rx };
    }

    // 角标 / 紧凑标识
    if (zone.kind === 'corner') {
      const gapXLimit = 0.05 * W;
      const gapYLimit = 0.016 * H;
      const groups = groupComponents(kept, function (a, b) {
        const gapX = Math.max(a.x0 - b.x1, b.x0 - a.x1, 0);
        if (gapX > gapXLimit) return false;
        const gapY = Math.max(a.y0 - b.y1, b.y0 - a.y1, 0);
        if (gapY > gapYLimit) return false;
        const maxH = Math.max(a.h, b.h);
        const minH = Math.min(a.h, b.h);
        // 高度差过大的（如树叶与光斑）不合并
        return minH / maxH >= 0.35;
      });

      for (let g = 0; g < groups.length; g++) {
        const s = summarize(groups[g]);
        const spanW = s.coreW / W;
        const spanH = s.coreH / H;
        const density = s.coreArea / (s.coreW * s.coreH + 1);
        const touchesTop = s.coreCount > 0 && s.cy0 <= zone.y0 + 1;
        // 紧贴图片最底边的内容多是岸边倒影/暗部结构；角标水印通常会留出几个像素的下边距
        const touchesBottom = s.cy1 >= H - Math.max(2, Math.round(0.005 * H));
        let ok = false;
        let kind = '';
        if (s.coreCount >= 2) {
          ok = !touchesTop && !touchesBottom && s.alignRatio >= 0.62 && s.hSpread >= 0.5 &&
            spanW >= 0.022 && spanW <= 0.48 &&
            spanH >= 0.01 && spanH <= 0.11 &&
            s.coreW >= 2.2 * s.coreH &&
            s.coreArea >= Math.max(cfg.minArea * 3, 40) &&
            density >= 0.24 && density <= 0.75;
          kind = ok ? 'logo' : '';
        } else if (s.coreCount === 1) {
          ok = !touchesTop && !touchesBottom &&
            spanW >= 0.018 && spanW <= 0.48 &&
            spanH >= 0.01 && spanH <= 0.11 &&
            s.coreW >= 2.0 * s.coreH &&
            s.coreArea >= Math.max(cfg.minArea * 4, 80) &&
            density >= 0.32 && density <= 0.85;
          kind = ok ? 'logo' : '';
        }
        let sel = null;
        let pix = null;
        let band = null;
        if (ok) {
          const by0 = Math.max(0, s.cy0 - 1);
          const by1 = Math.min(H, s.cy1 + 1);
          const ext = bandExtend(s.cx0, s.cx1, by0, by1, Math.round(0.4 * W), Math.round(0.55 * s.medH));
          selectRect(ext.x0, s.cy0, ext.x1, s.cy1);
          sel = [Math.max(0, ext.x0 - 2), Math.max(0, s.cy0 - 2), Math.min(W, ext.x1 + 2), Math.min(H, s.cy1 + 2)];
          band = [Math.max(0, Math.min(ext.x0, s.cx0)), Math.min(W, Math.max(ext.x1, s.cx1)), by0, by1];
          pix = clusterPixels(groups[g], ext.x0, ext.x1, s.cx0, s.cx1, by0, by1);
        }
        clusterList.push({ ok: ok, kind: kind, zone: zone.name, n: s.gn, cn: s.coreCount, rect: sel, px: pix, band: band });
      }
      return { mask: out, clusters: clusterList, count: count, fallback: false };
    }

    // 文字行 / 居中标识：将同一行相邻笔画、字符聚合后再判定
    const isCenter = zone.kind === 'center';
    const groups = groupComponents(kept, function (a, b) {
      const maxH = Math.max(a.h, b.h);
      const minH = Math.min(a.h, b.h);
      const ratio = minH / maxH;
      // 字高差异过大的笔画不合并，避免零散噪点沿文字行一路串联
      if (ratio < 0.4 || ratio > 3.0) return false;
      const gapX = Math.max(a.x0 - b.x1, b.x0 - a.x1, 0);
      const gapY = Math.max(a.y0 - b.y1, b.y0 - a.y1, 0);
      const dy = Math.abs(a.cy - b.cy);
      // 同一行：水平间距不超过约 1.5 倍字高，中心基本对齐。
      // 不做纵向合并：字形上方的背景亮块（云、山、树梢）若被并入，会让整簇高度失控。
      return gapY <= 1 && gapX <= Math.max(1.5 * maxH, 0.016 * W) && dy <= 0.75 * maxH;
    });

    for (let g = 0; g < groups.length; g++) {
      const s = summarize(groups[g]);
      const spanW = s.coreW / W;
      const spanH = s.coreH / H;
      const density = s.coreArea / (s.coreW * s.coreH + 1);
      const touchesTop = s.cy0 <= zone.y0 + 1;
      const touchesBottom = !isCenter && s.cy1 >= H - Math.max(2, Math.round(0.005 * H));

      // 文字行至少要有 5 个像样的字形笔画；短词（3–4 个字形）需要足够宽才视为水印（画面中间要求更严），
      // 避免零散亮点/山脊高光成簇误判
      const enoughGlyphs = s.coreCount >= 5 || (s.coreCount >= 3 && spanW >= (isCenter ? 0.2 : 0.085));
      let ok = enoughGlyphs && s.coreCount >= 0.55 * s.gn &&
        !touchesTop && !touchesBottom &&
        s.alignRatio >= 0.6 && s.hSpread >= 0.5 &&
        spanW >= (isCenter ? 0.045 : 0.04) && spanW <= (isCenter ? 0.9 : 0.96) &&
        spanH >= 0.016 && spanH <= (isCenter ? 0.15 : 0.1) &&
        s.coreArea >= Math.max(cfg.minArea * 3, 36) &&
        density >= 0.18 && density <= 0.72 &&
        s.coreW >= 2.8 * s.coreH;
      let kind = ok ? 'text' : '';

      if (ok && isCenter) {
        // 居中水印应位于画面中部，明显偏向一侧的簇（如岸线反光）保守丢弃
        const gcx = (s.cx0 + s.cx1) / 2;
        if (Math.abs(gcx - W / 2) > Math.max(0.16 * W, 0.4 * s.coreW)) ok = false;
        // 中心区域中贴着上下扫描框边界的簇几乎都是自然景物延伸到框内，保守丢弃；
        // 贴着左右边界且过宽的同理
        const touchV = s.cy0 <= zone.y0 + 1 || s.cy1 >= zone.y1 - 1;
        const touchH = s.cx0 <= zone.x0 + 1 || s.cx1 >= zone.x1 - 1;
        if (touchV || (touchH && s.coreW > 0.15 * W)) ok = false;
      }

      let sel = null;
      let pix = null;
      let band = null;
      if (ok) {
        // 中心粗体字也可能因粘连/阈值丢字，同样按行带把相邻字形补回（限制在中心区域内，避免一路延伸）
        const by0 = Math.max(0, s.cy0 - 1);
        const by1 = Math.min(H, s.cy1 + 1);
        const maxExt = isCenter ? Math.round(0.3 * W) : Math.round(0.4 * W);
        const ext = bandExtend(s.cx0, s.cx1, by0, by1, maxExt, Math.round(0.55 * s.medH));
        const ex0 = isCenter ? Math.max(zone.x0, ext.x0) : ext.x0;
        const ex1 = isCenter ? Math.min(zone.x1, ext.x1) : ext.x1;
        selectRect(ex0, s.cy0, ex1, s.cy1);
        sel = [Math.max(0, ex0 - 2), Math.max(0, s.cy0 - 2), Math.min(W, ex1 + 2), Math.min(H, s.cy1 + 2)];
        band = [Math.max(0, Math.min(ex0, s.cx0)), Math.min(W, Math.max(ex1, s.cx1)), by0, by1];
        pix = clusterPixels(groups[g], ex0, ex1, s.cx0, s.cx1, by0, by1);
      }

      clusterList.push({ ok: ok, kind: kind, zone: zone.name, n: s.gn, cn: s.coreCount, rect: sel, px: pix, band: band });
    }

    return { mask: out, clusters: clusterList, count: count, fallback: false };
  }

  /**
   * 自动/框选识别水印。
   * @param {HTMLCanvasElement} sourceCanvas 工作分辨率画布（长边约 1200px）
   * @param {{scope?:string, sensitivity?:number, box?:{x0:number,y0:number,x1:number,y1:number}}} options
   * @returns {{mask:Uint8Array,width:number,height:number,count:number,clusters:Array,fallback:boolean}}
   */
  function detectWatermark(sourceCanvas, options) {
    const cv = cvInstance;
    if (!cv) throw new Error('修复引擎尚未就绪');
    options = options || {};

    const W = sourceCanvas.width;
    const H = sourceCanvas.height;
    const S = Math.max(W, H);
    const sens = clamp(Math.round(options.sensitivity || 3), 1, 5);
    const scope = options.scope || 'auto';
    const isBox = scope === 'box' && !!options.box;

    const whiteT = [96, 88, 80, 72, 64][sens - 1];
    const darkT = [92, 84, 76, 68, 60][sens - 1];
    const minArea = [30, 20, 12, 8, 5][sens - 1];
    // 细笔画小字的顶帽响应普遍低于粗体大字，细尺度通道阈值整体下移约一档
    const fineT = [88, 82, 76, 70, 64][sens - 1];
    const wThreshold = isBox ? Math.max(10, Math.round(whiteT * 0.72)) : whiteT;
    const dThreshold = isBox ? Math.max(10, Math.round(darkT * 0.72)) : darkT;

    const mats = [];
    function add(m) { mats.push(m); return m; }

    try {
      const src = add(cv.imread(sourceCanvas));
      const gray = add(new cv.Mat());
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);

      // 两个尺度族：
      // 粗尺度（15/25/39@1200）能把粗体大字整字“填满”，但会把较窄的亮背景（水面、天空缝隙）误当亮结构；
      // 细尺度（7/9/11/13@1200）只响应接近笔画宽度的细亮线，适合角标/底部的小号细字，对宽阔亮区不敏感。
      // 矩形核可分离，OpenCV 实现为 O(k)，比椭圆核快一个数量级；顶帽只关心“窄于核”的笔画。
      // 粗尺度为圆整前的基准比例：S=1200 时对应 15/25/39。
      function makeScales(ratios, minK) {
        const list = [];
        for (let i = 0; i < ratios.length; i++) {
          const k = odd(Math.max(minK, S * ratios[i]));
          if (list.indexOf(k) === -1) list.push(k);
        }
        return list;
      }
      const coarseSet = makeScales([0.0125, 0.0208, 0.0325], 7);
      const fineSet = makeScales([0.0058, 0.0075, 0.0092, 0.0108], 5);

      function tophat(set, outBright, outDark) {
        for (let s = 0; s < set.length; s++) {
          const kernel = add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(set[s], set[s])));
          const tmp = add(new cv.Mat());
          const diff = add(new cv.Mat());

          cv.morphologyEx(gray, tmp, cv.MORPH_OPEN, kernel);
          cv.subtract(gray, tmp, diff);
          cv.max(outBright, diff, outBright);

          if (outDark) {
            cv.morphologyEx(gray, tmp, cv.MORPH_CLOSE, kernel);
            cv.subtract(tmp, gray, diff);
            cv.max(outDark, diff, outDark);
          }
        }
      }

      // brightResp：灰色开运算顶帽，响应比周围更亮的细小结构（白色/浅色水印）
      // darkResp：灰色闭运算黑帽，响应比周围更暗的细小结构（深色水印）
      const brightResp = add(cv.Mat.zeros(H, W, cv.CV_8UC1));
      const darkResp = add(cv.Mat.zeros(H, W, cv.CV_8UC1));
      tophat(coarseSet, brightResp, darkResp);

      const fineBright = add(cv.Mat.zeros(H, W, cv.CV_8UC1));
      tophat(fineSet, fineBright, null);

      const mWhite = add(new cv.Mat());
      const mDark = add(new cv.Mat());
      cv.threshold(brightResp, mWhite, wThreshold, 255, cv.THRESH_BINARY);
      cv.threshold(darkResp, mDark, dThreshold, 255, cv.THRESH_BINARY);

      const mFineWhite = add(new cv.Mat());
      cv.threshold(fineBright, mFineWhite, fineT, 255, cv.THRESH_BINARY);

      const cand = add(new cv.Mat());
      cv.bitwise_or(mWhite, mDark, cand);

      // 对粗尺度亮/暗两路候选分别做 3x3 开运算：去掉细碎纹理与粘连，使粗体水印与复杂背景（云、山、树）分离。
      // 开运算会吃掉细小文字笔画，因此小字场景使用细尺度原始候选。
      const kOpen = add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
      const bOpen = add(new cv.Mat());
      const dOpen = add(new cv.Mat());
      cv.morphologyEx(mWhite, bOpen, cv.MORPH_OPEN, kOpen);
      cv.morphologyEx(mDark, dOpen, cv.MORPH_OPEN, kOpen);

      const data = {
        cand: cand.data,
        bRaw: mWhite.data,
        dRaw: mDark.data,
        bOpen: bOpen.data,
        dOpen: dOpen.data,
        bFine: mFineWhite.data
      };
      const zones = buildZones(scope, W, H, options.box);
      const merged = new Uint8Array(W * H);
      const allClusters = [];
      const accepted = [];
      // 通道可信度：细尺度亮通道 > 粗尺度亮通道（开运算/原始）> 暗通道；重叠冲突时保留更可信的检测
      const passRank = { bFine: 0, bOpen: 1, bRaw: 2, dOpen: 3, dRaw: 4, cand: 0 };
      let fallback = false;

      for (let z = 0; z < zones.length; z++) {
        const zone = zones[z];
        const cfg = {
          minArea: minArea,
          isBox: isBox
        };
        // 中心类区域（中间/底部居中）多为大号粗体水印，优先用粗尺度亮通道开运算结果；
        // 底部与角标多为细笔画小字，优先用细尺度亮通道；逐路尝试，首个有结果的通道生效。
        let passes;
        if (isBox) passes = ['cand'];
        else if (zone.kind === 'center') passes = ['bOpen', 'bRaw', 'bFine', 'dOpen', 'dRaw'];
        else passes = ['bFine', 'bOpen', 'bRaw', 'dOpen', 'dRaw'];

        let res = null;
        let usedPass = '';
        for (let p = 0; p < passes.length; p++) {
          res = analyzeZone(data[passes[p]], W, H, zone, cfg);
          usedPass = passes[p];
          if (res.count > 0) break;
        }
        if (res.fallback) fallback = true;
        if (isBox) {
          for (let i = 0; i < res.mask.length; i++) {
            if (res.mask[i]) merged[i] = 255;
          }
        } else {
          // 同一水印可能同时落在多个扫描区域（如底部文字带与右下角），先收集候选，稍后按重叠度去重
          for (let c = 0; c < res.clusters.length; c++) {
            const cl = res.clusters[c];
            if (!cl.ok || !cl.rect) continue;
            accepted.push({
              rect: cl.rect,
              // 同一通道下文字行结果优先于紧凑角标（角标判定更容易把背景并入）
              rank: (passRank[usedPass] != null ? passRank[usedPass] : 9) + (cl.kind === 'logo' ? 0.5 : 0),
              seq: accepted.length,
              ref: cl,
              px: cl.px,
              band: cl.band || null,
              // 暗通道（黑帽）命中的多是亮水印的阴影/暗边，常漏掉亮笔画本体
              darkOnly: usedPass === 'dOpen' || usedPass === 'dRaw'
            });
          }
        }
        if (res.clusters && res.clusters.length) {
          for (let c = 0; c < res.clusters.length; c++) allClusters.push(res.clusters[c]);
        }
      }

      if (!isBox && accepted.length) {
        // 重叠度超过较小矩形一半时判为同一目标：保留通道更可信的检测，丢弃噪声通道（多为暗通道树影）拼出的偏大矩形
        const alive = accepted.map(function () { return true; });
        function area(r) { return (r[2] - r[0]) * (r[3] - r[1]); }
        function drop(i) {
          alive[i] = false;
          if (accepted[i].ref) {
            accepted[i].ref.ok = false;
            accepted[i].ref.kind = '';
          }
        }
        for (let i = 0; i < accepted.length; i++) {
          if (!alive[i]) continue;
          for (let j = i + 1; j < accepted.length; j++) {
            if (!alive[j]) continue;
            const a = accepted[i].rect;
            const b = accepted[j].rect;
            const ix = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
            const iy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
            if (ix <= 0 || iy <= 0) continue;
            const overlap = ix * iy;
            const minArea = Math.min(area(a), area(b));
            if (overlap < 0.5 * minArea) continue;
            if (accepted[i].rank < accepted[j].rank) drop(j);
            else if (accepted[j].rank < accepted[i].rank) drop(i);
          }
        }
        for (let i = 0; i < accepted.length; i++) {
          if (!alive[i]) continue;
          const px = accepted[i].px;
          if (px && px.length) {
            for (let k = 0; k < px.length; k++) merged[px[k]] = 255;
            // 暗通道命中的簇在水印行带内补回亮笔画像素，避免只擦掉阴影、白色字形仍残留
            const b = accepted[i].band;
            if (accepted[i].darkOnly && b) {
              const fineData = data.bFine;
              const candData = data.cand;
              for (let y = b[2]; y < b[3]; y++) {
                const row = y * W;
                for (let x = b[0]; x < b[1]; x++) {
                  const idx = row + x;
                  if (fineData[idx] || candData[idx]) merged[idx] = 255;
                }
              }
            }
          } else {
            const r = accepted[i].rect;
            for (let y = r[1]; y < r[3]; y++) {
              const row = y * W;
              for (let x = r[0]; x < r[2]; x++) merged[row + x] = 255;
            }
          }
        }
      }
      for (let i = 0; i < allClusters.length; i++) {
        allClusters[i].px = null;
        allClusters[i].band = null;
      }

      const maskMat = add(new cv.Mat(H, W, cv.CV_8UC1));
      maskMat.data.set(merged);

      // 非框选模式：先闭合笔画间的小缝隙，形成完整水印区域
      let maskBase = maskMat;
      if (!isBox) {
        const kClose = add(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(9, 9)));
        const maskC = add(new cv.Mat());
        cv.morphologyEx(maskMat, maskC, cv.MORPH_CLOSE, kClose);
        maskBase = maskC;
      }

      // 外扩约 2 个像素，覆盖半透明水印的抗锯齿与浅阴影边缘
      const kd = add(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5)));
      const maskD = add(new cv.Mat());
      cv.dilate(maskBase, maskD, kd);

      const out = new Uint8Array(maskD.data);
      let count = 0;
      for (let i = 0; i < out.length; i++) {
        if (out[i]) {
          out[i] = 255;
          count++;
        }
      }

      return {
        mask: out,
        width: W,
        height: H,
        count: count,
        clusters: allClusters,
        fallback: fallback
      };
    } catch (e) {
      throw toError(e);
    } finally {
      for (let i = 0; i < mats.length; i++) {
        try { mats[i].delete(); } catch (e) { /* ignore */ }
      }
    }
  }

  /**
   * 局部修复：仅对遮罩覆盖的像素执行 OpenCV 修复，其余像素逐像素保留底图原值。
   * @param {HTMLCanvasElement} baseCanvas 当前底图（原始分辨率）
   * @param {HTMLCanvasElement} maskCanvas 遮罩画布（白色不透明=选中）
   * @param {{radius?:number, method?:'telea'|'ns', maxProcSide?:number}} options
   */
  function inpaintImage(baseCanvas, maskCanvas, options) {
    const cv = cvInstance;
    if (!cv) throw new Error('修复引擎尚未就绪');
    options = options || {};

    const W = baseCanvas.width;
    const H = baseCanvas.height;
    const MW = maskCanvas.width;
    const MH = maskCanvas.height;
    if (!W || !H || !MW || !MH) throw new Error('图片数据无效');

    const mctx = maskCanvas.getContext('2d', { willReadFrequently: true });
    const mImg = mctx.getImageData(0, 0, MW, MH);
    const md = mImg.data;

    let minX = MW, minY = MH, maxX = -1, maxY = -1, maskCount = 0;
    for (let y = 0; y < MH; y++) {
      const row = y * MW;
      for (let x = 0; x < MW; x++) {
        if (md[(row + x) * 4 + 3] > 16) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          maskCount++;
        }
      }
    }
    if (maxX < 0 || maskCount === 0) {
      return { empty: true, canvas: null, stats: null };
    }

    const sxScale = W / MW;
    const syScale = H / MH;
    // 留出足够的周边像素供 OpenCV 采样边界
    const padMask = 10;
    const sx = Math.max(0, Math.floor((minX - padMask) * sxScale));
    const sy = Math.max(0, Math.floor((minY - padMask) * syScale));
    const ex = Math.min(W, Math.ceil((maxX + 1 + padMask) * sxScale));
    const ey = Math.min(H, Math.ceil((maxY + 1 + padMask) * syScale));
    const sw = ex - sx;
    const sh = ey - sy;
    if (sw < 4 || sh < 4) return { empty: true, canvas: null, stats: null };

    const maxProcSide = options.maxProcSide || 1600;
    const procScale = Math.min(1, maxProcSide / Math.max(sw, sh));
    const pw = Math.max(4, Math.round(sw * procScale));
    const ph = Math.max(4, Math.round(sh * procScale));

    const roiCanvas = document.createElement('canvas');
    roiCanvas.width = sw;
    roiCanvas.height = sh;
    const rctx = roiCanvas.getContext('2d', { willReadFrequently: true });
    rctx.imageSmoothingEnabled = true;
    rctx.imageSmoothingQuality = 'high';
    rctx.drawImage(baseCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

    let procCanvas;
    if (pw === sw && ph === sh) {
      procCanvas = roiCanvas;
    } else {
      procCanvas = document.createElement('canvas');
      procCanvas.width = pw;
      procCanvas.height = ph;
      const pctx = procCanvas.getContext('2d');
      pctx.imageSmoothingEnabled = true;
      pctx.imageSmoothingQuality = 'high';
      pctx.drawImage(roiCanvas, 0, 0, sw, sh, 0, 0, pw, ph);
    }

    // 遮罩缩放到处理分辨率（透明画布无背景，直接读 alpha）
    const mProcCanvas = document.createElement('canvas');
    mProcCanvas.width = pw;
    mProcCanvas.height = ph;
    const mpctx = mProcCanvas.getContext('2d', { willReadFrequently: true });
    mpctx.imageSmoothingEnabled = true;
    mpctx.imageSmoothingQuality = 'high';
    mpctx.drawImage(
      maskCanvas,
      sx / sxScale, sy / syScale, sw / sxScale, sh / syScale,
      0, 0, pw, ph
    );
    const mpData = mpctx.getImageData(0, 0, pw, ph).data;
    const maskArr = new Uint8Array(pw * ph);
    let procMaskCount = 0;
    for (let i = 0, j = 3; i < pw * ph; i++, j += 4) {
      if (mpData[j] > 40) {
        maskArr[i] = 255;
        procMaskCount++;
      }
    }
    if (!procMaskCount) return { empty: true, canvas: null, stats: null };

    const mats = [];
    function add(m) { mats.push(m); return m; }

    try {
      const srcRGBA = add(cv.imread(procCanvas));
      const rgb = add(new cv.Mat());
      cv.cvtColor(srcRGBA, rgb, cv.COLOR_RGBA2RGB);

      const maskMat = add(new cv.Mat(ph, pw, cv.CV_8UC1));
      maskMat.data.set(maskArr);

      const dst = add(new cv.Mat());
      const radius = clamp(Math.round(options.radius || 4), 2, 10);
      const flag = options.method === 'ns' ? cv.INPAINT_NS : cv.INPAINT_TELEA;
      cv.inpaint(rgb, maskMat, dst, radius, flag);

      const dstRGBA = add(new cv.Mat());
      cv.cvtColor(dst, dstRGBA, cv.COLOR_RGB2RGBA);
      const repairedImg = new ImageData(new Uint8ClampedArray(dstRGBA.data), pw, ph);
      const procOut = document.createElement('canvas');
      procOut.width = pw;
      procOut.height = ph;
      procOut.getContext('2d').putImageData(repairedImg, 0, 0);

      // 修复结果放大回原始 ROI 尺寸
      let patchCanvas;
      if (pw === sw && ph === sh) {
        patchCanvas = procOut;
      } else {
        patchCanvas = document.createElement('canvas');
        patchCanvas.width = sw;
        patchCanvas.height = sh;
        const pc = patchCanvas.getContext('2d', { willReadFrequently: true });
        pc.imageSmoothingEnabled = true;
        pc.imageSmoothingQuality = 'high';
        pc.drawImage(procOut, 0, 0, pw, ph, 0, 0, sw, sh);
      }

      // 原始分辨率遮罩（用于逐像素合成，确保遮罩外不变）
      const mNatCanvas = document.createElement('canvas');
      mNatCanvas.width = sw;
      mNatCanvas.height = sh;
      const mnctx = mNatCanvas.getContext('2d', { willReadFrequently: true });
      mnctx.imageSmoothingEnabled = true;
      mnctx.imageSmoothingQuality = 'high';
      mnctx.drawImage(
        maskCanvas,
        sx / sxScale, sy / syScale, sw / sxScale, sh / syScale,
        0, 0, sw, sh
      );
      const mnData = mnctx.getImageData(0, 0, sw, sh).data;

      const baseData = rctx.getImageData(0, 0, sw, sh);
      const patchData = patchCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh);
      const od = baseData.data;
      const pd = patchData.data;
      let changed = 0;
      for (let i = 0, j = 3; i < sw * sh; i++, j += 4) {
        if (mnData[j] > 48) {
          od[j - 3] = pd[j - 3];
          od[j - 2] = pd[j - 2];
          od[j - 1] = pd[j - 1];
          // alpha 保持底图原值：透明 PNG 的透明区域不会被填实
          changed++;
        }
      }

      const result = document.createElement('canvas');
      result.width = W;
      result.height = H;
      const outCtx = result.getContext('2d');
      outCtx.drawImage(baseCanvas, 0, 0);
      outCtx.putImageData(baseData, sx, sy);

      return {
        empty: false,
        canvas: result,
        stats: {
          changed: changed,
          maskPixels: maskCount,
          bbox: [sx, sy, sw, sh],
          proc: [pw, ph],
          radius: radius
        }
      };
    } catch (e) {
      throw toError(e);
    } finally {
      for (let i = 0; i < mats.length; i++) {
        try { mats[i].delete(); } catch (e) { /* ignore */ }
      }
    }
  }

  global.ClearMarkEngine = {
    init: init,
    isReady: isReady,
    detectWatermark: detectWatermark,
    inpaintImage: inpaintImage
  };
})(window);
