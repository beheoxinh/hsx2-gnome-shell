#!/usr/bin/env bash
# Isolated end-to-end test: own HOME, own D-Bus, own X server. Nothing of the
# live session is read or written. Screenshots land in $1 (default: a temp dir).
set -euo pipefail

HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
T=$(mktemp -d /tmp/hsx2-picker.XXXXXX)
SHOTS=$(realpath -m "${1:-$T/shots}")
mkdir -p "$T"/{home,run,config,data,state,cache,files,bin} "$SHOTS"
chmod 700 "$T/run"
echo hello > "$T/files/a.txt"

cat > "$T/bin/xdg-terminal-exec" <<EOF
#!/usr/bin/env bash
printf 'cwd=%s|args=%s|adw=%s|gdk=%s|gtk=%s\n' "\$PWD" "\$*" "\${ADW_DISABLE_PORTAL:-}" "\${GDK_DEBUG:-}" "\${GTK_USE_PORTAL:-}" >> "$T/terminal.log"
EOF
chmod +x "$T/bin/xdg-terminal-exec"

cat > "$T/bus.conf" <<EOF
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=$T</listen>
  <servicedir>$T/data/dbus-1/services</servicedir>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
EOF

ENV=(env -i PATH="$T/bin:/usr/bin" HOME="$T/home" XDG_RUNTIME_DIR="$T/run"
    XDG_CONFIG_HOME="$T/config" XDG_DATA_HOME="$T/data" XDG_STATE_HOME="$T/state"
    XDG_CACHE_HOME="$T/cache" XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_ID=hsx2-test-none
    GDK_BACKEND=x11 GSETTINGS_BACKEND=keyfile NO_AT_BRIDGE=1 GTK_A11Y=none
    PICKER_FILES="$T/files" PICKER_SHOTS="$SHOTS" PICKER_TERM_LOG="$T/terminal.log")

"${ENV[@]}" "$HERE/picker-ctl.sh" install-files

status=0
"${ENV[@]}" xvfb-run -a -s '-screen 0 1280x800x24' \
    dbus-run-session --config-file="$T/bus.conf" -- bash -c '
        PORTAL_BIN=$(for p in /usr/libexec/xdg-desktop-portal /usr/lib/xdg-desktop-portal /usr/lib/xdg-desktop-portal/xdg-desktop-portal; do [ -x "$p" ] && echo "$p" && break; done)
        "$PORTAL_BIN" -v > "$1/portal.log" 2>&1 &
        portal=$!
        gdbus wait --session --timeout 10 org.freedesktop.portal.Desktop
        python3 -I "$2/test-client.py"
        status=$?
        busctl --user list --no-legend | awk "/impl.portal.desktop.hsx2/ {print \$2}" | xargs -r kill
        kill $portal
        exit $status
    ' _ "$T" "$HERE" || status=$?

echo "--- request log"
cat "$T/state/hsx2-picker/requests.log" 2>/dev/null || true
echo "work dir: $T   screenshots: $SHOTS"
exit "$status"
