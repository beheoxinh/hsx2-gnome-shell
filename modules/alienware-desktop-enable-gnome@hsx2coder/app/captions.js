/* DING: Desktop Icons New Generation for GNOME Shell
 *
 * Copyright (C) 2025 Alienware Suite contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
/* exported Captions */
'use strict';
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Pango = imports.gi.Pango;

const CaptionText = imports.captionText;
const FolderCounter = imports.folderCounter;
const Prefs = imports.preferences;
const SignalManager = imports.signalManager;

const MAX_CAPTIONS = 3;
// How much wider than its icon Nautilus makes a cell and the texts in it
const BESIDE_ICON = 36;
// Border, padding and margin on both sides of an icon, see .file-item
const FRAME = 14;
// What a cell asks for beyond its texts: the frame and the margins of the name,
// less the room that the grid adds between two cells
const WIDTH_FRAME = 10;
// Captions whose text is often wider than a cell
const TWO_LINE_TYPES = ['type', 'detailed_type', 'mime_type', 'owner'];

/* The lines below the names of the icons. What they show is what the user has
 * chosen for the icon view of Nautilus, and they follow its settings live.
 *
 * onLayoutChanged() asks for new cells, onTextsChanged() for new texts, and
 * onFolderChanged(uri, contentsChanged) tells about one folder. */
var Captions = class extends SignalManager.SignalManager {
    constructor({onLayoutChanged, onTextsChanged, onFolderChanged}) {
        super();
        this._onLayoutChanged = onLayoutChanged;
        this._onTextsChanged = onTextsChanged;
        this._text = new CaptionText.CaptionText();
        this._counter = new FolderCounter.FolderCounter(onFolderChanged);
        this._types = [];
        this._allTypes = [];
        this._textSizes = new Map();
        this._midnightId = 0;
        // false while there is no room for captions, see _checkCaptionRoom()
        this.haveRoom = true;

        this._readTypes();
        this._readDateFormat();

        const layoutChanged = () => {
            this._textSizes.clear();
            this._scheduleMidnight();
            this._onLayoutChanged();
        };
        const typesChanged = () => {
            this._readTypes();
            layoutChanged();
        };
        const datesChanged = () => {
            this._readDateFormat();
            layoutChanged();
        };
        const countsChanged = () => {
            this._readCountRules();
            this._onTextsChanged();
        };
        this._connect(Prefs.iconViewSettings, 'captions', typesChanged);
        this._connect(Prefs.desktopSettings, 'show-captions', typesChanged);
        this._connect(Prefs.desktopSettings, 'hide-caption-dates', typesChanged);
        this._connect(Prefs.nautilusSettings, 'date-time-format', datesChanged);
        this._connect(Prefs.schemaGnomeDarkSettings, 'clock-format', datesChanged);
        this._connect(Prefs.nautilusSettings, 'show-directory-item-counts', countsChanged);
        this._connect(Prefs.gtkSettings, 'show-hidden', countsChanged);
        for (const property of ['gtk-font-name', 'gtk-xft-dpi'])
            this.connectSignal(Gtk.Settings.get_default(), `notify::${property}`, layoutChanged);
        this._scheduleMidnight();
    }

    destroy() {
        this.disconnectAllSignals();
        this._counter.sync([]);
        if (this._midnightId)
            GLib.source_remove(this._midnightId);
        this._midnightId = 0;
    }

    get wanted() {
        return this._types.length > 0;
    }

    get shown() {
        return this.wanted && this.haveRoom;
    }

    /* The least size of a cell of the grid, with or without captions. With them
     * a cell is as wide as in Nautilus, and a long date takes two lines. Its
     * height has room for a name of three lines: rows are lower than that when
     * no name in them is as long, see DesktopGrid.layoutRows(). */
    getCellSize(shown = this.shown, types = this._types) {
        if (!shown)
            return [Prefs.get_desired_width(), Prefs.get_desired_height()];
        const {labelWidth, nameHeight, captionHeight} = this._getTextSize(types);
        // The frame around an icon is not reserved: it is empty, and with the
        // room the grid adds between rows it takes the third line of a name, so
        // that this line does not cost the desktop a row of icons.
        return [labelWidth + WIDTH_FRAME, Prefs.get_icon_size() + nameHeight + captionHeight];
    }

    /* The cells of all the captions of Nautilus, also the ones hidden here.
     * Places saved as pixels are counted in these. */
    getFullCellSize() {
        return this.getCellSize(true, this._allTypes);
    }

    /* What rows are made of, see DesktopGrid.layoutRows(): the height of one
     * line of a name, and the room for the captions below it */
    getLineHeights() {
        const {lineNameHeight, captionHeight} = this._getTextSize();
        return {name: lineNameHeight, captions: captionHeight};
    }

    /* The cells of the time when a date had to fit on one line. Places saved then
     * are counted in these, see DesktopGrid.addFileItemsInOrder(). */
    getWideCellSize() {
        const {dateWidth, wideNameHeight, lineHeight} = this._getTextSize(this._allTypes);
        return [
            Math.max(Prefs.get_desired_width(), dateWidth + FRAME),
            Math.max(Prefs.get_desired_height(), Prefs.get_icon_size() + wideNameHeight + FRAME) +
                lineHeight * this._allTypes.length,
        ];
    }

    /* The width, and with it the lines of a date, follow the size of the icons */
    _getTextSize(types = this._types) {
        const key = `${Prefs.get_icon_size()} ${types.join()}`;
        if (!this._textSizes.has(key))
            this._textSizes.set(key, this._measure(types));
        return this._textSizes.get(key);
    }

    /* One text for each line. A line without text stays, like in Nautilus, so
     * that nothing moves when a folder has been counted. */
    getTexts(uri, info) {
        if (!this.shown)
            return [];
        const count = this._counter.getCount(uri);
        return this._types.map(type => this._text.get(type, info, count));
    }

    followFolders(folders) {
        const needed = this.shown && this._types.some(type => type === 'size' || type === 'date_modified');
        this._counter.sync(needed ? folders : []);
    }

    /* Wraps and is cut as in Nautilus */
    static newLabel(darkText) {
        const label = new Gtk.Label({
            ellipsize: Pango.EllipsizeMode.END,
            justify: Gtk.Justification.CENTER,
            lines: 2,
            visible: true,
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
        });
        const context = label.get_style_context();
        context.add_class(darkText ? 'file-label-dark' : 'file-label');
        context.add_class('file-caption');
        return label;
    }

    _connect(settings, key, callback) {
        if (settings?.settings_schema.has_key(key))
            this.connectSignal(settings, `changed::${key}`, callback);
    }

    _read(settings, key, fallback) {
        return settings?.settings_schema.has_key(key) ? settings.get_value(key).deepUnpack() : fallback;
    }

    _readTypes() {
        // what Nautilus shows, and what of it the desktop shows
        this._allTypes = Prefs.desktopSettings.get_boolean('show-captions')
            ? this._read(Prefs.iconViewSettings, 'captions', [])
                .filter(type => type && type !== 'none').slice(0, MAX_CAPTIONS)
            : [];
        this._types = this._read(Prefs.desktopSettings, 'hide-caption-dates', false)
            ? this._allTypes.filter(type => !CaptionText.CaptionText.isDate(type))
            : this._allTypes;
        this._readCountRules();
    }

    _readDateFormat() {
        this._text.detailedDates = this._read(Prefs.nautilusSettings, 'date-time-format', 'simple') === 'detailed';
        this._text.clock12h = this._read(Prefs.schemaGnomeDarkSettings, 'clock-format', '24h') === '12h';
    }

    _readCountRules() {
        const counts = this._read(Prefs.nautilusSettings, 'show-directory-item-counts', 'local-only');
        this._counter.setRules({
            countItems: this._types.includes('size') && counts !== 'never',
            includeRemote: counts === 'always',
            showHidden: this._read(Prefs.gtkSettings, 'show-hidden', false),
        });
    }

    /* The room for a name of three lines, as in Nautilus, and for the captions */
    _measure(types) {
        // Each style has a label of its own: a label keeps the font it was
        // measured with, and a hidden one has no size at all.
        const measure = (label, texts, size) => {
            const sizes = texts.map(text => {
                label.set_text(text);
                return size(label);
            });
            label.destroy();
            return Math.max(0, ...sizes);
        };
        const heightOfName = text => {
            const label = new Gtk.Label({visible: true});
            label.get_style_context().add_class('file-label');
            return measure(label, [text], shown => shown.get_preferred_height()[1]);
        };
        const nameHeight = heightOfName('X\nX\nX');
        const lineNameHeight = heightOfName('X');
        // the wider cells reserved two lines, see getWideCellSize()
        const wideNameHeight = heightOfName('X\nX');

        const singleLine = () => {
            const label = new Gtk.Label({visible: true});
            label.get_style_context().add_class('file-label');
            label.get_style_context().add_class('file-caption');
            return label;
        };
        const widest = texts => measure(singleLine(), texts, label => label.get_preferred_width()[1]);
        const lineHeight = measure(singleLine(), ['X'], label => label.get_preferred_height()[1]);
        const dates = types.some(type => CaptionText.CaptionText.isDate(type))
            ? this._text.sampleDates() : [];
        const dateWidth = widest(dates);
        // as Nautilus, but never so narrow that a word of a date breaks in two
        const labelWidth = Math.max(Prefs.get_icon_size() + BESIDE_ICON,
            widest(dates.flatMap(date => date.split(' '))));
        const dateHeight = measure(Captions.newLabel(false), dates,
            label => label.get_preferred_height_for_width(labelWidth)[1]);

        const captionHeight = types.reduce((sum, type) => {
            if (CaptionText.CaptionText.isDate(type))
                return sum + dateHeight;
            return sum + lineHeight * (TWO_LINE_TYPES.includes(type) ? 2 : 1);
        }, 0);
        return {labelWidth, nameHeight, lineNameHeight, wideNameHeight, captionHeight, dateWidth, lineHeight};
    }

    /* "Yesterday" is only right until midnight. The clock behind the timer
     * stops while the computer sleeps, hence at most one hour at a time. */
    _scheduleMidnight() {
        if (this._midnightId)
            GLib.source_remove(this._midnightId);
        this._midnightId = 0;
        if (this._text.detailedDates || !this._types.some(type => CaptionText.CaptionText.isDate(type)))
            return;
        const now = new Date();
        const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        const seconds = Math.min(Math.ceil((midnight - now) / 1000) + 1, 3600);
        this._midnightId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, seconds, () => {
            this._midnightId = 0;
            this._scheduleMidnight();
            this._onTextsChanged();
            return GLib.SOURCE_REMOVE;
        });
    }
};
