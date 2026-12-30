// Lock screen dependency banners for Gnome Customizer Manager preferences.
// Checks recommended LED clock fonts (Doto, Bitcount Single) and — when a
// custom video/animation is set as lock-screen-background — checks live
// wallpaper enablement and GStreamer/Glycin runtime readiness asynchronously.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {evaluateLockDeps, probeLiveDepsAsync} from '../../../../lib/liveWallpaper/deps.js';
import {mediaKind} from '../../../../lib/liveWallpaper/media.js';
import {syncDepIssueRows} from '../../../../lib/ui/depBanner.js';

function installedFontFamilies(widget) {
    try {
        return widget.get_pango_context().list_families().map(f => f.get_name());
    } catch {
        return [];
    }
}

function readDingLiveEnabled() {
    try {
        const schemas = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_parent().get_parent()
            .resolve_relative_path('alienware-desktop-enable-gnome@hsx2coder/schemas');
        const source = Gio.SettingsSchemaSource.new_from_directory(schemas.get_path(),
            Gio.SettingsSchemaSource.get_default(), false);
        const schema = source.lookup('org.gnome.shell.extensions.ding', true);
        if (!schema)
            return true;
        return new Gio.Settings({settings_schema: schema}).get_boolean('background-live-enabled');
    } catch {
        return true;
    }
}

function resolveBgPath(raw) {
    const s = String(raw ?? '').trim();
    if (!s)
        return '';
    if (s.includes('://')) {
        try {
            return Gio.File.new_for_uri(s).get_path() ?? '';
        } catch {
            return '';
        }
    }
    return s;
}

/** Attach live dependency warnings to the Lock screen PreferencesGroup. */
export function attachLockDepBanners(settings, group, page) {
    const rows = [];
    let cancellable = null;
    let cachedLiveReport = null;
    let destroyed = false;
    const fonts = installedFontFamilies(page);

    const render = () => {
        if (destroyed)
            return;
        const styleEnabled = settings.get_boolean('lock-screen-style');
        const bgPath = resolveBgPath(settings.get_string('lock-screen-background'));
        const hasLockVideo = Boolean(bgPath) && GLib.file_test(bgPath, GLib.FileTest.EXISTS) &&
            mediaKind(bgPath) !== 'image';
        const liveEnabled = hasLockVideo ? readDingLiveEnabled() : true;
        const report = evaluateLockDeps({
            fonts,
            hasLockVideo,
            liveEnabled,
            liveReport: cachedLiveReport,
            styleEnabled,
        });
        syncDepIssueRows(group, rows, report.issues);

        if (styleEnabled && hasLockVideo && !cachedLiveReport && !cancellable) {
            cancellable = new Gio.Cancellable();
            probeLiveDepsAsync('auto', cancellable).then(res => {
                cancellable = null;
                if (destroyed || !res)
                    return;
                cachedLiveReport = res;
                render();
            });
        }
    };

    const ids = [
        settings.connect('changed::lock-screen-style', render),
        settings.connect('changed::lock-screen-background', render),
    ];
    page.connect('destroy', () => {
        destroyed = true;
        cancellable?.cancel();
        cancellable = null;
        for (const id of ids.splice(0)) {
            try {
                settings.disconnect(id);
            } catch {}
        }
    });
    render();
}
