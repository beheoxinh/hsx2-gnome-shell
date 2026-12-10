/**
 * Gnome Optimize: the page. One row with a switch per catalog item, grouped;
 * "Apply recommended" and "Restore all" on top; the frame probe folded at the
 * bottom. Every change goes through the Optimizer (actions.js), which saves
 * the old value first. Runs in the prefs process only.
 *
 * A switch shows the real state: rows re-read when a key they change is
 * written from anywhere, and every row (service state and memory included)
 * when the page is shown again.
 */
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {CATALOG, GROUPS} from './catalog.js';
import {Optimizer, parseSnapshot, settingsStore} from './actions.js';
import {createBackends} from './backends.js';
import {buildFrameProbeSection} from '../frame-probe/prefs.js';

const SNAPSHOT_KEY = 'optimize-snapshot';
// the page is built and then mapped at once: one refresh for both
const REFRESH_AGAIN_MS = 500;

/** fills {name} placeholders after translation */
function fill(text, values) {
    return text.replace(/\{(\w+)\}/g, (all, name) => `${values[name] ?? all}`);
}

function statsText(state) {
    if (!state)
        return _('The service is not installed');
    if (!state.active)
        return _('Now: not running');
    const parts = [];
    if (state.memoryBytes !== null)
        parts.push(`${(state.memoryBytes / 1e6).toFixed(1)} MB`);
    if (state.cpuNs !== null)
        parts.push(fill(_('{s} s of CPU'), {s: (state.cpuNs / 1e9).toFixed(1)}));
    return parts.length ? fill(_('Now: {use} since it started'), {use: parts.join(', ')}) : _('Now: running');
}

/** the dialog of the two header buttons */
function alertConfirm(parent) {
    return (heading, body, label) => new Promise(resolve => {
        const dialog = new Adw.AlertDialog({heading, body});
        dialog.add_response('cancel', _('Cancel'));
        dialog.add_response('ok', label);
        dialog.set_response_appearance('ok', Adw.ResponseAppearance.SUGGESTED);
        dialog.set_default_response('ok');
        dialog.set_close_response('cancel');
        dialog.connect('response', (d, response) => resolve(response === 'ok'));
        dialog.present(parent);
    });
}

/**
 * @param {Gio.Settings} settings gnome-customizer-manager settings
 * @param {string} moduleDir the GCM module folder
 * @param {object} [opts] for the prefs harness only
 * @param {object} [opts.backends] instead of createBackends()
 * @param {function} [opts.confirm] (heading, body, label) → Promise<boolean>
 * @returns {Adw.PreferencesPage}
 */
export function buildOptimizePage(settings, moduleDir, opts = {}) {
    const backends = opts.backends ?? createBackends({moduleDir});
    const optimizer = new Optimizer({catalog: CATALOG, store: settingsStore(settings), backends});
    const page = new Adw.PreferencesPage({
        title: _('Gnome Optimize'),
        icon_name: 'power-profile-performance-symbolic',
    });
    const confirm = opts.confirm ?? alertConfirm(page);
    let destroyed = false;
    let headerBusy = false;
    let lastRefresh = 0;
    const unwatch = [];
    const ids = [];

    // ── header ──
    const applyButton = new Gtk.Button({valign: Gtk.Align.CENTER});
    applyButton.add_css_class('suggested-action');
    const restoreButton = new Gtk.Button({label: _('Restore all'), valign: Gtk.Align.CENTER});
    const buttons = new Gtk.Box({spacing: 6});
    buttons.append(applyButton);
    buttons.append(restoreButton);
    page.add(new Adw.PreferencesGroup({
        description: _('Changes that make GNOME lighter. Each one only touches your account and can be undone.'),
        header_suffix: buttons,
    }));

    // ── one row per item ──
    const rows = [];
    for (const group of GROUPS) {
        const items = CATALOG.filter(i => i.group === group.id);
        if (!items.length)
            continue;
        // a group title is Pango markup: "Effects & overview" needs escaping
        const prefsGroup = new Adw.PreferencesGroup({title: GLib.markup_escape_text(_(group.title), -1)});
        for (const item of items) {
            const row = new Adw.ActionRow({title: _(item.title), use_markup: false, subtitle_lines: 0});
            row.set_name(`optimize-${item.id}`);
            if (item.recommended) {
                const badge = new Gtk.Label({label: _('Recommended'), valign: Gtk.Align.CENTER});
                badge.add_css_class('caption-heading');
                badge.add_css_class('accent');
                row.add_suffix(badge);
            }
            const sw = new Gtk.Switch({valign: Gtk.Align.CENTER, sensitive: false});
            row.add_suffix(sw);
            row.activatable_widget = sw;
            prefsGroup.add(row);
            const r = {item, row, sw, status: null, what: _(item.subtitle), stats: null, stale: false,
                busy: null, error: null, gen: 0, syncing: false};
            sw.connect('notify::active', () => {
                if (!r.syncing)
                    toggle(r, sw.active);
            });
            rows.push(r);
        }
        page.add(prefsGroup);
    }

    // ── the probe, folded ──
    const probe = buildFrameProbeSection(settings);
    const fold = new Adw.ExpanderRow({
        title: _('Measure before/after (frame probe)'),
        subtitle: _('Checks whether a change above makes frames faster on this computer'),
        expanded: false,
    });
    for (const widget of probe.widgets)
        fold.add_row(widget);
    const foldGroup = new Adw.PreferencesGroup();
    foldGroup.add(fold);
    page.add(foldGroup);

    function snapshot() {
        return parseSnapshot(settings.get_string(SNAPSHOT_KEY));
    }

    function noteFor(r) {
        if (r.error)
            return r.error;
        if (r.busy)
            return r.busy;
        const st = r.status;
        if (!st)
            return null;
        if (!st.available)
            return st.reason;
        if (st.partial)
            return _('Partly applied');
        if (r.stale)
            return _('The pointer theme changed after this copy was made: turn it off and on to make it again');
        if (st.applied && !snapshot()[r.item.id])
            return _('On, but not set here: turning it off goes back to the default');
        return null;
    }

    function draw(r) {
        const evidence = `${_(r.item.evidence.text)} · ${_('Trade-off:')} ${_(r.item.tradeoff)}`;
        r.row.subtitle = [r.what, evidence, r.stats, noteFor(r)].filter(Boolean).join('\n');
        const on = !!r.status?.applied;
        if (r.sw.active !== on) {
            r.syncing = true;
            r.sw.active = on;
            r.syncing = false;
        }
        r.sw.sensitive = !r.busy && !headerBusy && !!r.status?.available;
    }

    function updateHeader() {
        const pending = rows.filter(r => r.item.recommended && r.status?.available && !r.status.applied);
        applyButton.label = fill(_('Apply recommended ({n})'), {n: pending.length});
        applyButton.sensitive = !headerBusy && pending.length > 0;
        restoreButton.sensitive = !headerBusy && Object.keys(snapshot()).length > 0;
        return pending;
    }

    /** what the pointer row changes, from the theme in use */
    async function pointerText(r) {
        const {theme} = await backends.cursor.current();
        const info = await backends.cursor.info(theme);
        r.stale = !!info.stale;
        if (info.stillOf)
            return fill(_('Pointer theme: {base} → {still}'), {base: info.stillOf, still: theme});
        if (info.animated)
            return fill(_('Pointer theme: {theme} → {theme}-static (first frame of {n} animated pointers)'), {theme, n: info.animated});
        return _(r.item.subtitle);
    }

    async function refreshRow(r, {stats = false} = {}) {
        if (destroyed || r.busy)
            return;
        const gen = ++r.gen;
        let status;
        try {
            status = await optimizer.status(r.item);
        } catch (e) {
            status = {applied: false, partial: false, available: false, reason: `${e?.message ?? e}`, restorable: false};
        }
        let what = r.what;
        if (backends.cursor && r.item.actions.some(a => a.kind === 'cursor'))
            what = await pointerText(r).catch(() => _(r.item.subtitle));
        let statsLine = r.stats;
        if (stats && r.item.stats && backends.units)
            statsLine = await backends.units.state(r.item.stats).then(statsText, () => null);
        if (destroyed || gen !== r.gen || r.busy)
            return;
        Object.assign(r, {status, what, stats: statsLine});
        draw(r);
        updateHeader();
    }

    async function refreshAll() {
        lastRefresh = GLib.get_monotonic_time();
        await Promise.all(rows.map(r => refreshRow(r, {stats: true})));
    }

    async function run(list, label, work) {
        for (const r of list) {
            r.busy = label;
            r.error = null;
            draw(r);
        }
        try {
            return await work();
        } finally {
            for (const r of list)
                r.busy = null;
        }
    }

    async function toggle(r, on) {
        if (r.busy || headerBusy)
            return;
        try {
            await run([r], on ? _('Applying…') : _('Restoring…'),
                () => on ? optimizer.apply(r.item) : optimizer.restore(r.item));
        } catch (e) {
            r.error = `${e?.message ?? e}`;
        }
        if (!destroyed)
            await refreshRow(r, {stats: true});
    }

    async function headerAction(list, work) {
        headerBusy = true;
        updateHeader();
        let result = {failed: []};
        try {
            result = await run(list, _('Working…'), work);
        } catch (e) {
            result = {failed: list.map(r => ({id: r.item.id, message: `${e?.message ?? e}`}))};
        } finally {
            headerBusy = false;
        }
        for (const f of result.failed) {
            const r = rows.find(x => x.item.id === f.id);
            if (r)
                r.error = f.message;
        }
        if (!destroyed)
            await refreshAll();
    }

    applyButton.connect('clicked', async () => {
        const pending = updateHeader();
        if (!pending.length)
            return;
        const body = pending.map(r => `• ${_(r.item.title)}: ${_(r.item.tradeoff)}`).join('\n');
        if (!await confirm(fill(_('Apply {n} recommended changes?'), {n: pending.length}), body, _('Apply')) || destroyed)
            return;
        await headerAction(pending, () => optimizer.applyRecommended());
    });

    restoreButton.connect('clicked', async () => {
        const saved = Object.keys(snapshot());
        if (!saved.length)
            return;
        const titleOf = id => {
            const item = CATALOG.find(i => i.id === id);
            return item ? _(item.title) : id;
        };
        const body = saved.map(id => `• ${titleOf(id)}`).join('\n');
        if (!await confirm(fill(_('Restore {n} changes?'), {n: saved.length}), body, _('Restore')) || destroyed)
            return;
        await headerAction(rows.filter(r => saved.includes(r.item.id)), () => optimizer.restoreAll());
    });

    // ── keep in step with changes made elsewhere ──
    const interfaceSettings = backends.cursor ? backends.settings.open('org.gnome.desktop.interface', null) : null;
    for (const r of rows) {
        for (const a of r.item.actions) {
            const handle = a.kind === 'gsetting' ? backends.settings.open(a.schema, a.dir)
                : a.kind === 'cursor' ? interfaceSettings : null;
            const key = a.kind === 'cursor' ? 'cursor-theme' : a.key;
            if (handle?.watch)
                unwatch.push(handle.watch(key, () => refreshRow(r)));
        }
    }
    ids.push(settings.connect(`changed::${SNAPSHOT_KEY}`, () => updateHeader()));
    page.connect('map', () => {
        if (GLib.get_monotonic_time() - lastRefresh > REFRESH_AGAIN_MS * 1000)
            refreshAll().catch(logError);
    });
    page.connect('destroy', () => {
        destroyed = true;
        for (const fn of unwatch.splice(0))
            fn();
        for (const id of ids.splice(0))
            settings.disconnect(id);
        probe.destroy();
    });

    for (const r of rows)
        draw(r);
    updateHeader();
    refreshAll().catch(logError);
    return page;
}
