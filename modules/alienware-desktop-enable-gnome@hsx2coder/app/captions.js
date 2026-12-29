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

const CaptionText = imports.captionText;
const FolderCounter = imports.folderCounter;
const Prefs = imports.preferences;
const SignalManager = imports.signalManager;

const MAX_CAPTIONS = 3;
// Border, padding and margin on both sides of an icon, see .file-item
const FRAME = 14;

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
        this._textSize = null;
        this._midnightId = 0;
        // false while there is no room for captions, see _checkCaptionRoom()
        this.haveRoom = true;

        this._readTypes();
        this._readDateFormat();

        const layoutChanged = () => {
            this._textSize = null;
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

    /* The least size of a cell of the grid, with or without captions. */
    getCellSize(shown = this.shown) {
        const width = Prefs.get_desired_width();
        const height = Prefs.get_desired_height();
        if (!shown)
            return [width, height];
        this._textSize ??= this._measure();
        const {dateWidth, nameHeight, captionHeight} = this._textSize;
        return [
            Math.max(width, dateWidth + FRAME),
            Math.max(height, Prefs.get_icon_size() + nameHeight + FRAME) + captionHeight,
        ];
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

    static addStyle(label, darkText) {
        const context = label.get_style_context();
        context.add_class(darkText ? 'file-label-dark' : 'file-label');
        context.add_class('file-caption');
    }

    _connect(settings, key, callback) {
        if (settings?.settings_schema.has_key(key))
            this.connectSignal(settings, `changed::${key}`, callback);
    }

    _read(settings, key, fallback) {
        return settings?.settings_schema.has_key(key) ? settings.get_value(key).deepUnpack() : fallback;
    }

    _readTypes() {
        this._types = Prefs.desktopSettings.get_boolean('show-captions')
            ? this._read(Prefs.iconViewSettings, 'captions', [])
                .filter(type => type && type !== 'none').slice(0, MAX_CAPTIONS)
            : [];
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

    /* The room for a name of two lines and for the captions. Other captions than
     * dates have no limit, so these are cut to the width of the cell. */
    _measure() {
        // Each style has a label of its own: a label keeps the font it was
        // measured with, and a hidden one has no size at all.
        const measure = (texts, addStyle) => {
            const label = new Gtk.Label({visible: true});
            addStyle(label);
            const sizes = texts.map(text => {
                label.set_text(text);
                return [label.get_preferred_width()[1], label.get_preferred_height()[1]];
            });
            label.destroy();
            return [0, 1].map(i => Math.max(...sizes.map(size => size[i])));
        };
        const hasDate = this._types.some(type => CaptionText.CaptionText.isDate(type));
        const [, nameHeight] = measure(['X\nX'], label => label.get_style_context().add_class('file-label'));
        const [dateWidth, lineHeight] = measure(hasDate ? this._text.sampleDates() : [''],
            label => Captions.addStyle(label, false));
        return {dateWidth, nameHeight, captionHeight: lineHeight * this._types.length};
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
