/* exported CustomIconPage */
//
// Tray Icons › Custom Icons.
//
// Top group: the tray icons that are running now, read straight from the
// StatusNotifierWatcher on the session bus, with their real icon, title and
// Indicator ID. "Customize" / "Edit" opens the dialog for its name and icon;
// the eye button hides it from the top bar.
//
// Middle group: "hidden-icons" (as): IDs, Titles or legacy tray window
// classes that are not shown.
//
// Bottom group: the rules stored in "custom-icons" (a(sss): ID or Title,
// icon, attention icon) and "custom-names" (a(ss): ID or Title, name), one row
// per ID. A row, its pencil and the + button open the same dialog: an ID field
// (with a menu of running IDs), a name and two icon fields with the suite's
// shared icon picker. Save needs an ID and a name or an icon.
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
import {
    customIconPatternMatches, findCustomIconRule, isHiddenIndicator, replaceRule, ruleKeyFor,
} from '../customIconMatch.js';

const WATCHER_NAME = 'org.kde.StatusNotifierWatcher';
const WATCHER_PATH = '/StatusNotifierWatcher';
const ITEM_INTERFACES = ['org.kde.StatusNotifierItem', 'org.freedesktop.StatusNotifierItem'];
const DBUS_TIMEOUT_MS = 1500;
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
        this._namesKey = settingsKey.CUSTOM_NAMES;
        this._hiddenKey = settingsKey.HIDDEN_ICONS;
        this._pinnedKey = settingsKey.FAN_PINNED;
        this._dialog = null;
        this._rescanId = 0;
        this._fillId = 0;
        this._signalIds = [];
        this._settingIds = [];
        this._groups = null;

        // Everything is built while the page is on screen and dropped with
        // its window. A widget whose handler names the page keeps it, and with
        // it every subscription, alive for as long as the widget is its child.
        this.connect('realize', () => this._attach());
        this.connect('unrealize', () => this._detach());
    }

    _attach() {
        if (this._groups)
            return;
        this._ruleRows = [];
        this._running = null;
        this._buildRunningGroup();
        this._buildHiddenGroup();
        this._buildRulesGroup();
        this._groups = [this._runningGroup, this._hiddenGroup, this._rulesGroup];
        this._fillHidden();
        this._fillRules();

        this._settingIds = [this._key, this._namesKey, this._hiddenKey, this._pinnedKey].map(key =>
            this._settings.connect(`changed::${key}`, () => this._queueFill()));

        const bus = Gio.DBus.session;
        for (const signal of ['StatusNotifierItemRegistered', 'StatusNotifierItemUnregistered']) {
            this._signalIds.push(bus.signal_subscribe(null, WATCHER_NAME, signal, WATCHER_PATH, null,
                Gio.DBusSignalFlags.NONE, () => this._queueRescan()));
        }
        this._rescan();
    }

    // One refill however many keys changed: a save writes two of them.
    _queueFill() {
        if (this._fillId)
            return;
        this._fillId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._fillId = 0;
            this._fillAll();
            return GLib.SOURCE_REMOVE;
        });
    }

    _fillAll() {
        this._fillRunning();
        this._fillHidden();
        this._fillRules();
    }

    // ── Running indicators ──

    _buildRunningGroup() {
        this._runningGroup = new Adw.PreferencesGroup({
            title: _('Running Tray Icons'),
            description: _('Tray icons of the apps running now. Customize one to change its name or icon, ' +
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
        if (!this._groups || serial !== this._scanSerial)
            return;
        this._running = items;
        this._fillAll();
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
        const names = this._storedNames();
        const hiddenPatterns = this._hiddenPatterns();
        const pinnedPatterns = this._settings.get_strv(this._pinnedKey);
        for (const item of this._running) {
            const hidden = isHiddenIndicator(hiddenPatterns, item);
            const row = new Adw.ActionRow({
                title: esc(this._displayName(item, names)),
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
            const ruleId = (rule ?? findCustomIconRule(names, item.id, item.title))?.[0];
            if (rule?.[1]) {
                const custom = new Gtk.Image({pixel_size: 24, valign: Gtk.Align.CENTER});
                setIconPreview(custom, rule[1]);
                const arrow = new Gtk.Image({icon_name: 'go-next-symbolic', css_classes: ['dim-label']});
                const box = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
                box.append(arrow);
                box.append(custom);
                row.add_suffix(box);
            }
            const button = new Gtk.Button({
                label: ruleId ? _('Edit') : _('Customize'),
                valign: Gtk.Align.CENTER,
                css_classes: ruleId ? ['flat'] : ['suggested-action'],
            });
            button.connect('clicked', () => this._openRuleDialog(ruleId ?? null, item));
            row.add_suffix(button);
            row.activatable_widget = button;
            add(row);
        }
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
        this._hiddenPopover = popover;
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
                state = `${matches.map(m => this._displayName(m)).join(', ')} · ${_('running, hidden')}`;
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
            title: _('Custom Names and Icons'),
            description: _('Apps whose tray icon has its own name or picture.'),
        });
        const add = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            tooltip_text: _('Add'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        add.connect('clicked', () => this._openRuleDialog(null));
        this._rulesGroup.set_header_suffix(add);
        this.add(this._rulesGroup);
    }

    _storedRules() {
        return this._settings.get_value(this._key).deep_unpack();
    }

    _storedNames() {
        return this._settings.get_value(this._namesKey).deep_unpack();
    }

    _displayName(item, names = this._storedNames()) {
        return findCustomIconRule(names, item.id, item.title)?.[1] || item.title || item.id;
    }

    // What is stored under exactly this ID.
    _ruleOf(id) {
        const [, icon = '', atIcon = ''] = this._storedRules().find(r => r[0] === id) ?? [];
        const name = this._storedNames().find(r => r[0] === id)?.[1] ?? '';
        return {name, icon, atIcon};
    }

    // Store `next` ({id, name, icon, atIcon}) in place of the rule of
    // `previousId` (null: a new one). Without `next` that rule is removed.
    _saveRule(previousId, next) {
        const id = next?.id ?? previousId;
        const write = (key, type, rules) => {
            const value = new GLib.Variant(type, rules);
            if (!value.equal(this._settings.get_value(key)))
                this._settings.set_value(key, value);
        };
        write(this._key, 'a(sss)', replaceRule(this._storedRules(), previousId, id,
            next?.icon ? [id, next.icon, next.atIcon] : null));
        write(this._namesKey, 'a(ss)', replaceRule(this._storedNames(), previousId, id,
            next?.name ? [id, next.name] : null));
    }

    _fillRules() {
        for (const row of this._ruleRows)
            this._rulesGroup.remove(row);
        this._ruleRows = [];

        const add = row => {
            this._rulesGroup.add(row);
            this._ruleRows.push(row);
        };
        const ids = new Set([...this._storedRules(), ...this._storedNames()].map(r => r[0]));
        if (!ids.size) {
            add(new Adw.ActionRow({
                title: _('Nothing customized yet'),
                subtitle: _('Use Customize on a running tray icon, or the + button.'),
            }));
        }
        for (const id of ids) {
            const {name, icon} = this._ruleOf(id);
            const matches = (this._running ?? []).filter(item =>
                customIconPatternMatches(id, item.id) || customIconPatternMatches(id, item.title));
            const state = [name ? id : icon];
            if (matches.length)
                state.push(_('running'));
            else if (this._running !== null)
                state.push(_('not running now'));
            const row = new Adw.ActionRow({
                title: esc(name || id),
                subtitle: esc(state.join(' · ')),
                activatable: true,
            });
            const preview = new Gtk.Image({pixel_size: 24, valign: Gtk.Align.CENTER});
            if (!icon && matches.length)
                setIndicatorPreview(preview, matches[0]);
            else
                setIconPreview(preview, icon, FALLBACK_ICON);
            row.add_prefix(preview);
            row.connect('activated', () => this._openRuleDialog(id));

            for (const [icon_name, tooltip_text, onClick] of [
                ['document-edit-symbolic', _('Edit'), () => this._openRuleDialog(id)],
                ['user-trash-symbolic', _('Remove'), () => this._saveRule(id, null)],
            ]) {
                const button = new Gtk.Button({
                    icon_name, tooltip_text, valign: Gtk.Align.CENTER, css_classes: ['flat'],
                });
                button.connect('clicked', onClick);
                row.add_suffix(button);
            }
            add(row);
        }
    }

    // The dialog behind Customize, Edit and +. `ruleId` is the stored rule to
    // edit; without one, `item` (a running icon) prefills the ID.
    _openRuleDialog(ruleId, item = null) {
        if (this._dialog)
            return;
        const id = ruleId ?? (item ? ruleKeyFor(item, this._running ?? []) : '');
        const {name, icon, atIcon} = this._ruleOf(ruleId);

        const dialog = new Adw.Dialog({
            title: ruleId ? _('Edit Tray Icon') : _('Customize Tray Icon'),
            content_width: 520,
        });
        this._dialog = dialog;

        const cancel = new Gtk.Button({label: _('Cancel')});
        cancel.connect('clicked', () => dialog.close());
        const save = new Gtk.Button({label: _('Save'), css_classes: ['suggested-action']});
        const header = new Adw.HeaderBar({
            show_start_title_buttons: false,
            show_end_title_buttons: false,
        });
        header.pack_start(cancel);
        header.pack_end(save);

        const idRow = new Adw.EntryRow({title: _('Indicator ID or Title'), text: id, use_markup: false});
        const idMenu = new Gtk.MenuButton({
            icon_name: 'find-location-symbolic',
            tooltip_text: _('Pick a running tray icon'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        const popover = new Gtk.Popover();
        popover.connect('show', () => this._fillRunningPopover(popover, picked => {
            idRow.text = ruleKeyFor(picked, this._running ?? []);
        }));
        idMenu.popover = popover;
        idRow.add_suffix(idMenu);

        const nameRow = new Adw.EntryRow({
            title: _('Name (optional)'), text: name, use_markup: false,
        });
        const iconRow = createIconRow({title: _('Icon (optional)'), text: icon, mode: 'all'});
        const atRow = createIconRow({
            title: _('Attention icon (optional)'),
            text: atIcon,
            mode: 'all',
            fallback: 'dialog-warning-symbolic',
        });
        const rows = [idRow, nameRow, iconRow, atRow];

        const group = new Adw.PreferencesGroup({
            description: _('Set a name, an icon or both. "*" in the ID is a wildcard ' +
                '(App_status_icon_*); use the Title when apps share one ID. The attention ' +
                'icon replaces the icon while the app asks for attention.'),
        });
        for (const row of rows)
            group.add(row);

        const page = new Adw.PreferencesPage();
        page.add(group);
        if (ruleId) {
            // Adw.ButtonRow needs libadwaita 1.6; GNOME 46 has 1.5.
            const remove = new Gtk.Button({
                label: _('Remove Customization'),
                halign: Gtk.Align.CENTER,
                css_classes: ['destructive-action', 'pill'],
            });
            remove.connect('clicked', () => {
                this._saveRule(ruleId, null);
                dialog.close();
            });
            const removeGroup = new Adw.PreferencesGroup();
            removeGroup.add(remove);
            page.add(removeGroup);
        }

        const value = () => ({
            id: idRow.text.trim(),
            name: nameRow.text.trim(),
            icon: iconRow.text.trim(),
            atIcon: atRow.text.trim(),
        });
        const validate = () => {
            const next = value();
            atRow.sensitive = Boolean(next.icon);
            save.sensitive = Boolean(next.id && (next.name || next.icon));
        };
        const commit = () => {
            if (!save.sensitive)
                return;
            this._saveRule(ruleId, value());
            dialog.close();
        };
        save.connect('clicked', commit);
        for (const row of rows) {
            row.connect('changed', validate);
            row.connect('entry-activated', commit);
        }
        validate();

        const view = new Adw.ToolbarView({content: page});
        view.add_top_bar(header);
        dialog.child = view;
        dialog.connect('closed', () => (this._dialog = null));
        // Once it is off screen, take it apart: the handlers above name the
        // dialog from inside it, which the garbage collector cannot break.
        dialog.connect('unrealize', () => {
            popover.child = null;
            idMenu.popover = null;
            dialog.child = null;
        });
        dialog.present(this.get_root());
        (id ? nameRow : idRow).grab_focus();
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

    _detach() {
        if (!this._groups)
            return;
        this._dialog?.force_close();
        for (const source of ['_rescanId', '_fillId']) {
            if (this[source]) {
                GLib.source_remove(this[source]);
                this[source] = 0;
            }
        }
        for (const id of this._signalIds)
            Gio.DBus.session.signal_unsubscribe(id);
        this._signalIds = [];
        for (const id of this._settingIds)
            this._settings.disconnect(id);
        this._settingIds = [];
        // the picker rows name their popover, as in the dialog
        this._hiddenPopover.child = null;
        for (const group of this._groups)
            this.remove(group);
        this._groups = null;
        this._runningGroup = this._hiddenGroup = this._rulesGroup = null;
        this._hiddenEntry = this._hiddenPopover = null;
        this._runningRows = this._hiddenRows = this._ruleRows = null;
    }
});
