// Icon chooser for the editor's Icon field, laid out like the one in Pins:
// a popover with a search entry, a "Load Icon from File" button and a grid of
// the icon theme's icons. Picking one hands its name to the caller.
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

const CSS = `
.alienware-icon-picker > contents { padding: 0; }
.alienware-icon-grid { padding: 12px; background: transparent; }
.alienware-icon-grid > child { min-width: 42px; min-height: 42px; border-radius: 8px; }
`;
const COLUMNS = 6;
let cssInstalled = false;

export class IconPicker {
    /**
     * @param {object} p
     * @param {(name: string) => void} p.onPick - an icon name was chosen
     * @param {() => void} p.onLoadFile - "Load Icon from File" was clicked
     */
    constructor({onPick, onLoadFile}) {
        this._onPick = onPick;
        this._onLoadFile = onLoadFile;
        this._theme = null;
        this._themeId = 0;
        this._stale = true;

        this._popover = new Gtk.Popover({css_classes: ['alienware-icon-picker']});
        this.button = new Gtk.MenuButton({
            icon_name: 'image-x-generic-symbolic',
            tooltip_text: 'Choose Icon',
            valign: Gtk.Align.CENTER,
            has_frame: false,
            popover: this._popover,
        });
        // Built on first open: listing and sorting ~20k theme icons is not
        // worth paying for an editor that never opens the picker.
        this._popover.connect('show', () => this._onShow());
        this.button.connect('destroy', () => {
            if (this._themeId)
                this._theme.disconnect(this._themeId);
            this._themeId = 0;
        });
    }

    _build() {
        const display = this.button.get_display();
        if (!cssInstalled) {
            const css = new Gtk.CssProvider();
            css.load_from_string(CSS);
            Gtk.StyleContext.add_provider_for_display(display, css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
            cssInstalled = true;
        }
        this._theme = Gtk.IconTheme.get_for_display(display);
        // A theme switch or a newly installed app changes the icon set.
        this._themeId = this._theme.connect('changed', () => {
            this._stale = true;
        });

        this._results = new Gtk.StringList();
        this._model = new Gtk.NoSelection();

        const factory = new Gtk.SignalListItemFactory();
        factory.connect('setup', (_f, item) => {
            item.child = new Gtk.Image({pixel_size: 32});
        });
        factory.connect('bind', (_f, item) => {
            const name = item.item.string;
            item.child.icon_name = name;
            item.child.tooltip_text = name;
        });
        this._grid = new Gtk.GridView({
            model: this._model,
            factory,
            single_click_activate: true,
            min_columns: COLUMNS,
            max_columns: COLUMNS,
            css_classes: ['alienware-icon-grid'],
        });
        this._grid.connect('activate', (_g, pos) => this._pick(pos));

        this._search = new Gtk.SearchEntry({placeholder_text: 'Search for icons', hexpand: true});
        this._search.connect('search-changed', () => this._applySearch());
        this._search.connect('activate', () => this._pick(0));
        const fromFile = new Gtk.Button({icon_name: 'folder-open-symbolic', tooltip_text: 'Load Icon from File'});
        fromFile.connect('clicked', () => {
            this._popover.popdown();
            this._onLoadFile();
        });
        const bar = new Gtk.Box({css_classes: ['toolbar']});
        bar.append(this._search);
        bar.append(fromFile);

        this._stack = new Gtk.Stack();
        this._stack.add_named(new Gtk.ScrolledWindow({
            child: this._grid,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            propagate_natural_width: true,
            min_content_height: 400,
            max_content_height: 400,
            css_classes: ['undershoot-top'],
        }), 'grid');
        this._stack.add_named(new Adw.StatusPage({
            icon_name: 'edit-find-symbolic',
            title: 'No Icons Found',
            css_classes: ['compact'],
        }), 'empty');

        const view = new Adw.ToolbarView({content: this._stack});
        view.add_top_bar(bar);
        this._popover.child = view;
    }

    // Full-colour icons are what launchers use; the -symbolic variants
    // double the list, so they show only when the search asks for them.
    _loadNames() {
        const all = this._theme.get_icon_names().sort();
        const color = all.filter(n => !n.endsWith('-symbolic'));
        this._names = {all, color};
        this._lower = {all: all.map(n => n.toLowerCase()), color: color.map(n => n.toLowerCase())};
        this._lists = {all: Gtk.StringList.new(all), color: Gtk.StringList.new(color)};
        this._stale = false;
    }

    _onShow() {
        if (!this._theme)
            this._build();
        if (this._stale)
            this._loadNames();
        this._search.text = '';
        this._applySearch();
        this._search.grab_focus();
    }

    // Every word must appear in the name; an exact name comes first, then
    // names starting with the first word, so Enter on "firefox" picks
    // "firefox" rather than some vendor-prefixed alias.
    _applySearch() {
        const q = this._search.text.trim().toLowerCase();
        const words = q.split(/\s+/).filter(Boolean);
        const set = q.includes('symbolic') ? 'all' : 'color';
        if (!words.length) {
            this._model.model = this._lists[set];
        } else {
            const names = this._names[set], lower = this._lower[set];
            const ranked = [[], [], []];
            for (let i = 0; i < lower.length; i++) {
                const n = lower[i];
                if (words.every(w => n.includes(w)))
                    ranked[n === q ? 0 : n.startsWith(words[0]) ? 1 : 2].push(names[i]);
            }
            this._results.splice(0, this._results.get_n_items(), ranked.flat());
            this._model.model = this._results;
        }
        const any = this._model.get_n_items() > 0;
        this._stack.visible_child_name = any ? 'grid' : 'empty';
        if (any)
            this._grid.scroll_to(0, Gtk.ListScrollFlags.NONE, null);
    }

    _pick(pos) {
        const name = this._model.get_item(pos)?.string;
        if (!name)
            return;
        this._popover.popdown();
        this._onPick(name);
    }
}
