#!/usr/bin/env bash
# Route this user's portal file dialogs to the custom picker, and back.
# The "Custom Picker" page of Window Application Manager runs this.
#   picker-ctl.sh enable|disable [--later]   (--later: at the next login)
#   picker-ctl.sh status | log | install-files
#   picker-ctl.sh force-gtk on|off    (GTK apps too; needs a new login)
set -euo pipefail

HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
NAME=org.freedesktop.impl.portal.desktop.hsx2
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
CONFIG=${XDG_CONFIG_HOME:-$HOME/.config}
STATE=${XDG_STATE_HOME:-$HOME/.local/state}
PORTAL=$DATA/xdg-desktop-portal/portals/hsx2.portal
CONF=$CONFIG/xdg-desktop-portal/gnome-portals.conf
SERVICE=$DATA/dbus-1/services/$NAME.service
DESKTOP=$DATA/applications/$NAME.desktop
MARK='# written by hsx2 picker-ctl.sh'
SYSTEM_CONF=/usr/share/xdg-desktop-portal/gnome-portals.conf
GTK_ENV=$CONFIG/environment.d/50-hsx2-portal.conf
# Portal backends and D-Bus helpers they activate during startup are GTK
# programs: forced through the portal they would call the service that is
# waiting for them, deadlocking xdg-desktop-portal for the full 25 s D-Bus
# timeout at login.
DROPINS=(
    "$CONFIG/systemd/user/xdg-desktop-portal-gnome.service.d/50-hsx2.conf"
    "$CONFIG/systemd/user/xdg-desktop-portal-gtk.service.d/50-hsx2.conf"
)
# System D-Bus services activated without a dedicated systemd unit inherit the
# user manager's environment; wrap them in $DATA/dbus-1/services/ so they never
# recurse into xdg-desktop-portal during session startup.
DBUS_EXEMPTS=(
    org.gnome.Settings.GlobalShortcutsProvider
    org.gnome.Shell.PortalHelper
    org.gnome.Shell.Screencast
)

install_files() {
    if [[ -e $CONF ]] && ! grep -qxF "$MARK" "$CONF"; then
        echo "refusing to overwrite your own $CONF" >&2
        exit 1
    fi
    mkdir -p "${PORTAL%/*}" "${CONF%/*}" "${SERVICE%/*}" "${DESKTOP%/*}"
    printf '[portal]\nDBusName=%s\nInterfaces=org.freedesktop.impl.portal.FileChooser;\n' \
        "$NAME" > "$PORTAL"
    printf '[D-BUS Service]\nName=%s\nExec=/usr/bin/env GDK_DEBUG=no-portals GTK_USE_PORTAL=0 ADW_DISABLE_PORTAL=1 MALLOC_ARENA_MAX=2 /usr/bin/gjs -m "%s"\n' \
        "$NAME" "$HERE/picker.js" > "$SERVICE"
    printf '[Desktop Entry]\n%s\nType=Application\nName=File Picker\nIcon=folder-open-symbolic\nExec=/usr/bin/gjs -m "%s"\nStartupWMClass=%s\nNoDisplay=true\n' \
        "$MARK" "$HERE/picker.js" "$NAME" > "$DESKTOP"
    # A user file replaces the system one, so start from the system one.
    # Written only when it differs: its time tells when the routing changed.
    local conf
    conf=$(echo "$MARK"; cat "$SYSTEM_CONF"; echo 'org.freedesktop.impl.portal.FileChooser=hsx2;')
    [[ -e $CONF && $(<"$CONF") == "$conf" ]] || printf '%s\n' "$conf" > "$CONF"
}

# A picker that cannot start would leave apps without any file dialog.
check_picker() {
    env GDK_DEBUG=no-portals GTK_USE_PORTAL=0 ADW_DISABLE_PORTAL=1 \
        /usr/bin/gjs -m "$HERE/picker.js" --check >/dev/null || {
        echo 'the picker cannot start on this system' >&2
        exit 1
    }
}

remove_conf() {
    if [[ -e $CONF ]] && grep -qxF "$MARK" "$CONF"; then rm -f "$CONF"; fi
}

# Has the running portal service read the routing as it is now?
applied() {
    local pid age changed
    pid=$(systemctl --user show -p MainPID --value xdg-desktop-portal.service 2>/dev/null) || return 0
    [[ ${pid:-0} -gt 0 ]] || return 0   # not running: reads it when it starts
    age=$(ps -o etimes= -p "$pid") || return 0
    # a removed file leaves its time on the directory
    changed=$(stat -c %Y "$CONF" 2>/dev/null || stat -c %Y "${CONF%/*}" 2>/dev/null) || return 0
    (( $(date +%s) - age >= changed ))
}

status() {
    if ! { [[ -e $CONF ]] && grep -qxF "$MARK" "$CONF"; }; then
        echo disabled
    elif [[ -e $PORTAL ]] && grep -qF "\"$HERE/picker.js\"" "$SERVICE" 2>/dev/null; then
        echo enabled
    else
        echo broken
    fi
    if [[ -e $GTK_ENV ]]; then echo force-gtk on; else echo force-gtk off; fi
    if applied; then echo active; else echo next-login; fi
}

force_gtk_on() {
    local dropin name sys_svc usr_svc exec_line
    for dropin in "${DROPINS[@]}"; do
        mkdir -p "${dropin%/*}"
        printf '%s\n[Service]\nUnsetEnvironment=GDK_DEBUG GTK_USE_PORTAL\n' "$MARK" > "$dropin"
    done
    mkdir -p "$DATA/dbus-1/services"
    for name in "${DBUS_EXEMPTS[@]}"; do
        sys_svc="/usr/share/dbus-1/services/$name.service"
        usr_svc="$DATA/dbus-1/services/$name.service"
        [[ -r $sys_svc ]] || continue
        if [[ -e $usr_svc ]] && ! grep -qxF "$MARK" "$usr_svc"; then
            continue
        fi
        exec_line=$(sed -n 's/^Exec=//p' "$sys_svc" | head -n 1)
        [[ -n $exec_line ]] || continue
        printf '%s\n[D-BUS Service]\nName=%s\nExec=/usr/bin/env GDK_DEBUG=no-portals GTK_USE_PORTAL=0 ADW_DISABLE_PORTAL=1 %s\n' \
            "$MARK" "$name" "$exec_line" > "$usr_svc"
    done
    mkdir -p "${GTK_ENV%/*}"
    # GTK 3 reads GTK_USE_PORTAL; GTK 4 ignores it and reads GDK_DEBUG.
    printf '%s\nGTK_USE_PORTAL=1\nGDK_DEBUG=portals\n' "$MARK" > "$GTK_ENV"
}

force_gtk_off() {
    local dropin name usr_svc
    rm -f "$GTK_ENV"
    for dropin in "${DROPINS[@]}"; do
        rm -f "$dropin"
        rmdir "${dropin%/*}" 2>/dev/null || true
    done
    for name in "${DBUS_EXEMPTS[@]}"; do
        usr_svc="$DATA/dbus-1/services/$name.service"
        if [[ -e $usr_svc ]] && grep -qxF "$MARK" "$usr_svc"; then
            rm -f "$usr_svc"
        fi
    done
}

stop_backend() {
    local pid
    pid=$(busctl --user call org.freedesktop.DBus /org/freedesktop/DBus \
        org.freedesktop.DBus GetConnectionUnixProcessID s "$NAME" 2>/dev/null) || return 0
    kill "${pid#u }"
}

reload() {
    reload_bus
    stop_backend
    systemctl --user restart xdg-desktop-portal.service
}

reload_bus() {
    busctl --user call org.freedesktop.DBus /org/freedesktop/DBus \
        org.freedesktop.DBus ReloadConfig >/dev/null
}

case ${1:-} in
    install-files) install_files ;;
    enable)
        check_picker
        install_files
        if [[ ${2:-} == --later ]]; then reload_bus; else reload; fi
        echo enabled
        ;;
    disable)
        force_gtk_off
        systemctl --user daemon-reload
        remove_conf
        # Until the next login the running portal still asks for this picker:
        # it must stay able to start.
        if [[ ${2:-} != --later ]]; then
            rm -f "$PORTAL" "$SERVICE" "$DESKTOP"
            reload
        else
            rm -f "$DESKTOP"
            reload_bus 2>/dev/null || true
        fi
        echo disabled
        ;;
    force-gtk)
        case ${2:-} in
            on) force_gtk_on ;;
            off) force_gtk_off ;;
            *) echo "usage: $0 force-gtk on|off" >&2; exit 2 ;;
        esac
        systemctl --user daemon-reload
        reload_bus 2>/dev/null || true
        echo "force-gtk $2: log out and back in"
        ;;
    status) status ;;
    log) cat "$STATE/hsx2-picker/requests.log" 2>/dev/null || echo 'no requests yet' ;;
    *) echo "usage: $0 enable|disable [--later]|status|log|install-files|force-gtk on|off" >&2; exit 2 ;;
esac
