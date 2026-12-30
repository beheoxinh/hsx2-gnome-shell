// Background tab of Desktop, Context Menu preferences: master enable,
// live status + Next/Pause controls, default/per-monitor folder pickers,
// slideshow interval presets + custom spin, ordering, fit style, and sensitivity matrix.
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {probeLiveDepsAsync} from '../../../lib/liveWallpaper/deps.js';
import {syncDepIssueRows} from '../../../lib/ui/depBanner.js';
import {bindPathRow, contractPath, createPathRow} from '../../../lib/ui/pathPicker.js';
import {
    BG_KEYS,
    INTERVAL_PRESETS,
    LIVE_DECODER_OPTIONS,
    LIVE_PAUSE_OPTIONS,
    MAX_INTERVAL_SECONDS,
    MIN_INTERVAL_SECONDS,
    NEXT_SCOPE_OPTIONS,
    ORDER_OPTIONS,
    SOURCE_OPTIONS,
    STYLE_OPTIONS,
    clampIntervalSeconds,
    computeUiState,
    describeLive,
    describeLockRow,
    describeSingleFile,
    expandFolderPath,
    formatDuration,
    parseMonitorFolders,
    serializeMonitorFolders,
} from './constants.js';
import {DEFAULT_MAX_FILES, scanFolderAsync} from './scanner.js';

const DING_BUS_NAME = 'com.rastersoft.dingextension';
const DING_CONTROL_PATH = '/com/rastersoft/dingextension/control';

const esc = s => GLib.markup_escape_text(String(s ?? ''), -1);

// The Lock Screen page's settings: its own file replaces the wallpaper there
function lockScreenSettings() {
    try {
        const schemas = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_parent()
            .resolve_relative_path('alienware-gnome-customizer-manager@hsx2coder/schemas');
        const source = Gio.SettingsSchemaSource.new_from_directory(schemas.get_path(),
            Gio.SettingsSchemaSource.get_default(), false);
        return new Gio.Settings({
            settings_schema: source.lookup('org.gnome.shell.extensions.gnome-customizer-manager', true),
        });
    } catch (e) {
        logError(e, '[background prefs] no lock screen settings');
        return null;
    }
}

function makeCombo(title, subtitle, options) {
    const model = new Gtk.StringList();
    for (const opt of options)
        model.append(opt.label);
    return new Adw.ComboRow({title, subtitle, model});
}

export class BackgroundPage {
    constructor(schema) {
        this._schema = schema;
        this._handlerIds = [];
        this._monitorRows = [];
        this._monitors = [];
        this._runtimeStatus = null;
        this._fallbackCounts = new Map();
        this._fallbackErrors = new Map();
        this._destroyed = false;
        this._loaded = false;
        this._syncingMonitorFolders = false;
        this._syncingInterval = false;

        this._cancellable = new Gio.Cancellable();
        this._scanCancellable = null;
        this._depCancellable = null;
        this._depRows = [];
        this._scanDebounceId = 0;
        this._dbusSubIds = [];

        const currentSec = clampIntervalSeconds(this._schema.get_int(BG_KEYS.INTERVAL_SECONDS));
        this._customIntervalSelected = !INTERVAL_PRESETS.some(p => p.seconds === currentSec);

        this._buildGroups();
        this._bindControls();
        this._bindLockRow();
        this._syncSensitivityAndVisibility();
        this._refreshStatusRow();

        this._mapId = this.statusGroup.connect('map', () => {
            if (this._mapId) {
                this.statusGroup.disconnect(this._mapId);
                this._mapId = 0;
            }
            this._onFirstMap();
        });
    }

    get groups() {
        return [
            this.statusGroup,
            this.sourceGroup,
            this.liveGroup,
            this.multiMonitorGroup,
            this.slideshowGroup,
            this.displayGroup,
        ];
    }

    destroy() {
        this._destroyed = true;
        if (this._mapId) {
            try {
                this.statusGroup.disconnect(this._mapId);
            } catch {}
            this._mapId = 0;
        }
        if (this._scanDebounceId) {
            GLib.source_remove(this._scanDebounceId);
            this._scanDebounceId = 0;
        }
        this._cancellable?.cancel();
        this._scanCancellable?.cancel();
        this._depCancellable?.cancel();
        this._depRows = [];
        for (const id of this._handlerIds) {
            try {
                this._schema.disconnect(id);
            } catch {}
        }
        this._handlerIds = [];
        for (const id of this._lockIds)
            this._lock.disconnect(id);
        this._lockIds = [];
        for (const subId of this._dbusSubIds) {
            try {
                Gio.DBus.session.signal_unsubscribe(subId);
            } catch {}
        }
        this._dbusSubIds = [];
        this._clearMonitorRows();
    }

    _watch(key, fn) {
        this._handlerIds.push(this._schema.connect(`changed::${key}`, fn));
    }

    _buildGroups() {
        // ── Group 1: Master Switch & Status ──
        this.statusGroup = new Adw.PreferencesGroup({
            title: 'Background Manager',
            description: 'Native per-monitor wallpaper manager and automatic folder slideshow without modifying GNOME Settings.',
        });

        this._enabledRow = new Adw.SwitchRow({
            title: 'Enable Custom Background Manager',
            subtitle: 'Disable to immediately restore your default GNOME wallpaper.',
        });
        this._enabledRow.add_prefix(new Gtk.Image({icon_name: 'preferences-desktop-wallpaper-symbolic'}));
        this.statusGroup.add(this._enabledRow);

        this._statusRow = new Adw.ActionRow({
            title: 'Status',
            subtitle: 'Disabled.',
            subtitle_lines: 3,
        });
        this._statusRow.add_prefix(new Gtk.Image({icon_name: 'image-x-generic-symbolic'}));

        this._nextButton = new Gtk.Button({
            child: new Adw.ButtonContent({
                icon_name: 'media-skip-forward-symbolic',
                label: 'Next',
            }),
            tooltip_text: 'Switch to the next background now',
            valign: Gtk.Align.CENTER,
        });
        this._nextButton.connect('clicked', () => this._activateNext(-1));

        this._pauseButton = new Gtk.Button({
            icon_name: 'media-playback-pause-symbolic',
            tooltip_text: 'Pause or resume automatic slideshow',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        this._pauseButton.connect('clicked', () => {
            const cur = this._schema.get_boolean(BG_KEYS.PAUSED);
            this._schema.set_boolean(BG_KEYS.PAUSED, !cur);
        });

        this._statusRow.add_suffix(this._pauseButton);
        this._statusRow.add_suffix(this._nextButton);
        this.statusGroup.add(this._statusRow);

        // ── Group 2: Wallpaper Source ──
        this.sourceGroup = new Adw.PreferencesGroup({
            title: 'Wallpaper Source',
            description: 'Pictures (JPEG, PNG, WebP, AVIF, JXL, SVG, BMP, TIFF), animations (GIF, animated WebP, PNG, AVIF) and videos (MP4, WebM, MKV, MOV, AVI, OGV).',
        });
        this._sourceRow = makeCombo(
            'Source',
            'A folder that changes by itself, or one file that stays.',
            SOURCE_OPTIONS,
        );
        this.sourceGroup.add(this._sourceRow);

        // committed on pick or Apply: a half-typed path is not a file
        this._fileRow = createPathRow({
            title: 'Picture or Video',
            mode: 'media',
            apply: true,
            emptyMessage: 'Choose a picture, animation or video',
        });
        this.sourceGroup.add(this._fileRow);

        this._folderRow = createPathRow({
            title: 'Default Folder',
            mode: 'folder',
            emptyMessage: 'Choose a folder containing pictures or videos',
        });
        this.sourceGroup.add(this._folderRow);

        this._subfoldersRow = new Adw.SwitchRow({
            title: 'Include Subfolders',
            subtitle: 'Also scan nested directories inside wallpaper folders (up to 4 levels deep).',
        });
        this.sourceGroup.add(this._subfoldersRow);

        this._buildLiveGroup();

        // ── Group 3: Multi-Monitor ──
        this.multiMonitorGroup = new Adw.PreferencesGroup({
            title: 'Multi-Monitor',
            description: 'Display an independent, native-DPI wallpaper on each connected monitor.',
        });
        this._multiMonitorRow = new Adw.SwitchRow({
            title: 'Different Background per Monitor',
            subtitle: 'Show a distinct image on each display across Desktop, Overview, and Workspace Switch.',
        });
        this.multiMonitorGroup.add(this._multiMonitorRow);

        this._nextScopeRow = makeCombo(
            'Next Background Scope',
            'Which display(s) change when clicking "Next background" from the desktop menu.',
            NEXT_SCOPE_OPTIONS,
        );
        this.multiMonitorGroup.add(this._nextScopeRow);

        this._perMonitorFoldersRow = new Adw.SwitchRow({
            title: 'Per-Monitor Folders',
            subtitle: 'Assign a dedicated image folder per display connector. Empty entries fall back to Default Folder.',
        });
        this.multiMonitorGroup.add(this._perMonitorFoldersRow);

        // ── Group 4: Automatic Slideshow ──
        this.slideshowGroup = new Adw.PreferencesGroup({
            title: 'Automatic Slideshow',
            description: 'Zero-polling timer automatically pauses while locked, screen-off, or running fullscreen apps.',
        });
        this._autoChangeRow = new Adw.SwitchRow({
            title: 'Auto-Change Background',
            subtitle: 'Automatically rotate wallpapers on the schedule below.',
        });
        this.slideshowGroup.add(this._autoChangeRow);

        this._pausedRow = new Adw.SwitchRow({
            title: 'Pause Slideshow',
            subtitle: 'Temporarily pause automatic transitions (manual "Next background" still works).',
        });
        this.slideshowGroup.add(this._pausedRow);

        const intervalItems = [
            ...INTERVAL_PRESETS.map(p => ({id: String(p.seconds), label: p.label})),
            {id: 'custom', label: 'Custom\u2026'},
        ];
        this._intervalPresetRow = makeCombo(
            'Change Interval',
            'How often to switch to a new wallpaper.',
            intervalItems,
        );
        this.slideshowGroup.add(this._intervalPresetRow);

        const adj = new Gtk.Adjustment({
            lower: MIN_INTERVAL_SECONDS,
            upper: MAX_INTERVAL_SECONDS,
            step_increment: 10,
            page_increment: 60,
        });
        this._customIntervalRow = new Adw.SpinRow({
            title: 'Custom Interval (seconds)',
            subtitle: '',
            adjustment: adj,
            climb_rate: 10,
            digits: 0,
        });
        this.slideshowGroup.add(this._customIntervalRow);

        this._orderRow = makeCombo(
            'Playback Order',
            'Shuffle uses a no-repeat bag and avoids duplicate images across monitors.',
            ORDER_OPTIONS,
        );
        this.slideshowGroup.add(this._orderRow);

        this._pauseFullscreenRow = new Adw.SwitchRow({
            title: 'Skip While Fullscreen',
            subtitle: 'Defer automatic wallpaper changes while a game or fullscreen app is active.',
        });
        this.slideshowGroup.add(this._pauseFullscreenRow);

        // ── Group 5: Display & Startup ──
        this.displayGroup = new Adw.PreferencesGroup({
            title: 'Display and Startup',
        });
        this._styleRow = makeCombo(
            'Fit Style',
            'How each wallpaper image is scaled to fit the monitor.',
            STYLE_OPTIONS,
        );
        this.displayGroup.add(this._styleRow);

        this._changeOnStartupRow = new Adw.SwitchRow({
            title: 'Change on Startup',
            subtitle: 'Pick fresh wallpaper(s) on login instead of restoring the last displayed image.',
        });
        this.displayGroup.add(this._changeOnStartupRow);
    }

    _buildLiveGroup() {
        this.liveGroup = new Adw.PreferencesGroup({
            title: 'Videos and Animations',
            description: 'A still picture shows until playback starts, and whenever a file cannot play. Nothing plays while the screen is off. MP4 and WebM need less memory than a GIF. A large GIF is converted to video once, in the background, and plays from that copy.',
        });
        const add = row => {
            this.liveGroup.add(row);
            return row;
        };

        this._liveRow = add(new Adw.SwitchRow({
            title: 'Play Videos and Animations',
            subtitle: 'Off: still pictures only, and videos in the folder are skipped.',
        }));
        this._liveStatusRow = add(new Adw.ActionRow({
            title: 'Now Playing',
            subtitle: 'No video or animation on screen.',
            subtitle_lines: 4,
            css_classes: ['property'],
        }));
        this._liveLockRow = add(new Adw.SwitchRow({
            title: 'Animate the Lock Screen',
            subtitle: 'Off: the lock screen shows one still frame.',
        }));
        this._livePauseRow = add(makeCombo(
            'Pause When Covered',
            'Playback stops while a window hides the desktop.',
            LIVE_PAUSE_OPTIONS,
        ));
        this._liveBatteryRow = add(new Adw.SwitchRow({
            title: 'Pause on Battery',
            subtitle: 'Show a still frame while the computer is unplugged.',
        }));
        this._liveVolumeRow = add(new Adw.SpinRow({
            title: 'Video Volume',
            subtitle: '0 keeps videos silent. The lock screen is always silent.',
            adjustment: new Gtk.Adjustment({lower: 0, upper: 100, step_increment: 5, page_increment: 20}),
        }));
        this._liveFinishRow = add(new Adw.SwitchRow({
            title: 'Finish the Video Before Changing',
            subtitle: 'The slideshow waits for a playing video to reach its end.',
        }));
        this._liveDecoderRow = add(makeCombo(
            'Video Decoding',
            'Keep Automatic unless videos stutter or the fan runs.',
            LIVE_DECODER_OPTIONS,
        ));
    }

    _bindControls() {
        this._schema.bind(BG_KEYS.ENABLED, this._enabledRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        bindPathRow(this._schema, BG_KEYS.FOLDER, this._folderRow);
        bindPathRow(this._schema, BG_KEYS.FILE, this._fileRow);
        for (const [key, row] of [
            [BG_KEYS.LIVE_ENABLED, this._liveRow],
            [BG_KEYS.LIVE_ON_LOCK, this._liveLockRow],
            [BG_KEYS.LIVE_PAUSE_ON_BATTERY, this._liveBatteryRow],
            [BG_KEYS.LIVE_FINISH_VIDEO, this._liveFinishRow],
        ])
            this._schema.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        this._schema.bind(BG_KEYS.LIVE_VOLUME, this._liveVolumeRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        this._bindStringCombo(this._sourceRow, BG_KEYS.SOURCE, SOURCE_OPTIONS);
        this._bindStringCombo(this._livePauseRow, BG_KEYS.LIVE_PAUSE, LIVE_PAUSE_OPTIONS);
        this._bindStringCombo(this._liveDecoderRow, BG_KEYS.LIVE_DECODER, LIVE_DECODER_OPTIONS);
        this._schema.bind(BG_KEYS.INCLUDE_SUBFOLDERS, this._subfoldersRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        this._schema.bind(BG_KEYS.MULTI_MONITOR, this._multiMonitorRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        this._schema.bind(BG_KEYS.PER_MONITOR_FOLDERS, this._perMonitorFoldersRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        this._schema.bind(BG_KEYS.AUTO_CHANGE, this._autoChangeRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        this._schema.bind(BG_KEYS.PAUSED, this._pausedRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        this._schema.bind(BG_KEYS.PAUSE_FULLSCREEN, this._pauseFullscreenRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        this._schema.bind(BG_KEYS.CHANGE_ON_STARTUP, this._changeOnStartupRow, 'active', Gio.SettingsBindFlags.DEFAULT);

        this._bindStringCombo(this._nextScopeRow, BG_KEYS.NEXT_SCOPE, NEXT_SCOPE_OPTIONS);
        this._bindStringCombo(this._orderRow, BG_KEYS.ORDER, ORDER_OPTIONS);
        this._bindStringCombo(this._styleRow, BG_KEYS.STYLE, STYLE_OPTIONS);
        this._bindIntervalControls();

        for (const key of [
            BG_KEYS.ENABLED,
            BG_KEYS.MULTI_MONITOR,
            BG_KEYS.PER_MONITOR_FOLDERS,
            BG_KEYS.AUTO_CHANGE,
            BG_KEYS.PAUSED,
            BG_KEYS.SOURCE,
            BG_KEYS.FILE,
            BG_KEYS.LIVE_ENABLED,
        ]) {
            this._watch(key, () => {
                this._syncSensitivityAndVisibility();
                this._refreshStatusRow();
            });
        }

        this._watch(BG_KEYS.FOLDER, () => this._scheduleFallbackScan());
        this._watch(BG_KEYS.INCLUDE_SUBFOLDERS, () => this._scheduleFallbackScan());
        this._watch(BG_KEYS.LIVE_ENABLED, () => this._scheduleFallbackScan());
        this._watch(BG_KEYS.MONITOR_FOLDERS, () => {
            if (!this._syncingMonitorFolders)
                this._rebuildMonitorRows();
            this._scheduleFallbackScan();
        });
        this._watch(BG_KEYS.INTERVAL_SECONDS, () => this._refreshStatusRow());
        this._watch(BG_KEYS.LIVE_DECODER, () => this._refreshLiveDeps());
        this._watch(BG_KEYS.LIVE_ENABLED, () => this._refreshLiveDeps());
    }

    // The same rule as the lock screen: its style on, and the file there
    _bindLockRow() {
        this._lock = lockScreenSettings();
        this._lockIds = [];
        const sync = () => {
            const value = this._lock?.get_boolean('lock-screen-style')
                ? this._lock.get_string('lock-screen-background').trim() : '';
            const path = value.includes('://') ? Gio.File.new_for_uri(value).get_path() : value;
            this._liveLockRow.subtitle = esc(describeLockRow(
                path && GLib.file_test(path, GLib.FileTest.EXISTS) ? path : ''));
        };
        for (const key of ['lock-screen-style', 'lock-screen-background']) {
            if (this._lock)
                this._lockIds.push(this._lock.connect(`changed::${key}`, sync));
        }
        sync();
    }

    _bindStringCombo(row, key, options) {
        const ids = options.map(o => o.id);
        let syncing = false;
        const sync = () => {
            const idx = ids.indexOf(this._schema.get_string(key));
            if (idx >= 0 && row.selected !== idx) {
                syncing = true;
                row.selected = idx;
                syncing = false;
            }
        };
        sync();
        row.connect('notify::selected', () => {
            if (syncing)
                return;
            const id = ids[row.selected] ?? ids[0];
            if (this._schema.get_string(key) !== id)
                this._schema.set_string(key, id);
        });
        this._watch(key, sync);
    }

    _bindIntervalControls() {
        const customIndex = INTERVAL_PRESETS.length;
        const syncFromSchema = () => {
            this._syncingInterval = true;
            const sec = clampIntervalSeconds(this._schema.get_int(BG_KEYS.INTERVAL_SECONDS));
            this._customIntervalRow.set_value(sec);
            this._customIntervalRow.subtitle = `= ${formatDuration(sec)}`;

            const presetIdx = INTERVAL_PRESETS.findIndex(p => p.seconds === sec);
            if (presetIdx >= 0 && !this._customIntervalSelected) {
                this._intervalPresetRow.selected = presetIdx;
            } else {
                this._customIntervalSelected = true;
                this._intervalPresetRow.selected = customIndex;
            }
            this._syncingInterval = false;
            this._syncSensitivityAndVisibility();
        };

        syncFromSchema();

        this._intervalPresetRow.connect('notify::selected', () => {
            if (this._syncingInterval)
                return;
            const idx = this._intervalPresetRow.selected;
            if (idx >= 0 && idx < INTERVAL_PRESETS.length) {
                this._customIntervalSelected = false;
                const sec = INTERVAL_PRESETS[idx].seconds;
                if (this._schema.get_int(BG_KEYS.INTERVAL_SECONDS) !== sec)
                    this._schema.set_int(BG_KEYS.INTERVAL_SECONDS, sec);
                else
                    this._syncSensitivityAndVisibility();
            } else {
                this._customIntervalSelected = true;
                this._syncSensitivityAndVisibility();
            }
        });

        this._customIntervalRow.connect('notify::value', () => {
            if (this._syncingInterval)
                return;
            const sec = clampIntervalSeconds(this._customIntervalRow.get_value());
            this._customIntervalRow.subtitle = `= ${formatDuration(sec)}`;
            if (this._schema.get_int(BG_KEYS.INTERVAL_SECONDS) !== sec)
                this._schema.set_int(BG_KEYS.INTERVAL_SECONDS, sec);
        });

        this._watch(BG_KEYS.INTERVAL_SECONDS, () => {
            const sec = clampIntervalSeconds(this._schema.get_int(BG_KEYS.INTERVAL_SECONDS));
            if (!INTERVAL_PRESETS.some(p => p.seconds === sec))
                this._customIntervalSelected = true;
            syncFromSchema();
        });
    }

    _onFirstMap() {
        if (this._destroyed || this._loaded)
            return;
        this._loaded = true;
        this._subscribeDbus();
        this._refreshMonitors();
        this._fetchInitialDbusStatus();
        this._scheduleFallbackScan();
        this._refreshLiveDeps();
    }

    _refreshLiveDeps() {
        if (this._destroyed || !this._loaded)
            return;
        this._depCancellable?.cancel();
        if (!this._schema.get_boolean(BG_KEYS.LIVE_ENABLED)) {
            syncDepIssueRows(this.liveGroup, this._depRows, []);
            return;
        }
        const cancellable = new Gio.Cancellable();
        this._depCancellable = cancellable;
        const mode = this._schema.get_string(BG_KEYS.LIVE_DECODER);
        probeLiveDepsAsync(mode, cancellable).then(report => {
            if (this._destroyed || this._depCancellable !== cancellable)
                return;
            this._depCancellable = null;
            syncDepIssueRows(this.liveGroup, this._depRows, report?.issues ?? []);
        });
    }

    _subscribeDbus() {
        try {
            const id1 = Gio.DBus.session.signal_subscribe(
                DING_BUS_NAME,
                'org.gtk.Actions',
                'Changed',
                DING_CONTROL_PATH,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    try {
                        const [,, stateChanges, additions] = params.recursiveUnpack();
                        const rawStatus = typeof stateChanges?.backgroundStatus === 'string'
                            ? stateChanges.backgroundStatus
                            : Array.isArray(additions?.backgroundStatus)
                                ? additions.backgroundStatus[2]?.[0]
                                : null;
                        if (typeof rawStatus === 'string') {
                            this._runtimeStatus = JSON.parse(rawStatus);
                            if (this._runtimeStatus?.enabled)
                                this._cancelFallbackScan();
                            this._syncSensitivityAndVisibility();
                            this._refreshStatusRow();
                        }
                    } catch {}
                },
            );
            this._dbusSubIds.push(id1);
        } catch {}

        try {
            const id2 = Gio.DBus.session.signal_subscribe(
                'org.gnome.Mutter.DisplayConfig',
                'org.gnome.Mutter.DisplayConfig',
                'MonitorsChanged',
                '/org/gnome/Mutter/DisplayConfig',
                null,
                Gio.DBusSignalFlags.NONE,
                () => this._refreshMonitors(),
            );
            this._dbusSubIds.push(id2);
        } catch {}
    }

    _fetchInitialDbusStatus() {
        Gio.DBus.session.call(
            DING_BUS_NAME,
            DING_CONTROL_PATH,
            'org.gtk.Actions',
            'DescribeAll',
            null,
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            800,
            this._cancellable,
            (conn, res) => {
                try {
                    const [actions] = conn.call_finish(res).recursiveUnpack();
                    const entry = actions?.backgroundStatus;
                    const raw = Array.isArray(entry) ? entry[2]?.[0] : null;
                    if (typeof raw === 'string' && !this._destroyed) {
                        this._runtimeStatus = JSON.parse(raw);
                        if (this._runtimeStatus?.enabled)
                            this._cancelFallbackScan();
                        this._syncSensitivityAndVisibility();
                        this._refreshStatusRow();
                    }
                } catch {}
            },
        );
    }

    _activateNext(monitorIndex) {
        Gio.DBus.session.call(
            DING_BUS_NAME,
            DING_CONTROL_PATH,
            'org.gtk.Actions',
            'Activate',
            new GLib.Variant('(sava{sv})', [
                'nextBackground',
                [new GLib.Variant('i', monitorIndex)],
                {},
            ]),
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            1000,
            this._cancellable,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch {}
            },
        );
    }

    _activateNextConnector(connector) {
        if (!connector)
            return;
        Gio.DBus.session.call(
            DING_BUS_NAME,
            DING_CONTROL_PATH,
            'org.gtk.Actions',
            'Activate',
            new GLib.Variant('(sava{sv})', [
                'nextBackgroundConnector',
                [new GLib.Variant('s', connector)],
                {},
            ]),
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            1000,
            this._cancellable,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch {}
            },
        );
    }

    _refreshMonitors() {
        if (this._destroyed)
            return;
        Gio.DBus.session.call(
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig',
            'GetCurrentState',
            null,
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            800,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;
                let monitors = [];
                try {
                    const [, rawMonitors, rawLogical] = conn.call_finish(res).recursiveUnpack();
                    monitors = this._parseDisplayConfig(rawMonitors, rawLogical);
                } catch {
                    monitors = this._fallbackGdkMonitors();
                }
                if (monitors.length === 0)
                    monitors = this._fallbackGdkMonitors();
                this._monitors = monitors;
                this._rebuildMonitorRows();
            },
        );
    }

    _parseDisplayConfig(rawMonitors, rawLogical) {
        const byConnector = new Map();
        for (const [ids, modes, props] of rawMonitors ?? []) {
            const [connector, vendor, product] = ids;
            let resText = '';
            for (const mode of modes ?? []) {
                if (mode[6]?.['is-current']) {
                    resText = `${mode[1]}\u00d7${mode[2]}`;
                    break;
                }
            }
            const displayName = props?.['display-name'] || [vendor, product].filter(Boolean).join(' ') || connector;
            byConnector.set(connector, {connector, displayName, resText, primary: false, index: -1});
        }

        const ordered = [];
        for (const logical of rawLogical ?? []) {
            const [,,,, isPrimary, attached] = logical;
            for (const [connector] of attached ?? []) {
                const info = byConnector.get(connector);
                if (info) {
                    info.primary = Boolean(isPrimary);
                    info.index = ordered.length;
                    ordered.push(info);
                }
            }
        }
        return ordered;
    }

    _fallbackGdkMonitors() {
        const list = [];
        const disp = Gdk.Display.get_default();
        const mons = disp?.get_monitors?.();
        if (!mons)
            return list;
        for (let i = 0; i < mons.get_n_items(); i++) {
            const m = mons.get_item(i);
            const g = m.get_geometry();
            const connector = m.get_connector?.() || `monitor-${i}`;
            const displayName = m.get_description?.() || m.get_model?.() || connector;
            list.push({
                connector,
                displayName,
                resText: `${g.width}\u00d7${g.height}`,
                primary: i === 0,
                index: i,
            });
        }
        return list;
    }

    _clearMonitorRows() {
        for (const rec of this._monitorRows) {
            try {
                this.multiMonitorGroup.remove(rec.row);
            } catch {}
        }
        this._monitorRows = [];
    }

    _rebuildMonitorRows() {
        this._clearMonitorRows();
        const map = parseMonitorFolders(this._schema.get_string(BG_KEYS.MONITOR_FOLDERS));
        const connected = new Set();

        const uiState = this._currentUiState();

        for (const mon of this._monitors) {
            connected.add(mon.connector);
            const meta = [mon.connector, mon.resText, mon.primary ? 'Primary' : '']
                .filter(Boolean)
                .join(' \u00b7 ');
            const row = createPathRow({
                title: `${mon.displayName} (${meta})`,
                text: map[mon.connector] ?? '',
                mode: 'folder',
                emptyMessage: 'Empty: uses Default Folder',
                onChanged: value => {
                    const next = parseMonitorFolders(this._schema.get_string(BG_KEYS.MONITOR_FOLDERS));
                    if (value)
                        next[mon.connector] = value;
                    else
                        delete next[mon.connector];
                    this._syncingMonitorFolders = true;
                    this._schema.set_string(BG_KEYS.MONITOR_FOLDERS, serializeMonitorFolders(next));
                    this._syncingMonitorFolders = false;
                },
            });

            const nextBtn = new Gtk.Button({
                icon_name: 'media-skip-forward-symbolic',
                tooltip_text: `Next background on ${mon.connector}`,
                valign: Gtk.Align.CENTER,
                css_classes: ['flat'],
                sensitive: uiState.monitorListSensitive && this._canAdvanceMonitor(mon.connector),
            });
            nextBtn.connect('clicked', () => this._activateNextConnector(mon.connector));
            row.add_suffix(nextBtn);

            row.visible = uiState.monitorListVisible;
            row.sensitive = uiState.monitorListSensitive;
            this.multiMonitorGroup.add(row);
            this._monitorRows.push({row, nextBtn, connector: mon.connector});
        }

        // Keep saved folders for currently disconnected monitors visible so users
        // can inspect or remove stale mappings without losing them silently.
        for (const [connector, savedPath] of Object.entries(map)) {
            if (connected.has(connector))
                continue;
            const row = new Adw.ActionRow({
                title: esc(`${connector} (Disconnected)`),
                subtitle: esc(contractPath(savedPath)),
                visible: uiState.monitorListVisible,
                sensitive: uiState.monitorListSensitive,
            });
            const removeBtn = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                tooltip_text: 'Remove saved folder for disconnected monitor',
                valign: Gtk.Align.CENTER,
                css_classes: ['flat'],
            });
            removeBtn.connect('clicked', () => {
                const next = parseMonitorFolders(this._schema.get_string(BG_KEYS.MONITOR_FOLDERS));
                delete next[connector];
                this._schema.set_string(BG_KEYS.MONITOR_FOLDERS, serializeMonitorFolders(next));
            });
            row.add_suffix(removeBtn);
            this.multiMonitorGroup.add(row);
            this._monitorRows.push({row, nextBtn: null, connector});
        }
    }

    _cancelFallbackScan() {
        if (this._scanDebounceId) {
            GLib.source_remove(this._scanDebounceId);
            this._scanDebounceId = 0;
        }
        this._scanCancellable?.cancel();
        this._scanCancellable = null;
    }

    _scheduleFallbackScan() {
        if (this._destroyed || !this._loaded || this._runtimeStatus?.enabled)
            return;
        if (this._scanDebounceId) {
            GLib.source_remove(this._scanDebounceId);
            this._scanDebounceId = 0;
        }
        this._scanDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._scanDebounceId = 0;
            this._runFallbackScan();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _runFallbackScan() {
        if (this._destroyed || this._runtimeStatus?.enabled)
            return;
        this._scanCancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._scanCancellable = cancellable;

        const includeSubfolders = this._schema.get_boolean(BG_KEYS.INCLUDE_SUBFOLDERS);
        const folders = new Set();
        const def = expandFolderPath(this._schema.get_string(BG_KEYS.FOLDER));
        if (def)
            folders.add(def);
        const perMap = parseMonitorFolders(this._schema.get_string(BG_KEYS.MONITOR_FOLDERS));
        for (const p of Object.values(perMap)) {
            const ex = expandFolderPath(p);
            if (ex)
                folders.add(ex);
        }

        const counts = new Map();
        const errors = new Map();
        for (const folderPath of folders) {
            if (cancellable.is_cancelled() || this._destroyed || this._runtimeStatus?.enabled)
                return;
            const res = await scanFolderAsync(folderPath, {includeSubfolders, cancellable,
                includeVideos: this._schema.get_boolean(BG_KEYS.LIVE_ENABLED)});
            if (res.error === 'cancelled')
                return;
            counts.set(folderPath, res.files.length);
            if (res.error)
                errors.set(folderPath, res.error);
        }

        if (!cancellable.is_cancelled() && !this._destroyed && !this._runtimeStatus?.enabled) {
            this._fallbackCounts = counts;
            this._fallbackErrors = errors;
            this._syncSensitivityAndVisibility();
            this._refreshStatusRow();
        }
    }

    _canAdvanceGuess() {
        if (this._runtimeStatus && this._runtimeStatus.enabled)
            return Boolean(this._runtimeStatus.canAdvance);
        for (const count of this._fallbackCounts.values()) {
            if (count >= 2)
                return true;
        }
        return false;
    }

    _canAdvanceMonitor(connector) {
        if (this._runtimeStatus && this._runtimeStatus.enabled) {
            const mon = this._runtimeStatus.monitors?.find(m => m.connector === connector);
            return mon ? (mon.count >= 2 || (mon.count === 1 && !mon.currentFile)) : false;
        }
        const perMap = parseMonitorFolders(this._schema.get_string(BG_KEYS.MONITOR_FOLDERS));
        const folder = expandFolderPath(perMap[connector] || this._schema.get_string(BG_KEYS.FOLDER));
        return folder ? (this._fallbackCounts.get(folder) ?? 0) >= 2 : false;
    }

    _currentUiState() {
        return computeUiState({
            enabled: this._schema.get_boolean(BG_KEYS.ENABLED),
            multiMonitor: this._schema.get_boolean(BG_KEYS.MULTI_MONITOR),
            perMonitorFolders: this._schema.get_boolean(BG_KEYS.PER_MONITOR_FOLDERS),
            autoChange: this._schema.get_boolean(BG_KEYS.AUTO_CHANGE),
            singleFile: this._schema.get_string(BG_KEYS.SOURCE) === 'file',
            liveEnabled: this._schema.get_boolean(BG_KEYS.LIVE_ENABLED),
        }, {
            canAdvance: this._canAdvanceGuess(),
            customIntervalSelected: this._customIntervalSelected,
        });
    }

    _syncSensitivityAndVisibility() {
        const ui = this._currentUiState();
        const paused = this._schema.get_boolean(BG_KEYS.PAUSED);

        this._statusRow.sensitive = ui.masterEnabled;
        this._nextButton.sensitive = ui.nextButtonSensitive;
        this._pauseButton.sensitive = ui.pauseButtonSensitive;
        this._pauseButton.icon_name = paused ? 'media-playback-start-symbolic' : 'media-playback-pause-symbolic';
        this._pauseButton.tooltip_text = paused ? 'Resume slideshow' : 'Pause slideshow';

        this._sourceRow.sensitive = ui.imageSourceSensitive;
        this._folderRow.sensitive = ui.imageSourceSensitive;
        this._subfoldersRow.sensitive = ui.imageSourceSensitive;
        this._fileRow.sensitive = ui.imageSourceSensitive;
        this._folderRow.visible = ui.folderRowsVisible;
        this._subfoldersRow.visible = ui.folderRowsVisible;
        this._fileRow.visible = ui.fileRowVisible;
        this.multiMonitorGroup.visible = ui.rotationVisible;
        this.slideshowGroup.visible = ui.rotationVisible;
        this._nextButton.visible = ui.rotationVisible;
        this._pauseButton.visible = ui.rotationVisible;

        // also used by the lock screen's own background: not tied to the master switch
        for (const row of [this._liveLockRow, this._livePauseRow, this._liveBatteryRow,
            this._liveVolumeRow, this._liveDecoderRow])
            row.sensitive = ui.liveRowsSensitive;
        this._liveFinishRow.visible = ui.rotationVisible;
        this._liveFinishRow.sensitive = ui.finishVideoSensitive;

        this._multiMonitorRow.sensitive = ui.multiMonitorSensitive;
        this._nextScopeRow.sensitive = ui.nextScopeSensitive;
        this._perMonitorFoldersRow.sensitive = ui.perMonitorFoldersSensitive;
        for (const rec of this._monitorRows) {
            rec.row.visible = ui.monitorListVisible;
            rec.row.sensitive = ui.monitorListSensitive;
            if (rec.nextBtn)
                rec.nextBtn.sensitive = ui.monitorListSensitive && this._canAdvanceMonitor(rec.connector);
        }

        this._autoChangeRow.sensitive = ui.autoChangeSensitive;
        this._pausedRow.sensitive = ui.slideshowControlsSensitive;
        this._intervalPresetRow.sensitive = ui.slideshowControlsSensitive;
        this._customIntervalRow.visible = ui.customIntervalVisible;
        this._customIntervalRow.sensitive = ui.slideshowControlsSensitive;
        this._pauseFullscreenRow.sensitive = ui.slideshowControlsSensitive;

        this._orderRow.sensitive = ui.orderSensitive;
        this._styleRow.sensitive = ui.displaySensitive;
        this._changeOnStartupRow.sensitive = ui.displaySensitive;
    }

    _refreshStatusRow() {
        this._liveStatusRow.subtitle = esc(describeLive(this._runtimeStatus?.live,
            this._schema.get_boolean(BG_KEYS.LIVE_ENABLED)));

        const enabled = this._schema.get_boolean(BG_KEYS.ENABLED);
        if (!enabled) {
            this._statusRow.subtitle = 'Disabled \u2014 GNOME default wallpaper is active.';
            return;
        }

        const autoChange = this._schema.get_boolean(BG_KEYS.AUTO_CHANGE);
        const paused = this._schema.get_boolean(BG_KEYS.PAUSED);
        const interval = formatDuration(this._schema.get_int(BG_KEYS.INTERVAL_SECONDS));
        const scheduleText = !autoChange ? 'Manual only' : paused ? 'Paused' : `Every ${interval}`;

        if (this._schema.get_string(BG_KEYS.SOURCE) === 'file') {
            const path = expandFolderPath(this._schema.get_string(BG_KEYS.FILE));
            const exists = Boolean(path) && GLib.file_test(path, GLib.FileTest.IS_REGULAR);
            // a file that is not there is named in full
            const name = !path ? '' : exists ? GLib.path_get_basename(path) : contractPath(path);
            this._statusRow.subtitle = esc(describeSingleFile(name, exists,
                this._schema.get_boolean(BG_KEYS.LIVE_ENABLED)));
            return;
        }

        const st = this._runtimeStatus;
        if (st && st.enabled) {
            const lines = [`${st.totalImages} wallpaper(s) \u00b7 ${scheduleText}`];
            if (st.multiMonitor && st.monitors?.length) {
                const shown = st.monitors
                    .filter(m => m.currentName)
                    .map(m => `${m.connector}: ${m.currentName}`);
                if (shown.length)
                    lines.push(shown.join(' \u00b7 '));
            } else if (st.monitors?.[0]?.currentName) {
                lines.push(`Current: ${st.monitors[0].currentName}`);
            }
            if (st.truncated)
                lines.push(`A folder holds more: only the first ${DEFAULT_MAX_FILES} files of it are used.`);
            if (st.totalImages === 0) {
                const hasAnyFolder = Boolean(expandFolderPath(this._schema.get_string(BG_KEYS.FOLDER))) ||
                    Boolean(st.monitors?.some(m => m.folder));
                lines.push(hasAnyFolder
                    ? 'No supported pictures or videos in the selected folder(s).'
                    : 'Choose a folder below to begin.');
            }
            this._statusRow.subtitle = esc(lines.join('\n'));
            return;
        }

        const defFolder = expandFolderPath(this._schema.get_string(BG_KEYS.FOLDER));
        if (!defFolder) {
            this._statusRow.subtitle = esc(`${scheduleText} \u00b7 Choose a folder below to begin.`);
            return;
        }
        const err = this._fallbackErrors.get(defFolder);
        if (err) {
            this._statusRow.subtitle = esc(`${scheduleText} \u00b7 Folder ${err}: ${contractPath(defFolder)}`);
            return;
        }
        const count = this._fallbackCounts.get(defFolder) ?? 0;
        this._statusRow.subtitle = esc(`${count} wallpaper(s) in default folder \u00b7 ${scheduleText}`);
    }
}
