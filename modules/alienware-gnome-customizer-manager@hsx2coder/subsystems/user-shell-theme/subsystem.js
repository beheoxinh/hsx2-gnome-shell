import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { getThemeDirs, getModeThemeDirs, lookupThemeSchema } from './util.js';

const SETTINGS_KEY = 'name';
let _resolvedThemeCache = {name: null, path: null};

export class UserShellThemeSubsystem {
    _settings = null;
    _changedId = 0;

    _moduleDir = null;

    constructor(moduleDir) {
        this._moduleDir = moduleDir;
    }

    start() {
        try {
            const schema = lookupThemeSchema(this._moduleDir);
            if (!schema)
                return;
            this._settings = new Gio.Settings({ settings_schema: schema });
            this._changedId = this._settings.connect(
                `changed::${SETTINGS_KEY}`,
                () => this._changeTheme()
            );
            this._changeTheme();
        } catch (e) {
            logError(e, '[UserShellTheme] start failed');
        }
    }

    stop() {
        try {
            if (this._settings && this._changedId) {
                this._settings.disconnect(this._changedId);
                this._changedId = 0;
            }
            this._settings = null;
            // A real disable gives GNOME its own theme back. The lock screen
            // also disables this module, and reloading the theme there is
            // exactly what _changeTheme avoids, so the theme stays across
            // lock/unlock and is not reloaded on the way back either.
            const locked = Main.sessionMode?.isLocked ||
                Main.sessionMode?.currentMode === 'unlock-dialog';
            if (!locked && (this._appliedStylesheet || globalThis.__alienwareAppliedShellTheme)) {
                Main.setThemeStylesheet(null);
                Main.loadTheme();
                this._appliedStylesheet = null;
                globalThis.__alienwareAppliedShellTheme = null;
            }
        } catch (e) {
            logError(e, '[UserShellTheme] stop failed');
        }
    }

    getThemeName() {
        try {
            return this._settings?.get_string(SETTINGS_KEY) ?? '';
        } catch (e) {
            logError(e, '[UserShellTheme] getThemeName failed');
            return '';
        }
    }

    setThemeName(name) {
        try {
            this._settings?.set_string(SETTINGS_KEY, name ?? '');
        } catch (e) {
            logError(e, '[UserShellTheme] setThemeName failed');
        }
    }

    _changeTheme() {
        // Theme reload mutates every shell actor. Never do that while Mutter is
        // entering unlock-dialog or rebuilding the stage after lock; DisplayConfig
        // is synchronous there and a reload can block the shell main loop.
        if (Main.sessionMode?.isLocked ||
            Main.sessionMode?.currentMode === 'unlock-dialog')
            return;

        let stylesheet = null;
        const themeName = this._settings.get_string(SETTINGS_KEY);
        const currentPath = Main.getThemeStylesheet()?.get_path() ?? null;
        if (themeName && _resolvedThemeCache.name === themeName &&
            _resolvedThemeCache.path && currentPath === _resolvedThemeCache.path)
            return;
        try {
            if (!themeName) {
                // '' means "Default". Returning early here left the previous
                // custom stylesheet active, so choosing Default did nothing.
                // Reload only if a custom theme is actually applied: on a
                // plain lock/unlock with Default selected this stays a no-op.
                if (this._appliedStylesheet || globalThis.__alienwareAppliedShellTheme) {
                    Main.setThemeStylesheet(null);
                    Main.loadTheme();
                    this._appliedStylesheet = null;
                    globalThis.__alienwareAppliedShellTheme = null;
                }
                return;
            }

            const stylesheetPaths = getThemeDirs()
                .map(dir => `${dir}/${themeName}/gnome-shell/gnome-shell.css`);
            stylesheetPaths.push(...getModeThemeDirs()
                .map(dir => `${dir}/${themeName}.css`));

            const found = stylesheetPaths.find(path => {
                try {
                    const file = Gio.File.new_for_path(path);
                    return file.query_exists(null);
                } catch {
                    return false;
                }
            });
            stylesheet = found;

            if (!stylesheet) {
                log('loading default theme (stylesheet not resolved yet, skip loadTheme)');
                return;
            }

            // Re-applying the stylesheet the shell already uses costs a full
            // theme reload (every actor re-styled) for nothing. Compare with
            // what is loaded, not with what this module applied: the module is
            // re-enabled on every lock/unlock cycle (exactly when mutter is
            // rebuilding stage views), and at login the User Themes extension,
            // which reads the same key, has usually loaded it already.
            const current = Main.getThemeStylesheet()?.get_path() ?? null;
            const resolvedPath = Gio.File.new_for_path(stylesheet).get_path();
            _resolvedThemeCache = {name: themeName, path: resolvedPath};
            if (current === resolvedPath)
                return;

            log(`[UserShellTheme] loading user theme: ${stylesheet}`);
            Main.setThemeStylesheet(stylesheet);
            try {
                Main.loadTheme();
                this._appliedStylesheet = stylesheet;
                globalThis.__alienwareAppliedShellTheme = stylesheet;
            } catch (e) {
                // put the previous stylesheet back, or the check above would
                // see this one as loaded and skip the retry
                Main.setThemeStylesheet(current);
                log(`[UserShellTheme] loadTheme failed, will retry on next change: ${e.message}`);
            }
        } catch (e) {
            log(`[UserShellTheme] _changeTheme failed: ${e.message}`);
        }
    }
}
