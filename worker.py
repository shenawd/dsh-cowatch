# -*- coding: utf-8 -*-
"""陪看打包器 · 后台工人：ffmpeg 无窗口抽帧 → Pillow 存 WebP 质量80 → manifest + tk 估算
规格（钉死，不做参数化）：120P 全彩（160×120，4:3 补边不裁）＋每 3 秒均匀 18 帧（6fps）＋ WebP 质量 80；全彩不量化。
用法：python worker.py --video <mp4> --start <秒> --end <秒> --out <包目录> --ffmpeg <ffmpeg.exe> --ffprobe <ffprobe.exe>
"""
import argparse, json, subprocess, sys, time
from datetime import datetime, timezone
from pathlib import Path
from PIL import Image

W, H, FPS, QUALITY = 160, 120, 6, 80


def probe_size(ffprobe, video):
    out = subprocess.check_output(
        [ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", video],
        text=True, stderr=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).strip()
    line = out.splitlines()[0].strip()
    w, h = line.split("x")
    return int(w), int(h)


def content_rect(src_w, src_h):
    """4:3 画布内按原比例放最大内容区，补边不裁。16:9 → 160×90（上下各15）；≈2.39:1 → 160×67（上26/下27）。"""
    if src_w <= 0 or src_h <= 0:
        raise ValueError("bad video size %sx%s" % (src_w, src_h))
    aspect = src_w / float(src_h)
    canvas_aspect = W / float(H)  # 4:3
    if aspect >= canvas_aspect:
        cw = W
        ch = max(2, int(round(W / aspect)))
        if ch > H:
            ch = H
        pad_x = 0
        pad_y = (H - ch) // 2
    else:
        ch = H
        cw = max(2, int(round(H * aspect)))
        if cw > W:
            cw = W
        pad_x = (W - cw) // 2
        pad_y = 0
    return cw, ch, pad_x, pad_y


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--start", type=float, required=True)
    ap.add_argument("--end", type=float, required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--ffmpeg", required=True)
    ap.add_argument("--ffprobe", required=True)
    a = ap.parse_args()

    video = str(Path(a.video).resolve())
    out = Path(a.out)
    frames_dir = out / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)
    for p in frames_dir.glob("frame_*.webp"):
        p.unlink()

    start = float(a.start)
    end = float(a.end)
    dur = end - start
    if dur <= 0:
        raise ValueError("end must be greater than start")

    src_w, src_h = probe_size(a.ffprobe, video)
    cw, ch, pad_x, pad_y = content_rect(src_w, src_h)
    vf = "fps=%d,scale=%d:%d:flags=lanczos,pad=%d:%d:%d:%d:color=black,format=rgb24" % (FPS, cw, ch, W, H, pad_x, pad_y)

    cmd = [a.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin",
           "-ss", ("%.3f" % start), "-i", video, "-t", ("%.3f" % dur),
           "-an", "-sn", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    frames = []
    total = 0
    n = 0
    frame_bytes = W * H * 3
    t0 = time.time()
    started_iso = datetime.now(timezone.utc).isoformat()
    try:
        while True:
            buf = proc.stdout.read(frame_bytes)
            if not buf or len(buf) < frame_bytes:
                break
            im = Image.frombytes("RGB", (W, H), buf)
            fp = frames_dir / ("frame_%05d.webp" % n)
            im.save(fp, "WEBP", quality=QUALITY)
            b = fp.stat().st_size
            frames.append({
                "index": n,
                "t": round(n / float(FPS), 3),
                "src_t": round(start + n / float(FPS), 3),
                "file": "frames/frame_%05d.webp" % n,
                "bytes": b,
            })
            total += b
            n += 1
    finally:
        try:
            proc.stdout.close()
        except Exception:
            pass
        err = proc.stderr.read().decode("utf-8", "replace")
        proc.stderr.close()
        rc = proc.wait()
    if rc != 0:
        raise RuntimeError("ffmpeg failed (rc=%s): %s" % (rc, err.strip()[:800]))
    if n == 0:
        raise RuntimeError("no frames extracted (empty range or unreadable video)")

    per_img = W * H / 750.0  # 25.6 tk/张（经验口径）
    token_total = round(n * per_img, 1)
    finished_iso = datetime.now(timezone.utc).isoformat()
    manifest = {
        "schema": "cowatch-manifest/1",
        "created_at": finished_iso,
        "timing": {
            "mode": "offline-pack（离线打包，不是实时陪看）",
            "started_at": started_iso,
            "finished_at": finished_iso,
            "worker_elapsed_s": round(time.time() - t0, 3),
            "realtime_e2e_rule_reserved": "实时陪看验收线（预留，2026-12-19 主人更新，取代旧≤2s）：T0=画面在主屏出现那一刻（测试片源时间/时间码），T1=鱼/探针能拿到并打开这一帧（记录本地墙钟）；端到端≤3s 合格，3–4s 极限边缘，>4s 不行。只算编码/压缩耗时不作数。三关跑完后另测；离线打包器不测这条。",
            "realtime_e2e_measured": False,
        },
        "source": {
            "path": video,
            "width": src_w, "height": src_h,
            "start_s": round(start, 3), "end_s": round(end, 3), "clip_duration_s": round(dur, 3),
        },
        "spec": {
            "name": "120P 全彩 + 6fps + WebP q80",
            "canvas": [W, H], "canvas_aspect": "4:3",
            "content": {"width": cw, "height": ch, "pad_x": pad_x, "pad_y": pad_y},
            "note_pad": "补边不裁：内容区 %dx%d，左右各%d、上下各%d（上 %d / 下 %d）像素黑边" % (cw, ch, pad_x, pad_y, pad_y, H - ch - pad_y),
            "fps": FPS, "sampling": "每 3 秒均匀 18 帧（每 1/6 秒 1 帧）",
            "format": "webp", "quality": QUALITY, "color": "RGB 全彩，不做量化",
            "token_per_image": per_img, "tokens_per_sec": round(FPS * per_img, 1), "tokens_per_min": round(FPS * per_img * 60, 1),
            "token_formula": "(宽×高)/750 = 160×120/750 = 25.6 tk/张（理论估算，不是账单）",
        },
        "counts": {"frames": n, "bytes": total, "avg_bytes": int(total / n)},
        "token": {"per_image": per_img, "total": token_total, "per_sec": round(FPS * per_img, 1), "per_min": round(FPS * per_img * 60, 1)},
        "frames": frames,
    }
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    with (out / "manifest.csv").open("w", encoding="utf-8", newline="") as f:
        f.write("index,t_sec,src_t_sec,file,bytes\n")
        for fr in frames:
            f.write("%d,%.3f,%.3f,%s,%d\n" % (fr["index"], fr["t"], fr["src_t"], fr["file"], fr["bytes"]))
    summary = {"ok": True, "frames": n, "bytes": total, "avg_bytes": int(total / n), "token_total": token_total,
               "elapsed_s": round(time.time() - t0, 2), "content": [cw, ch, pad_x, pad_y]}
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        sys.stderr.write("WORKER_ERROR: %s\n" % e)
        sys.exit(2)
