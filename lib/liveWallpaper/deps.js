// Cross-distro dependency and hardware-decode capability detector for
// Desktop Live Wallpapers and Lock Screen.
//
// Safe to import from GNOME Shell, GTK4 Preferences, renderer.js, and headless
// unit tests. Can also be executed directly as a short-lived probe subprocess:
//   gjs -m lib/liveWallpaper/deps.js --probe
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {decoderRanks, detectGpuInfo, rendererGpuEnv} from './media.js';

const DEPS_PATH = GLib.filename_from_uri(import.meta.url)[0];

/** Identify package manager family from /etc/os-release contents. */
export function detectDistro(osReleaseText = null) {
    let text = osReleaseText;
    if (text === null) {
        try {
            const [, bytes] = GLib.file_get_contents('/etc/os-release');
            text = new TextDecoder().decode(bytes);
        } catch {
            return 'unknown';
        }
    }
    const lower = String(text ?? '').toLowerCase();
    if (/^(id|id_like)=.*(fedora|nobara|rhel|centos|rocky|almalinux|bazzite)/m.test(lower))
        return 'fedora';
    if (/^(id|id_like)=.*(debian|ubuntu|pop|linuxmint|zorin|elementary|kali)/m.test(lower))
        return 'debian';
    if (/^(id|id_like)=.*(arch|manjaro|endeavouros|cachyos|garuda|steamos)/m.test(lower))
        return 'arch';
    if (/^(id|id_like)=.*(suse|opensuse|sles)/m.test(lower))
        return 'suse';
    return 'unknown';
}

const INSTALL_COMMANDS = Object.freeze({
    gtk4_sink: {
        fedora: 'sudo dnf install gstreamer1-plugin-gtk4 gstreamer1-plugins-base',
        debian: 'sudo apt install gstreamer1.0-gtk4 gstreamer1.0-plugins-base',
        arch: 'sudo pacman -S gst-plugin-gtk4 gst-plugins-base',
        suse: 'sudo zypper install gstreamer-plugins-rs gstreamer-plugins-base',
        unknown: 'Install GStreamer GTK4 plugin (gtk4paintablesink) and gstreamer-plugins-base',
    },
    gif_libav: {
        fedora: 'sudo dnf install gstreamer1-plugin-libav',
        debian: 'sudo apt install gstreamer1.0-libav',
        arch: 'sudo pacman -S gst-libav',
        suse: 'sudo zypper install gstreamer-plugins-libav',
        unknown: 'Install GStreamer libav plugin (gst-libav)',
    },
    glycin: {
        fedora: 'sudo dnf install glycin-libs glycin-gtk4-libs',
        debian: 'sudo apt install gir1.2-gly-2 gir1.2-glygtk4-2',
        arch: 'sudo pacman -S glycin-gtk4',
        suse: 'sudo zypper install typelib-1_0-Gly-2 typelib-1_0-GlyGtk4-2',
        unknown: 'Install libglycin-gtk4 (Gly-2 and GlyGtk4-2 GObject introspection typelibs)',
    },
    vp9_cache: {
        fedora: 'sudo dnf install gstreamer1-plugins-good',
        debian: 'sudo apt install gstreamer1.0-plugins-good',
        arch: 'sudo pacman -S gst-plugins-good',
        suse: 'sudo zypper install gstreamer-plugins-good',
        unknown: 'Install GStreamer good plugins (vp9enc, webmmux)',
    },
    vaapi_intel_h264: {
        fedora: 'sudo dnf swap libva-intel-media-driver intel-media-driver --allowerasing',
        debian: 'sudo apt install intel-media-va-driver-non-free gstreamer1.0-vaapi',
        arch: 'sudo pacman -S intel-media-driver gst-plugin-va',
        suse: 'sudo zypper install intel-media-driver gstreamer-plugins-va',
        unknown: 'Install Intel non-free VA-API media driver (intel-media-driver) and gst-plugin-va',
    },
    vaapi_amd: {
        fedora: 'sudo dnf swap mesa-va-drivers mesa-va-drivers-freeworld',
        debian: 'sudo apt install mesa-va-drivers gstreamer1.0-vaapi',
        arch: 'sudo pacman -S mesa gst-plugin-va',
        suse: 'sudo zypper install Mesa-libva gstreamer-plugins-va',
        unknown: 'Install Mesa VA-API drivers and GStreamer VA plugin (gst-plugin-va)',
    },
    vaapi_generic: {
        fedora: 'sudo dnf install gstreamer1-plugins-bad-free',
        debian: 'sudo apt install gstreamer1.0-vaapi',
        arch: 'sudo pacman -S gst-plugin-va',
        suse: 'sudo zypper install gstreamer-plugins-va',
        unknown: 'Install GStreamer VA-API / hardware video decoder plugins',
    },
});

/** Return the distro-specific shell install command for a dependency ID. */
export function installHint(distro, depId) {
    const table = INSTALL_COMMANDS[depId];
    if (!table)
        return '';
    return table[distro] ?? table.unknown;
}

/**
 * Evaluate a capability snapshot into actionable user issues.
 * Pure function so unit tests can simulate every distro & hardware combination.
 */
export function evaluateLiveDeps(caps, distro = 'unknown', decoderMode = 'auto') {
    const issues = [];
    const hint = id => installHint(distro, id);

    if (!caps?.gstAvailable || !caps?.hasGtk4Sink || !caps?.hasPlaybin) {
        issues.push({
            id: 'gtk4_sink',
            severity: 'error',
            title: 'GStreamer GTK4 video plugin is missing',
            message: 'Video wallpapers cannot play without gtk4paintablesink and playbin. Install it, then re-enable live wallpapers:',
            command: hint('gtk4_sink'),
        });
        return {ok: false, issues};
    }

    if (!caps.hasGifLibav && !caps.hasGlycin) {
        issues.push({
            id: 'gif_libav',
            severity: 'warning',
            title: 'Animated image decoders are missing',
            message: 'GIF, animated WebP, APNG, and AVIF wallpapers cannot animate without gst-libav or Glycin:',
            command: hint('gif_libav'),
        });
    } else if (!caps.hasGlycin) {
        issues.push({
            id: 'glycin',
            severity: 'info',
            title: 'Glycin GTK4 is not installed (optional)',
            message: 'GIF and videos work, but animated WebP, APNG, and AVIF require Glycin:',
            command: hint('glycin'),
        });
    }

    if (decoderMode !== 'software') {
        const hasAnyHw = Boolean(caps.hasHwVp9 || caps.hasHwH264 || caps.hasHwAv1 || caps.hasNvDec);
        if (!hasAnyHw) {
            const depId = caps.gpuVendor === 'intel' ? 'vaapi_intel_h264'
                : caps.gpuVendor === 'amd' ? 'vaapi_amd' : 'vaapi_generic';
            issues.push({
                id: 'no_hw_decode',
                severity: 'warning',
                title: 'No hardware video decoder detected',
                message: 'Videos will decode on the CPU (higher CPU usage). For low-power hardware decoding, install:',
                command: hint(depId),
            });
        } else if (caps.hasHwVp9 && !caps.hasHwH264 && !caps.hasNvDec && (caps.gpuVendor === 'intel' || caps.gpuVendor === 'amd')) {
            const depId = caps.gpuVendor === 'intel' ? 'vaapi_intel_h264' : 'vaapi_amd';
            const autoCacheNote = caps.hasVp9Enc && caps.hasWebmMux
                ? 'Short silent H.264/HEVC MP4 wallpapers will auto-cache as hardware-decoded VP9 (~3% CPU). For direct hardware H.264/HEVC decode:'
                : 'H.264/HEVC MP4 videos will use CPU decoding. For low-CPU hardware decoding:';
            issues.push({
                id: 'hw_h264_missing',
                severity: 'info',
                title: 'Hardware H.264/HEVC VA-API decoder unavailable',
                message: autoCacheNote,
                command: hint(depId),
            });
        }

        if (caps.hasHwVp9 && (!caps.hasVp9Enc || !caps.hasWebmMux)) {
            issues.push({
                id: 'vp9_cache',
                severity: 'info',
                title: 'VP9 background cache encoder unavailable',
                message: 'Large GIFs and software-decoded videos cannot be cached as low-CPU VP9 copies without vp9enc and webmmux:',
                command: hint('vp9_cache'),
            });
        }
    }

    return {ok: !issues.some(i => i.severity === 'error'), issues};
}

/**
 * Evaluate lock screen specific dependencies (fonts + live video readiness).
 */
export function evaluateLockDeps({
    fonts = [],
    hasLockVideo = false,
    liveEnabled = true,
    liveReport = null,
    styleEnabled = true,
} = {}) {
    const issues = [];
    if (!styleEnabled)
        return {ok: true, issues};

    const lowerFonts = new Set(fonts.map(f => String(f ?? '').toLowerCase()));
    const missingFonts = ['Doto', 'Bitcount Single'].filter(f => !lowerFonts.has(f.toLowerCase()));
    if (missingFonts.length) {
        issues.push({
            id: 'lock_fonts',
            severity: 'info',
            title: `Lock screen clock font${missingFonts.length > 1 ? 's' : ''} not installed`,
            message: `Missing ${missingFonts.join(' and ')} — the LED clock falls back to your system font until installed.`,
            command: '',
        });
    }

    if (hasLockVideo) {
        if (!liveEnabled) {
            issues.push({
                id: 'lock_live_disabled',
                severity: 'warning',
                title: 'Live wallpapers are turned off',
                message: 'Your lock screen background is a video/animation, but "Play Videos and Animations" is off in Desktop, Context Menu → Background. It will show as a still frame.',
                command: '',
            });
        }
        for (const issue of liveReport?.issues ?? []) {
            if (issue.severity === 'error' || issue.id === 'gif_libav')
                issues.push(issue);
        }
    }

    return {ok: !issues.some(i => i.severity === 'error'), issues};
}

/** Return true if a renderer error message indicates a missing system dependency. */
export function isMissingDepError(message) {
    return /gtk4paintablesink|playbin|glycin|missing/i.test(String(message ?? ''));
}

/**
 * Asynchronously probe live wallpaper dependencies in a short-lived subprocess
 * using the exact GPU environment renderer.js runs with (0 ms UI stall).
 */
const PROBE_TIMEOUT_MS = 8_000;

export function probeLiveDepsAsync(decoderMode = 'auto', cancellable = null) {
    return new Promise(resolve => {
        let proc = null;
        let settled = false;
        let timeoutId = 0;
        let cancelId = 0;
        const stop = () => {
            try { proc?.force_exit(); } catch {}
        };
        const finish = value => {
            if (settled) return;
            settled = true;
            if (timeoutId) {
                GLib.source_remove(timeoutId);
                timeoutId = 0;
            }
            if (cancelId && cancellable) {
                try { cancellable.disconnect(cancelId); } catch {}
                cancelId = 0;
            }
            resolve(value);
        };
        if (cancellable?.is_cancelled()) {
            finish(null);
            return;
        }
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
            });
            launcher.setenv('GST_PLUGIN_FEATURE_RANK', decoderRanks(decoderMode), true);
            launcher.unsetenv('OBS_VKCAPTURE');
            launcher.unsetenv('WAYLAND_SOCKET');
            for (const [k, v] of Object.entries(rendererGpuEnv(decoderMode)))
                launcher.setenv(k, v, true);
            launcher.setenv('GTK_USE_PORTAL', '0', true);
            launcher.setenv('GDK_DEBUG', 'no-portals', true);
            proc = launcher.spawnv(['gjs', '-m', DEPS_PATH, '--probe', decoderMode]);
            if (cancellable) {
                cancelId = cancellable.connect(() => {
                    stop();
                    finish(null);
                });
            }
            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PROBE_TIMEOUT_MS, () => {
                timeoutId = 0;
                stop();
                finish(null);
                return GLib.SOURCE_REMOVE;
            });
            proc.communicate_utf8_async(null, cancellable, (source, res) => {
                let parsed = null;
                try {
                    const [, stdout] = source.communicate_utf8_finish(res);
                    parsed = JSON.parse((stdout ?? '').trim());
                } catch {}
                finish(parsed);
            });
        } catch {
            stop();
            finish(null);
        }
    });
}

// ---------- CLI probe entry point ----------

async function runCliProbe(decoderMode) {
    const optional = async name => {
        try {
            return (await import(name)).default;
        } catch {
            return null;
        }
    };
    const Gst = await optional('gi://Gst?version=1.0');
    const Gly = await optional('gi://Gly?version=2');
    const GlyGtk4 = await optional('gi://GlyGtk4?version=2');

    let gstAvailable = false;
    if (Gst) {
        try {
            [gstAvailable] = Gst.init_check(null);
        } catch {
            gstAvailable = false;
        }
    }

    const hasFactory = name => Boolean(gstAvailable && Gst.ElementFactory.find(name));
    const hasRanked = name => Boolean(gstAvailable && (Gst.ElementFactory.find(name)?.get_rank() ?? 0) > 0);
    const gpu = detectGpuInfo();

    const caps = {
        gstAvailable,
        hasGtk4Sink: hasFactory('gtk4paintablesink'),
        hasPlaybin: hasFactory('playbin3') || hasFactory('playbin'),
        hasGifLibav: hasFactory('avdemux_gif') && hasFactory('avdec_gif'),
        hasGlycin: Boolean(Gly && GlyGtk4),
        hasVp9Enc: hasFactory('vp9enc'),
        hasWebmMux: hasFactory('webmmux'),
        hasHwVp9: hasRanked('vavp9dec') || hasRanked('qsvvp9dec'),
        hasHwH264: hasRanked('vah264dec') || hasRanked('qsvh264dec'),
        hasHwAv1: hasRanked('vaav1dec') || hasRanked('qsvav1dec'),
        hasNvDec: !gpu.hybrid && (hasRanked('nvh264dec') || hasRanked('nvvp9dec') || hasRanked('nvav1dec')),
        gpuVendor: gpu.vendor,
        hybrid: gpu.hybrid,
    };

    const distro = detectDistro();
    const report = evaluateLiveDeps(caps, distro, decoderMode);
    print(JSON.stringify({distro, decoderMode, caps, ...report}));
}

if (typeof ARGV !== 'undefined' && Array.isArray(ARGV) && ARGV.includes('--probe')) {
    const idx = ARGV.indexOf('--probe');
    const mode = ARGV[idx + 1] && !ARGV[idx + 1].startsWith('-') ? ARGV[idx + 1] : 'auto';
    await runCliProbe(mode);
}
