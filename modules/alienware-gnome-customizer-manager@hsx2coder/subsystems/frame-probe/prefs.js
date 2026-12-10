/**
 * Gnome Optimize › Smoothness probe. The shell measures (subsystem.js); this
 * page writes frame-probe-request and frame-probe-next-login and reads
 * frame-probe-state and frame-probe-results. The status changes only when the
 * shell writes a new state; the one timer is a one-shot after Start or Stop
 * that says so when nothing in the shell answered.
 */
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {LIMITS, parseResults} from './stats.js';
import {summaryLine, detailLines, isRunActive, isAnswered} from './format.js';

const DURATIONS = [30, 60, 120, 300];

// The shell answers a request with one settings write, within milliseconds.
// No answer after 3 s means nothing in the shell is listening.
const ANSWER_TIMEOUT_MS = 3000;
const NO_ANSWER = 'No answer from GNOME Shell: it still runs the extension from before an update, or the extension is off. Log out and back in, then press Start again.';

const ERRORS = {
    locked: 'Not started: the screen was locked',
    cancelled: 'Cancelled before recording started',
    disabled: 'Cancelled: the extension was turned off before recording started',
    timeout: 'Cancelled: recording did not start in time',
};

function parseState(text) {
    try {
        const state = JSON.parse(text);
        return state && typeof state === 'object' ? state : {};
    } catch {
        return {};
    }
}

/** local wall-clock text for a Date.now() value, '–' when unknown */
function clockText(ms, format) {
    if (!Number.isFinite(ms))
        return '–';
    return GLib.DateTime.new_from_unix_local(Math.floor(ms / 1000))?.format(format) ?? '–';
}

function statusText(state, nowMs) {
    const until = clockText(state.endsAt, '%H:%M:%S');
    switch (state.phase) {
    case 'waiting':
        return isRunActive(state, nowMs)
            ? `${_('Starts in a few seconds, records until')} ${until}`
            : _('Idle (the last run did not finish)');
    case 'recording':
        return isRunActive(state, nowMs)
            ? `${_('Recording until')} ${until}`
            : _('Idle (the last run did not finish)');
    case 'done':
        return _('Done: the result is at the top of the list below');
    case 'error':
        return ERRORS[state.error] ? _(ERRORS[state.error]) : `${_('Stopped by an error:')} ${state.error ?? '–'}`;
    default:
        return _('Idle');
    }
}

/** title of a result row: start time, duration, how it started, note */
function resultTitle(result) {
    const started = typeof result.startedAt === 'string'
        ? GLib.DateTime.new_from_iso8601(result.startedAt, null) : null;
    const time = started?.to_local().format('%b %d %H:%M') ?? clockText(result.id, '%b %d %H:%M');
    const parts = [time, `${Number.isFinite(result.elapsed) ? Math.round(result.elapsed) : '–'} s`];
    if (result.trigger === 'login')
        parts.push(_('at login'));
    if (result.stoppedBy && result.stoppedBy !== 'time')
        parts.push(`${_('stopped by')} ${result.stoppedBy}`);
    if (result.note)
        parts.push(result.note);
    return parts.join(' · ');
}

function plainRow(Row, props) {
    // user text (notes, error messages) must not be parsed as Pango markup
    return new Row({use_markup: false, ...props});
}

function buildProbeGroup(settings, connect, onDestroy) {
    const group = new Adw.PreferencesGroup({
        title: _('Smoothness probe'),
        description: _('Measures how long GNOME Shell takes to build each frame on every monitor, and how often its main loop is blocked. Press Start, switch to the screen within 5 s and do what feels janky. The result is saved when the time is up.'),
    });

    const duration = new Adw.ComboRow({
        title: _('Duration'),
        model: Gtk.StringList.new(DURATIONS.map(s => `${s} s`)),
        selected: Math.max(0, DURATIONS.indexOf(LIMITS.defaultSeconds)),
    });
    const seconds = () => DURATIONS[duration.selected] ?? LIMITS.defaultSeconds;
    group.add(duration);

    const note = new Adw.EntryRow({
        title: _('Note (for example "before turning off blur")'),
        max_length: LIMITS.noteMax,
    });
    group.add(note);

    const status = plainRow(Adw.ActionRow, {title: _('Status'), subtitle_lines: 0});
    const button = new Gtk.Button({valign: Gtk.Align.CENTER});
    status.add_suffix(button);
    group.add(status);

    let active = false;
    let pending = null; // {request, before}: the last request, until the shell answers it
    let answerId = 0;
    const stopWaiting = () => {
        if (answerId)
            GLib.source_remove(answerId);
        answerId = 0;
        pending = null;
    };
    const refresh = () => {
        const text = settings.get_string('frame-probe-state');
        if (pending && isAnswered(pending.request, pending.before, text))
            stopWaiting();
        const state = parseState(text);
        const now = Date.now();
        active = isRunActive(state, now);
        status.subtitle = statusText(state, now);
        button.label = active ? _('Stop') : _('Start');
        button.remove_css_class(active ? 'suggested-action' : 'destructive-action');
        button.add_css_class(active ? 'destructive-action' : 'suggested-action');
    };
    button.connect('clicked', () => {
        const request = active
            ? {id: Date.now(), stop: true}
            : {id: Date.now(), seconds: seconds(), note: note.text.trim().slice(0, LIMITS.noteMax)};
        stopWaiting();
        pending = {request, before: settings.get_string('frame-probe-state')};
        answerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ANSWER_TIMEOUT_MS, () => {
            answerId = 0;
            pending = null;
            status.subtitle = _(NO_ANSWER);
            return GLib.SOURCE_REMOVE;
        });
        settings.set_string('frame-probe-request', JSON.stringify(request));
    });
    connect('changed::frame-probe-state', refresh);
    onDestroy(stopWaiting);
    refresh();

    const atLogin = new Adw.SwitchRow({
        title: _('Measure once at next login'),
        subtitle: _('Uses the duration above and starts as soon as the shell starts. Unlocking the screen does not count.'),
    });
    const syncLogin = () => {
        const on = settings.get_int('frame-probe-next-login') > 0;
        if (atLogin.active !== on)
            atLogin.active = on;
    };
    const storeLogin = () => {
        const value = atLogin.active ? seconds() : 0;
        if (settings.get_int('frame-probe-next-login') !== value)
            settings.set_int('frame-probe-next-login', value);
    };
    syncLogin();
    atLogin.connect('notify::active', storeLogin);
    duration.connect('notify::selected', () => atLogin.active && storeLogin());
    connect('changed::frame-probe-next-login', syncLogin);
    group.add(atLogin);
    return group;
}

function buildResultsGroup(settings, connect) {
    const copy = new Gtk.Button({label: _('Copy JSON'), valign: Gtk.Align.CENTER});
    const clear = new Gtk.Button({label: _('Clear'), valign: Gtk.Align.CENTER});
    clear.add_css_class('destructive-action');
    const buttons = new Gtk.Box({spacing: 6});
    buttons.append(copy);
    buttons.append(clear);

    const group = new Adw.PreferencesGroup({
        title: _('Results (last 5)'),
        description: _('Newest first. Expand a result for every monitor.'),
        header_suffix: buttons,
    });

    copy.connect('clicked', () => copy.get_clipboard().set(settings.get_string('frame-probe-results')));
    clear.connect('clicked', () => settings.set_string('frame-probe-results', '[]'));

    let rows = [];
    const rebuild = () => {
        for (const row of rows)
            group.remove(row);
        rows = [];
        const results = parseResults(settings.get_string('frame-probe-results'));
        copy.sensitive = clear.sensitive = results.length > 0;
        if (!results.length) {
            rows.push(plainRow(Adw.ActionRow, {title: _('No results yet')}));
        } else {
            for (const [i, result] of results.entries()) {
                const row = plainRow(Adw.ExpanderRow, {
                    title: resultTitle(result),
                    subtitle: summaryLine(result),
                    // the run just finished is the one the user wants to read
                    expanded: i === 0,
                });
                for (const line of detailLines(result)) {
                    row.add_row(plainRow(Adw.ActionRow, {
                        title: line,
                        title_lines: 0,
                        title_selectable: true,
                    }));
                }
                rows.push(row);
            }
        }
        for (const row of rows)
            group.add(row);
    };
    connect('changed::frame-probe-results', rebuild);
    rebuild();
    return group;
}

/** @param {Gio.Settings} settings gnome-customizer-manager settings */
export function buildFrameProbePage(settings) {
    const page = new Adw.PreferencesPage({
        title: _('Gnome Optimize'),
        icon_name: 'power-profile-performance-symbolic',
    });
    const ids = [];
    const cleanups = [];
    const connect = (signal, fn) => ids.push(settings.connect(signal, fn));
    page.add(buildProbeGroup(settings, connect, fn => cleanups.push(fn)));
    page.add(buildResultsGroup(settings, connect));
    page.add(new Adw.PreferencesGroup({
        title: _('How to read the results'),
        description: _('Over budget: frames whose main-thread time was longer than one refresh interval (4.2 ms at 240 Hz). This is a lower bound: a frame can still miss the screen for other reasons, such as the GPU or a late start.\nVblank gaps 2–4: paints that came 2–4 refresh intervals after the previous one. During an animation that is likely a dropped frame. This is an inference: an idle screen also paints rarely.\nMain loop blocked: the shell could not run anything for that long, so input and animations stalled.'),
    }));
    page.connect('destroy', () => {
        for (const fn of cleanups.splice(0))
            fn();
        for (const id of ids.splice(0)) {
            try {
                settings.disconnect(id);
            } catch {}
        }
    });
    return page;
}
