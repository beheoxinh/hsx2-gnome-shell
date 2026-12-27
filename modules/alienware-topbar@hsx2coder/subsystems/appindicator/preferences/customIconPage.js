/* exported CustomIconPage */
//
// Tray Icons › Custom Icons.
//
// Top group: the tray icons that are running now, read straight from the
// StatusNotifierWatcher on the session bus, with their real icon, title and
// Indicator ID. "Customize" turns one into a rule below; the eye button
// hides it from the top bar.
//
// Middle group: "hidden-icons" (as): IDs, Titles or legacy tray window
// classes that are not shown.
//
// Bottom group: the rules stored in "custom-icons" (a(sss): ID or Title,
// icon, attention icon). Each rule has an ID field (with a menu of running
// IDs), and two icon fields with the suite's shared icon picker. Changes are
// saved as they are made; a rule is stored once it has both an ID and an icon.
//
// A rule names an app by its ID, or by its Title when several running apps
// share one ID (every Tauri app registers "tray-icon tray app main-tray").

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {createIconRow, setIconPreview} from '../../../../../lib/ui/iconPicker.js';
import {customIconPatternMatches, findCustomIconRule, isHiddenIndicator, ruleKeyFor} from '../customIconMatch.js';

const WATCHER_NAME = 'org.kde.StatusNotifierWatcher';
const WATCHER_PATH = '/StatusNotifierWatcher';
const ITEM_INTERFACES = ['org.kde.StatusNotifierItem', 'org.freedesktop.StatusNotifierItem'];
const DBUS_TIMEOUT_MS = 1500;
const SAVE_DELAY_MS = 300;
const RESCAN_DELAY_MS = 400;
const FALLBACK_ICON = 'application-x-addon-symbolic';

const esc = s => GLib.markup_escape_text(String(s ?? ''), -1);

function dbusCall(bus, name, path, iface, method, params, replyType) {
    return new Promise((resolve, reject) => {
        bus.call(name, path, iface, method, params, replyType ? new GLib.VariantType(replyType) : null,
            Gio.DBusCallFlags.NO_AUTO_START, DBUS_TIMEOUT_MS, null, (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

// Watcher entries are "busname@/object/path" (this suite's watcher),
// "busname/object/path" (KDE style) or a bare bus name.
function parseService(service) {
    const at = service.indexOf('@');
    if (at > 0)
        return [service.slice(0, at), service.slice(at + 1)];
    const slash = service.indexOf('/');
    if (slash > 0)
        return [service.slice(0, slash), service.slice(slash)];
    return [service, '/StatusNotifierItem'];
}

/** @returns {Promise<object[]|null>} running items, or null without a watcher */
async function scanIndicators() {
    const bus = Gio.DBus.session;
    let services;
    try {
        const reply = await dbusCall(bus, WATCHER_NAME, WATCHER_PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [WATCHER_NAME, 'RegisteredStatusNotifierItems']), '(v)');
        services = reply.recursiveUnpack()[0];
    } catch {
        return null;
    }
    const items = await Promise.all(services.map(async service => {
        const [busName, path] = parseService(service);
        for (const iface of ITEM_INTERFACES) {
            try {
                const reply = await dbusCall(bus, busName, path, 'org.freedesktop.DBus.Properties', 'GetAll',
                    new GLib.Variant('(s)', [iface]), '(a{sv})');
                const p = reply.recursiveUnpack()[0];
                return {
                    service,
                    id: p.Id ?? '',
                    title: p.Title ?? '',
                    iconName: p.IconName ?? '',
                    attentionIconName: p.AttentionIconName ?? '',
                    themePath: p.IconThemePath ?? '',
                    pixmaps: p.IconPixmap ?? [],
                    status: p.Status ?? '',
                };
            } catch {}
        }
        return null;
    }));
    // One row per app: an app that registers twice shows once, but apps that
    // share an ID and differ by Title (Tauri) each get a row.
    const byKey = new Map();
    for (const item of items) {
        const key = `${item?.id}\n${item?.title}`;
        if (item?.id && !byKey.has(key))
            byKey.set(key, item);
    }
    return [...byKey.values()].sort((a, b) =>
        (a.title || a.id).localeCompare(b.title || b.id));
}

// The icon an indicator shows now: a file, a theme icon, an icon in the
// app's own theme folder, or its ARGB pixmap.
function setIndicatorPreview(image, item) {
    const name = item.iconName;
    if (name) {
        if (name.startsWith('/') && GLib.file_test(name, GLib.FileTest.IS_REGULAR)) {
            image.gicon = new Gio.FileIcon({file: Gio.File.new_for_path(name)});
            return;
        }
        if (item.themePath) {
            for (const ext of ['png', 'svg', 'xpm']) {
                const path = GLib.build_filenamev([item.themePath, `${name}.${ext}`]);
                if (GLib.file_test(path, GLib.FileTest.IS_REGULAR)) {
                    image.gicon = new Gio.FileIcon({file: Gio.File.new_for_path(path)});
                    return;
                }
            }
            const theme = new Gtk.IconTheme({search_path: [item.themePath]});
            if (theme.has_icon(name)) {
                image.paintable = theme.lookup_icon(name, null, image.pixel_size, 1,
                    Gtk.TextDirection.NONE, 0);
                return;
            }
        }
        const theme = Gtk.IconTheme.get_for_display(image.get_display());
        if (theme.has_icon(name)) {
            image.icon_name = name;
            return;
        }
    }
    // IconPixmap: a(iiay), ARGB32 in network byte order; take the largest.
    const best = [...(item.pixmaps ?? [])]
        .filter(([w, h, data]) => w > 0 && h > 0 && data?.length >= w * h * 4)
        .sort((a, b) => b[0] * b[1] - a[0] * a[1])[0];
    if (best) {
        try {
            const [w, h, data] = best;
            image.paintable = Gdk.MemoryTexture.new(w, h, Gdk.MemoryFormat.A8R8G8B8,
                new GLib.Bytes(data), w * 4);
            return;
        } catch {}
    }
    image.icon_name = FALLBACK_ICON;
}

export var CustomIconPage = GObject.registerClass(
class AppIndicatorCustomIconPage extends Adw.PreferencesPage {
    _init(settings, settingsKey) {
        super._init({
            title: _('Custom Icons'),
            icon_name: 'application-x-addon-symbolic',
            name: 'Custom Icons Page',
        });
        this._settings = settings;
        this._key = settingsKey.CUSTOM_ICONS;
        this._hiddenKey = settingsKey.HIDDEN_ICONS;
        this._pinnedKey = settingsKey.FAN_PINNED;
        this._rules = [];
        this._running = null;
        this._saveId = 0;
        this._rescanId = 0;
        this._signalIds = [];
        this._lastSaved = null;

        this._buildRunningGroup();
        this._buildHiddenGroup();
        this._buildRulesGroup();
        this._fillHidden();

        for (const [id, name, atName] of this._settings.get_value(this._key).deep_unpack())
            this._addRule({id, name, atName});
        this._lastSaved = this._serialize();
        this._updateEmpty();

        // Rules changed elsewhere (another prefs window, dconf) reload here,
        // unless the change is the one this page just wrote.
        // _save() records what it writes in _lastSaved before writing.
        this._settingsId = this._settings.connect(`changed::${this._key}`, () => {
            const now = JSON.stringify(this._settings.get_value(this._key).deep_unpack());
            if (now !== this._lastSaved)
                this._reloadRules();
        });
        this._hiddenId = this._settings.connect(`changed::${this._hiddenKey}`, () => {
            this._fillHidden();
            this._fillRunning();
        });

        this._pinnedId = this._settings.connect(`changed::${this._pinnedKey}`, () =>
            this._fillRunning());

        const bus = Gio.DBus.session;
        for (const signal of ['StatusNotifierItemRegistered', 'StatusNotifierItemUnregistered']) {
            this._signalIds.push(bus.signal_subscribe(null, WATCHER_NAME, signal, WATCHER_PATH, null,
                Gio.DBusSignalFlags.NONE, () => this._queueRescan()));
        }
        this.connect('destroy', () => this._cleanup());
        this._rescan();
    }

    // ── Running indicators ──

    _buildRunningGroup() {
        this._runningGroup = new Adw.PreferencesGroup({
            title: _('Running Tray Icons'),
            description: _('Tray icons of the apps running now. Customize one to replace its icon, ' +
                'use the eye button to hide it from the top bar, or the pin button to keep it ' +
                'there when the tray fan is used.'),
        });
        const refresh = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            tooltip_text: _('Detect again'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        refresh.connect('clicked', () => this._rescan());
        this._runningGroup.set_header_suffix(refresh);
        this._runningRows = [];
        this.add(this._runningGroup);
    }

    _queueRescan() {
        if (this._rescanId)
            GLib.source_remove(this._rescanId);
        this._rescanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, RESCAN_DELAY_MS, () => {
            this._rescanId = 0;
            this._rescan();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _rescan() {
        const serial = (this._scanSerial = (this._scanSerial ?? 0) + 1);
        const items = await scanIndicators();
        if (this._destroyed || serial !== this._scanSerial)
            return;
        this._running = items;
        this._fillRunning();
        this._fillHidden();
        for (const rule of this._rules)
            this._updateRuleHeader(rule);
    }

    _fillRunning() {
        for (const row of this._runningRows)
            this._runningGroup.remove(row);
        this._runningRows = [];

        const add = row => {
            this._runningGroup.add(row);
            this._runningRows.push(row);
        };
        if (this._running === null) {
            add(new Adw.ActionRow({
                title: _('No tray icon host found'),
                subtitle: _('Turn on "Enable Tray Icons Applet" in the General tab, then press refresh.'),
            }));
            return;
        }
        if (!this._running.length) {
            add(new Adw.ActionRow({
                title: _('No tray icons are running'),
                subtitle: _('Start an app with a tray icon; it appears here on its own.'),
            }));
            return;
        }
        const rules = this._storedRules();
        const hiddenPatterns = this._hiddenPatterns();
        const pinnedPatterns = this._settings.get_strv(this._pinnedKey);
        for (const item of this._running) {
            const hidden = isHiddenIndicator(hiddenPatterns, item);
            const row = new Adw.ActionRow({
                title: esc(item.title || item.id),
                subtitle: esc(hidden ? `${_('Hidden')} · ID: ${item.id}` : `ID: ${item.id}`),
                subtitle_selectable: true,
            });
            const image = new Gtk.Image({pixel_size: 24, valign: Gtk.Align.CENTER});
            setIndicatorPreview(image, item);
            if (hidden)
                image.opacity = 0.4;
            row.add_prefix(image);

            const eye = new Gtk.Button({
                icon_name: hidden ? 'view-conceal-symbolic' : 'view-reveal-symbolic',
                tooltip_text: hidden ? _('Hidden — show it in the top bar again')
                    : _('Shown — hide it from the top bar'),
                valign: Gtk.Align.CENTER,
                css_classes: hidden ? ['flat', 'error'] : ['flat'],
            });
            eye.connect('clicked', () => this._toggleHidden(item, !hidden));
            row.add_suffix(eye);

            const pinned = isHiddenIndicator(pinnedPatterns, item);
            const pin = new Gtk.ToggleButton({
                icon_name: 'view-pin-symbolic',
                tooltip_text: pinned ? _('Kept in the bar — let it move into the tray fan')
                    : _('Keep in the bar when the tray fan is used'),
                active: pinned,
                valign: Gtk.Align.CENTER,
                css_classes: ['flat'],
            });
            pin.connect('toggled', () => this._togglePinned(item, pin.active));
            row.add_suffix(pin);

            const rule = findCustomIconRule(rules, item.id, item.title);
            if (rule) {
                const custom = new Gtk.Image({pixel_size: 24, valign: Gtk.Align.CENTER});
                setIconPreview(custom, rule[1]);
                const arrow = new Gtk.Image({icon_name: 'go-next-symbolic', css_classes: ['dim-label']});
                const box = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
                box.append(arrow);
                box.append(custom);
                row.add_suffix(box);
            }
            const button = new Gtk.Button({
                label: rule ? _('Edit') : _('Customize'),
                valign: Gtk.Align.CENTER,
                css_classes: rule ? ['flat'] : ['suggested-action'],
            });
            button.connect('clicked', () => this._customize(item, rule));
            row.add_suffix(button);
            row.activatable_widget = button;
            add(row);
        }
    }

    _customize(item, storedRule) {
        // Open the rule that applies, or add one prefilled with the ID and
        // the icon the app uses now (handy to start from).
        let rule = storedRule ? this._rules.find(r => r.id === storedRule[0]) : null;
        if (!rule) {
            rule = this._addRule({id: ruleKeyFor(item, this._running ?? []), name: '', atName: ''});
            this._updateEmpty();
        }
        rule.row.expanded = true;
        // Focus scrolls the page to the rule.
        rule.iconRow.grab_focus();
    }

    // ── Hidden tray icons ──

    _buildHiddenGroup() {
        this._hiddenGroup = new Adw.PreferencesGroup({
            title: _('Hidden Tray Icons'),
            description: _('Not shown in the top bar; the apps keep running. Hide one with the eye button ' +
                'above, or add an Indicator ID, a Title or a legacy tray window class ("*" is a wildcard).'),
        });
        this._hiddenEntry = new Adw.EntryRow({
            title: _('Add by Indicator ID, Title or pattern'),
            show_apply_button: true,
        });
        this._hiddenEntry.connect('apply', () => {
            const value = this._hiddenEntry.text.trim();
            if (value)
                this._setHiddenPatterns([...this._hiddenPatterns().filter(p => p !== value), value]);
            this._hiddenEntry.text = '';
        });
        const pick = new Gtk.MenuButton({
            icon_name: 'find-location-symbolic',
            tooltip_text: _('Pick a running tray icon'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        const popover = new Gtk.Popover();
        popover.connect('show', () => this._fillRunningPopover(popover, item => {
            this._hiddenEntry.text = ruleKeyFor(item, this._running ?? []);
            this._hiddenEntry.grab_focus();
        }));
        pick.popover = popover;
        this._hiddenEntry.add_suffix(pick);
        this._hiddenGroup.add(this._hiddenEntry);
        this._hiddenRows = [];
        this.add(this._hiddenGroup);
    }

    _hiddenPatterns() {
        return this._settings.get_strv(this._hiddenKey);
    }

    _setHiddenPatterns(patterns) {
        this._settings.set_strv(this._hiddenKey, [...new Set(patterns.filter(Boolean))]);
    }

    // Hide: add the item's ID (or Title when the ID is shared). Show: drop
    // every pattern that names it, so it really comes back.
    _toggleHidden(item, hide) {
        const patterns = this._hiddenPatterns();
        if (hide)
            this._setHiddenPatterns([...patterns, ruleKeyFor(item, this._running ?? [])]);
        else
            this._setHiddenPatterns(patterns.filter(p => !isHiddenIndicator([p], item)));
    }

    // Pin: add the item's ID (or Title when the ID is shared). Unpin: drop
    // every pattern that names it.
    _togglePinned(item, pin) {
        const patterns = this._settings.get_strv(this._pinnedKey);
        if (pin === isHiddenIndicator(patterns, item))
            return;
        this._settings.set_strv(this._pinnedKey, pin
            ? [...new Set([...patterns, ruleKeyFor(item, this._running ?? [])])]
            : patterns.filter(p => !isHiddenIndicator([p], item)));
    }

    _fillHidden() {
        for (const row of this._hiddenRows)
            this._hiddenGroup.remove(row);
        this._hiddenRows = [];

        for (const pattern of this._hiddenPatterns()) {
            const matches = (this._running ?? []).filter(item => isHiddenIndicator([pattern], item));
            let state;
            if (this._running === null)
                state = _('Hidden');
            else if (matches.length)
                state = `${matches.map(m => m.title || m.id).join(', ')} · ${_('running, hidden')}`;
            else
                state = _('Not running now (or a legacy tray icon)');
            const row = new Adw.ActionRow({
                title: esc(pattern),
                subtitle: esc(state),
                subtitle_selectable: true,
            });
            const image = new Gtk.Image({pixel_size: 24, valign: Gtk.Align.CENTER, opacity: 0.4});
            if (matches.length)
                setIndicatorPreview(image, matches[0]);
            else
                image.icon_name = 'view-conceal-symbolic';
            row.add_prefix(image);
            const show = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                tooltip_text: _('Remove — show it in the top bar again'),
                valign: Gtk.Align.CENTER,
                css_classes: ['flat'],
            });
            show.connect('clicked', () =>
                this._setHiddenPatterns(this._hiddenPatterns().filter(p => p !== pattern)));
            row.add_suffix(show);
            this._hiddenGroup.add(row);
            this._hiddenRows.push(row);
        }
    }

    // ── Rules ──

    _buildRulesGroup() {
        this._rulesGroup = new Adw.PreferencesGroup({
            title: _('Custom Icons'),
            description: _('Replace the icon of a tray app. The Indicator ID field also takes the app\'s Title ' +
                '(for apps that share an ID) and "*" as a wildcard (e.g. App_status_icon_*). ' +
                'The icon is a theme icon or an image file. The attention icon is optional and shown ' +
                'while the app asks for attention.'),
        });
        const add = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            tooltip_text: _('Add Custom Icon'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        add.connect('clicked', () => {
            const rule = this._addRule({id: '', name: '', atName: ''});
            this._updateEmpty();
            rule.row.expanded = true;
            rule.idRow.grab_focus();
        });
        this._rulesGroup.set_header_suffix(add);
        this._emptyRow = new Adw.ActionRow({
            title: _('No custom icons yet'),
            subtitle: _('Use Customize on a running tray icon, or the + button.'),
        });
        this._rulesGroup.add(this._emptyRow);
        this.add(this._rulesGroup);
    }

    _addRule({id, name, atName}) {
        const rule = {id: id ?? '', name: name ?? '', atName: atName ?? ''};

        const row = new Adw.ExpanderRow();
        rule.row = row;
        rule.preview = new Gtk.Image({pixel_size: 24, valign: Gtk.Align.CENTER});
        row.add_prefix(rule.preview);

        const del = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            tooltip_text: _('Remove'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        del.connect('clicked', () => this._removeRule(rule));
        row.add_suffix(del);

        // Indicator ID, with a menu of the IDs running now.
        rule.idRow = new Adw.EntryRow({title: _('Indicator ID'), text: rule.id, use_markup: false});
        rule.idRow.connect('changed', () => {
            rule.id = rule.idRow.text.trim();
            this._ruleChanged(rule);
        });
        const idMenu = new Gtk.MenuButton({
            icon_name: 'find-location-symbolic',
            tooltip_text: _('Pick a running tray icon'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        const idPopover = new Gtk.Popover();
        idPopover.connect('show', () => this._fillIdPopover(idPopover, rule));
        idMenu.popover = idPopover;
        rule.idRow.add_suffix(idMenu);

        rule.iconRow = createIconRow({
            title: _('Icon'),
            text: rule.name,
            mode: 'all',
            onChanged: value => {
                rule.name = value;
                this._ruleChanged(rule);
            },
        });
        rule.atRow = createIconRow({
            title: _('Attention icon (optional)'),
            text: rule.atName,
            mode: 'all',
            fallback: 'dialog-warning-symbolic',
            onChanged: value => {
                rule.atName = value;
                this._ruleChanged(rule);
            },
        });

        row.add_row(rule.idRow);
        row.add_row(rule.iconRow);
        row.add_row(rule.atRow);
        this._rulesGroup.add(row);
        this._rules.push(rule);
        this._updateRuleHeader(rule);
        return rule;
    }

    _fillIdPopover(popover, rule) {
        this._fillRunningPopover(popover, item => {
            rule.idRow.text = ruleKeyFor(item, this._running ?? []);
        });
    }

    _fillRunningPopover(popover, onPick) {
        const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE, css_classes: ['boxed-list']});
        const running = this._running ?? [];
        for (const item of running) {
            const r = new Adw.ActionRow({
                title: esc(item.title || item.id),
                subtitle: esc(item.id),
                activatable: true,
            });
            const image = new Gtk.Image({pixel_size: 24});
            setIndicatorPreview(image, item);
            r.add_prefix(image);
            r.connect('activated', () => {
                popover.popdown();
                onPick(item);
            });
            list.append(r);
        }
        if (!running.length) {
            list.append(new Adw.ActionRow({
                title: this._running === null ? _('No tray icon host found') : _('No tray icons are running'),
            }));
        }
        popover.child = new Gtk.ScrolledWindow({
            child: list,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            propagate_natural_height: true,
            propagate_natural_width: true,
            max_content_height: 360,
            margin_top: 6, margin_bottom: 6, margin_start: 6, margin_end: 6,
        });
    }

    _updateRuleHeader(rule) {
        setIconPreview(rule.preview, rule.name, FALLBACK_ICON);
        const matches = (this._running ?? []).filter(item =>
            customIconPatternMatches(rule.id, item.id) || customIconPatternMatches(rule.id, item.title));
        rule.row.title = esc(rule.id || _('New custom icon'));
        let state;
        if (!rule.id || !rule.name)
            state = _('Incomplete — needs an Indicator ID and an icon; not saved yet');
        else if (this._running === null)
            state = rule.name;
        else if (matches.length)
            state = `${matches.map(m => m.title || m.id).join(', ')} · ${_('running')}`;
        else
            state = `${rule.name} · ${_('not running now')}`;
        rule.row.subtitle = esc(state);
        if (!rule.id || !rule.name)
            rule.row.add_css_class('warning');
        else
            rule.row.remove_css_class('warning');
    }

    _ruleChanged(rule) {
        this._updateRuleHeader(rule);
        this._queueSave();
    }

    _removeRule(rule) {
        this._rulesGroup.remove(rule.row);
        this._rules = this._rules.filter(r => r !== rule);
        this._updateEmpty();
        this._queueSave();
    }

    _reloadRules() {
        // The stored value wins over an edit not saved yet.
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
        }
        for (const rule of this._rules)
            this._rulesGroup.remove(rule.row);
        this._rules = [];
        for (const [id, name, atName] of this._settings.get_value(this._key).deep_unpack())
            this._addRule({id, name, atName});
        this._lastSaved = this._serialize();
        this._updateEmpty();
        this._fillRunning();
    }

    _updateEmpty() {
        this._emptyRow.visible = this._rules.length === 0;
    }

    _storedRules() {
        return this._rules
            .filter(r => r.id && r.name)
            .map(r => [r.id, r.name, r.atName || '']);
    }

    _serialize() {
        return JSON.stringify(this._storedRules());
    }

    _queueSave() {
        if (this._saveId)
            GLib.source_remove(this._saveId);
        this._saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SAVE_DELAY_MS, () => {
            this._saveId = 0;
            this._save();
            return GLib.SOURCE_REMOVE;
        });
    }

    _save() {
        const value = this._serialize();
        if (value === this._lastSaved)
            return;
        this._lastSaved = value;
        this._settings.set_value(this._key, new GLib.Variant('a(sss)', this._storedRules()));
        // The running list shows which apps a rule now covers.
        if (this._running)
            this._fillRunning();
    }

    _cleanup() {
        this._destroyed = true;
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
            this._save();
        }
        if (this._rescanId) {
            GLib.source_remove(this._rescanId);
            this._rescanId = 0;
        }
        for (const id of this._signalIds)
            Gio.DBus.session.signal_unsubscribe(id);
        this._signalIds = [];
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        if (this._hiddenId) {
            this._settings.disconnect(this._hiddenId);
            this._hiddenId = 0;
        }
        if (this._pinnedId) {
            this._settings.disconnect(this._pinnedId);
            this._pinnedId = 0;
        }
    }
});
