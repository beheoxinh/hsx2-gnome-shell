// Searchable list popover shared by the app, program, choice and places
// pickers, so every "choose one of these" in the suite looks and behaves the
// same: optional search, optional filter toggles, icon + title + subtitle per
// row, a check on the current value, Enter takes the first match.
//
// Items are plain objects:
//   {id, title, subtitle?, icon? (icon name or Gio.Icon), keys? (extra search
//    text), disabled? (shown dimmed, cannot be picked), note? (right-hand
//    label such as "Added"), data? (anything the caller needs back)}
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

const CSS = `
.alienware-search-list > contents { padding: 0; }
.alienware-search-list listview { background: transparent; padding: 4px 6px; }
.alienware-search-list listview > row { border-radius: 6px; padding: 5px 8px; }
.alienware-search-list-footer { padding: 4px 12px 8px 12px; }
.alienware-search-list-disabled { opacity: 0.5; }
.alienware-path-missing { color: @error_color; }
`;

let cssDisplay = null;

/** Install the shared picker CSS once per display. */
export function installPickerCss(display) {
    if (!display || cssDisplay === display)
        return;
    const css = new Gtk.CssProvider();
    if (css.load_from_string)
        css.load_from_string(CSS);
    else
        css.load_from_data(CSS, -1);
    Gtk.StyleContext.add_provider_for_display(display, css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    cssDisplay = display;
}

const Item = GObject.registerClass(class AlienwareSearchListItem extends GObject.Object {});

function wrap(data) {
    const o = new Item();
    o.data = data;
    return o;
}

/** Rank items for a query: exact title, then title prefix, then the rest. */
export function rankItems(items, query) {
    const q = query.trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    if (!words.length)
        return items;
    const ranked = [[], [], []];
    for (const it of items) {
        it._key ??= `${it.title ?? ''} ${it.subtitle ?? ''} ${it.keys ?? ''} ${it.id ?? ''}`.toLowerCase();
        if (!words.every(w => it._key.includes(w)))
            continue;
        const t = String(it.title ?? '').toLowerCase();
        ranked[t === q ? 0 : t.startsWith(words[0]) ? 1 : 2].push(it);
    }
    return ranked.flat();
}

export class SearchListPopover {
    /**
     * @param {object} p
     * @param {{id: string, label: string, tooltip?: string, items: () => object[]}[]} p.tabs
     * @param {(item: object) => void} p.onPick
     * @param {() => string|null} [p.current] - id shown with a check mark
     * @param {boolean|'auto'} [p.search] - 'auto' shows search for 8+ items
     * @param {string} [p.placeholder]
     * @param {string} [p.emptyTitle]
     * @param {(text: string) => void} [p.onCustom] - Enter with no match uses the text
     * @param {string} [p.customHint]
     * @param {string} [p.noun] - footer count noun, e.g. "apps"
     * @param {number} [p.iconSize]
     * @param {number} [p.width]
     * @param {number} [p.height]
     * @param {Gtk.Widget[]} [p.extra] - widgets placed after the search entry
     */
    constructor({tabs, onPick, current = null, search = 'auto', placeholder = 'Search',
        emptyTitle = 'Nothing Found', onCustom = null, customHint = null, noun = 'items',
        iconSize = 24, width = 380, height = 360, extra = []}) {
        this._tabs = tabs;
        this._onPick = onPick;
        this._current = current;
        this._searchMode = search;
        this._placeholder = placeholder;
        this._emptyTitle = emptyTitle;
        this._onCustom = onCustom;
        this._customHint = customHint;
        this._noun = noun;
        this._iconSize = iconSize;
        this._width = width;
        this._height = height;
        this._extra = extra;
        this._tab = tabs[0]?.id ?? null;
        this._items = null; // items of the current tab
        this._built = false;

        this.popover = new Gtk.Popover({css_classes: ['alienware-search-list']});
        this.popover.connect('show', () => this._onShow());
    }

    /** Drop cached items; the next open (or now, if open) lists them again. */
    refresh() {
        this._items = null;
        if (this._built && this.popover.visible)
            this._apply();
    }

    setTab(id) {
        this._tab = id;
        this._items = null;
        if (this._built)
            this._tabButtons?.get(id)?.set_active(true);
    }

    _build() {
        installPickerCss(this.popover.get_display());
        this._store = new Gio.ListStore({item_type: Item});
        const factory = new Gtk.SignalListItemFactory();
        factory.connect('setup', (_f, li) => {
            const box = new Gtk.Box({spacing: 10});
            const image = new Gtk.Image({pixel_size: this._iconSize, valign: Gtk.Align.CENTER});
            const texts = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, hexpand: true, valign: Gtk.Align.CENTER});
            const title = new Gtk.Label({xalign: 0, ellipsize: 3 /* END */});
            const subtitle = new Gtk.Label({xalign: 0, ellipsize: 2 /* MIDDLE */, css_classes: ['dim-label', 'caption']});
            texts.append(title);
            texts.append(subtitle);
            const note = new Gtk.Label({css_classes: ['dim-label', 'caption'], valign: Gtk.Align.CENTER});
            const check = new Gtk.Image({icon_name: 'object-select-symbolic', valign: Gtk.Align.CENTER});
            box.append(image);
            box.append(texts);
            box.append(note);
            box.append(check);
            li.child = box;
            li._w = {image, title, subtitle, note, check};
        });
        factory.connect('bind', (_f, li) => {
            const it = li.item.data;
            const w = li._w;
            if (it.icon instanceof Gio.Icon) {
                w.image.gicon = it.icon;
                w.image.visible = true;
            } else if (it.icon) {
                w.image.icon_name = it.icon;
                w.image.visible = true;
            } else {
                w.image.visible = this._anyIcons;
                w.image.icon_name = null;
            }
            w.title.label = it.title ?? String(it.id);
            w.subtitle.label = it.subtitle ?? '';
            w.subtitle.visible = !!it.subtitle;
            w.note.label = it.note ?? '';
            w.note.visible = !!it.note;
            w.check.visible = this._currentId !== null && it.id === this._currentId;
            li.child.tooltip_text = it.tooltip ?? (it.subtitle ? `${it.title}\n${it.subtitle}` : null);
            if (it.disabled)
                li.child.add_css_class('alienware-search-list-disabled');
            else
                li.child.remove_css_class('alienware-search-list-disabled');
        });
        this._selection = new Gtk.SingleSelection({model: this._store, autoselect: true, can_unselect: true});
        this._view = new Gtk.ListView({
            model: this._selection,
            factory,
            single_click_activate: true,
        });
        this._view.connect('activate', (_v, pos) => this._pick(pos));

        this._search = new Gtk.SearchEntry({placeholder_text: this._placeholder, hexpand: true});
        this._search.connect('search-changed', () => this._apply());
        this._search.connect('activate', () => this._activateFirst());
        this._search.connect('stop-search', () => this.popover.popdown());
        // Arrow down moves from the search entry into the list.
        const keys = new Gtk.EventControllerKey();
        keys.connect('key-pressed', (_c, keyval) => {
            if (keyval === 0xff54 /* Down */ && this._store.get_n_items()) {
                this._view.grab_focus();
                return true;
            }
            return false;
        });
        this._search.add_controller(keys);
        const bar = new Gtk.Box({css_classes: ['toolbar'], spacing: 6});
        bar.append(this._search);
        for (const w of this._extra)
            bar.append(w);

        const top = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
        top.append(bar);
        this._searchBar = bar;

        if (this._tabs.length > 1) {
            const toggles = new Gtk.Box({css_classes: ['linked'], halign: Gtk.Align.CENTER, margin_bottom: 4});
            this._tabButtons = new Map();
            let first = null;
            for (const tab of this._tabs) {
                const b = new Gtk.ToggleButton({label: tab.label, tooltip_text: tab.tooltip ?? null, group: first});
                first ??= b;
                b.connect('toggled', () => {
                    if (b.active && this._tab !== tab.id) {
                        this._tab = tab.id;
                        this._items = null;
                        this._apply();
                    }
                });
                toggles.append(b);
                this._tabButtons.set(tab.id, b);
            }
            top.append(toggles);
        }

        this._stack = new Gtk.Stack({vhomogeneous: false});
        this._scroller = new Gtk.ScrolledWindow({
            child: this._view,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            propagate_natural_height: true,
            max_content_height: this._height,
            min_content_width: this._width,
        });
        this._stack.add_named(this._scroller, 'list');
        this._empty = new Adw.StatusPage({icon_name: 'edit-find-symbolic', title: this._emptyTitle, css_classes: ['compact']});
        this._empty.set_size_request(this._width, -1);
        this._stack.add_named(this._empty, 'empty');

        this._count = new Gtk.Label({css_classes: ['dim-label', 'caption', 'alienware-search-list-footer'], xalign: 0, ellipsize: 3});

        const view = new Adw.ToolbarView({content: this._stack});
        view.add_top_bar(top);
        view.add_bottom_bar(this._count);
        this.popover.child = view;
        this._built = true;
    }

    _tabItems() {
        if (!this._items) {
            const tab = this._tabs.find(t => t.id === this._tab) ?? this._tabs[0];
            try {
                this._items = tab ? tab.items() : [];
            } catch (e) {
                logError(e, 'search list: listing items failed');
                this._items = [];
            }
            this._anyIcons = this._items.some(i => i.icon);
        }
        return this._items;
    }

    _onShow() {
        if (!this._built)
            this._build();
        this._items = null;
        this._currentId = this._current?.() ?? null;
        this._tabButtons?.get(this._tab)?.set_active(true);
        const showSearch = this._searchMode === 'auto'
            ? this._tabs.length > 1 || this._tabItems().length >= 8 || !!this._onCustom
            : !!this._searchMode;
        this._search.visible = showSearch;
        this._searchBar.visible = showSearch || this._extra.length > 0;
        this._search.text = '';
        this._apply();
        // Start at the current value, not at the top of a long list.
        const pos = this._visible.findIndex(i => i.id === this._currentId);
        if (pos > 0)
            this._view.scroll_to(pos, Gtk.ListScrollFlags.FOCUS | Gtk.ListScrollFlags.SELECT, null);
        if (showSearch)
            this._search.grab_focus();
        else
            this._view.grab_focus();
    }

    _apply() {
        const all = this._tabItems();
        const q = this._search.visible ? this._search.text : '';
        this._visible = rankItems(all, q);
        this._store.splice(0, this._store.get_n_items(), this._visible.map(wrap));
        const n = this._visible.length;
        this._count.label = q.trim() ? `${n} of ${all.length} ${this._noun}` : `${all.length} ${this._noun}`;
        this._count.visible = all.length >= 8;
        const typed = q.trim();
        this._empty.description = typed && this._onCustom
            ? GLib.markup_escape_text(this._customHint ?? `Press Enter to use "${typed}".`, -1)
            : null;
        this._stack.visible_child_name = n ? 'list' : 'empty';
        if (n)
            this._view.scroll_to(0, Gtk.ListScrollFlags.NONE, null);
    }

    _activateFirst() {
        const first = this._visible?.findIndex(i => !i.disabled) ?? -1;
        const typed = this._search.text.trim();
        if (first >= 0) {
            this._pick(first);
        } else if (typed && this._onCustom) {
            this.popover.popdown();
            this._onCustom(typed);
        }
    }

    _pick(pos) {
        const it = this._visible?.[pos];
        if (!it || it.disabled)
            return;
        this.popover.popdown();
        this._onPick(it);
    }
}

/**
 * Show a popover from a plain Gtk.Button (for buttons built from .ui files).
 * The popover is parented to the button and dropped with it.
 */
export function attachPopover(button, popover) {
    popover.set_parent(button);
    button.connect('clicked', () => popover.popup());
    button.connect('destroy', () => popover.unparent());
    return popover;
}
