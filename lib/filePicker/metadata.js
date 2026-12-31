// Nautilus-compatible metadata captions, localized dates, and on-demand folder
// item counts for the file picker. Mirrors GNOME Files (Nautilus 50) settings
// live so the picker stays consistent with Files and the Desktop module.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gettext from 'gettext';

import {fileOf, isFolder} from './files.js';

const DAY_MS = 86400000;
const MAX_CAPTIONS = 3;
const COUNT_BATCH = 200;
const COUNT_PARALLEL = 4;

const TYPE_NAMES = {
    'application-x-executable': 'Program',
    'audio-x-generic': 'Audio',
    'font-x-generic': 'Font',
    'image-x-generic': 'Image',
    'package-x-generic': 'Archive',
    'text-html': 'Markup',
    'text-x-generic': 'Text',
    'text-x-generic-template': 'Text',
    'text-x-script': 'Program',
    'video-x-generic': 'Video',
    'x-office-address-book': 'Contacts',
    'x-office-calendar': 'Calendar',
    'x-office-document': 'Document',
    'x-office-presentation': 'Presentation',
    'x-office-spreadsheet': 'Spreadsheet',
};

const DATE_ATTRIBUTES = {
    'date_modified': 'time::modified',
    'date_accessed': 'time::access',
    'date_created': 'time::created',
    'recency': 'recent::modified',
};

const SCRIPTS = {latin: 'Latn', cyrillic: 'Cyrl', devanagari: 'Deva'};

const _n = text => Gettext.dgettext('nautilus', text);

/** Convert a POSIX locale like 'vi_VN.UTF-8' into a BCP-47 tag for Intl. */
export function toLanguageTag(locale) {
    const [, name, modifier] = /^([^.@]*)[^@]*@?(.*)$/.exec(locale ?? '') ?? [];
    if (!name || name === 'C' || name === 'POSIX')
        return 'en-US';
    const [language, territory] = name.split('_');
    const tag = [language, SCRIPTS[modifier], territory].filter(Boolean).join('-');
    try {
        return Intl.getCanonicalLocales(tag)[0];
    } catch {
        return 'en-US';
    }
}

export class CaptionFormatter {
    constructor({timeLocale, numberLocale, detailedDates = false, clock12h = false} = {}) {
        const current = category => Gettext.setlocale(Gettext.LocaleCategory[category], null);
        this._timeLocale = timeLocale ?? toLanguageTag(current('TIME'));
        this._numbers = new Intl.NumberFormat(numberLocale ?? toLanguageTag(current('NUMERIC')),
            {useGrouping: 'always'});
        this._formats = null;
        this.detailedDates = detailedDates;
        this.clock12h = clock12h;
    }

    static isDate(type) {
        return type in DATE_ATTRIBUTES;
    }

    /** Format one caption field for `info`; `itemCount` is null while unknown. */
    get(type, info, itemCount = null) {
        switch (type) {
        case 'size':
            if (isFolder(info))
                return itemCount === null ? '' : this.itemCount(itemCount);
            return info.has_attribute('standard::size') ? GLib.format_size(info.get_size()) : '';
        case 'type':
            return this._type(info, contentType => this._basicType(contentType));
        case 'detailed_type':
            return this._type(info, contentType =>
                Gio.content_type_get_description(contentType) ?? contentType);
        case 'mime_type':
            return info.has_attribute('standard::content-type') ? info.get_content_type() ?? '' : '';
        case 'owner':
            return this._owner(info);
        case 'group':
            return info.has_attribute('owner::group') ? info.get_attribute_string('owner::group') ?? '' : '';
        case 'permissions':
            return this._permissions(info);
        }
        const attr = DATE_ATTRIBUTES[type];
        if (!attr)
            return '';
        const seconds = info.has_attribute(attr) ? info.get_attribute_uint64(attr) : 0;
        return seconds ? this.date(seconds * 1000) : '';
    }

    formatDate(info, type = 'date_modified') {
        const attr = DATE_ATTRIBUTES[type];
        if (!attr || !info.has_attribute(attr))
            return '';
        const seconds = info.get_attribute_uint64(attr);
        return seconds ? this.date(seconds * 1000) : '';
    }

    itemCount(count) {
        return Gettext.dngettext('nautilus', "%'u item", "%'u items", count)
            .replace(/%'?u/, this._numbers.format(count));
    }

    date(ms, now = Date.now()) {
        const formats = this._getFormats();
        if (this.detailedDates)
            return formats.dateTime[this.clock12h ? 0 : 1].format(ms);
        const days = formats.dayNumber(now) - formats.dayNumber(ms);
        let text;
        if (Math.abs(days) < 7)
            text = formats.relative.format(-days, 'day');
        else if (Math.abs(days) < 31)
            text = formats.relative.format(-Math.trunc(days / 7), 'week');
        else if (Math.abs(days) < 365)
            text = formats.relative.format(-Math.trunc(days / 30.4), 'month');
        else
            text = formats.relative.format(-Math.trunc(days / 365.25), 'year');
        text = text.charAt(0).toLocaleUpperCase(this._timeLocale) + text.slice(1);
        return Math.abs(days) < 2
            ? formats.join(text, formats.time[this.clock12h ? 0 : 1].format(ms))
            : text;
    }

    _getFormats() {
        const timeZone = GLib.TimeZone.new_local().get_identifier();
        if (this._formats?.timeZone !== timeZone) {
            try {
                this._formats = this._createFormats(timeZone);
            } catch {
                this._formats = this._createFormats(undefined);
            }
            this._formats.timeZone = timeZone;
        }
        return this._formats;
    }

    _createFormats(timeZone) {
        const create = (options, locale = this._timeLocale) =>
            new Intl.DateTimeFormat(locale, {calendar: 'gregory', timeZone, ...options});
        const date = {year: 'numeric', month: 'numeric', day: 'numeric'};
        const time = {hour: 'numeric', minute: 'numeric'};
        const clocks = [{hour12: true}, {hourCycle: 'h23'}];
        const calendarDay = create(date, 'en-CA');

        const parts = create({dateStyle: 'medium', timeStyle: 'short'}).formatToParts(0);
        const isTime = part => ['hour', 'minute', 'dayPeriod'].includes(part.type);
        const isDate = part => ['day', 'month', 'year', 'weekday'].includes(part.type);
        const timeFirst = parts.findIndex(isTime) < parts.findIndex(isDate);
        const [endsWith, startsWith] = timeFirst ? [isTime, isDate] : [isDate, isTime];
        const glue = parts.slice(parts.findLastIndex(endsWith) + 1, parts.findIndex(startsWith))
            .map(part => part.value).join('');

        return {
            dateTime: clocks.map(clock => create({...date, ...time, ...clock})),
            time: clocks.map(clock => create({...time, ...clock})),
            relative: new Intl.RelativeTimeFormat(this._timeLocale, {numeric: 'auto'}),
            join: (day, clock) => timeFirst ? `${clock}${glue}${day}` : `${day}${glue}${clock}`,
            dayNumber: ms => {
                const day = {};
                for (const {type, value} of calendarDay.formatToParts(ms))
                    day[type] = Number(value);
                return Date.UTC(day.year, day.month - 1, day.day) / DAY_MS;
            },
        };
    }

    _type(info, describe) {
        const isLink = info.has_attribute('standard::is-symlink') && info.get_is_symlink();
        if (isLink && info.get_file_type() === Gio.FileType.SYMBOLIC_LINK)
            return _n('Link (broken)');
        const contentType = info.has_attribute('standard::content-type')
            ? info.get_content_type() : null;
        let text;
        if (!contentType)
            text = '';
        else if (Gio.content_type_is_unknown(contentType))
            text = info.has_attribute('access::can-execute') &&
                info.get_attribute_boolean('access::can-execute')
                ? _n('Program') : _n('Binary');
        else if (contentType === 'inode/directory')
            text = _n('Folder');
        else
            text = describe(contentType);
        if (!isLink)
            return text;
        return text ? _n('Link to %s').replace('%s', () => text) : _n('Link');
    }

    _basicType(contentType) {
        return _n(TYPE_NAMES[Gio.content_type_get_generic_icon_name(contentType)] ?? 'Other');
    }

    _owner(info) {
        const owner = info.has_attribute('owner::user')
            ? info.get_attribute_string('owner::user') : null;
        const realName = info.has_attribute('owner::user-real')
            ? info.get_attribute_string('owner::user-real') : null;
        const name = owner || realName;
        if (!name)
            return '';
        if (owner === GLib.get_user_name())
            return _n('%s (You)').replace('%s', () => name);
        return realName || name;
    }

    _permissions(info) {
        if (!info.has_attribute('unix::mode'))
            return '';
        const mode = info.get_attribute_uint32('unix::mode');
        const triplet = (shift, special, letter) => {
            const bits = mode >> shift;
            const execute = mode & special
                ? bits & 1 ? letter : letter.toUpperCase()
                : bits & 1 ? 'x' : '-';
            return `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${execute}`;
        };
        const isLink = info.has_attribute('standard::is-symlink') && info.get_is_symlink();
        const kind = isLink ? 'l' : isFolder(info) ? 'd' : '-';
        return kind + triplet(6, 0o4000, 's') + triplet(3, 0o2000, 's') + triplet(0, 0o1000, 't');
    }
}

function optionalSettings(schemaId) {
    const schema = Gio.SettingsSchemaSource.get_default()?.lookup(schemaId, true);
    return schema ? new Gio.Settings({settings_schema: schema}) : null;
}

/**
 * Reads Nautilus's caption, date format, and directory item count preferences
 * with safe defaults when Nautilus is not installed.
 */
export class NautilusPrefs {
    constructor(onChange) {
        this._onChange = onChange;
        this._connections = [];
        this._iconView = optionalSettings('org.gnome.nautilus.icon-view');
        this._nautilus = optionalSettings('org.gnome.nautilus.preferences');
        this._interface = optionalSettings('org.gnome.desktop.interface');

        this.formatter = new CaptionFormatter();
        this.captions = ['size', 'date_modified'];
        this.countRule = 'local-only';
        this._read();

        const watch = (settings, key) => {
            if (settings?.settings_schema.has_key(key)) {
                const id = settings.connect(`changed::${key}`, () => {
                    this._read();
                    this._onChange?.();
                });
                this._connections.push([settings, id]);
            }
        };
        watch(this._iconView, 'captions');
        watch(this._nautilus, 'date-time-format');
        watch(this._nautilus, 'show-directory-item-counts');
        watch(this._interface, 'clock-format');
    }

    destroy() {
        for (const [settings, id] of this._connections)
            settings.disconnect(id);
        this._connections = [];
    }

    _read() {
        if (this._iconView?.settings_schema.has_key('captions')) {
            const raw = this._iconView.get_strv('captions')
                .filter(type => type && type !== 'none')
                .slice(0, MAX_CAPTIONS);
            this.captions = raw.length ? raw : ['size', 'date_modified'];
        } else {
            this.captions = ['size', 'date_modified'];
        }
        const dateFormat = this._nautilus?.settings_schema.has_key('date-time-format')
            ? this._nautilus.get_string('date-time-format') : 'detailed';
        this.formatter.detailedDates = dateFormat === 'detailed';
        const clockFormat = this._interface?.settings_schema.has_key('clock-format')
            ? this._interface.get_string('clock-format') : '24h';
        this.formatter.clock12h = clockFormat === '12h';
        this.countRule = this._nautilus?.settings_schema.has_key('show-directory-item-counts')
            ? this._nautilus.get_string('show-directory-item-counts') : 'local-only';
    }
}

/**
 * Viewport-driven async folder item counter. Only counts folders that are
 * bound into a visible cell, using a LIFO queue and caching by URI + mtime.
 */
export class FolderCounts {
    constructor({showHidden = false, rule = 'local-only'} = {}) {
        this._showHidden = showHidden;
        this._rule = rule;
        this._cancellable = new Gio.Cancellable();
        this._values = new Map();
        this._pending = new Map();
        this._queue = [];
        this._running = 0;
    }

    destroy() {
        this._cancellable.cancel();
        for (const job of this._queue)
            job.resolve(null);
        this._queue = [];
        this._pending.clear();
        this._values.clear();
    }

    configure({showHidden, rule}) {
        const nextHidden = showHidden ?? this._showHidden;
        const nextRule = rule ?? this._rule;
        if (nextHidden === this._showHidden && nextRule === this._rule)
            return;
        this._showHidden = nextHidden;
        this._rule = nextRule;
        this._cancellable.cancel();
        this._cancellable = new Gio.Cancellable();
        for (const job of this._queue)
            job.resolve(null);
        this._queue = [];
        this._pending.clear();
        this._values.clear();
    }

    _key(info) {
        const file = fileOf(info);
        const uri = file?.get_uri() ?? '';
        const mtime = info.get_modification_date_time()?.to_unix() ?? 0;
        return `${this._showHidden ? 1 : 0} ${mtime} ${uri}`;
    }

    /** Cached item count for a folder, or null if not yet counted. */
    peek(info) {
        if (!isFolder(info) || this._rule === 'never')
            return null;
        const value = this._values.get(this._key(info));
        return value === undefined ? null : value;
    }

    /** Resolves to the folder's item count, or null if disabled/unreadable. */
    request(info) {
        if (!isFolder(info) || this._rule === 'never')
            return Promise.resolve(null);
        const file = fileOf(info);
        if (!file || (this._rule === 'local-only' && !file.is_native()))
            return Promise.resolve(null);
        const key = this._key(info);
        if (this._values.has(key))
            return Promise.resolve(this._values.get(key));
        let promise = this._pending.get(key);
        if (!promise) {
            const cancellable = this._cancellable;
            const showHidden = this._showHidden;
            promise = new Promise(resolve => this._queue.push({
                key, file, cancellable, showHidden, resolve,
            }));
            this._pending.set(key, promise);
            this._next();
        }
        return promise;
    }

    _next() {
        while (this._running < COUNT_PARALLEL && this._queue.length) {
            const job = this._queue.pop();
            if (job.cancellable.is_cancelled()) {
                job.resolve(null);
                continue;
            }
            this._running++;
            this._count(job).catch(() => null).then(count => {
                this._running--;
                if (!job.cancellable.is_cancelled()) {
                    this._values.set(job.key, count);
                    this._pending.delete(job.key);
                }
                job.resolve(count);
                this._next();
            });
        }
    }

    async _count({file, cancellable, showHidden}) {
        const iterator = await file.enumerate_children_async(
            'standard::name,standard::is-hidden,standard::is-backup',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, cancellable);
        let count = 0;
        try {
            for (;;) {
                // eslint-disable-next-line no-await-in-loop
                const infos = await iterator.next_files_async(
                    COUNT_BATCH, GLib.PRIORITY_LOW, cancellable);
                if (!infos.length)
                    return count;
                for (const child of infos) {
                    if (showHidden || !(child.get_is_hidden() || child.get_is_backup()))
                        count++;
                }
            }
        } finally {
            iterator.close_async(GLib.PRIORITY_LOW, null, null);
        }
    }
}
