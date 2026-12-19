# -*- coding: utf-8 -*-
"""实时陪看 · 竖屏自动裁切核心（v0.3.0 竖屏240档 / 候选）。
- 只对「高置信的全屏竖屏视频」裁切：居中、占屏高≥72%、宽高比0.40–0.90、簇内填充≥0.45，**且左右边界是真实清晰竖缝**（接缝强度门槛）。
- 竖屏确认时：从 640×360 分析帧裁竖框 → 保持比例按高缩到 **240**（9:16≈135×240；其它竖比按实际宽度），
  **直接输出真实竖图（不补 160×120 画布，不浪费像素/token）**，WebP80。
- 其余一切（横屏、窗口内嵌、半屏、拿不准、边界不够锐）→ 整屏 contain 160×120 画布（内容 160×90 + 上下15黑边），与 v0.2.1 完全一致。
- 黑场/极暗（low_energy）→ hold 上一状态；有候选但不再是高置信竖屏 → 连续3帧才切回整屏；连续3帧一致才切竖屏。
- 兜底：任何一步拿不准都退回整屏 contain，不乱裁。
"""
import numpy as np
from PIL import Image

AN_W, AN_H = 640, 360
CANVAS_W, CANVAS_H = 160, 120
PORTRAIT_OUT_H = 240

RULES = {
    'min_detected_height_frac': 0.72,
    'aspect_min': 0.40, 'aspect_max': 0.90,
    'width_min_frac': 0.16, 'width_max_frac': 0.62,
    'center_tol_frac': 0.14,
    'fill_min': 0.45,
    'edge_mean_min': 18.0,       # 左右竖缝：最佳缝的平均列差（灰度0-255）；模糊背景竖屏也能过
    'edge_frac_min': 0.60,       # 该接缝上 |差|>10 的行占比（贯穿度）；桌面误检(0.48/0.59)被此条挡住
    'confirm_frames': 3,
    'iou_match': 0.80,
}


def detect_content(img, block=None, thr_frac=0.18):
    """img: PIL RGB（分析帧 640×360）。返回候选 {ok, rect, orientation, fill, edge_left/right...} 或 {ok:False, reason}。"""
    a = np.asarray(img.convert('RGB'), dtype=np.float32)
    H, W = a.shape[:2]
    g = 0.299 * a[..., 0] + 0.587 * a[..., 1] + 0.114 * a[..., 2]
    gx = np.zeros_like(g); gx[:, 1:] = np.abs(np.diff(g, axis=1))
    gy = np.zeros_like(g); gy[1:, :] = np.abs(np.diff(g, axis=0))
    e = gx + gy
    bs = int(block or max(4, round(min(H, W) / 30.0)))  # 640×360 -> 12
    gh, gw = H // bs, W // bs
    if gh < 3 or gw < 3:
        return {'ok': False, 'reason': 'too_small'}
    E = e[:gh * bs, :gw * bs].reshape(gh, bs, gw, bs).mean(axis=(1, 3))
    S = g[:gh * bs, :gw * bs].reshape(gh, bs, gw, bs).std(axis=(1, 3))
    p99 = float(np.percentile(E, 99))
    if p99 < 1.2:
        return {'ok': False, 'reason': 'low_energy', 'p99': round(p99, 3)}
    active = (E > min(max(0.6, thr_frac * p99), 6.0)) | (S > (7.0 if bs >= 8 else 10.0))
    col = active.mean(axis=0); row = active.mean(axis=1)

    def best_run(v, frac=0.38, min_abs=0.15, max_gap=3):
        t = max(min_abs, frac * float(v.max()))
        idx = [i for i, x in enumerate(v) if x > t]
        if not idx:
            return None
        runs = []; s0 = idx[0]; prev = idx[0]
        for i in idx[1:]:
            if i - prev - 1 <= max_gap:
                prev = i
            else:
                runs.append((s0, prev)); s0 = i; prev = i
        runs.append((s0, prev))
        runs = [(a, b) for a, b in runs if b - a + 1 >= 2]
        if not runs:
            return None
        a, b = max(runs, key=lambda r: float(v[r[0]:r[1] + 1].sum()))
        return a, b, float(v[a:b + 1].sum())

    cs = best_run(col); rs = best_run(row)

    def seam(xc):
        # 在候选左右边界 ±1块 内找最大的竖向接缝（灰度列差均值、|差|>10 的行占比）
        lo = max(1, int(xc) - bs); hi = min(W - 1, int(xc) + bs)
        best = (-1.0, int(xc), 0.0)
        for xx in range(lo, hi + 1):
            d = np.abs(g[:, xx] - g[:, xx - 1])
            sc = float(d.mean())
            if sc > best[0]:
                best = (sc, xx, float((d > 10).mean()))
        return {'mean': round(best[0], 1), 'x': best[1], 'frac10': round(best[2], 2)}

    # ---- 竖屏优先路径（v0.3.1）：列带内搜「最佳左右缝对」，不依赖整屏行投影 ----
    # B站网页全屏平涂动画：上半屏纹理弱，行投影会只取底部角色带；改用列投影竖带 + 在带内/带边找贯穿的清晰竖缝对。
    # 抖音模糊背景：S(块内std) 列带可能把模糊背景并进来 → 再用「仅梯度 E」列带做备用（模糊背景梯度低、清晰像素画/文字页梯度高）。
    # 缝的位置 ±半块外扩作为裁切框（从不内缩进缝，避免裁内容）。
    colE = (E > max(1.0, 0.25 * p99)).mean(axis=0)
    csE = best_run(colE)
    bands = []
    for cband in (cs, csE):
        if cband is None:
            continue
        if bands and abs(cband[0] - bands[-1][0]) <= 1 and abs(cband[1] - bands[-1][1]) <= 1:
            continue
        bands.append(cband)
    min_width = RULES['width_min_frac'] * W
    max_width = RULES['width_max_frac'] * W
    prune = RULES['edge_mean_min'] * 0.6
    for cband in bands:
        c0, c1, _ = cband
        xA = int(c0 * bs); xB = int(min(W, (c1 + 1) * bs))
        lo = max(2, xA - 2 * bs); hi = min(W - 2, xB + 2 * bs)
        seams = []
        for xx in range(lo, hi + 1):
            d = np.abs(g[:, xx] - g[:, xx - 1])
            seams.append((xx, float(d.mean()), float((d > 10).mean())))
        cand_list = [t for t in seams if t[1] >= prune]
        best = None
        for i, (xl, ml, fl) in enumerate(cand_list):
            for xr, mr, fr in cand_list[i + 1:]:
                w = xr - xl
                if w < min_width: continue
                if w > max_width: break
                if not (RULES['aspect_min'] <= w / float(H) <= RULES['aspect_max']): continue
                if abs((xl + xr) / 2.0 - W / 2.0) > RULES['center_tol_frac'] * W: continue
                score = (ml + mr) * (min(fl, 1.0) + min(fr, 1.0))
                if best is None or score > best[0]:
                    best = (score, xl, xr, ml, mr, fl, fr)
        if best is not None:
            _, xl, xr, ml, mr, fl, fr = best
            if (ml >= RULES['edge_mean_min'] and mr >= RULES['edge_mean_min']
                    and fl >= RULES['edge_frac_min'] and fr >= RULES['edge_frac_min']):
                pad = max(2, bs // 2)
                x0 = max(0, int(xl - pad)); x1 = min(W, int(xr + pad)); wcol = x1 - x0
                fillp = float(active[:, max(0, c0 - 1):min(gw, c1 + 2)].mean())
                return {'ok': True, 'rect': [x0, 0, x1, H], 'orientation': 'portrait', 'fill': round(fillp, 3),
                        'p99': round(p99, 2), 'block': bs, 'grid': [gw, gh],
                        'grid_bbox': [int(x0 // bs), 0, int(min(gw - 1, x1 // bs)), gh - 1],
                        'edge_left': {'mean': round(ml, 1), 'x': xl, 'frac10': round(fl, 2)},
                        'edge_right': {'mean': round(mr, 1), 'x': xr, 'frac10': round(fr, 2)},
                        'path': 'column-band+seam-pair', 'width_aspect': round(wcol / float(H), 3)}

    # ---- 亮带兜底（v0.3.1b）：黑底上的奶油色片尾/浅色平涂竖屏几乎无纹理时，E/S 块都很弱 →
    # 用「非黑亮列」连续带（列均亮度 > max(12, 0.15*最亮列)）找竖带 + 左右接缝贯穿（黑→亮）校验。桌面/白页/模糊底都是整屏亮 → 不会命中。
    gcol = g.mean(axis=0)
    gmax = float(gcol.max())
    if gmax > 25:
        bmask = gcol > max(12.0, 0.15 * gmax)
        bidx = [i for i, v in enumerate(bmask) if v]
        if bidx:
            bruns = []; bs0 = bidx[0]; bprev = bidx[0]
            for i in bidx[1:]:
                if i - bprev - 1 <= 2:
                    bprev = i
                else:
                    bruns.append((bs0, bprev)); bs0 = i; bprev = i
            bruns.append((bs0, bprev))
            for xa, xb in bruns:
                bw = xb - xa + 1
                if bw < min_width or bw > max_width: continue
                if not (RULES['aspect_min'] <= bw / float(H) <= RULES['aspect_max']): continue
                if abs((xa + xb) / 2.0 - W / 2.0) > RULES['center_tol_frac'] * W: continue
                def _seam_near(xc):
                    best_l = (-1.0, int(xc), 0.0)
                    for xx in range(max(1, int(xc) - bs), min(W - 1, int(xc) + bs) + 1):
                        dd = np.abs(g[:, xx] - g[:, xx - 1])
                        sc_l = float(dd.mean())
                        if sc_l > best_l[0]:
                            best_l = (sc_l, xx, float((dd > 10).mean()))
                    return best_l
                bl = _seam_near(xa); br = _seam_near(xb)
                if (bl[0] >= RULES['edge_mean_min'] and br[0] >= RULES['edge_mean_min']
                        and bl[2] >= RULES['edge_frac_min'] and br[2] >= RULES['edge_frac_min']):
                    pad = 2
                    x0 = max(0, int(xa) - pad); x1 = min(W, int(xb) + 1 + pad); wcol = x1 - x0
                    return {'ok': True, 'rect': [x0, 0, x1, H], 'orientation': 'portrait', 'fill': round(float(active.mean()), 3),
                            'p99': round(p99, 2), 'block': bs, 'grid': [gw, gh],
                            'grid_bbox': [int(x0 // bs), 0, int(min(gw - 1, x1 // bs)), gh - 1],
                            'edge_left': {'mean': round(bl[0], 1), 'x': bl[1], 'frac10': round(bl[2], 2)},
                            'edge_right': {'mean': round(br[0], 1), 'x': br[1], 'frac10': round(br[2], 2)},
                            'path': 'bright-band+seam', 'width_aspect': round(wcol / float(H), 3)}

    if cs is None or rs is None:
        return {'ok': False, 'reason': 'no_run', 'p99': round(p99, 2)}
    c0, c1, _ = cs; r0, r1, _ = rs
    bw, bh = c1 - c0 + 1, r1 - r0 + 1
    if bw < gw * 0.20 and bh < gh * 0.20:
        return {'ok': False, 'reason': 'too_small', 'p99': round(p99, 2)}
    rect = [int(c0 * bs), int(r0 * bs), int(min(W, (c1 + 1) * bs)), int(min(H, (r1 + 1) * bs))]
    fill = float(active[r0:r1 + 1, c0:c1 + 1].mean())
    orient = 'portrait' if bw < bh else 'landscape'
    out = {'ok': True, 'rect': rect, 'orientation': orient, 'fill': round(fill, 3),
           'p99': round(p99, 2), 'block': bs, 'grid': [gw, gh], 'grid_bbox': [int(c0), int(r0), int(c1), int(r1)],
           'path': 'row-run'}
    if bw >= 0.75 * gw and bh >= 0.75 * gh:
        out.update({'rect': [0, 0, W, H], 'orientation': 'landscape', 'fill': round(float(active.mean()), 3), 'path': 'full'})
        return out
    if orient == 'portrait':
        out['edge_left'] = seam(rect[0]); out['edge_right'] = seam(rect[2])
    return out


def iou(a, b):
    if a is None or b is None:
        return 0.0
    ix0, iy0 = max(a[0], b[0]), max(a[1], b[1])
    ix1, iy1 = min(a[2], b[2]), min(a[3], b[3])
    iw, ih = max(0, ix1 - ix0), max(0, iy1 - iy0)
    inter = iw * ih
    ua = max(1, (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter)
    return inter / float(ua)


class PortraitTracker:
    """帧间状态机：full（整屏 contain 160×120，默认）↔ portrait（裁竖框，输出真实竖图高 240）。"""

    def __init__(self, W=AN_W, H=AN_H, rules=None):
        self.W, self.H = W, H
        self.rules = {**RULES, **(rules or {})}
        self.mode = 'full'
        self.rect = None
        self.pending = None
        self.frame = 0
        self.switches = []
        self.last_cand = None
        self.last_note = 'init'
        self.last_edge = None

    def _portrait_ok(self, cand):
        r = self.rules
        if not (cand and cand.get('ok') and cand.get('orientation') == 'portrait'):
            return None
        x0, y0, x1, y1 = cand['rect']
        dh = y1 - y0; w = x1 - x0
        if dh < r['min_detected_height_frac'] * self.H:
            return None
        aspect = w / float(self.H)
        if aspect < r['aspect_min'] or aspect > r['aspect_max']:
            return None
        if w < r['width_min_frac'] * self.W or w > r['width_max_frac'] * self.W:
            return None
        cx = (x0 + x1) / 2.0
        if abs(cx - self.W / 2.0) > r['center_tol_frac'] * self.W:
            return None
        if cand.get('fill', 0) < r['fill_min'] and cand.get('path') != 'bright-band+seam':
            # 亮带兜底（黑底上的平涂页）本来纹理很少，fill 不适用；其它路径仍要求填充≥fill_min
            return None
        el = cand.get('edge_left') or {}; er = cand.get('edge_right') or {}
        if el.get('mean', 0) < r['edge_mean_min'] or er.get('mean', 0) < r['edge_mean_min']:
            self.last_edge = {'ok': False, 'reason': 'weak-edge', 'left': el, 'right': er}
            return None
        if el.get('frac10', 0) < r['edge_frac_min'] or er.get('frac10', 0) < r['edge_frac_min']:
            self.last_edge = {'ok': False, 'reason': 'edge-not-continuous', 'left': el, 'right': er}
            return None
        self.last_edge = {'ok': True, 'left': el, 'right': er}
        return [int(x0), 0, int(x1), self.H]

    def update(self, cand):
        self.frame += 1
        self.last_cand = cand
        p = self._portrait_ok(cand)
        if p is not None:
            proposal = ('portrait', p); why = 'portrait-candidate'
        elif cand and cand.get('ok'):
            proposal = ('full', None); why = 'candidate-not-vertical'
        elif cand and cand.get('reason') == 'low_energy':
            proposal = None; why = 'hold-low-energy'
        else:
            proposal = ('full', None); why = 'uncertain-no-candidate'
        if proposal is None:
            self.pending = None; self.last_note = why
        else:
            pm, pr = proposal
            same_as_current = (pm == self.mode) and (pm == 'full' or iou(pr, self.rect) >= self.rules['iou_match'])
            if same_as_current:
                if pm == 'portrait' and self.mode == 'portrait' and pr is not None and iou(pr, self.rect) >= 0.90:
                    self.rect = pr
                self.pending = None; self.last_note = why + ':steady'
            else:
                if self.pending and self.pending['mode'] == pm and (pm == 'full' or iou(pr, self.pending['rect']) >= self.rules['iou_match']):
                    self.pending['count'] += 1; self.pending['rect'] = pr
                else:
                    self.pending = {'mode': pm, 'rect': pr, 'count': 1}
                if self.pending['count'] >= self.rules['confirm_frames']:
                    self.mode = pm; self.rect = pr if pm == 'portrait' else None
                    self.switches.append((self.frame - 1, pm, why))
                    self.pending = None; self.last_note = why + ':switched'
                else:
                    self.last_note = why + ':pending'
        return {'mode': self.mode, 'rect': self.rect, 'crop': self.mode == 'portrait', 'note': self.last_note}


def token_est(w, h):
    """按实际输出像素估 vision token：w*h/750（例：160×120=25.6；135×240=43.2）。"""
    return round(w * h / 750.0, 2)


def render_output(im, mode, rect=None, portrait_h=PORTRAIT_OUT_H, cw=CANVAS_W, ch=CANVAS_H):
    """把 640×360 分析帧变成输出：
    - portrait：裁竖框 → 等比按高缩到 portrait_h（不补画布），输出真实竖图 W×H（约 135–144×240），meta.output_w/h、token_est；
    - full：整屏 contain 160×120 画布（160×90 + 上下15黑边，旧行为），token_est=25.6。
    返回 (PIL.Image, meta)。"""
    if mode == 'portrait' and rect:
        x0, _, x1, _ = rect
        x0 = max(0, min(im.width - 2, int(x0))); x1 = max(x0 + 2, min(im.width, int(x1)))
        crop = im.crop((x0, 0, x1, im.height))
        nw = max(1, int(round(crop.width * portrait_h / float(crop.height))))
        out = crop.resize((nw, portrait_h), Image.LANCZOS)
        return out, {'mode': 'portrait-crop', 'orientation': 'portrait', 'crop': True,
                     'output_w': nw, 'output_h': portrait_h, 'content': [nw, portrait_h],
                     'canvas': None, 'pad': None, 'crop_rect': [x0, 0, x1, im.height],
                     'token_est': token_est(nw, portrait_h)}
    canvas = Image.new('RGB', (cw, ch), (0, 0, 0))
    nw = cw; nh = max(1, min(ch, int(round(im.height * cw / float(im.width)))))
    res = im.resize((nw, nh), Image.LANCZOS)
    canvas.paste(res, (0, (ch - nh) // 2))
    return canvas, {'mode': 'full', 'orientation': 'landscape', 'crop': False,
                    'output_w': cw, 'output_h': ch, 'content': [nw, nh],
                    'canvas': [cw, ch], 'pad': [(cw - nw) // 2, (ch - nh) // 2], 'crop_rect': None,
                    'token_est': token_est(cw, ch)}
