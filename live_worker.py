# -*- coding: utf-8 -*-
"""实时陪看抓屏工人（cowatch live worker, v0.3.0 候选：竖屏240档 + 自动裁切）。
主屏(默认；--monitor-index 留口) gdigrab 6fps -> scale 640x360(lanczos) RGB24 分析帧(rawvideo pipe)
-> autocrop_core：只对高置信全屏竖屏裁切；竖屏确认时裁竖框→保持比例按高缩到 240 → **直接输出真实竖图**（≈135–144×240，不补画布）；
   其余（横屏/窗内嵌/拿不准/边界不锐）→ 整屏 contain 160×120 画布（160×90 + 上下15，旧行为）；黑场 hold。
-> Pillow WebP 质量80 -> <run>/frames/frame_%05d.webp。
动态尺寸记录：manifest.jsonl / latest.json / status.json 带 mode、orientation、output_w、output_h、token_est（w*h/750）。
标准输入收到 stop（或 Node 管道 EOF）即收工并结束 ffmpeg。Node（lib/live.js）负责 HUD 与生命周期。
"""
import argparse, ctypes, json, os, subprocess, sys, threading, time, traceback
from datetime import datetime
from pathlib import Path
from PIL import Image

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
from autocrop_core import detect_content, PortraitTracker, render_output, token_est, AN_W, AN_H, RULES, PORTRAIT_OUT_H, CANVAS_W, CANVAS_H

FRAME_BYTES = AN_W * AN_H * 3
SPEC = {
    'name': 'cowatch-live/3', 'fps': 6, 'format': 'webp', 'quality': 80, 'color': 'RGB full color, no quantization',
    'analyze_size': '640x360',
    'portrait': 'high-confidence full-screen vertical only -> crop vertical rect, keep aspect, scale height to 240, output real vertical image (no canvas padding); ~135-144x240; token_est=w*h/750 (~43.2-46.1/frame)',
    'fallback': 'full-screen contain 160x120 canvas (160x90 + top/bottom 15 pad); token 25.6/frame; unchanged from v0.2.1',
    'autocrop_rules': {k: RULES[k] for k in ('min_detected_height_frac', 'aspect_min', 'aspect_max', 'width_min_frac', 'width_max_frac', 'center_tol_frac', 'fill_min', 'edge_mean_min', 'edge_frac_min', 'confirm_frames')},
    'hold': 'low_energy/dark frames hold previous mode; 3 consecutive non-vertical frames switch back to full',
    'token_formula': 'round(w*h/750, 2) on actual output image dimensions',
}


def now_ms():
    return int(time.time() * 1000)


def iso(ms):
    return datetime.fromtimestamp(ms / 1000.0).isoformat(timespec='milliseconds')


def write_json_atomic(path: Path, obj):
    data = json.dumps(obj, ensure_ascii=False)
    tmp = path.with_suffix(path.suffix + '.tmp')
    for attempt in range(60):
        try:
            tmp.write_text(data, encoding='utf-8')
            os.replace(tmp, path)
            return
        except PermissionError:
            time.sleep(0.005)
        except OSError:
            time.sleep(0.005)
    try:
        path.write_text(data, encoding='utf-8')
    except Exception:
        pass


def monitor_rect(index):
    """0=主屏（GetSystemMetrics(0/1)，保持与 v0.2.1 一致）；index>0 时按 EnumDisplayMonitors 左→右、上→下枚举（v0.3.2 起副屏实测；保持 DPI-unaware，与 gdigrab 坐标一致）。"""
    u = ctypes.windll.user32
    # 不要在这里 SetProcessDPIAware()：ffmpeg gdigrab 的 desktop 是不感知 DPI 的坐标。
    # 实测（主屏 125% + 副屏 100%）：保持 DPI-unaware 枚举到主屏 0,0 3072x1728、副屏 3840,0 3840x2160，
    # 正好落在 gdigrab 的桌面区域 (0,0)-(7680,2160) 里；一旦设成 DPI aware，副屏会被报成
    # 4800x2700 @ (4800,0)，-video_size/-offset_x 越界，ffmpeg 直接 I/O error。
    if index <= 0:
        return int(u.GetSystemMetrics(0)), int(u.GetSystemMetrics(1)), 0, 0
    rects = []
    class RECT(ctypes.Structure):
        _fields_ = [('left', ctypes.c_long), ('top', ctypes.c_long), ('right', ctypes.c_long), ('bottom', ctypes.c_long)]
    class MONITORINFO(ctypes.Structure):
        _fields_ = [('cbSize', ctypes.c_ulong), ('rcMonitor', RECT), ('rcWork', RECT), ('dwFlags', ctypes.c_ulong)]
    MONITORENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.POINTER(RECT), ctypes.c_void_p)
    def cb(hmon, hdc, lprc, lp):
        try:
            mi = MONITORINFO(); mi.cbSize = ctypes.sizeof(MONITORINFO)
            if u.GetMonitorInfoW(ctypes.c_void_p(hmon), ctypes.byref(mi)):
                r = mi.rcMonitor
                rects.append((int(r.left), int(r.top), int(r.right - r.left), int(r.bottom - r.top)))
        except Exception:
            pass
        return 1
    u.EnumDisplayMonitors(0, 0, MONITORENUMPROC(cb), 0)
    rects = sorted(set(rects))
    if index < len(rects):
        x, y, w, h = rects[index]
        return w, h, x, y
    return None, None, None, None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--ffmpeg', required=True)
    ap.add_argument('--fps', type=int, default=6)
    ap.add_argument('--max-seconds', type=float, default=1800)
    ap.add_argument('--monitor-index', type=int, default=0)
    a = ap.parse_args()
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    out = Path(a.out)
    frames_dir = out / 'frames'
    frames_dir.mkdir(parents=True, exist_ok=True)
    status_path = out / 'status.json'
    latest_path = out / 'latest.json'
    manifest_path = out / 'manifest.jsonl'
    ff_log = out / 'ffmpeg_stderr.log'

    state = {
        'state': 'starting', 'run_dir': str(out), 'worker_pid': os.getpid(), 'target_fps': a.fps,
        'spec': SPEC, 'started_ms': now_ms(), 'started_iso': iso(now_ms()),
        'frames': 0, 'bytes': 0, 'frames_portrait_crop': 0, 'frames_full': 0,
        'tokens_est_total': 0.0,
        'mode': 'full', 'orientation': 'landscape', 'output_w': CANVAS_W, 'output_h': CANVAS_H,
        'token_est': token_est(CANVAS_W, CANVAS_H), 'crop_rect': None, 'switches': [],
        'monitor_index': a.monitor_index,
        'first_capture_ms': None, 'last_capture_ms': None, 'last_frame': None,
        'screen': None, 'ffmpeg_pid': None, 'error': None, 'stop_reason': None, 'ended_ms': None, 'ended_iso': None,
    }
    write_json_atomic(status_path, state)

    stop_event = threading.Event()

    def watch_stdin():
        try:
            for line in sys.stdin:
                cmd = line.strip().lower()
                if cmd in ('stop', 'quit', 'exit'):
                    break
            stop_event.set()
        except Exception:
            stop_event.set()

    threading.Thread(target=watch_stdin, daemon=True).start()

    SW, SH, OX, OY = monitor_rect(a.monitor_index)
    if SW is None:
        state['error'] = '找不到 monitor-index=%s 的显示器（共？）；请用 0=主屏。' % a.monitor_index
        state['state'] = 'error'; state['stop_reason'] = 'error'; state['ended_ms'] = now_ms(); state['ended_iso'] = iso(state['ended_ms'])
        write_json_atomic(status_path, state)
        print(json.dumps({'ok': False, 'error': state['error']}, ensure_ascii=False)); return
    state['screen'] = [SW, SH]; state['monitor_offset'] = [OX, OY]

    ff = None
    reason = 'unknown'
    tracker = PortraitTracker(AN_W, AN_H)
    try:
        vf = f'fps={a.fps},scale={AN_W}:{AN_H}:flags=lanczos,format=rgb24'
        cmd = [a.ffmpeg, '-hide_banner', '-loglevel', 'error', '-f', 'gdigrab', '-framerate', str(a.fps),
               '-video_size', f'{SW}x{SH}', '-offset_x', str(OX), '-offset_y', str(OY), '-draw_mouse', '0',
               '-i', 'desktop', '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']
        with open(ff_log, 'wb') as ferr:
            ff = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=ferr, creationflags=subprocess.CREATE_NO_WINDOW)
        state['ffmpeg_pid'] = ff.pid
        state['state'] = 'running'
        state['ffmpeg_cmd'] = ' '.join(cmd)
        write_json_atomic(status_path, state)
        t_start = time.time()
        man = open(manifest_path, 'w', encoding='utf-8')
        n = 0
        try:
            while not stop_event.is_set():
                buf = ff.stdout.read(FRAME_BYTES)
                if not buf or len(buf) < FRAME_BYTES:
                    reason = 'ffmpeg-eof'
                    break
                tcap = now_ms()
                im = Image.frombytes('RGB', (AN_W, AN_H), buf)
                cand = detect_content(im)
                tracker.update(cand)
                out_im, meta = render_output(im, tracker.mode, tracker.rect)
                fp = frames_dir / f'frame_{n:05d}.webp'
                out_im.save(fp, 'WEBP', quality=80)
                b = fp.stat().st_size
                rel = f'frames/frame_{n:05d}.webp'
                rec = {'i': n, 't_capture_ms': tcap, 'captured_iso': iso(tcap), 'bytes': b, 'file': rel,
                       'mode': meta['mode'], 'orientation': meta['orientation'],
                       'output_w': meta['output_w'], 'output_h': meta['output_h'], 'token_est': meta['token_est'],
                       'content': meta['content'], 'crop_rect': meta['crop_rect']}
                man.write(json.dumps(rec, ensure_ascii=False) + '\n'); man.flush()
                write_json_atomic(latest_path, {
                    'frame_index': n, 'frame_file': str(fp), 'frame_rel': rel,
                    't_capture_ms': tcap, 'captured_iso': iso(tcap), 'bytes': b,
                    'run_dir': str(out), 'frame_at_wall_ms': now_ms(),
                    'mode': meta['mode'], 'orientation': meta['orientation'],
                    'output_w': meta['output_w'], 'output_h': meta['output_h'], 'token_est': meta['token_est'],
                    'content': meta['content'], 'crop_rect': meta['crop_rect'],
                    'candidate_ok': bool(cand.get('ok')), 'candidate_orientation': cand.get('orientation'),
                    'candidate_rect': cand.get('rect'), 'edge_left': cand.get('edge_left'), 'edge_right': cand.get('edge_right'),
                    'note': tracker.last_note,
                })
                state['frames'] = n + 1; state['bytes'] += b
                state['tokens_est_total'] = round(state['tokens_est_total'] + meta['token_est'], 2)
                if tracker.mode == 'portrait':
                    state['frames_portrait_crop'] += 1
                else:
                    state['frames_full'] += 1
                state['mode'] = meta['mode']; state['orientation'] = meta['orientation']
                state['output_w'] = meta['output_w']; state['output_h'] = meta['output_h']; state['token_est'] = meta['token_est']
                state['crop_rect'] = meta['crop_rect']
                state['switches'] = [list(map(str, s)) for s in tracker.switches[-20:]]
                if state['first_capture_ms'] is None:
                    state['first_capture_ms'] = tcap
                state['last_capture_ms'] = tcap
                state['last_frame'] = rel
                write_json_atomic(status_path, state)
                n += 1
                if time.time() - t_start >= a.max_seconds:
                    reason = 'max-seconds'
                    break
            if stop_event.is_set():
                reason = 'stop-command'
        finally:
            man.close()
    except Exception as e:
        reason = 'error'
        state['error'] = (str(e) + '\n' + traceback.format_exc())[-1200:]
    finally:
        if ff is not None:
            try:
                if ff.poll() is None:
                    ff.terminate()
                    try:
                        ff.wait(timeout=3)
                    except Exception:
                        ff.kill()
            except Exception:
                pass
        try:
            if ff is not None and ff.poll() not in (0, None) and not state['frames'] and not state['error']:
                tail = ''
                try:
                    tail = ff_log.read_text(encoding='utf-8', errors='replace')[-500:]
                except Exception:
                    pass
                if tail.strip():
                    state['error'] = 'ffmpeg 退出（code %s）：%s' % (ff.returncode, tail.strip())
        except Exception:
            pass
        state['ended_ms'] = now_ms(); state['ended_iso'] = iso(state['ended_ms'])
        state['stop_reason'] = reason
        state['state'] = 'error' if (reason == 'error' or state.get('error')) and not state['frames'] else 'stopped'
        if state['frames']:
            try:
                state['duration_s'] = round((state['last_capture_ms'] - state['started_ms']) / 1000.0, 2)
                state['capture_span_s'] = round((state['last_capture_ms'] - state['first_capture_ms']) / 1000.0, 2)
                state['avg_bytes'] = round(state['bytes'] / state['frames'], 1)
                state['avg_token_est'] = round(state['tokens_est_total'] / state['frames'], 2)
            except Exception:
                pass
        write_json_atomic(status_path, state)
        try:
            print(json.dumps({'ok': state['state'] != 'error', 'frames': state['frames'], 'bytes': state['bytes'],
                              'frames_portrait_crop': state['frames_portrait_crop'], 'frames_full': state['frames_full'],
                              'tokens_est_total': state['tokens_est_total'],
                              'switches': state['switches'], 'stop_reason': reason, 'error': state.get('error')}, ensure_ascii=False))
        except Exception:
            pass
        try:
            sys.stdout.flush()
        except Exception:
            pass


if __name__ == '__main__':
    main()
