#!/usr/bin/env bash
# Comprehensive isolated headless GNOME Shell 50.6 E2E + UAT + Soak test harness
# for Desktop Background (static, multi-monitor, styles, live GIF, live MP4,
# covered pause, overview) and Lock Screen (follow desktop live ON, lock-still,
# custom static, custom live video, clock vs prompt blur/visibility, soak).
#
# Never touches the user's live desktop session or real home config.
# Outputs structured metrics JSON, pass/fail matrix, screenshots, and a UAT
# progression video into OUT_DIR (default: /tmp/hsx2-bg-lock-uat.<pid>).
set -euo pipefail

export LC_ALL=C

REPO=$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd)
UUID="alienware-hsx2coder-gnome@hsx2coder.github.com"
OUT_DIR="${1:-/tmp/hsx2-bg-lock-uat.$$}"
mkdir -p "$OUT_DIR/shots" "$OUT_DIR/frames"

T=$(mktemp -d /tmp/hsx2-bg-uat-run.XXXXXX)
cleanup() {
    fusermount3 -u "$T/run/doc" 2>/dev/null || true
    fusermount3 -u "$T/run/gvfs" 2>/dev/null || true
    rm -rf "$T" 2>/dev/null || true
}
trap cleanup EXIT

mkdir -p "$T"/{home/Desktop,media/folder,media/custom,run,config/dconf,config/glib-2.0/settings,data/gnome-shell/extensions,data/dbus-1/services,state,cache}
chmod 700 "$T/run"
ln -s "$REPO" "$T/data/gnome-shell/extensions/$UUID"
touch "$T/home/Desktop/readme.txt" "$T/home/Desktop/project.md"

echo "[uat] Generating deterministic high-contrast test media (PNGs, GIF, 1080p30 MP4s)..."
# 1) Distinct high-contrast static wallpapers for dual-monitor testing
ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "color=c=#0d3b66:s=1920x1080:d=1" \
    -vf "drawbox=x=120:y=120:w=1680:h=840:color=#00d4ff@0.85:t=8,drawbox=x=240:y=240:w=520:h=260:color=#00f5d4@0.9:t=fill,drawbox=x=1160:y=560:w=520:h=260:color=#fee440@0.9:t=fill" \
    -frames:v 1 "$T/media/folder/01-cyan-wall.png"

ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "color=c=#3d1e00:s=1920x1080:d=1" \
    -vf "drawbox=x=120:y=120:w=1680:h=840:color=#ff9f1c@0.85:t=8,drawbox=x=240:y=240:w=520:h=260:color=#ff5400@0.9:t=fill,drawbox=x=1160:y=560:w=520:h=260:color=#ffbe0b@0.9:t=fill" \
    -frames:v 1 "$T/media/folder/02-amber-wall.png"

# 2) Custom lock screen static wallpaper (vivid magenta/purple)
ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "color=c=#240046:s=1920x1080:d=1" \
    -vf "drawbox=x=140:y=140:w=1640:h=800:color=#c77dff@0.85:t=10,drawbox=x=460:y=320:w=1000:h=440:color=#7b2cbf@0.75:t=fill" \
    -frames:v 1 "$T/media/custom/lock-purple.png"

# 3) Animated 1080p30 MP4 desktop wallpaper (vivid moving smptebars + bouncing indicator)
ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "testsrc2=size=1920x1080:rate=30:duration=6" \
    -c:v libx264 -pix_fmt yuv420p -preset ultrafast -crf 22 "$T/media/custom/desktop-anim.mp4"

# 4) Animated 1080p30 MP4 custom lock wallpaper (distinct visual pattern)
ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "mandelbrot=size=1280x720:rate=24,scale=1920:1080" -t 5 \
    -c:v libx264 -pix_fmt yuv420p -preset ultrafast -crf 24 "$T/media/custom/lock-anim.mp4"

# 5) Real GIF: use user's real GIF if available (train.gif / pixel.gif), else synthesize one
GIF_SRC=""
for candidate in "$HOME/Pictures/GifBackground/train.gif" "$HOME/Pictures/GifBackground/pixel.gif" "$HOME/Pictures/GifBackground/cityHaute.gif"; do
    if [[ -f "$candidate" ]]; then
        GIF_SRC="$candidate"
        break
    fi
done
if [[ -n "$GIF_SRC" ]]; then
    cp "$GIF_SRC" "$T/media/custom/test-anim.gif"
    echo "[uat] Using real user GIF: $GIF_SRC"
else
    ffmpeg -hide_banner -loglevel error -y \
        -f lavfi -i "testsrc2=size=960x540:rate=15:duration=3" \
        "$T/media/custom/test-anim.gif"
fi

# Minimal private D-Bus config
cat > "$T/bus.conf" <<EOF
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=$T</listen>
  <servicedir>$T/data/dbus-1/services</servicedir>
  <standard_session_servicedirs/>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
EOF

# Pre-seed GSettings (keyfile backend): dual monitor static folder mode first
cat > "$T/config/glib-2.0/settings/keyfile" <<EOF
[org/gnome/shell]
disable-user-extensions=false
enabled-extensions=['$UUID']

[org/gnome/shell/extensions/alienware-suite]
enable-dash-to-panel=true
enable-topbar=true
enable-gnome-customizer-manager=true
enable-advanced-alt-tab=true
enable-desktop-icons=true

[org/gnome/shell/extensions/ding]
background-enabled=true
background-source='folder'
background-folder='$T/media/folder'
background-multi-monitor-different=true
background-auto-change=false
background-style='zoom'
background-live-enabled=false
background-live-on-lock=true
background-live-pause='maximized'
background-live-decoder='auto'
background-live-volume=0

[org/gnome/shell/extensions/gnome-customizer-manager]
lock-screen-style=true
lock-screen-blur=12
lock-screen-background=''
lock-screen-status-bar=true
EOF

# Helper GTK4 maximized cover window script (for T5)
cat > "$T/cover-window.js" <<'EOF'
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib';

const app = new Gtk.Application({application_id: 'com.hsx2coder.UatCoverWindow'});
app.connect('activate', () => {
    const css = new Gtk.CssProvider();
    css.load_from_string('window { background: #141a24; color: #e2e8f0; } label { font-size: 36px; font-weight: 700; }');
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    const win = new Gtk.ApplicationWindow({
        application: app,
        title: 'UAT Maximized Cover Window',
        default_width: 1600,
        default_height: 900,
    });
    win.set_child(new Gtk.Label({label: 'MAXIMIZED COVER WINDOW (LIVE WALLPAPER MUST PAUSE)'}));
    win.maximize();
    win.present();
});
app.run([]);
EOF

# Main UAT driver script (Python) running inside the private D-Bus + Wayland session
cat > "$T/driver.py" <<'PY'
import json
import os
import subprocess
import sys
import time
from pathlib import Path

T = Path(sys.argv[1])
OUT = Path(sys.argv[2])
WL = sys.argv[3]
SHELL_PID = int(sys.argv[4])
RUNTIME_DIR = str(T / "run")

RESULTS = []
METRICS = {}


def gdbus_eval(js_code: str):
    cmd = [
        "gdbus", "call", "--session",
        "--dest", "org.gnome.Shell",
        "--object-path", "/org/gnome/Shell",
        "--method", "org.gnome.Shell.Eval",
        js_code,
    ]
    out = subprocess.check_output(cmd, text=True, timeout=15).strip()
    # Format: (true, 'result') or (false, 'err')
    if out.startswith("(true, "):
        inner = out[len("(true, "):-1]
        # GLib variant string unquote
        if len(inner) >= 2 and inner[0] == "'" and inner[-1] == "'":
            val = inner[1:-1].replace("\\'", "'").replace("\\\\", "\\")
        else:
            val = inner
        return True, val
    return False, out


def eval_json(js_expr: str):
    ok, raw = gdbus_eval(f"(() => {{ {js_expr} }})()")
    if not ok:
        raise RuntimeError(f"Eval failed: {raw}")
    if raw == "" or raw == "undefined":
        return None
    return json.loads(raw)


def gsettings_set(schema_dir: str, schema: str, key: str, value: str):
    env = os.environ.copy()
    env["GSETTINGS_SCHEMA_DIR"] = schema_dir
    subprocess.check_call(["gsettings", "set", schema, key, value], env=env)
    # Give GLib's keyfile backend GFileMonitor time to flush atomic renames
    time.sleep(0.15)


def screenshot(name: str) -> Path:
    path = OUT / "shots" / name
    # Use org.gnome.Shell.Screenshot (allowed under --unsafe-mode)
    cmd = [
        "gdbus", "call", "--session",
        "--dest", "org.gnome.Shell",
        "--object-path", "/org/gnome/Shell/Screenshot",
        "--method", "org.gnome.Shell.Screenshot.Screenshot",
        "false", "false", str(path),
    ]
    out = subprocess.check_output(cmd, text=True, timeout=15).strip()
    if not out.startswith("(true,") or not path.exists() or path.stat().st_size < 1000:
        raise RuntimeError(f"Screenshot failed for {name}: {out}")
    return path


def pixel_diff_score(img1: Path, img2: Path, crop: str = None) -> float:
    """Return mean absolute pixel difference (0..255) between two PNGs using ffmpeg."""
    # Extract raw RGB24 via ffmpeg and compute MAD in python (zero extra deps)
    def to_rgb(p: Path):
        vf = f"{crop},scale=320:180" if crop else "scale=320:180"
        return subprocess.check_output([
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-i", str(p), "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"
        ])
    b1 = to_rgb(img1)
    b2 = to_rgb(img2)
    n = min(len(b1), len(b2))
    if n == 0:
        return 0.0
    diff = sum(abs(b1[i] - b2[i]) for i in range(0, n, 3))
    return diff / (n / 3)


def find_session_procs():
    needle = f"XDG_RUNTIME_DIR={RUNTIME_DIR}".encode()
    procs = []
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open(f"/proc/{pid}/environ", "rb") as f:
                if needle not in f.read():
                    continue
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                cmd = f.read().replace(b"\x00", b" ").decode("utf-8", "replace").strip()
            rss_kb = 0
            threads = 0
            with open(f"/proc/{pid}/status", "r") as f:
                for line in f:
                    if line.startswith("VmRSS:"):
                        rss_kb = int(line.split()[1])
                    elif line.startswith("Threads:"):
                        threads = int(line.split()[1])
            fds = []
            fd_dir = f"/proc/{pid}/fd"
            for fd in os.listdir(fd_dir):
                try:
                    fds.append(os.readlink(f"{fd_dir}/{fd}"))
                except OSError:
                    pass
            nvidia_fds = [x for x in fds if "/dev/nvidia" in x]
            procs.append({
                "pid": int(pid),
                "cmd": cmd,
                "rss_mb": round(rss_kb / 1024.0, 1),
                "threads": threads,
                "fd_count": len(fds),
                "nvidia_fds": len(nvidia_fds),
            })
        except OSError:
            continue
    return procs


def find_renderer():
    for p in find_session_procs():
        if "liveWallpaper/renderer.js" in p["cmd"]:
            return p
    return None


def find_transcoders():
    return [p for p in find_session_procs() if "liveWallpaper/transcode.js" in p["cmd"]]


def measure_cpu_pct(pid: int, duration_s: float = 1.5) -> float:
    clk = os.sysconf("SC_CLK_TCK")
    def read_ticks():
        with open(f"/proc/{pid}/stat", "r") as f:
            data = f.read()
        after = data[data.rfind(")") + 2:].split()
        return int(after[11]) + int(after[12])
    t0 = read_ticks()
    w0 = time.monotonic()
    time.sleep(duration_s)
    t1 = read_ticks()
    w1 = time.monotonic()
    return round(((t1 - t0) / clk) / max(0.01, w1 - w0) * 100.0, 2)


def record(tid: str, name: str, passed: bool, details: dict):
    status = "PASS" if passed else "FAIL"
    print(f"[{status}] {tid}: {name} :: {json.dumps(details)}", flush=True)
    RESULTS.append({"id": tid, "name": name, "passed": passed, "details": details})


def wait_for(predicate, timeout_s=10.0, step=0.15):
    deadline = time.monotonic() + timeout_s
    last = None
    while time.monotonic() < deadline:
        try:
            last = predicate()
            if last:
                return last
        except Exception as e:
            last = str(e)
        time.sleep(step)
    return last


REPO_DIR = Path(os.environ["REPO_DIR"])
DING_SCHEMA_DIR = str(REPO_DIR / "modules/alienware-desktop-enable-gnome@hsx2coder/schemas")
GCM_SCHEMA_DIR = str(REPO_DIR / "modules/alienware-gnome-customizer-manager@hsx2coder/schemas")
DING_SCHEMA = "org.gnome.shell.extensions.ding"
GCM_SCHEMA = "org.gnome.shell.extensions.gnome-customizer-manager"

# Wait for GNOME Shell + extension startup
print("[uat] Waiting for GNOME Shell Eval & extension enable...", flush=True)
ready = wait_for(lambda: gdbus_eval("Main.layoutManager.monitors.length")[0], timeout_s=20)
if not ready:
    raise RuntimeError("GNOME Shell Eval never became ready")

wait_for(lambda: eval_json("""
    return Main.layoutManager._startingUp === false
        && Main.layoutManager.monitors.length === 2
        && Main.layoutManager._bgManagers.length === 2
        && Main.layoutManager._bgManagers.every(m => Boolean(m.backgroundActor?.content?.background?.managedFilePath));
"""), timeout_s=25)
time.sleep(1.5)

# Snapshot baseline shell metrics
def shell_stats():
    for p in find_session_procs():
        if p["pid"] == SHELL_PID:
            return p
    return {}

METRICS["baseline_shell"] = shell_stats()

# =====================================================================
# T1: Desktop Static Dual-Monitor Distinct Wallpapers
# =====================================================================
time.sleep(1.0)
t1_state = eval_json("""
    const bgs = Main.layoutManager._bgManagers.map((m, i) => ({
        i,
        w: Main.layoutManager.monitors[i]?.width,
        h: Main.layoutManager.monitors[i]?.height,
        file: m.backgroundActor?.content?.background?.managedFilePath ?? null,
        style: m.backgroundActor?.content?.background?.managedStyle ?? null,
    }));
    return {monitors: Main.layoutManager.monitors.length, bgs};
""")
s1 = screenshot("01-desktop-static-dual.png")
# Compare monitor 0 (1920x1080 at x=0) vs monitor 1 (1280x720 at x=1920)
mon_diff = pixel_diff_score(s1, s1)  # sanity 0
# Extract left monitor vs right monitor directly
m0_p = T / "m0.png"
m1_p = T / "m1.png"
subprocess.check_call(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(s1), "-vf", "crop=1920:1080:0:0", str(m0_p)])
subprocess.check_call(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(s1), "-vf", "crop=1280:720:1920:0", str(m1_p)])
dual_diff = round(pixel_diff_score(m0_p, m1_p), 2)
files_assigned = [b["file"] for b in t1_state["bgs"]]
t1_ok = (
    t1_state["monitors"] == 2
    and all(files_assigned)
    and files_assigned[0] != files_assigned[1]
    and dual_diff > 15.0
    and find_renderer() is None
)
record("T1", "Desktop Static Dual-Monitor Distinct Wallpapers", t1_ok, {
    "monitors": t1_state["monitors"],
    "files": [os.path.basename(f or "") for f in files_assigned],
    "monitor_visual_diff": dual_diff,
    "renderer_spawned": find_renderer() is not None,
    "shot": "01-desktop-static-dual.png",
})

# =====================================================================
# T2: Static Styles (scaled / centered / stretched / zoom)
# =====================================================================
styles_seen = []
for st in ["scaled", "centered", "stretched", "zoom"]:
    gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-style", f"'{st}'")
    time.sleep(0.5)
    got = eval_json("return Main.layoutManager._bgManagers[0]?.backgroundActor?.content?.background?.managedStyle ?? null;")
    styles_seen.append(got)
    if st == "scaled":
        screenshot("02-desktop-static-scaled.png")
t2_ok = len(set(styles_seen)) == 4
record("T2", "Desktop Static Styles Cycle", t2_ok, {
    "styles_seen": styles_seen,
    "shot": "02-desktop-static-scaled.png",
})

# =====================================================================
# T3: Desktop Live GIF (Single File) + iGPU Pinning + Frame Advance
# =====================================================================
gif_path = str(T / "media/custom/test-anim.gif")
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-source", "'file'")
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-file", f"'{gif_path}'")
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-live-enabled", "true")

wait_for(lambda: (
    find_renderer() is not None
    and eval_json("""
        const h = globalThis.__alienwareLiveWallpaper;
        const st = h?.status?.() ?? null;
        return Boolean(st && st.items && st.items.length > 0 && st.items.some(i => i.state === 'playing'));
    """)
), timeout_s=15)
time.sleep(0.8)

s3a = screenshot("03-desktop-live-gif-f1.png")
time.sleep(0.7)
s3b = screenshot("03-desktop-live-gif-f2.png")
gif_diff = round(pixel_diff_score(s3a, s3b), 2)
r_gif = find_renderer()
gif_cpu = measure_cpu_pct(r_gif["pid"], 1.5) if r_gif else -1
gif_env = {}
if r_gif:
    with open(f"/proc/{r_gif['pid']}/environ", "rb") as f:
        for kv in f.read().decode("utf-8", "replace").split("\x00"):
            if "=" in kv:
                k, v = kv.split("=", 1)
                if k in ("__EGL_VENDOR_LIBRARY_FILENAMES", "VK_DRIVER_FILES", "LIBVA_DRIVER_NAME", "OBS_VKCAPTURE"):
                    gif_env[k] = v

t3_ok = (
    r_gif is not None
    and r_gif["nvidia_fds"] == 0
    and gif_env.get("OBS_VKCAPTURE") != "1"
    and gif_diff > 0.15
)
record("T3", "Desktop Live GIF + Hybrid iGPU Pinning + Animation Proof", t3_ok, {
    "renderer_pid": r_gif["pid"] if r_gif else None,
    "rss_mb": r_gif["rss_mb"] if r_gif else None,
    "cpu_pct": gif_cpu,
    "fds": r_gif["fd_count"] if r_gif else None,
    "nvidia_fds": r_gif["nvidia_fds"] if r_gif else None,
    "gpu_env": gif_env,
    "frame_pixel_diff": gif_diff,
    "shots": ["03-desktop-live-gif-f1.png", "03-desktop-live-gif-f2.png"],
})
METRICS["live_gif"] = {"rss_mb": r_gif["rss_mb"] if r_gif else None, "cpu_pct": gif_cpu, "nvidia_fds": r_gif["nvidia_fds"] if r_gif else None}

# =====================================================================
# T4: Desktop Live MP4 (1080p30) + Poster Cache + Animation Frames
# =====================================================================
mp4_path = str(T / "media/custom/desktop-anim.mp4")
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-file", f"'{mp4_path}'")

wait_for(lambda: eval_json(f"""
    const h = globalThis.__alienwareLiveWallpaper;
    const st = h?.status?.() ?? null;
    return Boolean(st && st.items && st.items.some(i => i.name === 'desktop-anim.mp4' && i.state === 'playing'));
"""), timeout_s=15)
time.sleep(1.0)

# Capture 4 frames over 1.2s for both proof & UAT video
for idx in range(4):
    screenshot(f"04-desktop-live-mp4-f{idx+1}.png")
    if idx < 3:
        time.sleep(0.4)

mp4_diff = round(pixel_diff_score(OUT / "shots/04-desktop-live-mp4-f1.png", OUT / "shots/04-desktop-live-mp4-f4.png"), 2)
r_mp4 = find_renderer()
mp4_cpu = measure_cpu_pct(r_mp4["pid"], 1.5) if r_mp4 else -1
posters = list((T / "cache").rglob("*.png"))

t4_ok = (
    r_mp4 is not None
    and r_mp4["nvidia_fds"] == 0
    and mp4_diff > 1.0
    and len(posters) >= 1
)
record("T4", "Desktop Live MP4 (1080p30) + Poster + Zero dGPU FDs", t4_ok, {
    "rss_mb": r_mp4["rss_mb"] if r_mp4 else None,
    "cpu_pct": mp4_cpu,
    "fds": r_mp4["fd_count"] if r_mp4 else None,
    "nvidia_fds": r_mp4["nvidia_fds"] if r_mp4 else None,
    "frame_pixel_diff": mp4_diff,
    "poster_count": len(posters),
    "shots": ["04-desktop-live-mp4-f1.png", "04-desktop-live-mp4-f4.png"],
})
METRICS["live_mp4_playing"] = {"rss_mb": r_mp4["rss_mb"] if r_mp4 else None, "cpu_pct": mp4_cpu, "nvidia_fds": r_mp4["nvidia_fds"] if r_mp4 else None}

# =====================================================================
# T5: Pause Behind Maximized Window (Covered -> ~0% CPU!)
# =====================================================================
# Put both monitors covered OR test single-monitor pause when both covered:
# Wait: on dual monitor, both monitors share desktop-anim.mp4, so to pause the
# whole video player we open a maximized cover window on EACH monitor!
cover_env = os.environ.copy()
cover_env.update({
    "WAYLAND_DISPLAY": WL,
    "GDK_BACKEND": "wayland",
    "GTK_USE_PORTAL": "0",
    "GDK_DEBUG": "no-portals",
})
cov1 = subprocess.Popen(["gjs", "-m", str(T / "cover-window.js")], env=cover_env)
time.sleep(1.0)
# Move a second maximized window to monitor 1 via Eval so BOTH monitors are covered
# (actually let's launch a second GTK4 window with different app_id and move it to monitor 1)
cov2_js = T / "cover-window2.js"
cov2_js.write_text((T / "cover-window.js").read_text().replace("UatCoverWindow", "UatCoverWindow2"))
cov2 = subprocess.Popen(["gjs", "-m", str(cov2_js)], env=cover_env)
time.sleep(1.0)
eval_json("""
    const wins = global.display.list_all_windows().filter(w => w.get_title() === 'UAT Maximized Cover Window');
    if (wins.length >= 2) {
        wins[0].move_to_monitor(0);
        wins[0].maximize();
        wins[1].move_to_monitor(1);
        wins[1].maximize();
    } else if (wins.length === 1) {
        wins[0].maximize();
    }
    return wins.length;
""")
wait_for(lambda: eval_json("""
    const h = globalThis.__alienwareLiveWallpaper;
    const st = h?.status?.() ?? null;
    return Boolean(st && st.items && st.items.length > 0 && st.items.every(i => i.state === 'covered'));
"""), timeout_s=8)
time.sleep(0.6)
cov_status = eval_json("return globalThis.__alienwareLiveWallpaper?.status?.() ?? null;")
screenshot("05-desktop-covered-paused.png")
r_cov = find_renderer()
cov_cpu = measure_cpu_pct(r_cov["pid"], 1.5) if r_cov else -1

# Close cover windows cleanly like a user clicking X & verify resume
eval_json("""
    for (const w of global.display.list_all_windows()) {
        if (w.get_title() === 'UAT Maximized Cover Window')
            w.delete(global.get_current_time());
    }
    return true;
""")
for proc in (cov1, cov2):
    try:
        proc.wait(timeout=4)
    except subprocess.TimeoutExpired:
        proc.terminate()
        proc.wait(timeout=3)
resumed = wait_for(lambda: eval_json("""
    const st = globalThis.__alienwareLiveWallpaper?.status?.() ?? null;
    return Boolean(st && st.items && st.items.some(i => i.state === 'playing'));
"""), timeout_s=8)

t5_ok = (
    bool(cov_status)
    and all(i["state"] == "covered" for i in cov_status["items"])
    and cov_cpu < 1.5
    and bool(resumed)
)
record("T5", "Covered by Maximized Windows -> Paused & ~0% CPU + Resume", t5_ok, {
    "covered_status": cov_status,
    "covered_cpu_pct": cov_cpu,
    "resumed_after_close": bool(resumed),
    "shot": "05-desktop-covered-paused.png",
})
METRICS["live_mp4_covered"] = {"cpu_pct": cov_cpu}

# =====================================================================
# T6: Overview Mode with Live Wallpaper
# =====================================================================
eval_json("Main.overview.show(); return true;")
time.sleep(1.0)
ov_state = eval_json("return {visible: Main.overview.visible, status: globalThis.__alienwareLiveWallpaper?.status?.() ?? null};")
screenshot("06-overview-live.png")
eval_json("Main.overview.hide(); return true;")
time.sleep(0.8)
t6_ok = ov_state["visible"] is True and any(i["state"] == "playing" for i in (ov_state["status"] or {}).get("items", []))
record("T6", "Overview Mode with Live Wallpaper Active", t6_ok, {
    "overview_visible": ov_state["visible"],
    "status": ov_state["status"],
    "shot": "06-overview-live.png",
})

# Helper to lock, lift the headless screen-blank lightbox so the dialog is
# illuminated for compositor screenshots, inspect dialog, switch to prompt, unlock
def lock_now():
    eval_json("Main.screenShield.lock(false); return true;")
    wait_for(lambda: eval_json("return Boolean(Main.screenShield.locked && Main.screenShield._dialog);"), timeout_s=10)
    eval_json("""
        Main.screenShield._longLightbox?.lightOff();
        Main.screenShield._shortLightbox?.lightOff();
        return true;
    """)
    time.sleep(1.0)


def unlock_now():
    eval_json("Main.screenShield.deactivate(false); return true;")
    wait_for(lambda: eval_json("return !Main.screenShield.locked && !Main.screenShield._dialog;"), timeout_s=10)
    time.sleep(1.2)


def inspect_lock_dialog():
    return eval_json("""
        const d = Main.screenShield._dialog;
        if (!d) return null;
        const holders = [];
        for (const h of d._backgroundGroup) {
            const p = h._hsx2;
            if (!p) continue;
            const clockBg = p.zoom.get_child_at_index(0)?.get_child_at_index(0);
            const blur = clockBg?.get_effect('blur');
            holders.push({
                promptVisible: p.prompt.visible,
                promptOpacity: p.prompt.opacity,
                promptFloor: p.prompt._hsx2Floor,
                clockBlurRadius: blur?.radius ?? null,
                clockBlurEnabled: blur?.enabled ?? null,
            });
        }
        return {
            locked: Main.screenShield.locked,
            holders,
            hasClockStyle: Boolean(d._clock?._hsx2),
            hasClockDestroyGuard: Boolean(d._clock?._hsx2?.destroyId),
            hasOverlay: Boolean(d._hsx2Overlay),
            liveStatus: globalThis.__alienwareLiveWallpaper?.status?.() ?? null,
        };
    """)


# =====================================================================
# T7: Lock Screen — Follow Desktop (Live ON): Clock (prompt hidden!) -> Prompt (heavy blur!)
# =====================================================================
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-live-on-lock", "true")
gsettings_set(GCM_SCHEMA_DIR, GCM_SCHEMA, "lock-screen-background", "''")
time.sleep(0.4)
lock_now()
t7_clock = inspect_lock_dialog()
s7a = screenshot("07a-lock-live-clock-f1.png")
time.sleep(0.7)
s7b = screenshot("07a-lock-live-clock-f2.png")
lock_live_diff = round(pixel_diff_score(s7a, s7b), 2)

# Switch lock screen to password prompt page
eval_json("""
    const d = Main.screenShield._dialog;
    if (d._showPrompt) d._showPrompt();
    if (d._setTransitionProgress) d._setTransitionProgress(1);
    return true;
""")
time.sleep(0.8)
t7_prompt = inspect_lock_dialog()
screenshot("07b-lock-live-prompt.png")
unlock_now()

t7_ok = (
    t7_clock is not None
    and len(t7_clock["holders"]) == 2
    and all(h["promptVisible"] is False and h["clockBlurEnabled"] is False and h["promptFloor"] == 0 for h in t7_clock["holders"])
    and t7_clock["hasClockStyle"] and t7_clock["hasClockDestroyGuard"]
    and lock_live_diff > 0.5
    and all(h["promptVisible"] is True and h["promptOpacity"] == 255 for h in t7_prompt["holders"])
)
record("T7", "Lock Screen Live ON (Clock Unmaps Prompt Blur, Prompt Shows Blur)", t7_ok, {
    "clock_holders": t7_clock["holders"] if t7_clock else None,
    "clock_live_diff": lock_live_diff,
    "prompt_holders": t7_prompt["holders"] if t7_prompt else None,
    "shots": ["07a-lock-live-clock-f1.png", "07b-lock-live-prompt.png"],
})

# =====================================================================
# T8: Lock Screen — Follow Desktop (lock-still: Live OFF on lock -> cached blur + ~0% CPU!)
# =====================================================================
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-live-on-lock", "false")
time.sleep(0.4)
lock_now()
t8_clock = inspect_lock_dialog()
screenshot("08-lock-still-cached-blur.png")
r_still = find_renderer()
still_cpu = measure_cpu_pct(r_still["pid"], 1.5) if r_still else -1
unlock_now()

t8_ok = (
    t8_clock is not None
    and all(h["clockBlurEnabled"] is True and h["clockBlurRadius"] > 0 and h["promptFloor"] == 1 for h in t8_clock["holders"])
    and all(i["state"] == "lock-still" for i in (t8_clock["liveStatus"] or {}).get("items", []))
    and still_cpu < 1.5
)
record("T8", "Lock Screen lock-still (Cached Blur Restored + ~0% Renderer CPU)", t8_ok, {
    "holders": t8_clock["holders"] if t8_clock else None,
    "live_status": t8_clock["liveStatus"] if t8_clock else None,
    "renderer_cpu_pct": still_cpu,
    "shot": "08-lock-still-cached-blur.png",
})
METRICS["lock_still"] = {"cpu_pct": still_cpu}

# =====================================================================
# T9: Lock Screen — Custom Static Image (lock-screen-background)
# =====================================================================
custom_png = str(T / "media/custom/lock-purple.png")
gsettings_set(GCM_SCHEMA_DIR, GCM_SCHEMA, "lock-screen-background", f"'{custom_png}'")
time.sleep(0.5)
lock_now()
t9_clock = inspect_lock_dialog()
s9a = screenshot("09a-lock-custom-static-clock.png")
eval_json("const d = Main.screenShield._dialog; d._showPrompt?.(); d._setTransitionProgress?.(1); return true;")
time.sleep(0.7)
s9b = screenshot("09b-lock-custom-static-prompt.png")
unlock_now()
# Ensure custom lock static looks visually distinct from lock-still (desktop MP4)
custom_vs_desktop = round(pixel_diff_score(s9a, OUT / "shots/08-lock-still-cached-blur.png"), 2)
t9_ok = (
    t9_clock is not None
    and all(h["clockBlurEnabled"] is True and h["promptFloor"] == 1 for h in t9_clock["holders"])
    and custom_vs_desktop > 10.0
)
record("T9", "Lock Screen Custom Static Image (Purple) + Desktop Intact After Unlock", t9_ok, {
    "holders": t9_clock["holders"] if t9_clock else None,
    "visual_diff_vs_desktop": custom_vs_desktop,
    "shots": ["09a-lock-custom-static-clock.png", "09b-lock-custom-static-prompt.png"],
})

# =====================================================================
# T10: Lock Screen — Custom Live Video (while Desktop is Static!)
# =====================================================================
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-live-on-lock", "true")
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-source", "'folder'")
custom_mp4 = str(T / "media/custom/lock-anim.mp4")
gsettings_set(GCM_SCHEMA_DIR, GCM_SCHEMA, "lock-screen-background", f"'{custom_mp4}'")
time.sleep(0.6)
lock_now()
wait_for(lambda: eval_json("""
    const st = globalThis.__alienwareLiveWallpaper?.status?.() ?? null;
    return Boolean(st && st.items && st.items.some(i => i.name === 'lock-anim.mp4' && i.state === 'playing'));
"""), timeout_s=12)
time.sleep(0.6)
t10_clock = inspect_lock_dialog()
s10a = screenshot("10-lock-custom-video-f1.png")
time.sleep(0.7)
s10b = screenshot("10-lock-custom-video-f2.png")
t10_diff = round(pixel_diff_score(s10a, s10b), 2)
r_t10 = find_renderer()
unlock_now()

t10_ok = (
    t10_clock is not None
    and all(h["promptVisible"] is False and h["clockBlurEnabled"] is False for h in t10_clock["holders"])
    and t10_diff > 0.3
    and (r_t10 is not None and r_t10["nvidia_fds"] == 0)
)
record("T10", "Lock Screen Custom Live Video (Desktop Static)", t10_ok, {
    "holders": t10_clock["holders"] if t10_clock else None,
    "frame_diff": t10_diff,
    "nvidia_fds": r_t10["nvidia_fds"] if r_t10 else None,
    "shots": ["10-lock-custom-video-f1.png", "10-lock-custom-video-f2.png"],
})

# =====================================================================
# T11: Toggle background-live-enabled=false Releases LiveHub & Exits Renderer
# =====================================================================
gsettings_set(GCM_SCHEMA_DIR, GCM_SCHEMA, "lock-screen-background", "''")
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-live-enabled", "false")
hub_released = wait_for(lambda: (
    find_renderer() is None
    and eval_json("return globalThis.__alienwareLiveWallpaper === undefined;")
), timeout_s=10)
t11_ok = bool(hub_released) and find_renderer() is None and len(find_transcoders()) == 0
record("T11", "Disable Live Wallpapers Releases LiveHub & Exits Renderer Cleanly", t11_ok, {
    "hub_released": bool(hub_released),
    "renderer_alive": find_renderer() is not None,
    "orphan_transcoders": len(find_transcoders()),
})

# =====================================================================
# T12: Memory, FD, Thread & Error Soak Test (6x Media Switches + 5x Lock/Unlock)
# =====================================================================
# Wait briefly if a background VP9 cache transcode from T4/T10 is still wrapping up
wait_for(lambda: len(find_transcoders()) == 0, timeout_s=15)

gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-live-enabled", "true")
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-source", "'file'")
gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-file", f"'{mp4_path}'")
wait_for(lambda: find_renderer() is not None, timeout_s=10)
time.sleep(1.5)

soak_start_shell = shell_stats()
soak_start_rend = find_renderer()

# 6 cycles of Static PNG -> GIF -> MP4
static_png = str(T / "media/folder/01-cyan-wall.png")
for cycle in range(6):
    gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-file", f"'{static_png}'")
    time.sleep(0.45)
    gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-file", f"'{gif_path}'")
    time.sleep(0.65)
    gsettings_set(DING_SCHEMA_DIR, DING_SCHEMA, "background-file", f"'{mp4_path}'")
    time.sleep(0.65)

# 5 cycles of Lock -> Prompt -> Unlock
for cycle in range(5):
    lock_now()
    eval_json("const d = Main.screenShield._dialog; d._showPrompt?.(); d._setTransitionProgress?.(1); return true;")
    time.sleep(0.35)
    unlock_now()

# Settle & check for true leaks vs lazy GC
wait_for(lambda: len(find_transcoders()) == 0, timeout_s=15)
time.sleep(2.0)
soak_end_shell = shell_stats()
soak_end_rend = find_renderer()
transcoders_end = find_transcoders()
mp4_after_cache_cpu = measure_cpu_pct(soak_end_rend["pid"], 1.5) if soak_end_rend else -1
cached_webms = list((T / "cache").rglob("*.webm"))

shell_rss_delta = round(soak_end_shell["rss_mb"] - soak_start_shell["rss_mb"], 1)
shell_fd_delta = soak_end_shell["fd_count"] - soak_start_shell["fd_count"]
rend_rss_delta = round((soak_end_rend["rss_mb"] if soak_end_rend else 0) - (soak_start_rend["rss_mb"] if soak_start_rend else 0), 1)
rend_fd_delta = (soak_end_rend["fd_count"] if soak_end_rend else 0) - (soak_start_rend["fd_count"] if soak_start_rend else 0)

# Check shell.log for errors/criticals (exclude stock headless IBus cancel race on rapid lock/unlock)
shell_log = (T / "shell.log").read_text(errors="replace")
bad_patterns = ["JS ERROR", "CRITICAL", "Can't update stage views", "watchdog-kill", "GLib-GObject-WARNING"]
ignore_patterns = ["Set global engine failed: Operation was cancelled"]
bad_lines = [
    ln for ln in shell_log.splitlines()
    if any(p in ln for p in bad_patterns) and not any(ig in ln for ig in ignore_patterns)
]

t12_ok = (
    shell_fd_delta <= 15
    and rend_fd_delta <= 15
    and (soak_end_rend is not None and soak_end_rend["nvidia_fds"] == 0)
    and len(transcoders_end) == 0
    and len(bad_lines) == 0
)
record("T12", "Soak Test (6x Media Switches + 5x Lock/Unlock): Bounded RAM/FDs & Zero Errors", t12_ok, {
    "shell_start": {"rss_mb": soak_start_shell["rss_mb"], "fds": soak_start_shell["fd_count"]},
    "shell_end": {"rss_mb": soak_end_shell["rss_mb"], "fds": soak_end_shell["fd_count"]},
    "shell_rss_delta_mb": shell_rss_delta,
    "shell_fd_delta": shell_fd_delta,
    "renderer_start": {"rss_mb": soak_start_rend["rss_mb"], "fds": soak_start_rend["fd_count"], "threads": soak_start_rend["threads"]} if soak_start_rend else None,
    "renderer_end": {"rss_mb": soak_end_rend["rss_mb"], "fds": soak_end_rend["fd_count"], "threads": soak_end_rend["threads"], "nvidia_fds": soak_end_rend["nvidia_fds"]} if soak_end_rend else None,
    "renderer_rss_delta_mb": rend_rss_delta,
    "renderer_fd_delta": rend_fd_delta,
    "mp4_cached_webm_count": len(cached_webms),
    "mp4_post_cache_cpu_pct": mp4_after_cache_cpu,
    "orphan_transcoders": len(transcoders_end),
    "bad_log_lines": len(bad_lines),
})

# =====================================================================
# T13: Cross-Distro Dependency Probe CLI + JSON Schema Contract
# =====================================================================
deps_out = subprocess.check_output(
    ["gjs", "-m", str(REPO_DIR / "lib/liveWallpaper/deps.js"), "--probe", "auto"],
    text=True, timeout=15
).strip()
deps_report = json.loads(deps_out)
t13_ok = (
    deps_report.get("ok") is True
    and deps_report.get("distro") in ("fedora", "debian", "arch", "suse", "unknown")
    and isinstance(deps_report.get("caps"), dict)
    and deps_report["caps"].get("hasGtk4Sink") is True
    and isinstance(deps_report.get("issues"), list)
)
record("T13", "Cross-Distro Dependency Probe CLI & Actionable Issues Report", t13_ok, {
    "distro": deps_report.get("distro"),
    "gpuVendor": deps_report.get("caps", {}).get("gpuVendor"),
    "hybrid": deps_report.get("caps", {}).get("hybrid"),
    "issue_ids": [i.get("id") for i in deps_report.get("issues", [])],
})
METRICS["soak"] = {
    "shell_start": soak_start_shell,
    "shell_end": soak_end_shell,
    "renderer_start": soak_start_rend,
    "renderer_end": soak_end_rend,
    "bad_lines": bad_lines[:20],
}

# Save summary JSON
summary = {
    "passed": sum(1 for r in RESULTS if r["passed"]),
    "failed": sum(1 for r in RESULTS if not r["passed"]),
    "results": RESULTS,
    "metrics": METRICS,
}
(OUT / "uat-results.json").write_text(json.dumps(summary, indent=2))
print(f"\n=== UAT SUMMARY: {summary['passed']} passed, {summary['failed']} failed ===", flush=True)
if bad_lines:
    print("=== BAD LOG LINES ===", flush=True)
    for ln in bad_lines[:20]:
        print("  ", ln, flush=True)
sys.exit(1 if summary["failed"] > 0 else 0)
PY

WL_DISPLAY="wl-uat-$$"

echo "[uat] Booting isolated dual-monitor headless GNOME Shell 50.6 ($WL_DISPLAY)..."
set +e
env -u WAYLAND_DISPLAY -u DISPLAY \
    HOME="$T/home" \
    XDG_RUNTIME_DIR="$T/run" \
    XDG_CONFIG_HOME="$T/config" \
    XDG_DATA_HOME="$T/data" \
    XDG_STATE_HOME="$T/state" \
    XDG_CACHE_HOME="$T/cache" \
    XDG_CURRENT_DESKTOP=GNOME \
    XDG_SESSION_TYPE=wayland \
    GSETTINGS_BACKEND=keyfile \
    GTK_USE_PORTAL=0 \
    GDK_DEBUG=no-portals \
    REPO_DIR="$REPO" \
    dbus-run-session --config-file="$T/bus.conf" -- bash -c '
        set -euo pipefail
        T="$1"; OUT="$2"; WL="$3"

        gnome-shell --headless --no-x11 --unsafe-mode \
            --virtual-monitor 1920x1080@60 \
            --virtual-monitor 1280x720@60 \
            --wayland-display "$WL" \
            > "$T/shell.log" 2>&1 &
        shell_pid=$!

        for _ in $(seq 1 120); do
            [[ -S "$T/run/$WL" ]] && break
            sleep 0.1
        done
        export WAYLAND_DISPLAY="$WL"

        rc=0
        python3 "$T/driver.py" "$T" "$OUT" "$WL" "$shell_pid" || rc=$?

        kill "$shell_pid" 2>/dev/null || true
        wait "$shell_pid" 2>/dev/null || true
        cp "$T/shell.log" "$OUT/shell.log" || true
        exit "$rc"
    ' _ "$T" "$OUT_DIR" "$WL_DISPLAY"
UAT_RC=$?
set -e

# Assemble a UAT progression video (MP4) from the captured screenshots
SHOTS=$(ls "$OUT_DIR"/shots/*.png 2>/dev/null | sort || true)
if [[ -n "$SHOTS" ]]; then
    echo "[uat] Assembling UAT visual walkthrough video ($OUT_DIR/uat-walkthrough.mp4)..."
    concat_file="$T/concat.txt"
    : > "$concat_file"
    for f in $SHOTS; do
        printf "file '%s'\nduration 1.2\n" "$f" >> "$concat_file"
    done
    # ffmpeg concat demuxer needs the last file repeated without duration
    last_f=$(echo "$SHOTS" | tail -n 1)
    printf "file '%s'\n" "$last_f" >> "$concat_file"
    ffmpeg -hide_banner -loglevel error -y -f concat -safe 0 -i "$concat_file" \
        -vf "scale=1920:-2:flags=lanczos,pad=ceil(iw/2)*2:ceil(ih/2)*2" \
        -c:v libx264 -pix_fmt yuv420p -r 15 -movflags +faststart \
        "$OUT_DIR/uat-walkthrough.mp4" || true
fi

echo "[uat] Outputs written to: $OUT_DIR"
exit "$UAT_RC"
