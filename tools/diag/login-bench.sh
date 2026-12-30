#!/usr/bin/env bash
# Isolated headless GNOME Shell 50.6 login & runtime performance benchmark.
# Boots a real private D-Bus + xdg-desktop-portal + gnome-shell --headless
# session with GTK_USE_PORTAL=1 & GDK_DEBUG=portals active, enables the full
# Alienware Suite (including DING, Live Wallpaper, and Custom Picker), collects
# real [perf] metrics, process RSS, and every Shell warning/error, then exits.
# Never touches the user's live desktop session or real home config.
set -euo pipefail

REPO=$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd)
UUID="alienware-hsx2coder-gnome@hsx2coder.github.com"
T=$(mktemp -d /tmp/hsx2-login-bench.XXXXXX)
cleanup() {
    fusermount3 -u "$T/run/doc" 2>/dev/null || true
    fusermount3 -u "$T/run/gvfs" 2>/dev/null || true
    rm -rf "$T" 2>/dev/null || true
}
trap cleanup EXIT

mkdir -p "$T"/{home/Desktop,run,config/dconf,data/gnome-shell/extensions,data/dbus-1/services,state,cache}
chmod 700 "$T/run"
ln -s "$REPO" "$T/data/gnome-shell/extensions/$UUID"
# Put a few files on the virtual Desktop so DING actually renders icons.
touch "$T/home/Desktop/alpha.txt" "$T/home/Desktop/beta.md"
mkdir -p "$T/home/Desktop/folder-a"

# Pick a real video/GIF wallpaper if the user has one, so liveWallpaper is exercised too.
BG_FILE=""
if [[ -d "$HOME/Pictures/GifBackground" ]]; then
    BG_FILE=$(find "$HOME/Pictures/GifBackground" -maxdepth 2 -type f \( -iname '*.mp4' -o -iname '*.webm' -o -iname '*.gif' \) | head -n 1 || true)
fi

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

# Install custom picker + D-Bus force-gtk exemptions into the isolated XDG dirs.
HOME="$T/home" XDG_CONFIG_HOME="$T/config" XDG_DATA_HOME="$T/data" \
    XDG_STATE_HOME="$T/state" XDG_CACHE_HOME="$T/cache" \
    bash "$REPO/tools/portal-picker/picker-ctl.sh" install-files

# Write the same D-Bus exemptions picker-ctl.sh force-gtk on installs (without
# calling systemctl --user on the live session).
for name in org.gnome.Settings.GlobalShortcutsProvider org.gnome.Shell.PortalHelper org.gnome.Shell.Screencast; do
    sys_svc="/usr/share/dbus-1/services/$name.service"
    [[ -r $sys_svc ]] || continue
    exec_line=$(sed -n 's/^Exec=//p' "$sys_svc" | head -n 1)
    [[ -n $exec_line ]] || continue
    printf '# written by hsx2 picker-ctl.sh\n[D-BUS Service]\nName=%s\nExec=/usr/bin/env GDK_DEBUG=no-portals GTK_USE_PORTAL=0 ADW_DISABLE_PORTAL=1 %s\n' \
        "$name" "$exec_line" > "$T/data/dbus-1/services/$name.service"
done
# Also exempt portal-gnome/gtk in the isolated bus (mirrors systemd drop-ins).
for name in org.freedesktop.impl.portal.desktop.gnome org.freedesktop.impl.portal.desktop.gtk; do
    sys_svc="/usr/share/dbus-1/services/$name.service"
    [[ -r $sys_svc ]] || continue
    exec_line=$(sed -n 's/^Exec=//p' "$sys_svc" | head -n 1)
    [[ -n $exec_line ]] || continue
    printf '# bench drop-in equivalent\n[D-BUS Service]\nName=%s\nExec=/usr/bin/env GDK_DEBUG=no-portals GTK_USE_PORTAL=0 ADW_DISABLE_PORTAL=1 %s\n' \
        "$name" "$exec_line" > "$T/data/dbus-1/services/$name.service"
done

# Pre-seed GSettings (keyfile backend) to enable our extension + background/live.
mkdir -p "$T/config/glib-2.0/settings"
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
background-enabled=$( [[ -n "$BG_FILE" ]] && echo true || echo false )
background-live-enabled=$( [[ -n "$BG_FILE" ]] && echo true || echo false )
background-source='file'
background-file='$BG_FILE'
EOF

WL_DISPLAY="wl-bench-$$"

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
    GTK_USE_PORTAL=1 \
    GDK_DEBUG=portals \
    dbus-run-session --config-file="$T/bus.conf" -- bash -c '
        set -euo pipefail
        T="$1"
        WL="$2"
        BG_FILE="$3"

        t_shell_start=$(date +%s%3N)
        gnome-shell --headless --no-x11 --virtual-monitor 1920x1200@60 --wayland-display "$WL" \
            > "$T/shell.log" 2>&1 &
        shell_pid=$!

        # Wait for Wayland socket
        for _ in $(seq 1 100); do
            [[ -S "$T/run/$WL" ]] && break
            sleep 0.1
        done
        export WAYLAND_DISPLAY="$WL"

        # Start real xdg-desktop-portal in parallel (simulating real login with GTK_USE_PORTAL=1)
        t_portal_start=$(date +%s%3N)
        /usr/libexec/xdg-desktop-portal > "$T/portal.log" 2>&1 &
        portal_pid=$!

        # Measure exact time until xdg-desktop-portal acquires its bus name
        if gdbus wait --session --timeout 30 org.freedesktop.portal.Desktop >/dev/null 2>&1; then
            t_portal_ready=$(date +%s%3N)
            echo "METRIC portal_startup_ms=$((t_portal_ready - t_portal_start))"
        else
            echo "METRIC portal_startup_ms=TIMEOUT"
        fi

        # Wait up to 15s for login-reveal, DING ready, and (if BG_FILE) live wallpaper first-frame
        for _ in $(seq 1 150); do
            has_suite=$(grep -c "\[alienware-suite\]\[perf\] phase=login " "$T/shell.log" || true)
            has_reveal=$(grep -c "\[alienware-suite\]\[perf\] phase=login-reveal" "$T/shell.log" || true)
            has_ding=$(grep -c "\[DING\]\[perf\] ready=" "$T/shell.log" || true)
            has_live=1
            if [[ -n "$BG_FILE" ]]; then
                has_live=$(grep -c "\[live-wallpaper\]\[perf\] first-frame=" "$T/shell.log" || true)
            fi
            if [[ $has_suite -gt 0 && $has_reveal -gt 0 && $has_ding -gt 0 && $has_live -gt 0 ]]; then
                break
            fi
            sleep 0.1
        done
        # Let steady-state settle briefly for RSS & warning observation
        sleep 1.5

        echo "=== PERF LINES ==="
        grep -E "\[perf\]" "$T/shell.log" "$T/portal.log" || true

        echo "=== LIVE RSS ==="
        python3 - "$T/run" <<'\''PY'\''
import os, sys
needle = f"XDG_RUNTIME_DIR={sys.argv[1]}".encode()
rows = []
for pid in os.listdir("/proc"):
    if not pid.isdigit():
        continue
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            if needle not in f.read():
                continue
        rss = 0
        with open(f"/proc/{pid}/status", "r") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    rss = int(line.split()[1])
                    break
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            cmd = f.read().replace(b"\x00", b" ").decode("utf-8", "replace").strip()
        rows.append((rss, pid, cmd[:120]))
    except OSError:
        continue
for rss, pid, cmd in sorted(rows, reverse=True):
    print(f"  pid={pid:<7s} {rss/1024:6.1f} MB  {cmd}")
PY

        echo "=== WARNINGS / ERRORS ==="
        grep -iE "JS ERROR|Timeout was reached|Can'\''t update stage views|Overwriting existing binding|watchdog-kill|Settings portal not found|CRITICAL|GLib-GObject-WARNING" \
            "$T/shell.log" "$T/portal.log" | head -n 40 || echo "(none)"

        echo "=== SHELL LOG TAIL ==="
        tail -n 35 "$T/shell.log"

        kill "$portal_pid" "$shell_pid" 2>/dev/null || true
        wait "$portal_pid" "$shell_pid" 2>/dev/null || true
    ' _ "$T" "$WL_DISPLAY" "$BG_FILE"
