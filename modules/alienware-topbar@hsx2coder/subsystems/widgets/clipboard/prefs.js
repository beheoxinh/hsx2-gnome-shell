import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import { PrefsFields } from './constants.js';
import { AppListEditor } from '../../../../../lib/ui/appPicker.js';

export default class ClipboardIndicatorPreferences extends ExtensionPreferences {
    fillPreferencesWindow (window) {
        window._settings = this.getSettings();
        const settingsUI = new Settings(window._settings);
        window._clipSettingsUI = settingsUI;

        const tabs = [
            { title: _('UI'),            iconName: 'view-grid-symbolic',               groups: [settingsUI.ui, settingsUI.item_actions] },
            { title: _('Behavior'),      iconName: 'system-run-symbolic',              groups: [settingsUI.behavior, settingsUI.search, settingsUI.limits, settingsUI.exclusion] },
            { title: _('Clipboard'),     iconName: 'edit-paste-symbolic',              groups: [settingsUI.topbar, settingsUI.notifications, settingsUI.shortcuts] },
        ];

        window.set_default_size(700, 650);

        for (const { title, iconName, groups } of tabs) {
            const page = new Adw.PreferencesPage({ title, icon_name: iconName });
            groups.forEach(g => page.add(g));
            window.add(page);
        }
    }
}

class Settings {
    constructor (schema) {
        this.schema = schema;

        this.field_size = new Adw.SpinRow({
            title: _("History Size"),
            subtitle: _("Maximum number of entries to keep in clipboard history"),
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 10000,
                step_increment: 1
            })
        });

        this.field_preview_size = new Adw.SpinRow({
            title: _("Preview Size (characters)"),
            subtitle: _("Number of characters shown per entry in the history menu"),
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 100,
                step_increment: 1
            })
        });

        this.field_cache_size = new Adw.SpinRow({
            title: _("Max cache file size (MB)"),
            subtitle: _("Maximum disk space used for caching clipboard data"),
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 1024,
                step_increment: 1
            })
        });

        this.field_topbar_preview_size = new Adw.SpinRow({
            title: _("Number of characters in top bar"),
            subtitle: _("Length of the clipboard content preview shown in the panel"),
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 100,
                step_increment: 1
            })
        });

        this.field_display_mode = new Adw.ComboRow({
            title: _("What to show in top bar"),
            model: this.#createDisplayModeOptions()
        });

        this.field_disable_down_arrow = new Adw.SwitchRow({
            title: _("Remove down arrow in top bar"),
            subtitle: _("Hide the dropdown arrow next to the clipboard indicator")
        });

        this.field_blink_icon_on_copy = new Adw.SwitchRow({
            title: _("Blink icon on copy"),
            subtitle: _("Briefly flash the indicator icon when something is copied")
        });

        this.field_cache_disable = new Adw.SwitchRow({
            title: _("Cache only pinned items"),
            subtitle: _("Only save pinned (favorite) entries to disk")
        });

        this.field_copy_notification_toggle = new Adw.SwitchRow({
            title: _("Show notification on copy"),
            subtitle: _("Display a notification each time text is copied")
        });

        this.field_cycle_notification_toggle = new Adw.SwitchRow({
            title: _("Show notification on cycle"),
            subtitle: _("Display a notification when cycling through entries with shortcuts")
        });

        this.field_clear_notification_toggle = new Adw.SwitchRow({
            title: _("Show notification on Clear History"),
            subtitle: _("Display a notification when clipboard history is cleared")
        });

        this.field_confirm_clear_toggle = new Adw.SwitchRow({
            title: _("Prompt for confirmation on Clear History"),
            subtitle: _("Ask before deleting all clipboard entries")
        });

        this.field_confirm_pinned_delete_toggle = new Adw.SwitchRow({
            title: _("Prompt before deleting pinned item"),
            subtitle: _("Ask for confirmation before deleting a pinned item")
        });

        this.field_strip_text = new Adw.SwitchRow({
            title: _("Remove whitespace around text"),
            subtitle: _("Strip leading and trailing whitespace from text entries on copy")
        });

        this.field_move_item_first = new Adw.SwitchRow({
            title: _("Move item to the top after selection"),
            subtitle: _("When selecting an entry, bring it to the top of the history")
        });

        this.field_keep_selected_on_clear = new Adw.SwitchRow({
            title: _("Keep selected entry after Clear History"),
            subtitle: _("The currently active clipboard entry will not be removed when clearing history")
        });

        this.field_pinned_on_bottom = new Adw.SwitchRow({
            title: _("Place the pinned section on the bottom"),
            subtitle: _("Move the pinned section to the bottom of the menu. Requires re-login")
        });

        this.field_show_search_bar = new Adw.SwitchRow({
            title: _("Show Search Bar"),
            subtitle: _("Display a search field at the top of the clipboard menu")
        });
        this.field_show_private_mode = new Adw.SwitchRow({
            title: _("Show Private Mode"),
            subtitle: _("Display the private mode toggle in the clipboard menu")
        });
        this.field_show_clear_history_button = new Adw.SwitchRow({
            title: _("Show Clear History Button"),
            subtitle: _("Display the clear history button in the clipboard menu")
        });

        this.field_clear_on_boot = new Adw.SwitchRow({
            title: _("Clear clipboard history on system reboot"),
            subtitle: _("Delete all cached clipboard entries when the system starts")
        });

        this.field_paste_on_select = new Adw.SwitchRow({
            title: _("Paste on select"),
            subtitle: _("Automatically paste the entry into the active window when selected")
        });

        this.field_open_at_cursor = new Adw.SwitchRow({
            title: _("Open menu at cursor"),
            subtitle: _("When using the keyboard shortcut, open the menu at the cursor position")
        });

        this.field_show_delete_button = new Adw.SwitchRow({
            title: _("Delete"),
            subtitle: _("Show the delete button on each item")
        });

        this.field_show_tag_button = new Adw.SwitchRow({
            title: _("Tag"),
            subtitle: _("Show the tag button on each item")
        });

        this.field_paste_button = new Adw.SwitchRow({
            title: _("Paste"),
            subtitle: _("Show the paste button on each item")
        });

        this.field_show_pin_button = new Adw.SwitchRow({
            title: _("Pin"),
            subtitle: _("Show the pin/favorite button on each item")
        });

        this.field_show_edit_button = new Adw.SwitchRow({
            title: _("Edit"),
            subtitle: _("Show the edit button on each text item")
        });

        this.field_show_preview_button = new Adw.SwitchRow({
            title: _("Preview"),
            subtitle: _("Show the preview button on each image item")
        });

        this.field_cache_images = new Adw.SwitchRow({
            title: _("Cache images"),
            subtitle: _("Save copied images to clipboard history"),
            active: true
        });

        this.case_sensitive_search = new Adw.SwitchRow({
            title: _("Case-sensitive"),
            subtitle: _("Match uppercase and lowercase letters exactly when searching")
        });

        this.regex_search = new Adw.SwitchRow({
            title: _("Regular expressions"),
            subtitle: _("Allow regular expressions to filter clipboard entries")
        });

        this.field_clear_history_on_interval = new Adw.SwitchRow({
            title: _("Clear clipboard history on interval"),
            subtitle: _("Automatically clear clipboard history at a recurring interval")
        });

        this.field_clear_history_interval = new Adw.SpinRow({
            title: _("History clear interval (in minutes)"),
            adjustment: new Gtk.Adjustment({
            lower: 1,
            upper: 1440,
            step_increment: 10
            })
        });

        this.field_clear_history_on_interval.connect('notify::active', (widget) => {
            this.field_clear_history_interval.set_sensitive(widget.active);
        });

        this.ui =  new Adw.PreferencesGroup({ title: _('UI') });
        this.behavior = new Adw.PreferencesGroup({title: _('Behavior')});
        this.exclusion = new Adw.PreferencesGroup({
            title: _('Excluded Apps'),
            description: _('Content copied will not be saved while these apps are in focus'),
        });
        this.limits =  new Adw.PreferencesGroup({ title: _('Limits') });
        this.topbar =  new Adw.PreferencesGroup({ title: _('Topbar') });
        this.notifications =  new Adw.PreferencesGroup({ title: _('Notifications') });
        this.shortcuts =  new Adw.PreferencesGroup({ title: _('Shortcuts') });
        this.search = new Adw.PreferencesGroup({title: _('Search')});
        this.item_actions = new Adw.PreferencesGroup({ title: _('Item Actions') });

        this.ui.add(this.field_preview_size);
        this.ui.add(this.field_confirm_clear_toggle);
        this.ui.add(this.field_confirm_pinned_delete_toggle);
        this.ui.add(this.field_pinned_on_bottom);
        this.ui.add(this.field_show_search_bar);
        this.ui.add(this.field_show_private_mode);
        this.ui.add(this.field_show_clear_history_button);

        this.behavior.add(this.field_strip_text);
        this.behavior.add(this.field_move_item_first);
        this.behavior.add(this.field_keep_selected_on_clear);
        this.behavior.add(this.field_open_at_cursor);
        this.behavior.add(this.field_paste_on_select);
        this.behavior.add(this.field_cache_images);
        this.behavior.add(this.field_clear_on_boot);
        this.behavior.add(this.field_clear_history_on_interval);
        this.behavior.add(this.field_clear_history_interval);

        // Stored values are matched against the window class and the app id
        // of the focused window, case-insensitively.
        this.excludedApps = new AppListEditor({
            container: this.exclusion,
            kind: 'wmclass',
            get: () => this.schema.get_strv('excluded-apps'),
            set: values => this.schema.set_strv('excluded-apps', values),
            manualTitle: _('Add by Window Class or App ID'),
            emptyTitle: _('No excluded apps'),
            emptySubtitle: _('Use the add button to choose an app.'),
        });
        this.schema.connect('changed::excluded-apps', () => this.excludedApps.reload());

        this.limits.add(this.field_size);
        this.limits.add(this.field_cache_size);
        this.limits.add(this.field_cache_disable);

        this.topbar.add(this.field_display_mode);
        this.topbar.add(this.field_topbar_preview_size);
        this.topbar.add(this.field_disable_down_arrow);
        this.topbar.add(this.field_blink_icon_on_copy);

        this.notifications.add(this.field_copy_notification_toggle);
        this.notifications.add(this.field_cycle_notification_toggle);
        this.notifications.add(this.field_clear_notification_toggle);

        this.search.add(this.case_sensitive_search);
        this.search.add(this.regex_search);

        this.item_actions.add(this.field_show_delete_button);
        this.item_actions.add(this.field_show_tag_button);
        this.item_actions.add(this.field_paste_button);
        this.item_actions.add(this.field_show_pin_button);
        this.item_actions.add(this.field_show_edit_button);
        this.item_actions.add(this.field_show_preview_button);

        this.#buildShorcuts(this.shortcuts);

        this.schema.bind(PrefsFields.HISTORY_SIZE, this.field_size, 'value', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.PREVIEW_SIZE, this.field_preview_size, 'value', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.CACHE_FILE_SIZE, this.field_cache_size, 'value', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.CACHE_ONLY_FAVORITE, this.field_cache_disable, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.NOTIFY_ON_COPY, this.field_copy_notification_toggle, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.NOTIFY_ON_CYCLE, this.field_cycle_notification_toggle, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.NOTIFY_ON_CLEAR, this.field_clear_notification_toggle, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.CONFIRM_ON_CLEAR, this.field_confirm_clear_toggle, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.CONFIRM_ON_PINNED_DELETE, this.field_confirm_pinned_delete_toggle, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.MOVE_ITEM_FIRST, this.field_move_item_first, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.KEEP_SELECTED_ON_CLEAR, this.field_keep_selected_on_clear, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.TOPBAR_DISPLAY_MODE_ID, this.field_display_mode, 'selected', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.DISABLE_DOWN_ARROW, this.field_disable_down_arrow, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.BLINK_ICON_ON_COPY, this.field_blink_icon_on_copy, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.TOPBAR_PREVIEW_SIZE, this.field_topbar_preview_size, 'value', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.STRIP_TEXT, this.field_strip_text, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.PASTE_BUTTON, this.field_paste_button, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.PINNED_ON_BOTTOM, this.field_pinned_on_bottom, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.SHOW_SEARCH_BAR, this.field_show_search_bar, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.SHOW_PRIVATE_MODE, this.field_show_private_mode, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.SHOW_CLEAR_HISTORY_BUTTON, this.field_show_clear_history_button, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.ENABLE_KEYBINDING, this.field_keybinding_activation, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.CLEAR_ON_BOOT, this.field_clear_on_boot, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.PASTE_ON_SELECT, this.field_paste_on_select, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.OPEN_AT_CURSOR, this.field_open_at_cursor, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.CACHE_IMAGES, this.field_cache_images, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.CLEAR_HISTORY_ON_INTERVAL, this.field_clear_history_on_interval, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.CLEAR_HISTORY_INTERVAL, this.field_clear_history_interval, 'value', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.CASE_SENSITIVE_SEARCH, this.case_sensitive_search, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.REGEX_SEARCH, this.regex_search, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.SHOW_DELETE_BUTTON, this.field_show_delete_button, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.SHOW_TAG_BUTTON, this.field_show_tag_button, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.SHOW_PIN_BUTTON, this.field_show_pin_button, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.SHOW_EDIT_BUTTON, this.field_show_edit_button, 'active', Gio.SettingsBindFlags.DEFAULT);
        this.schema.bind(PrefsFields.SHOW_PREVIEW_BUTTON, this.field_show_preview_button, 'active', Gio.SettingsBindFlags.DEFAULT);

        this.field_clear_history_interval.set_sensitive(this.field_clear_history_on_interval.active);
    }

    #createDisplayModeOptions () {
        let options = [
            _("Icon"),
            _("Clipboard Content"),
            _("Both"),
            _("Neither")
        ];
        let liststore = new Gtk.StringList();
        for (let option of options) {
            liststore.append(option)
        }
        return liststore;
    }

    #shortcuts = {
        [PrefsFields.BINDING_PRIVATE_MODE]: _("Private mode"),
        [PrefsFields.BINDING_TOGGLE_MENU]: _("Toggle the menu"),
        [PrefsFields.BINDING_CLEAR_HISTORY]: _("Clear history"),
        [PrefsFields.BINDING_PREV_ENTRY]: _("Previous entry"),
        [PrefsFields.BINDING_NEXT_ENTRY]: _("Next entry")
    };

    #buildShorcuts (group) {
        this.field_keybinding_activation = new Adw.SwitchRow({
            title: _("Enable shortcuts")
        });

        group.add(this.field_keybinding_activation);

        for (const [pref, title] of Object.entries(this.#shortcuts)) {
            const row = new Adw.ActionRow({
                title
            });

            row.add_suffix(this.#createShortcutButton(pref));

            group.add(row);
        }
    }

    #createShortcutButton (pref) {
        const button = new Gtk.Button({
            has_frame: false
        });

        const setLabelFromSettings = () => {
            const originalValue = this.schema.get_strv(pref)[0];

            if (!originalValue) {
                button.set_label(_('Disabled'));
            }
            else {
                button.set_label(originalValue);
            }
        };

        const startEditing = () => {
            button.isEditing = button.label;
            button.set_label(_('Enter shortcut'));
        };

        const revertEditing = () => {
            button.set_label(button.isEditing);
            button.isEditing = null;
        };

        const stopEditing = () => {
            setLabelFromSettings();
            button.isEditing = null;
        };

        setLabelFromSettings();

        button.connect('clicked', () => {
            if (button.isEditing) {
                revertEditing();
                return;
            }

            startEditing();

            const eventController = new Gtk.EventControllerKey();
            button.add_controller(eventController);

            let debounceTimeoutId = null;
            const connectId = eventController.connect('key-pressed', (_ec, keyval, keycode, mask) => {
                if (debounceTimeoutId) clearTimeout(debounceTimeoutId);

                mask = mask & Gtk.accelerator_get_default_mod_mask();

                if (mask === 0) {
                    switch (keyval) {
                        case Gdk.KEY_Escape:
                            revertEditing();
                            return Gdk.EVENT_STOP;
                        case Gdk.KEY_BackSpace:
                            this.schema.set_strv(pref, []);
                            setLabelFromSettings();
                            stopEditing();
                            eventController.disconnect(connectId);
                            return Gdk.EVENT_STOP;
                    }
                }

                const selectedShortcut = Gtk.accelerator_name_with_keycode(
                    null,
                    keyval,
                    keycode,
                    mask
                );

                debounceTimeoutId = setTimeout(() => {
                    eventController.disconnect(connectId);
                    this.schema.set_strv(pref, [selectedShortcut]);
                    stopEditing();
                }, 400);

                return Gdk.EVENT_STOP;
            });

            button.show();
        });

        return button;
    }
}
