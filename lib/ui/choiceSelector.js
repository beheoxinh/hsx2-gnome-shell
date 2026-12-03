// Shared "choose one option" selector for actions and modes.
//
// ChoiceSelector is a drop-down button whose popover lists the options with
// an icon, a one-line description and a check on the current one; long lists
// get a search entry. upgradeComboBoxText() puts one in place of a
// Gtk.ComboBoxText from a .ui file and keeps the combo as the source of truth,
// so existing `settings.bind(..., 'active-id')` and 'changed' handlers keep
// working untouched. enableDropDownSearch()/enableComboRowSearch() give the
// built-in Gtk.DropDown and Adw.ComboRow the same type-to-find on long lists.
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import {SearchListPopover} from './searchList.js';

const SEARCH_FROM = 8;

export class ChoiceSelector {
    /**
     * @param {object} p
     * @param {{id: string, label: string, description?: string, icon?: string}[]} p.choices
     * @param {string} [p.value]
     * @param {(id: string) => void} [p.onChanged]
     * @param {string} [p.tooltip]
     * @param {number} [p.maxWidthChars]
     */
    constructor({choices, value = null, onChanged = null, tooltip = null, maxWidthChars = 26}) {
        this._choices = choices;
        this._value = value;
        this._onChanged = onChanged;

        this._icon = new Gtk.Image({visible: false});
        this._label = new Gtk.Label({ellipsize: 3 /* END */, max_width_chars: maxWidthChars, xalign: 0});
        const box = new Gtk.Box({spacing: 6});
        box.append(this._icon);
        box.append(this._label);

        this.list = new SearchListPopover({
            tabs: [{id: 'choices', label: 'Options', items: () => this._items()}],
            current: () => this._value,
            search: 'auto',
            placeholder: 'Search options',
            emptyTitle: 'No Matching Option',
            noun: 'options',
            iconSize: 16,
            width: 320,
            onPick: it => this._set(it.id, true),
        });
        this.widget = new Gtk.MenuButton({
            child: box,
            always_show_arrow: true,
            valign: Gtk.Align.CENTER,
            tooltip_text: tooltip,
            popover: this.list.popover,
        });
        this._sync();
    }

    _items() {
        const anyIcon = this._choices.some(c => c.icon);
        return this._choices.map(c => ({
            id: c.id,
            title: c.label,
            subtitle: c.description ?? null,
            icon: c.icon ?? (anyIcon ? 'empty-symbolic' : null),
        }));
    }

    _sync() {
        const c = this._choices.find(x => x.id === this._value);
        this._label.label = c?.label ?? (this._value ?? '—');
        this._icon.visible = !!c?.icon;
        if (c?.icon)
            this._icon.icon_name = c.icon;
        this.widget.tooltip_text = c?.description ? `${c.label}\n${c.description}` : null;
    }

    _set(id, notify) {
        if (id === this._value)
            return;
        this._value = id;
        this._sync();
        if (notify)
            this._onChanged?.(id);
    }

    get value() {
        return this._value;
    }

    /** Show `id` as current without calling onChanged. */
    set value(id) {
        this._set(id, false);
    }

    setChoices(choices) {
        this._choices = choices;
        this.list.refresh();
        this._sync();
    }
}

/** Items of a Gtk.ComboBoxText as [{id, label}] (id null when not set). */
function comboItems(combo) {
    const model = combo.get_model();
    const items = [];
    if (!model)
        return items;
    let [ok, iter] = model.get_iter_first();
    while (ok) {
        items.push({label: model.get_value(iter, 0) ?? '', id: model.get_value(iter, 1) ?? null});
        ok = model.iter_next(iter);
    }
    return items;
}

/**
 * Put a ChoiceSelector in place of a Gtk.ComboBoxText. The combo stays
 * (hidden) and remains the source of truth for its bindings.
 *
 * @param {Gtk.ComboBoxText} combo
 * @param {object} [p]
 * @param {Object<string, {description?: string, icon?: string}>} [p.details] - per item id
 * @returns {ChoiceSelector|null} null when the combo's parent is not supported
 */
export function upgradeComboBoxText(combo, {details = {}} = {}) {
    if (combo._choiceSelector)
        return combo._choiceSelector;
    const parent = combo.get_parent();
    if (!parent)
        return null;

    // Items without an id are tracked by position.
    let byIndex = false;
    const read = () => {
        const items = comboItems(combo);
        byIndex = items.some(i => i.id === null);
        return items.map((it, i) => ({
            id: byIndex ? String(i) : it.id,
            label: it.label,
            ...(details[it.id] ?? {}),
        }));
    };
    const current = () => byIndex ? (combo.active >= 0 ? String(combo.active) : null) : combo.active_id;

    const selector = new ChoiceSelector({
        choices: read(),
        onChanged: id => {
            if (byIndex)
                combo.active = Number(id);
            else
                combo.active_id = id;
        },
    });
    selector.value = current();

    if (parent instanceof Gtk.Box) {
        parent.insert_child_after(selector.widget, combo);
        combo.visible = false;
    } else if (parent instanceof Gtk.Grid) {
        const [col, row, w, h] = parent.query_child(combo);
        parent.remove(combo);
        parent.attach(selector.widget, col, row, w, h);
    } else if (typeof parent.set_child === 'function') {
        parent.set_child(selector.widget);
    } else {
        return null;
    }
    selector.widget.halign = combo.halign;
    selector.widget.hexpand = combo.hexpand;
    combo.bind_property('sensitive', selector.widget, 'sensitive', GObject.BindingFlags.SYNC_CREATE);

    combo.connect('changed', () => {
        selector.value = current();
    });
    // Combos filled from code (monitor lists) change after the upgrade.
    let pending = 0;
    const reread = () => {
        if (pending)
            return;
        pending = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            pending = 0;
            selector.setChoices(read());
            selector.value = current();
            return GLib.SOURCE_REMOVE;
        });
    };
    const model = combo.get_model();
    for (const sig of ['row-inserted', 'row-deleted', 'row-changed'])
        model?.connect(sig, reread);
    selector.widget.connect('destroy', () => {
        if (pending)
            GLib.source_remove(pending);
        pending = 0;
    });

    combo._choiceSelector = selector;
    selector._combo = combo; // keep it alive while unparented
    return selector;
}

/** Upgrade every Gtk.ComboBoxText among `objects` (e.g. builder.get_objects()). */
export function upgradeComboBoxTexts(objects, opts = {}) {
    let n = 0;
    for (const o of objects) {
        if (o instanceof Gtk.ComboBoxText && upgradeComboBoxText(o, opts))
            n++;
    }
    return n;
}

/**
 * Type-to-find for a Gtk.DropDown with 8+ items.
 *
 * @param {Gtk.DropDown} dropDown
 * @param {GObject.GType} itemType - model item type
 * @param {string} property - item property holding the label
 */
export function enableDropDownSearch(dropDown, itemType, property, min = SEARCH_FROM) {
    if ((dropDown.model?.get_n_items() ?? 0) < min)
        return false;
    dropDown.expression = Gtk.PropertyExpression.new(itemType, null, property);
    dropDown.enable_search = true;
    if ('search_match_mode' in dropDown)
        dropDown.search_match_mode = Gtk.StringFilterMatchMode.SUBSTRING;
    return true;
}

/** Type-to-find for an Adw.ComboRow over a Gtk.StringList with 8+ items. */
export function enableComboRowSearch(row, min = SEARCH_FROM) {
    const apply = () => {
        const on = (row.model?.get_n_items() ?? 0) >= min;
        if (on && !row.expression)
            row.expression = Gtk.PropertyExpression.new(Gtk.StringObject.$gtype, null, 'string');
        row.enable_search = on;
        if (on && 'search_match_mode' in row)
            row.search_match_mode = Gtk.StringFilterMatchMode.SUBSTRING;
    };
    apply();
    row.connect('notify::model', apply);
    row.model?.connect?.('items-changed', apply);
    return row;
}
