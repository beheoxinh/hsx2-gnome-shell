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
/* exported CaptionText, toLanguageTag */
'use strict';
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Gettext = imports.gettext;

/* The texts Nautilus shows below the names in its icon view, made from the
 * same data and with the translations of Nautilus. Checked against
 * nautilus-file.c and nautilus-date-utilities.c of Nautilus 50. */

const DAY_MS = 86400000;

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

/* 'vi_VN.UTF-8' → 'vi-VN'. The date and number formats of the session differ
 * from its language (LC_TIME, LC_NUMERIC), and Intl only knows the latter. */
function toLanguageTag(locale) {
    const [, name, modifier] = /^([^.@]*)[^@]*@?(.*)$/.exec(locale ?? '');
    if (!name || name === 'C' || name === 'POSIX')
        return 'en-US';
    const [language, territory] = name.split('_');
    const tag = [language, SCRIPTS[modifier], territory].filter(part => part).join('-');
    try {
        return Intl.getCanonicalLocales(tag)[0];
    } catch (e) {
        return 'en-US';
    }
}

var CaptionText = class {
    constructor({timeLocale, numberLocale} = {}) {
        const current = category => Gettext.setlocale(Gettext.LocaleCategory[category], null);
        this._timeLocale = timeLocale ?? toLanguageTag(current('TIME'));
        this._numbers = new Intl.NumberFormat(numberLocale ?? toLanguageTag(current('NUMERIC')),
            {useGrouping: 'always'});
        this._formats = null;
        this.clock12h = false;
        this.detailedDates = false;
    }

    static isDate(type) {
        return type in DATE_ATTRIBUTES;
    }

    /* `itemCount` is the number of files in a folder, null while unknown. */
    get(type, info, itemCount) {
        switch (type) {
        case 'size':
            if (info.get_file_type() === Gio.FileType.DIRECTORY)
                return itemCount === null ? '' : this.itemCount(itemCount);
            return info.has_attribute('standard::size') ? GLib.format_size(info.get_size()) : '';
        case 'type':
            return this._type(info, contentType => this._basicType(contentType));
        case 'detailed_type':
            return this._type(info, contentType => Gio.content_type_get_description(contentType) ?? contentType);
        case 'mime_type':
            return info.get_content_type() ?? '';
        case 'owner':
            return this._owner(info);
        case 'group':
            return info.get_attribute_string('owner::group') ?? '';
        case 'permissions':
            return this._permissions(info);
        }
        const time = type in DATE_ATTRIBUTES ? info.get_attribute_uint64(DATE_ATTRIBUTES[type]) : 0;
        return time ? this.date(time * 1000) : '';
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
        if (days < 7)
            text = formats.relative.format(-days, 'day');
        else if (days < 31)
            text = formats.relative.format(-Math.trunc(days / 7), 'week');
        else if (days < 365)
            text = formats.relative.format(-Math.trunc(days / 30.4), 'month');
        else
            text = formats.relative.format(-Math.trunc(days / 365.25), 'year');
        text = text.charAt(0).toLocaleUpperCase(this._timeLocale) + text.slice(1);
        return Math.abs(days) < 2 ? formats.join(text, formats.time[this.clock12h ? 0 : 1].format(ms)) : text;
    }

    /* Dates about as wide as they get, to know the room that one needs. */
    sampleDates() {
        const noon = new Date();
        noon.setHours(12, 0, 0, 0);
        const day = noon.getTime();
        if (this.detailedDates) {
            return [10, 22].map(hour => new Date(2028, 9, 28, hour, 48).getTime())
                .map(ms => this.date(ms));
        }
        return [0, 1, 2, 6, 8, 28, 40, 330, 800, 4000].flatMap(days => [-90, 630]
            .map(minutes => this.date(day - days * DAY_MS + minutes * 60000, day)));
    }

    _getFormats() {
        const timeZone = GLib.TimeZone.new_local().get_identifier();
        if (this._formats?.timeZone !== timeZone) {
            try {
                this._formats = this._createFormats(timeZone);
            } catch (e) {
                // a time zone that only GLib knows: use the one of the process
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

        // how this language puts a date and a time together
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
            // days since 1970 in the local calendar
            dayNumber: ms => {
                const day = {};
                for (const {type, value} of calendarDay.formatToParts(ms))
                    day[type] = Number(value);
                return Date.UTC(day.year, day.month - 1, day.day) / DAY_MS;
            },
        };
    }

    _type(info, describe) {
        const isLink = info.get_is_symlink();
        if (isLink && info.get_file_type() === Gio.FileType.SYMBOLIC_LINK)
            return _n('Link (broken)');
        const contentType = info.get_content_type();
        let text;
        if (!contentType)
            text = '';
        else if (Gio.content_type_is_unknown(contentType))
            text = info.get_attribute_boolean('access::can-execute') ? _n('Program') : _n('Binary');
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
        const owner = info.get_attribute_string('owner::user');
        const realName = info.get_attribute_string('owner::user-real');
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
        const kind = info.get_is_symlink() ? 'l' : info.get_file_type() === Gio.FileType.DIRECTORY ? 'd' : '-';
        return kind + triplet(6, 0o4000, 's') + triplet(3, 0o2000, 's') + triplet(0, 0o1000, 't');
    }
};
