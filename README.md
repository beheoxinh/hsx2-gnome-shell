# Alienware Suite for GNOME Shell

All-in-one modular GNOME Shell extension suite (`alienware-hsx2coder-gnome@hsx2coder.github.com`).
Designed to work cleanly out of the box on any Linux distribution running GNOME Shell (Fedora, Ubuntu, Debian, Arch, openSUSE, NixOS, etc.) with graceful degradation when optional system packages are absent.

## Modules

1. **Bottom Panel Manager** (`alienware-dash-to-panel@hsx2coder`): taskbar, panel layout, window previews, tray/overflow fans, media controller, weather, audio visualizer.
2. **Top Bar Manager** (`alienware-topbar@hsx2coder`): top bar layout, multi-monitor clone bar, System Monitor, AppIndicator tray icons, Caps/Num/Touchpad indicator, Clipboard History, Command Menu.
3. **GNOME Customizer Manager** (`alienware-gnome-customizer-manager@hsx2coder`): User Shell Theme, Glassmorphism popups & overview backdrop, Square Corners, thin-line Lock Screen, Quick Settings (Display modes, Wired visibility, Proxy), Keyboard Shortcuts, Frame Probe, Optimizer, Notification Configurator.
4. **Window Application Manager** (`alienware-advanced-alt-tab@hsx2coder`): Alt+Tab window/app switcher, Windows FX (window & Show Apps animations, focus glow), Window Sizing, Custom File Picker (`xdg-desktop-portal`).
5. **Desktop, Context Menu** (`alienware-desktop-enable-gnome@hsx2coder`): Desktop icons (DING), Nautilus context menu & git emblems sync, multi-monitor static & live wallpapers.

## Installation

Clone or copy this repository into your user GNOME Shell extensions directory:

```bash
git clone git@github.com:beheoxinh/hsx2-gnome-shell.git \
  ~/.local/share/gnome-shell/extensions/alienware-hsx2coder-gnome@hsx2coder.github.com
gnome-extensions enable alienware-hsx2coder-gnome@hsx2coder.github.com
```

Then log out and log back in (Wayland) so GNOME Shell loads the extension.

> **Tip:** If you clone from source and edit `.gschema.xml` files, recompile schemas with `glib-compile-schemas --strict` (checked automatically by `./tools/check-all.sh`).

## Optional System Dependencies

Every core module loads without extra packages. Installing the optional packages below unlocks the corresponding features (exact install commands are also displayed directly in the extension's Preferences window):

| Feature | Required package / tool | Fedora / Nobara | Debian / Ubuntu | Arch Linux | openSUSE |
|---|---|---|---|---|---|
| **System Monitor** (CPU/RAM/Net/Disk) | `GTop-2.0` typelib (`libgtop`) | `sudo dnf install libgtop2` | `sudo apt install gir1.2-gtop-2.0` | `sudo pacman -S libgtop` | `sudo zypper install typelib-1_0-GTop-2_0` |
| **System Monitor** (live NM hot-plug; `/proc` fallback works without it) | `NM-1.0` typelib (`libnm`) | `sudo dnf install NetworkManager-libnm` | `sudo apt install gir1.2-nm-1.0` | `sudo pacman -S libnm` | `sudo zypper install typelib-1_0-NM-1_0` |
| **System Proxy** (saved passwords) | `Secret-1` typelib (`libsecret`) | `sudo dnf install libsecret` | `sudo apt install gir1.2-secret-1` | `sudo pacman -S libsecret` | `sudo zypper install typelib-1_0-Secret-1` |
| **Audio Visualizer** | `pw-record` (PipeWire) or `parec` (PulseAudio) | `sudo dnf install pipewire-utils` | `sudo apt install pipewire-audio-client-libraries` *(or `pulseaudio-utils`)* | `sudo pacman -S pipewire` | `sudo zypper install pipewire-tools` |
| **Live Video / GIF Wallpapers** | GStreamer GTK4 sink + libav | `sudo dnf install gstreamer1-plugin-gtk4 gstreamer1-plugins-base gstreamer1-plugin-libav` | `sudo apt install gstreamer1.0-gtk4 gstreamer1.0-plugins-base gstreamer1.0-libav` | `sudo pacman -S gst-plugin-gtk4 gst-plugins-base gst-libav` | `sudo zypper install gstreamer-plugins-rs gstreamer-plugins-base gstreamer-plugins-libav` |
| **Nautilus Context Menu & Git Emblems** | `nautilus-python` | `sudo dnf install nautilus-python` | `sudo apt install python3-nautilus` | `sudo pacman -S python-nautilus` | `sudo zypper install python3-nautilus` |
| **File Picker & Desktop Thumbnails** | `GnomeDesktop-4.0` / `3.0` typelib | `sudo dnf install gnome-desktop4` | `sudo apt install gir1.2-gnomedesktop-4.0` | `sudo pacman -S gnome-desktop-4` | `sudo zypper install typelib-1_0-GnomeDesktop-4_0` |

## WMClass Helper for input methods

The suite includes the D-Bus API of `wmclass-helper@local`. Disable the standalone copy if installed, then turn on **Preferences → Modules → Input Methods → WMClass Helper**. The switch works immediately, independently of the five modules. It is off by default: when enabled, other applications with session bus access can query the focused window's WM_CLASS, app ID and PID.

The service and interface are `org.gnome.Shell.WMClassHelper` at `/org/gnome/Shell/WMClassHelper`. The methods are `GetFocusedWindowClass`, `GetFocusedWindowAppId` and `GetFocusedWindowPID`. In Overview the two strings are `org.gnome.Overview` and the PID is `0`; with no focused window they are empty strings and `0`.

## Conflicting Standalone Extensions

Because Alienware Suite bundles its own dock, top bar, desktop icons, tray indicator, user theme, and Alt+Tab switcher, disable standalone copies of these extensions if they are installed (Ubuntu enables `ubuntu-dock`, `ding`, and `ubuntu-appindicators` by default):

- `dash-to-dock@micxgx.gmail.com` / `ubuntu-dock@ubuntu.com` / `dash-to-panel@jderose9.github.com`
- `ding@rastersoft.com` / `gtk4-ding@smedius.gitlab.com`
- `ubuntu-appindicators@ubuntu.com` / `appindicatorsupport@rgcjonas.gmail.com`
- `user-theme@gnome-shell-extensions.gcampax.github.com`
- `just-perfection-desktop@just-perfection`
- `advanced-alt-tab@G-dH.github.com`

## Verification & Diagnostics

```bash
./tools/check-all.sh          # Static syntax, imports, schemas, Shell API, wiring checks
gjs -m tests/run.js           # Full headless unit test suite
./tools/diag/suite-report.py  # Group real-session journal errors, crashes & metrics
```
