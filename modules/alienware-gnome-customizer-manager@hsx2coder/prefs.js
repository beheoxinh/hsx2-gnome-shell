import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {SplitPreferencesView} from '../../lib/ui/splitPrefsView.js';
import {createPathRow, bindPathRow} from '../../lib/ui/pathPicker.js';
import {enableComboRowSearch} from '../../lib/ui/choiceSelector.js';

import NotificationConfiguratorPreferences from './subsystems/notification-configurator/prefs.js';
import {buildShellThemeGroup} from './subsystems/user-shell-theme/theme-prefs.js';
import {buildClockPage, buildQuickSettingsPage} from './subsystems/panel-menus/prefs.js';
import {buildOptimizePage} from './subsystems/optimize/prefs.js';
import {buildKeyboardPage} from './subsystems/keyboard/prefs.js';
import {attachLockDepBanners} from './subsystems/lock-screen/prefsDeps.js';

const FLAGS = Gio.SettingsBindFlags.DEFAULT;

export default class GnomeCustomizerManagerPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        // Set up subpage push/pop shim so subpages (e.g. Pattern Details) open in a modal dialog
        let currentSubWindow = null;
        window.push_subpage = (navPage) => {
            const rootWin = (window && typeof window.get_root === 'function') ? window.get_root() : (window instanceof Gtk.Window ? window : null);
            currentSubWindow = new Adw.PreferencesWindow({
                transient_for: rootWin,
                modal: true,
                title: navPage.title || 'Details',
                default_width: 700,
                default_height: 650,
            });
            const child = navPage.get_child();
            navPage.set_child(null);
            if (child instanceof Adw.ToolbarView) {
                const page = child.get_content();
                child.set_content(null);
                if (page instanceof Adw.PreferencesPage) {
                    currentSubWindow.add(page);
                } else {
                    currentSubWindow.set_content(child);
                }
            } else {
                currentSubWindow.set_content(child);
            }
            currentSubWindow.connect('close-request', () => {
                try {
                    navPage.emit('hidden');
                } catch (_) {}
                return false;
            });
            currentSubWindow.present();
        };
        window.pop_subpage = () => {
            if (currentSubWindow) {
                currentSubWindow.close();
                currentSubWindow = null;
            }
        };

        // one declarative table per page, so a row can never be shown without
        // a key behind it (the old Windows page had two unbound switches)
        const settings = this.getSettings();
        // {section, action} set by the suite prefs for a deep link from the
        // shell (e.g. the proxy toggle's "Proxy Settings" item)
        const target = this.prefsTarget ?? {};
        const sections = [];
        for (const def of PAGES) {
            sections.push({
                id: def.id,
                title: _(def.title),
                iconName: def.icon,
                // buildShellThemeGroup takes the module path (string), not a Gio.File
                buildContent: () => buildPage(settings, def, this.path),
            });
        }

        // quick hotkeys; the shell side is subsystems/keyboard
        sections.push({
            id: 'keyboard-shortcut',
            title: _('Keyboard Shortcut'),
            iconName: 'input-keyboard-symbolic',
            buildContent: () => buildKeyboardPage(settings),
        });

        // GNOME's own top bar menus (moved from the Topbar module)
        sections.push({
            id: 'clock-calendar',
            title: _('Clock & Calendar'),
            iconName: 'preferences-system-time-symbolic',
            buildContent: () => buildClockPage(settings, this.dir),
        });
        sections.push({
            id: 'quick-settings',
            title: _('Quick Settings'),
            iconName: 'preferences-system-network-symbolic',
            buildContent: () => buildQuickSettingsPage(settings,
                target.section === 'quick-settings' ? target : {}),
        });

        // Add Notification section to left sidebar with 2 sub-tabs (Global and Patterns)
        sections.push({
            id: 'notifications',
            title: _('Notifications'),
            iconName: 'preferences-system-notifications-symbolic',
            buildContent: () => {
                const notifMeta = {
                    uuid: this.uuid,
                    dir: this.dir,
                    path: this.path,
                    metadata: this.metadata,
                    'settings-schema': 'org.gnome.shell.extensions.notification-configurator',
                };
                const notifPrefs = new NotificationConfiguratorPreferences(notifMeta);
                if (!notifPrefs.gettext) {
                    notifPrefs.gettext = str => this.gettext ? this.gettext(str) : str;
                    notifPrefs.ngettext = (str, p, n) => this.ngettext ? this.ngettext(str, p, n) : (n === 1 ? str : p);
                }

                notifPrefs.settings = this.getSettings('org.gnome.shell.extensions.notification-configurator');
                notifPrefs.loadData();

                const globalPage = new Adw.PreferencesPage({
                    title: _('Global'),
                    icon_name: 'preferences-system-symbolic',
                });
                notifPrefs.buildGlobalPage(globalPage);

                const patternsPage = new Adw.PreferencesPage({
                    title: _('Patterns'),
                    icon_name: 'view-list-symbolic',
                });
                notifPrefs.buildPatternsPage(window, patternsPage);

                const stack = new Adw.ViewStack();
                stack.add_titled_with_icon(globalPage, 'notif_global', 'Global', 'preferences-system-symbolic');
                stack.add_titled_with_icon(patternsPage, 'notif_patterns', 'Patterns', 'view-list-symbolic');

                const switcher = new Adw.ViewSwitcher({
                    stack,
                    policy: Adw.ViewSwitcherPolicy.WIDE,
                });

                const box = new Gtk.Box({
                    orientation: Gtk.Orientation.VERTICAL,
                    spacing: 12,
                });
                box.append(switcher);
                box.append(stack);
                return box;
            },
        });

        // toggles that make GNOME lighter, with the frame probe folded at the
        // bottom (the probe's shell side is subsystems/frame-probe)
        sections.push({
            id: 'gnome-optimize',
            title: _('Gnome Optimize'),
            iconName: 'power-profile-performance-symbolic',
            buildContent: () => buildOptimizePage(settings, this.path),
        });

        const split = new SplitPreferencesView({
            title: _('Gnome Customizer Manager'),
            sections,
            initialSection: target.section,
        });
        split.attachToWindow(window);
        window.set_default_size(1000, 750);
    }
}


const ANIMATION_CHOICES = ['Off', 'GNOME default', 'Almost none', 'Fastest', 'Faster',
    'Fast', 'Slow', 'Slower', 'Slowest'];
const OSD_POSITIONS = ['GNOME default', 'Top left', 'Top center', 'Top right',
    'Bottom left', 'Bottom center', 'Bottom right', 'Center left', 'Center', 'Center right'];

/**
 * [key, title, subtitle, kind]; kind is 'b', 'spin:<min>:<max>',
 * 'combo:<choices>' (index stored in an int key) or 'file' (a picture or video path in a
 * string key, empty = none). `special` groups are built by code instead (the
 * shell theme picker reads another schema). A group with `managedBy` (a
 * boolean key) is locked while that key is on.
 */
export const PAGES = [
    {
        id: 'appearance', title: 'Appearance', icon: 'applications-graphics-symbolic',
        groups: [
            {special: 'shell-theme'},
            {
                title: 'Style',
                rows: [
                    ['theme', 'Flat popup style', 'Flat look for the OSD, Alt+Tab, the workspace popup and window snapping previews', 'b'],
                    ['ripple-box', 'Hot corner ripple', 'Ripple drawn when the top-left hot corner fires', 'b'],
                ],
            },
            {
                title: 'Square corners',
                description: 'Without needing a square theme. Dots, slider knobs, radio buttons and avatars stay round.',
                rows: [
                    ['square-corners-shell', 'GNOME Shell', 'Panels, popups, overview, dialogs, lock screen', 'b'],
                    ['square-corners-apps', 'Apps', 'Every window and menu; buttons and fields of GTK apps too, once reopened', 'b'],
                ],
            },
            {
                title: 'Lock screen',
                description: 'Thin-line lock screen: LED clock, status strip, framed avatar, underline password entry. Full look needs the hsx2-square-dark shell theme. Lock with Super+L to see changes.',
                rows: [
                    ['lock-screen-style', 'Styled lock screen', 'Off gives GNOME\'s own lock screen back', 'b'],
                    ['lock-screen-background', 'Background', 'Lock screen only: a picture, GIF or video; empty uses the desktop wallpaper', 'file', 'lock-screen-style'],
                    ['lock-screen-clock-size', 'Clock size', 'Percent of the screen height (13 = about 140 px at 1080p)', 'spin:6:24', 'lock-screen-style'],
                    ['lock-screen-blur', 'Background blur', 'Blur while the password prompt shows, px at 1080p (0 = sharp, 32 = default)', 'spin:0:100', 'lock-screen-style'],
                    ['lock-screen-status-bar', 'Status strip', 'Music, weather and battery along the bottom of the clock', 'b', 'lock-screen-style'],
                ],
            },
            {
                title: 'Glass popups',
                description: 'Translucent, blurred menus, pop-ups, notifications and system dialogs, in the theme\'s own colour',
                rows: [
                    ['glass-menus', 'Glass effect', null, 'b'],
                    ['glass-opacity', 'Opacity', 'Percent; lower shows more of what is behind', 'spin:20:100', 'glass-menus'],
                    ['glass-blur', 'Blur', 'Radius in pixels (0 = none); three times that behind the overview', 'spin:0:100', 'glass-menus'],
                    ['glass-desktop-opacity', 'Menu opacity (desktop and Files)', 'Right-click menus on the desktop, its icons and in Files. Files needs “Install into Nautilus” (Desktop, Context Menu → Nautilus Context)', 'spin:20:100', 'glass-menus'],
                    ['glass-desktop-blur', 'Menu blur (desktop and Files)', 'Radius in pixels (0 = none)', 'spin:0:100', 'glass-menus'],
                ],
            },
            {
                title: 'Animation',
                rows: [
                    ['animation', 'Animation speed', 'Off lasts for this session only; the system "Animations" setting is not changed', 'combo:animation'],
                ],
            },
        ],
    },
    {
        id: 'windows', title: 'Windows', icon: 'window-duplicate-symbolic',
        groups: [
            {
                title: 'Behaviour',
                rows: [
                    ['window-demands-attention-focus', 'Focus windows that ask for attention', 'Bring the window forward instead of showing a "is ready" notification', 'b'],
                    ['window-maximized-on-create', 'Open new windows maximized', null, 'b'],
                    ['fullscreen-unredirect', 'Unredirect fullscreen windows', 'GNOME default. Turn off if fullscreen apps flicker or tear, or if the OSD and notifications do not show over them', 'b'],
                ],
            },
            {
                title: 'Window menu',
                rows: [
                    ['window-menu', 'Window menu', 'Right-click on the title bar and Alt+Space', 'b'],
                    ['window-menu-take-screenshot-button', 'Take Screenshot entry', null, 'b'],
                ],
            },
        ],
    },
    {
        id: 'overview', title: 'Overview & Workspaces', icon: 'view-grid-symbolic',
        groups: [
            {
                title: 'Overview',
                rows: [
                    ['startup-status', 'After login show', 'Dash to Panel has its own "hide overview on startup"; use only one of them', 'combo:Desktop|Overview (GNOME default)'],
                    ['window-picker-icon', 'App icon on window previews', null, 'b'],
                    ['controls-manager-spacing-size', 'Overview spacing', 'Pixels between the overview\'s parts (0 = default)', 'spin:0:150'],
                    ['workspaces-in-app-grid', 'Workspaces above the app grid', null, 'b'],
                ],
            },
            {
                title: 'Workspace switcher (thumbnails)',
                rows: [
                    ['workspace', 'Show the workspace switcher', null, 'b'],
                    ['workspace-switcher-should-show', 'Always show it', 'Even with a single workspace', 'b'],
                    ['workspace-switcher-size', 'Size', 'Percent of the screen (0 = default)', 'spin:0:30'],
                    ['workspace-thumbnail-to-main-view', 'Clicking a thumbnail leaves the overview', null, 'b'],
                ],
            },
            {
                title: 'Workspaces',
                rows: [
                    ['workspace-popup', 'Popup when switching workspace', null, 'b'],
                    ['workspace-wrap-around', 'Wrap around', 'Going past the last workspace returns to the first', 'b'],
                    ['workspace-peek', 'Peek at neighbouring workspaces', 'Edges of the next and previous workspace in the overview', 'b'],
                    ['workspace-background-corner-size', 'Workspace corner radius', '0 = default, 1 = square, 2 and up = radius + 1 px', 'spin:0:61'],
                ],
            },
            {
                title: 'Super key',
                managedBy: 'keyboard-super-appgrid',
                rows: [
                    ['overlay-key', 'Super opens the overview', null, 'b'],
                    ['double-super-to-appgrid', 'Press Super twice for the app grid', null, 'b', 'overlay-key'],
                ],
            },
        ],
    },
    {
        id: 'osd', title: 'On-Screen Display', icon: 'video-display-symbolic',
        groups: [
            {
                title: 'Volume and brightness popups',
                rows: [
                    ['osd', 'Show the OSD', null, 'b'],
                    ['osd-position', 'Position', null, 'combo:osd', 'osd'],
                ],
            },
        ],
    },
    {
        id: 'screenshot', title: 'Screenshot', icon: 'camera-photo-symbolic',
        groups: [
            {
                title: 'Area selection',
                rows: [
                    ['remove-preselected-box', 'Start without a preselected area', null, 'b'],
                    ['screenshot-on-release', 'Capture on mouse release', 'Take the shot as soon as the area is drawn', 'b'],
                ],
            },
        ],
    },
];

function stringList(items) {
    const list = new Gtk.StringList();
    for (const item of items)
        list.append(_(item));
    return list;
}

function makeRow(title, subtitle, kind) {
    const props = {title: _(title), subtitle: subtitle ? _(subtitle) : ''};
    if (kind === 'b')
        return [new Adw.SwitchRow(props), 'active'];
    if (kind.startsWith('spin:')) {
        const [, lower, upper] = kind.split(':').map(Number);
        props.adjustment = new Gtk.Adjustment({lower, upper, step_increment: 1, page_increment: 10});
        return [new Adw.SpinRow(props), 'value'];
    }
    const name = kind.slice('combo:'.length);
    const choices = name === 'animation' ? ANIMATION_CHOICES
        : name === 'osd' ? OSD_POSITIONS : name.split('|');
    return [enableComboRowSearch(new Adw.ComboRow({...props, model: stringList(choices)})), 'selected'];
}

// Image path bound to a string key, through the shared path picker: image
// thumbnail, browse, places (System Backgrounds, Pictures …), drag and drop,
// clear. Commits on Enter, the apply button or a pick, not on every key.
function makeFileRow(settings, key, title, subtitle) {
    const row = createPathRow({
        title: _(title),
        mode: 'media',
        apply: true,
        emptyMessage: subtitle ? _(subtitle) : null,
        onChanged: value => settings.set_string(key, value),
    });
    row.tooltip_text = subtitle ? _(subtitle) : null;
    return bindPathRow(settings, key, row);
}

const MANAGED_NOTE = 'Managed by Keyboard Shortcut while "Super opens the app grid" is on';

// rows of a managedBy group: sensitive only while the manager is off and
// their own dependsOn (if any) is on
function lockManagedGroups(settings, page, managed) {
    if (!managed.length)
        return;
    const sync = () => {
        for (const {pg, group, rows} of managed) {
            const on = settings.get_boolean(group.managedBy);
            for (const {row, dependsOn} of rows)
                row.sensitive = !on && (!dependsOn || settings.get_boolean(dependsOn));
            pg.description = on ? _(MANAGED_NOTE) : group.description ? _(group.description) : '';
        }
    };
    const keys = new Set(managed.flatMap(m => [m.group.managedBy, ...m.rows.map(r => r.dependsOn).filter(Boolean)]));
    const ids = [...keys].map(k => settings.connect(`changed::${k}`, sync));
    page.connect('destroy', () => {
        for (const id of ids.splice(0))
            settings.disconnect(id);
    });
    sync();
}

export function buildPage(settings, def, moduleDir) {
    const page = new Adw.PreferencesPage({title: _(def.title), icon_name: def.icon});
    const managed = [];
    for (const group of def.groups) {
        if (group.special === 'shell-theme') {
            try {
                const themeGroup = buildShellThemeGroup(moduleDir);
                if (themeGroup)
                    page.add(themeGroup);
            } catch (e) {
                logError(e, 'GCM shell theme prefs failed');
            }
            continue;
        }
        const pg = new Adw.PreferencesGroup({
            title: _(group.title),
            description: group.description ? _(group.description) : '',
        });
        const rows = [];
        for (const [key, title, subtitle, kind, dependsOn] of group.rows) {
            let row;
            if (kind === 'file') {
                row = makeFileRow(settings, key, title, subtitle);
            } else {
                let prop;
                [row, prop] = makeRow(title, subtitle, kind);
                settings.bind(key, row, prop, FLAGS);
            }
            if (dependsOn && !group.managedBy)
                settings.bind(dependsOn, row, 'sensitive', Gio.SettingsBindFlags.GET);
            rows.push({row, dependsOn});
            pg.add(row);
        }
        if (group.managedBy)
            managed.push({pg, group, rows});
        if (group.title === 'Lock screen')
            attachLockDepBanners(settings, pg, page);
        page.add(pg);
    }
    lockManagedGroups(settings, page, managed);
    return page;
}
