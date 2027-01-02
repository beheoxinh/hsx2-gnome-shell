/* -*- mode: js2; js2-basic-offset: 4; indent-tabs-mode: nil -*- */

// system-monitor: Gnome shell extension displaying system informations in gnome shell status bar, such as memory usage, cpu usage, network rates…
// Copyright (C) 2011 Florian Mounier aka paradoxxxzero

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.

// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// Author: Florian Mounier aka paradoxxxzero

import { Extension, gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import GObject from "gi://GObject";
import Cogl from "gi://Cogl";
import Meta from "gi://Meta";

import Gio from "gi://Gio";
import GioUnix from "gi://GioUnix";
import Shell from "gi://Shell";
import St from "gi://St";
import UPowerGlib from "gi://UPowerGlib";

import * as ExtensionSystem from "resource:///org/gnome/shell/ui/extensionSystem.js";

import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

import * as Util from "resource:///org/gnome/shell/misc/util.js";

import { sm_log } from './utils.js';
import {
    parse_bytearray, check_sensors, prefetch_sensors, pickDefaultSensor, pickMenuSensors,
    shouldSkipElementUpdate, growSlotSize, buildMountList,
} from './common.js';
import { migrateSettings } from './migration.js'
import { PanelHost } from '../panel/host.js';
import { DateMenuVisibility } from '../../../../lib/dateMenuVisibility.js';
import { isLockAnimating } from '../../../../lib/shieldFx.js';
import { GpuReader } from './gpuReader.js';
import { libraryError, optionalLibrary } from '../../../../lib/optional.js';

// GTop is required for CPU/memory/net/disk counters; NM is optional because Net
// falls back to /proc/net/dev + /sys/class/net when NetworkManager is absent.
const [GTop, NM] = await Promise.all([optionalLibrary('GTop'), optionalLibrary('NM')]);
export const unavailable = libraryError('GTop');

const NetworkManager = NM;
const UPower = UPowerGlib;
// Copied as of https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/5fa08fe53376f5dca755360bd005a4a51ca78917/js/ui/panel.js#L45
const PANEL_ICON_SIZE = 16;
// width of the per-row bar in the hover card (px)
const TIP_BAR_WIDTH = 200;

// stale network shares will cause the shell to freeze, enable this with caution
const ENABLE_NETWORK_DISK_USAGE = false;
// Kernel mount-table names (nfs4, smb3) plus the GIO statfs names the old
// check used (smbfs, sftp, mtp), so the statfs fallback still matches.
const NET_FS_TYPES = new Set([
    'nfs', 'nfs4', 'smbfs', 'cifs', 'smb3', 'ncpfs', '9p', 'ceph', 'afs',
    'glusterfs', 'ftp', 'curlftpfs', 'sshfs', 'sftp', 'rclone', 's3fs',
    'mtp', 'mtpfs', 'jmtpfs', 'simple-mtpfs',
]);

function l_limit(t) {
    return (t > 0) ? t : 1000;
}

/** "downerrors" -> "Downerrors", "" and null pass through unchanged */
function capitalize(text) {
    if (!text)
        return text;
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function change_text() {
    this.label.visible = this.extension._Schema.get_boolean(this.elt + '-show-text');
}

function change_style() {
    let style = this.extension._Schema.get_string(this.elt + '-style');
    this.text_box.visible = style === 'digit' || style === 'both';
    this.chart.actor.visible = style === 'graph' || style === 'both';
}

function build_menu_info(extension) {
    let elts = extension.__sm.elts;
    let tray_menu = extension.__sm.tray.menu;

    if (tray_menu._getMenuItems().length &&
        typeof tray_menu._getMenuItems()[0].actor.get_last_child() !== 'undefined') {
        tray_menu._getMenuItems()[0].actor.get_last_child().destroy_all_children();
        for (let elt in elts) {
            elts[elt].menu_items = elts[elt].create_menu_items();
            elts[elt]._update_unit?.();
            elts[elt]._apply?.();
        }
    } else {
        return;
    }

    let menu_info_box_table = new St.Widget({
        style_class: 'sm-info-table',
        style: 'spacing-rows: 0px; spacing-columns: 20px;',
        layout_manager: new Clutter.GridLayout({ orientation: Clutter.Orientation.VERTICAL })
    });
    let menu_info_box_table_layout = menu_info_box_table.layout_manager;

    // Populate Table
    let max_cols = 1;
    for (let elt in elts) {
        if (elts[elt].menu_visible && elts[elt].menu_items) {
            const perRow = Math.ceil(elts[elt].menu_items.length / (elts[elt].menu_rows || 1));
            max_cols = Math.max(max_cols, 1 + perRow);
        }
    }

    let row_index = 0;

    const addSeparator = (span) => {
        let separator = new St.Widget({
            style: 'background-color: rgba(255, 255, 255, 0.05); height: 1px; margin-top: 8px; margin-bottom: 8px;',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER
        });
        menu_info_box_table_layout.attach(separator, 0, row_index, span || max_cols, 1);
        row_index++;
    };

    addSeparator();

    for (let elt in elts) {
        if (!elts[elt].menu_visible) {
            continue;
        }

        const rows = elts[elt].menu_rows || 1;
        const items = elts[elt].menu_items;
        const cols = Math.max(1, Math.ceil(items.length / rows));

        // Add item name to table spanning all rows
        menu_info_box_table_layout.attach(
            new St.Label({
                text: elts[elt].item_name,
                style_class: extension._Style.get('sm-title'),
                style: 'min-width: 80px; padding-right: 5px;',
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER
            }), 0, row_index, 1, rows);

        // Add item data to table distributed across rows
        for (let i = 0; i < items.length; i++) {
            const r = Math.floor(i / cols);
            const c = (i % cols) + 1;
            menu_info_box_table_layout.attach(
                items[i], c, row_index + r, 1, 1);
        }

        row_index += rows;

        addSeparator();
    }
    tray_menu._getMenuItems()[0].actor.get_last_child().add_child(menu_info_box_table);
}

function change_menu() {
    if (this._disposed)
        return;
    this.menu_visible = this.extension._Schema.get_boolean(this.elt + '-show-menu');
    if (this.extension._menuBuilt)
        build_menu_info(this.extension);
    this._syncUpdateTimer();
}

function change_usage(extension) {
    let usage = extension._Schema.get_string('disk-usage-style');
    extension.__sm.pie.show(usage === 'pie');
    extension.__sm.bar.show(usage === 'bar');
}

function cogl_color_from_string(colorString) {
    let [ok, color] = Cogl.Color.from_string(colorString);
    if (!ok) {
        sm_log(`Failed to parse color string (${colorString}). Falling back to red.`);
        color = new Cogl.Color({red: 255, green: 0, blue: 0, alpha: 255});
    }
    return color;
}

function clutter_color_from_string(colorString) {
    return Clutter.Color.from_string(colorString)[1];
}

function color_from_string(colorString) {
    if (Cogl.Color.from_string)
        return cogl_color_from_string(colorString);
    return clutter_color_from_string(colorString);
}

function interesting_mountpoint(mount) {
    if (mount.length < 3) {
        return false;
    }

    return ((mount[0].indexOf('/dev/') === 0 || mount[2].toLowerCase() === 'nfs') && mount[2].toLowerCase() !== 'udf');
}

// Gnome 45 Clutter.cairo_set_source_color compatibility
function sm_cairo_set_source_color(cr, bg_color) {
    if (Clutter.cairo_set_source_color)
        Clutter.cairo_set_source_color(cr, bg_color);
    else
        cr.setSourceColor(bg_color);
}

// Starts an async sysfs integer read. The callback gets only finite numbers:
// a failed or non-numeric read (device gone, EINVAL) leaves the caller's value
// alone, and load_contents_finish() throws, so it must sit inside the try.
// `done` runs on every path after a read starts, so a caller can clear its
// in-flight flag. Returns false, with no read, when the file does not exist.
const _sysfsFileCache = new Map();

function try_read_int_file(filename, callback, done = null, onError = null) {
    if (!filename)
        return false;
    let file = _sysfsFileCache.get(filename);
    if (!file) {
        if (_sysfsFileCache.size >= 128)
            _sysfsFileCache.clear();
        file = Gio.file_new_for_path(filename);
        _sysfsFileCache.set(filename, file);
    }
    file.load_contents_async(null, (source, result) => {
        try {
            const [, contents] = source.load_contents_finish(result);
            const value = parseInt(parse_bytearray(contents));
            if (Number.isFinite(value))
                callback(value);
        } catch (e) {
            onError?.(e);
        } finally {
            done?.();
        }
    });
    return true;
}

// One read per slot at a time. A sysfs read that takes longer than the refresh
// interval must not stack a second read behind it, and a finished read must
// clear its flag even when the file vanished meanwhile.
function try_read_int_file_once(busy, slot, filename, callback) {
    if (busy[slot])
        return true;
    busy[slot] = true;
    const started = try_read_int_file(filename, callback, () => {
        busy[slot] = false;
    });
    if (!started)
        busy[slot] = false;
    return started;
}

// Assigning .text re-shapes the Pango layout and queues a relayout even when
// the string is unchanged. These readouts are written on every tick, so only
// assign when the value differs.
function setText(actor, text) {
    if (actor && actor.text !== text)
        actor.text = text;
}

/**
 * Puts a panel readout label in a slot that keeps its relayouts local.
 *
 * Setting a label's text relayouts it whenever the natural size of the new
 * text differs from the allocation (clutter_text_queue_redraw_or_relayout).
 * That relayout climbs every parent to the stage, is repeated on each clone
 * of the panel boxes (the top bars of the other monitors), and changes the
 * size of the cloned box, which makes each clone relayout once more on the
 * next frame. Measured on the live session, that came to about 3 stage
 * relayouts a second, of 0.7-2 ms each, on the frame clock of whichever
 * monitor drew next; on the 240 Hz panel they pushed frames over the
 * 4.17 ms budget.
 *
 * The slot carries Clutter's no-layout flag, so a relayout of the label
 * inside it is a shallow one: the stage re-allocates the label alone, at
 * its fixed position with its preferred size (clutter_stage_maybe_relayout).
 * The slot's own layout, the default FixedLayout, allocates the label the
 * same way, and the label's size is pinned, so both give it the box it
 * already had. The pinned width is the fixed width from the settings
 * (setFixedWidth) or grows to the widest text shown so far; a new font or
 * padding measures it again. Only a size change relayouts the panel.
 * Redraws still reach the clones: they propagate through every parent.
 *
 * Without the no-layout API the label is returned as it is.
 */
function slotReadout(label) {
    const slot = new Clutter.Actor({
        name: 'sm-readout-slot',
        x_align: label.x_align,
        y_align: label.y_align,
        x_expand: label.x_expand,
        y_expand: label.y_expand,
    });
    if (typeof slot.set_no_layout === 'function') {
        slot.set_no_layout(true);
    } else if (typeof slot.set_flags === 'function' && Clutter.ActorFlags?.NO_LAYOUT) {
        slot.set_flags(Clutter.ActorFlags.NO_LAYOUT);
    } else {
        slot.destroy();
        return label;
    }
    slot.add_child(label);
    // Pin a size before anything reads one (fit() measures the real one): Mutter
    // lists a label again after such a read, and one torn down in that frame
    // leaves a stale entry ("Spurious clutter_actor_allocate").
    label.set_size(0, 0);
    // A child that unmaps inside a no-layout parent only redraws it
    // (clutter_actor_unmap), so the slot hides and shows with the label and
    // the box around it relayouts instead.
    label.bind_property('visible', slot, 'visible', GObject.BindingFlags.SYNC_CREATE);

    let width = 0;
    let height = 0;
    let basis = null;
    let destroyed = false;
    let restyleLaterId = 0;
    slot.connect('destroy', () => {
        destroyed = true;
        if (restyleLaterId) {
            try {
                global.compositor?.get_laters?.().remove(restyleLaterId);
            } catch (_) {}
            restyleLaterId = 0;
        }
    });
    const fit = ({ restyled = false, reset = false } = {}) => {
        if (destroyed)
            return;
        // null until the label is on the stage and styled; style-changed
        // fits it then
        const node = label.peek_theme_node();
        if (!node)
            return;
        if (restyled || basis === null) {
            // the font and the size of an empty label (padding, border,
            // min-width): when they change, the old size means nothing
            const newBasis = `${node.get_font().to_string()}|` +
                `${node.adjust_preferred_width(0, 0).join(',')}|${node.adjust_preferred_height(0, 0).join(',')}`;
            if (newBasis !== basis) {
                basis = newBasis;
                reset = true;
            }
        }
        if (reset) {
            width = 0;
            height = 0;
        }
        const [textMinW, textNatW] = label.clutter_text.get_preferred_width(-1);
        const [, neededWidth] = node.adjust_preferred_width(textMinW, textNatW);
        const [textMinH, textNatH] = label.clutter_text.get_preferred_height(-1);
        const [, neededHeight] = node.adjust_preferred_height(textMinH, textNatH);
        const next = growSlotSize({
            fixedWidth: label._smFixedWidth ?? 0,
            neededWidth,
            neededHeight,
            width,
            height,
        });
        if (next.width === width && next.height === height)
            return;
        width = next.width;
        height = next.height;
        label.set_size(width, height);
        slot.queue_relayout();
    };
    label._smSlotFit = fit;
    label.connect('notify::text', () => fit());
    // style-changed can fire during stage allocation / monitor rebuild;
    // queueing a relayout there leaves the slot unallocated for stage-view
    // updates, so coalesce restyle measurements onto BEFORE_REDRAW.
    label.connect_after('style-changed', () => {
        if (destroyed || restyleLaterId)
            return;
        const laters = global.compositor?.get_laters?.();
        if (!laters) {
            fit({ restyled: true });
            return;
        }
        restyleLaterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            restyleLaterId = 0;
            fit({ restyled: true });
            return GLib.SOURCE_REMOVE;
        });
    });
    return slot;
}

/**
 * A fixed width for a panel readout label, 0 for the automatic width. In a
 * slot the slot pins it; otherwise it is set on the label as before.
 */
function setFixedWidth(label, px) {
    label._smFixedWidth = px > 0 ? px : 0;
    if (label._smSlotFit)
        label._smSlotFit({ reset: true });
    else
        label.set_width(px > 0 ? px : -1);
}

// The CPU count cannot change while the shell runs. Ask libgtop once, not on
// every tick of every CPU and frequency reader.
let cachedCpuCount = 0;
function cpuCount() {
    if (!cachedCpuCount) {
        try {
            cachedCpuCount = GTop.glibtop_get_sysinfo().ncpu || 1;
        } catch (e) {
            cachedCpuCount = 1;
        }
    }
    return cachedCpuCount;
}

// One sweep of every core's cpufreq file, shared by the CPU graphs and the
// Freq item. Each reader used to sweep on its own: with per-core graphs that
// was 24 readers reading 24 files on every tick. A sweep reads one file at a
// time and never overlaps itself; readers within one window reuse its result.
const CpuFreqSampler = class SystemMonitor_CpuFreqSampler {
    constructor(ncpu) {
        this.ncpu = ncpu;
        this.averageKHz = 0;
        this.maxKHz = 0;
        this.hasSample = false;
        this._inFlight = false;
        this._lastStart = 0;
        this._cancellable = new Gio.Cancellable();
    }
    kick(maxAgeUs = 500000) {
        if (this._inFlight || this._cancellable === null)
            return;
        const now = GLib.get_monotonic_time();
        if (now - this._lastStart < maxAgeUs)
            return;
        this._lastStart = now;
        this._inFlight = true;
        this._sweep(this._cancellable);
    }
    _sweep(cancellable) {
        let total = 0, max = 0, i = 0, read = 0;
        const readNext = () => {
            if (i >= this.ncpu) {
                this._inFlight = false;
                // over the cores that answered: one that is off has no cpufreq
                this.averageKHz = read ? total / read : 0;
                this.maxKHz = max;
                this.hasSample = true;
                return;
            }
            const file = Gio.File.new_for_path(`/sys/devices/system/cpu/cpu${i}/cpufreq/scaling_cur_freq`);
            file.load_contents_async(cancellable, (source, result) => {
                try {
                    const [, contents] = source.load_contents_finish(result);
                    const freq = parseInt(parse_bytearray(contents));
                    if (!isNaN(freq)) {
                        read++;
                        total += freq;
                        max = Math.max(max, freq);
                    }
                } catch (e) {
                    // A core without cpufreq (offline, no driver) must not end
                    // the sweep.
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        this._inFlight = false;
                        return;
                    }
                }
                i++;
                readNext();
            });
        };
        readNext();
    }
    destroy() {
        this._cancellable?.cancel();
        this._cancellable = null;
    }
};

// One NetworkManager client for the life of the process. Net used to create a
// client on every enable(): a D-Bus round trip and a set of subscriptions per
// unlock. Waiters queue up while the first request is pending.
let nmClient = null;
let nmClientWaiters = null;
function withNmClient(callback) {
    if (!NM)
        return;
    if (nmClient) {
        callback(nmClient);
        return;
    }
    if (nmClientWaiters) {
        nmClientWaiters.push(callback);
        return;
    }
    nmClientWaiters = [callback];
    try {
        // NM.Client.new() blocks the shell main loop on a D-Bus round trip to
        // NetworkManager -- seconds on unlock if NM is busy re-scanning.
        NM.Client.new_async(null, (_src, res) => {
            const waiters = nmClientWaiters;
            nmClientWaiters = null;
            let client;
            try {
                client = NM.Client.new_finish(res);
            } catch (e) {
                // a later enable() asks again
                console.error('system-monitor: NM client unavailable: ' + e);
                return;
            }
            nmClient = client;
            for (const waiter of waiters)
                waiter(client);
        });
    } catch (e) {
        nmClientWaiters = null;
        throw e;
    }
}

// Returns used blocks, total blocks (matching `df` Size column), and
// available blocks (matching `df` Avail column). Percentage is computed
// separately as `used / (used + avail)` to match `df` Use%.
// Same MB/GB formatting the disk bars always used, for byte counts.
function format_bytes(size) {
    if (size < 1024 * 1024 * 1024)
        return (size / (1024 * 1024)).toFixed(1) + 'MB';
    return (size / (1024 * 1024 * 1024)).toFixed(1) + 'GB';
}

const smStyleManager = class SystemMonitor_smStyleManager {
    constructor(extension) {
        this.extension = extension;
        this._suffix = '';
        this._iconsize = 1;
        this._diskunits = _('MiB/s');
        this._netunits_kbytes = _('KiB/s');
        this._netunits_mbytes = _('MiB/s');
        this._netunits_gbytes = _('GiB/s');
        this._netunits_kbits = _('kbit/s');
        this._netunits_mbits = _('Mbit/s');
        this._netunits_gbits = _('Gbit/s');
        this._pie_size = 300;
        this._pie_fontsize = 14;
        this._bar_width = 300;

        this._bar_thickness = 15;
        this._bar_fontsize = 14;
        this._compact = this.extension._Schema.get_boolean('compact-display');

        if (this._compact) {
            this._suffix = '-compact';
            this._iconsize = 3 / 5;
            this._diskunits = _('MB');
            this._netunits_kbytes = _('kB');
            this._netunits_mbytes = _('MB');
            this._netunits_gbytes = _('GB');
            this._netunits_kbits = 'kb';
            this._netunits_mbits = 'Mb';
            this._netunits_gbits = 'Gb';
            this._pie_size *= 4 / 5;
            this._pie_fontsize = 12;
            this._bar_width *= 3 / 5;
            this._bar_thickness = 12;
            this._bar_fontsize = 12;
        }
    }
    get(style) {
        return style + this._suffix;
    }
    iconsize() {
        return this._iconsize;
    }
    diskunits() {
        return this._diskunits;
    }
    netunits_kbytes() {
        return this._netunits_kbytes;
    }
    netunits_mbytes() {
        return this._netunits_mbytes;
    }
    netunits_gbytes() {
        return this._netunits_gbytes;
    }
    netunits_kbits() {
        return this._netunits_kbits;
    }
    netunits_mbits() {
        return this._netunits_mbits;
    }
    netunits_gbits() {
        return this._netunits_gbits;
    }
    pie_size() {
        return this._pie_size;
    }
    pie_fontsize() {
        return this._pie_fontsize;
    }
    bar_width() {
        return this._bar_width;
    }
    bar_thickness() {
        return this._bar_thickness;
    }
    bar_fontsize() {
        return this._bar_fontsize;
    }
}

const Chart = class SystemMonitor_Chart {
    constructor(extension, width, height, parent) {
        this.extension = extension;
        this.actor = new St.DrawingArea({ style_class: extension._Style.get('sm-chart'), reactive: false });
        this.parentC = parent;
        this.width = width;
        let themeContext = St.ThemeContext.get_for_stage(global.stage);
        this.scale_factor = themeContext.scale_factor;
        this.actor.set_width(this.width * this.scale_factor);
        this.actor.set_height(height);
        this.data = [];
        for (let i = 0; i < this.parentC.colors.length; i++) {
            this.data[i] = [];
        }
        // ThemeContext outlives every enable cycle: keep the id so destroy()
        // can drop it, otherwise each lock/unlock adds a handler that later
        // resizes a disposed DrawingArea.
        this._themeContext = themeContext;
        this._scaleFactorId = themeContext.connect('notify::scale-factor', this.rescale.bind(this));
        this.actor.connect('repaint', this._draw.bind(this));
        this.actor.connect('destroy', () => this.destroy());
    }
    destroy() {
        this._disposed = true;
        if (this._scaleFactorId) {
            this._themeContext.disconnect(this._scaleFactorId);
            this._scaleFactorId = 0;
        }
    }
    update() {
        // Shell teardown destroys the actors from C while our timers may still be
        // queued; touching tip_labels then logs "already disposed" per label.
        if (this._disposed)
            return GLib.SOURCE_REMOVE;
        let data_a = this.parentC.vals;
        if (data_a.length !== this.parentC.colors.length) {
            return;
        }
        let accdata = [];
        for (let l = 0; l < data_a.length; l++) {
            // A missing reading (no sensor, failed read) plots as 0. A string or
            // NaN here would turn the stacked sum into string concatenation.
            const v = Number.isFinite(data_a[l]) ? data_a[l] : 0;
            accdata[l] = (l === 0) ? v : accdata[l - 1] + ((v > 0) ? v : 0);
            this.data[l].push(accdata[l]);
            if (this.data[l].length > this.width) {
                this.data[l].shift();
            }
        }
        this._unpainted = true;
        if (!this._mappedWatchId) {
            // a cloned bar that is hidden maps this for the length of each
            // paint: repainting on every mapping painted again, without end
            this._mappedWatchId = this.actor.connect('notify::mapped', () => {
                if (this.actor.is_mapped() && this._unpainted)
                    this.actor.queue_repaint();
            });
        }
        if (!this.actor.visible) {
            return;
        }
        if (!this.actor.is_mapped() && !Main.panel?._centerBox?.has_mapped_clones?.()) {
            return;
        }
        this.actor.queue_repaint();
    }
    _draw() {
        if (this._disposed || !this.actor.visible) {
            return;
        }
        this._unpainted = false;
        let [width, height] = this.actor.get_surface_size();
        let cr = this.actor.get_context();
        let min = 0, max;
        if (this.parentC.min) {
            min = this.parentC.min;
        }
        if (this.parentC.max) {
            max = this.parentC.max;
        } else {
            max = Math.max.apply(this, this.data[this.data.length - 1]);
            max = Math.max(1, Math.pow(2, Math.ceil(Math.log(max) / Math.log(2))));
            if (this.parentC.graph_scale_cooldown_delay_minutes !== 0) {
                if (max > this.parentC.graph_scale_max_including_cooldown) {
                    // Restart the cooldown period with this new max.
                    const oldMax = this.parentC.graph_scale_max_including_cooldown;
                    this.parentC.restart_cooldown_timer(max);
                }
                this.parentC.graph_scale_max_including_cooldown =
                    Math.max(max, this.parentC.graph_scale_max_including_cooldown);
                max = this.parentC.graph_scale_max_including_cooldown;
            }
        }
        const range = max - min, top = 1 + min / range;
        sm_cairo_set_source_color(cr, this.extension._Background);
        cr.rectangle(0, 0, width, height);
        cr.fill();
        for (let i = this.parentC.colors.length - 1; i >= 0; i--) {
            let samples = this.data[i].length - 1;
            if (samples > 0) {
                cr.moveTo(width, height); // bottom right
                let x = width - 0.25 * this.scale_factor;
                cr.lineTo(x, (top - this.data[i][samples] / range) * height);
                x -= 0.5 * this.scale_factor;
                for (let j = samples; j >= 0; j--) {
                    let y = (top - this.data[i][j] / range) * height;
                    cr.lineTo(x, y);
                    x -= 0.5 * this.scale_factor;
                    cr.lineTo(x, y);
                    x -= 0.5 * this.scale_factor;
                }
                x += 0.25 * this.scale_factor;
                cr.lineTo(x, (top - this.data[i][0] / range) * height);
                cr.lineTo(x, height);
                cr.closePath();
                sm_cairo_set_source_color(cr, this.parentC.colors[i]);
                cr.fill();
            }
        }
        cr.$dispose();
    }
    resize(width) {
        if (this.width === width) {
            return;
        }
        this.width = width;
        if (this.width < this.data[0].length) {
            for (let i = 0; i < this.parentC.colors.length; i++) {
                this.data[i] = this.data[i].slice(-this.width);
            }
        }
        this.actor.set_width(this.width * this.scale_factor); // repaints
    }
    rescale(themeContext) {
        this.scale_factor = themeContext.scale_factor;
        this.actor.set_width(this.width * this.scale_factor); // repaints
    }
}

// Class to deal with volumes insertion / ejection
const smMountsMonitor = class SystemMonitor_smMountsMonitor {
    constructor() {
        this.files = [];
        this.num_mounts = -1;
        this.listeners = [];
        this.connected = false;

        this._volumeMonitor = Gio.VolumeMonitor.get();
        let sys_mounts = ['/usr', '/usr/local'];
        this.base_mounts = ['/'];
        sys_mounts.forEach((sMount) => {
            if (this.is_sys_mount(sMount + '/')) {
                this.base_mounts.push(sMount);
            }
        });
        this.tail_mounts = this.is_sys_mount('/tmp/') ? ['/tmp'] : [];
        this.connect();
    }
    refresh() {
        // try check that number of volumes has changed
        // try {
        //     let num_mounts = this.manager.getMounts().length;
        //     if (num_mounts == this.num_mounts)
        //         return;
        //     this.num_mounts = num_mounts;
        // } catch (e) {};

        // Can't get mountlist:
        // GTop.glibtop_get_mountlist
        // Error: No symbol 'glibtop_get_mountlist' in namespace 'GTop'
        // Getting it with mtab
        // let mount_lines = Shell.get_file_contents_utf8_sync('/etc/mtab').split("\n");
        // this.mounts = [];
        // for(let mount_line in mount_lines) {
        //     let mount = mount_lines[mount_line].split(" ");
        //     if(interesting_mountpoint(mount) && this.mounts.indexOf(mount[1]) < 0) {
        //         this.mounts.push(mount[1]);
        //     }
        // }
        // log("[System monitor] old mounts: " + this.mounts);
        const volumePaths = [];
        let mount_lines = this._volumeMonitor.get_mounts();
        mount_lines.forEach((mount) => {
            // A remote (GVfs) root has no local path, so it can never be listed
            // below; skipping it here avoids a synchronous statfs on a hung
            // server from is_net_mount/is_ro_mount on every refresh.
            if (!ENABLE_NETWORK_DISK_USAGE && !mount.get_root().is_native())
                return;
            if ((!this.is_net_mount(mount) || ENABLE_NETWORK_DISK_USAGE) &&
                !this.is_ro_mount(mount)) {
                let mpath = mount.get_root().get_path() || mount.get_default_location().get_path();
                if (mpath)
                    volumePaths.push(mpath);
            }
        });
        this.mounts = buildMountList(this.base_mounts, volumePaths, this.tail_mounts);
        // log("[System monitor] base: " + this.base_mounts);
        // log("[System monitor] mounts: " + this.mounts);
        for (let i in this.listeners) {
            this.listeners[i](this.mounts);
        }
    }
    add_listener(cb) {
        this.listeners.push(cb);
    }
    remove_listener(cb) {
        // was listeners.pop(cb): Array.pop ignores its argument and dropped
        // whichever listener was registered last, not cb.
        const i = this.listeners.indexOf(cb);
        if (i >= 0)
            this.listeners.splice(i, 1);
    }
    get_mounts() {
        return this.mounts;
    }
    is_sys_mount(mpath) {
        let file = Gio.file_new_for_path(mpath);
        try {
            let info = file.query_info(Gio.FILE_ATTRIBUTE_UNIX_IS_MOUNTPOINT,
                Gio.FileQueryInfoFlags.NONE, null);
            return info.get_attribute_boolean(Gio.FILE_ATTRIBUTE_UNIX_IS_MOUNTPOINT);
        } catch (e) {
            if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                return false;
            }
            throw e;
        }
    }
    // The kernel mount table answers type and read-only without touching the
    // filesystem. query_filesystem_info() is a blocking statfs: on a dead NFS
    // or CIFS server (VPN dropped, resume from suspend) it stalls the shell,
    // and login could hang on it. Null when the path is not a mount point.
    _mount_entry(mount) {
        const path = mount.get_default_location().get_path();
        if (!path)
            return null;
        try {
            const [entry] = GioUnix.mount_entry_at(path);
            return entry;
        } catch (e) {
            return null;
        }
    }
    // Only reached for a path missing from the mount table, which the
    // mount-table checks cannot classify; native local mounts only.
    _statfs_info(mount, attribute) {
        try {
            return mount.get_default_location().query_filesystem_info(attribute, null);
        } catch (e) {
            return null;
        }
    }
    is_ro_mount(mount) {
        const entry = this._mount_entry(mount);
        if (entry)
            return entry.is_readonly();
        const info = this._statfs_info(mount, Gio.FILE_ATTRIBUTE_FILESYSTEM_READONLY);
        return info?.get_attribute_boolean(Gio.FILE_ATTRIBUTE_FILESYSTEM_READONLY) ?? false;
    }
    is_net_mount(mount) {
        // A non-native file has no local filesystem to look up.
        if (!mount.get_default_location().is_native())
            return true;
        const entry = this._mount_entry(mount);
        let fsType;
        if (entry) {
            fsType = entry.get_fs_type();
        } else {
            const info = this._statfs_info(mount, Gio.FILE_ATTRIBUTE_FILESYSTEM_TYPE);
            fsType = info?.get_attribute_string(Gio.FILE_ATTRIBUTE_FILESYSTEM_TYPE);
        }
        if (!fsType)
            return false;
        // The mount table names FUSE filesystems "fuse.<driver>" (fuse.sshfs).
        if (fsType.startsWith('fuse.'))
            fsType = fsType.slice(5);
        return NET_FS_TYPES.has(fsType);
    }
    connect() {
        if (this.connected) {
            return;
        }
        try {
            this.manager = this._volumeMonitor;
            this.mount_added_id = this.manager.connect('mount-added', this.refresh.bind(this));
            this.mount_removed_id = this.manager.connect('mount-removed', this.refresh.bind(this));
            // need to add the other signals here
            this.connected = true;
        } catch (e) {
            sm_log('Failed to register on placesManager notifications', 'error');
            sm_log('Got exception : ' + e, 'error');
        }
        this.refresh();
    }
    disconnect() {
        if (!this.connected) {
            return;
        }
        this.manager.disconnect(this.mount_added_id);
        this.manager.disconnect(this.mount_removed_id);
        this.connected = false;
    }
    destroy() {
        this._disposed = true;
        this.disconnect();
        this.listeners = [];
    }
}

const Graph = class SystemMonitor_Graph {
    constructor(extension, width, height) {
        this.extension = extension;
        this.menu_item = '';
        this.actor = new St.DrawingArea({ style_class: this.extension._Style.get('sm-chart'), reactive: false });
        this._actorDestroyed = false;
        this.actor.connect('destroy', () => {
            this._actorDestroyed = true;
            this._releaseGraphSignals();
        });
        this.width = width;
        this.height = height;
        // Disk usage is read off the paint path (see _maybeRefreshFs): a
        // statvfs() on a hung NFS/SMB mount used to block inside _draw and
        // freeze the whole compositor.
        this._fsCache = new Map();
        this._fsInFlight = new Set();
        this._fsLast = 0;
        this._fsCancellable = new Gio.Cancellable();
        this.colors = ['#888', '#aaa', '#ccc'];
        for (let color in this.colors) {
            this.colors[color] = color_from_string(this.colors[color]);
        }

        let themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._themeContext = themeContext;
        this._scaleFactorId = themeContext.connect('notify::scale-factor', this.set_scale.bind(this));
        this.scale_factor = themeContext.scale_factor;
        let interfaceSettings = new Gio.Settings({
            schema: 'org.gnome.desktop.interface'
        });
        this._interfaceSettings = interfaceSettings;
        this._textScalingId = interfaceSettings.connect('changed::text-scaling-factor',
            this.set_text_scaling.bind(this));
        this.text_scaling = interfaceSettings.get_double('text-scaling-factor');
        if (!this.text_scaling) {
            this.text_scaling = 1;
        }

        this.actor.set_width(this.width * this.scale_factor * this.text_scaling);
        this.actor.set_height(this.height * this.scale_factor * this.text_scaling);
        this.actor.connect('repaint', this._draw.bind(this));
    }
    /**
     * Start async filesystem queries (GIO worker threads) for the mounts
     * whose previous query has finished; repaint as results arrive. Called
     * from _draw, so it only runs while the menu is actually painted.
     */
    _maybeRefreshFs() {
        const now = GLib.get_monotonic_time();
        if (now - this._fsLast < 1500000 || !this._fsCancellable)
            return;
        this._fsLast = now;
        for (const mount of this.mounts) {
            // a hung mount keeps one worker busy, never a growing pile
            if (this._fsInFlight.has(mount))
                continue;
            this._fsInFlight.add(mount);
            const cancellable = this._fsCancellable;
            Gio.File.new_for_path(mount).query_filesystem_info_async(
                'filesystem::size,filesystem::free,filesystem::used',
                GLib.PRIORITY_LOW, cancellable, (file, res) => {
                    this._fsInFlight.delete(mount);
                    try {
                        const info = file.query_filesystem_info_finish(res);
                        const total = info.get_attribute_uint64('filesystem::size');
                        const avail = info.get_attribute_uint64('filesystem::free');
                        const used = info.has_attribute('filesystem::used')
                            ? info.get_attribute_uint64('filesystem::used')
                            : Math.max(0, total - avail);
                        this._fsCache.set(mount, {used, total, avail});
                    } catch (e) {
                        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            return;
                    }
                    if (!cancellable.is_cancelled() && !this._actorDestroyed && this.actor)
                        this.actor.queue_repaint();
                });
        }
    }
    _fsUsage(mount) {
        return this._fsCache.get(mount) ?? {used: 0, total: 0, avail: 0};
    }
    _releaseGraphSignals() {
        this._fsCancellable?.cancel();
        this._fsCancellable = null;
        if (this._scaleFactorId) {
            this._themeContext.disconnect(this._scaleFactorId);
            this._scaleFactorId = 0;
        }
        if (this._textScalingId) {
            this._interfaceSettings.disconnect(this._textScalingId);
            this._textScalingId = 0;
        }
        this._interfaceSettings = null;
    }
    create_menu_item() {
        this.menu_item = new PopupMenu.PopupBaseMenuItem({ reactive: false });
        this.menu_item.actor.style = 'padding-top: 15px; padding-bottom: 15px;';
        this.actor.x_expand = true;
        this.actor.x_align = Clutter.ActorAlign.CENTER;
        this.menu_item.actor.add_child(this.actor);
        // tray.menu.addMenuItem(this.menu_item);
    }
    show(visible) {
        this.menu_item.actor.visible = visible;
    }
    set_scale(themeContext) {
        if (this._actorDestroyed || !this.actor)
            return;
        this.scale_factor = themeContext.scale_factor;
        this.actor.set_width(this.width * this.scale_factor * this.text_scaling);
        this.actor.set_height(this.height * this.scale_factor * this.text_scaling);
    }
    set_text_scaling(interfaceSettings, key) {
        if (this._actorDestroyed || !this.actor)
            return;
        // FIXME: for some reason we only get this signal once, not on later
        // changes to the setting
        //log('[System monitor] got text scaling signal');
        this.text_scaling = interfaceSettings.get_double(key);
        this.actor.set_width(this.width * this.scale_factor * this.text_scaling);
        this.actor.set_height(this.height * this.scale_factor * this.text_scaling);
    }
}

const Bar = class SystemMonitor_Bar extends Graph {
    constructor(extension) {
        // The height follows the mounts, see update_mounts().
        super(extension, extension._Style.bar_width(), 0);
        this.update_mounts(extension._MountsMonitor.get_mounts());
        this._mountsListener = this.update_mounts.bind(this);
        extension._MountsMonitor.add_listener(this._mountsListener);
        // Started by the menu's open-state handler: a timer kept for the
        // whole session woke the main loop every 2 s only to do nothing
        // while the menu was closed.
        this._refresh_timeout = null;
    }
    start_refresh() {
        if (this._refresh_timeout)
            return;
        this._refresh_timeout = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 2, () => {
                if (this._actorDestroyed || !this.actor) {
                    this._refresh_timeout = null;
                    return GLib.SOURCE_REMOVE;
                }
                if (this.actor.visible)
                    this.actor.queue_repaint();
                return GLib.SOURCE_CONTINUE;
            });
    }
    stop_refresh() {
        if (this._refresh_timeout) {
            GLib.Source.remove(this._refresh_timeout);
            this._refresh_timeout = null;
        }
    }
    _draw() {
        if (this._actorDestroyed || !this.actor?.visible) {
            return;
        }
        let thickness = this.extension._Style.bar_thickness() * this.scale_factor * this.text_scaling;
        let fontsize = this.extension._Style.bar_fontsize() * this.scale_factor * this.text_scaling;
        let [width, height] = this.actor.get_surface_size();
        let cr = this.actor.get_context();

        this._maybeRefreshFs();
        let x0 = width / 8;
        let y0 = thickness / 2;
        cr.setLineWidth(thickness);
        cr.setFontSize(fontsize);
        for (let mount in this.mounts) {
            const { used, total, avail } = this._fsUsage(this.mounts[mount]);
            const perc_full = (used + avail) > 0 ? (used / (used + avail)) : 0;

            const get_color_for_perc = (p) => {
                let r_col, g_col, b_col;
                if (p < 0.5) {
                    let t = p / 0.5;
                    r_col = 0x90 + t * (0xf1 - 0x90);
                    g_col = 0xee + t * (0xf3 - 0xee);
                    b_col = 0x90 + t * (0x85 - 0x90);
                } else if (p < 0.85) {
                    let t = (p - 0.5) / 0.35;
                    r_col = 0xf1 + t * (0xd1 - 0xf1);
                    g_col = 0xf3 + t * (0x41 - 0xf3);
                    b_col = 0x85 + t * (0x3f - 0x85);
                } else {
                    r_col = 0xd1;
                    g_col = 0x41;
                    b_col = 0x3f;
                }
                return [r_col / 255, g_col / 255, b_col / 255];
            };

            let text = this.mounts[mount];
            if (text === '/') {
                text = '/';
            } else if (text.length > 10) {
                text = text.split('/').pop();
            }

            const used_str = format_bytes(used);
            const total_str = format_bytes(total);
            const perc_str = Math.round(perc_full * 100) + '%';

            text += `  used ${used_str}/${total_str}`;

            cr.moveTo(0, y0 + thickness / 3);
            cr.showText(text);
            cr.moveTo(width - x0, y0 + thickness / 3);
            cr.showText(perc_str);
            y0 += (5 * thickness) / 4;

            let bar_steps = Math.max(10, Math.floor(perc_full * width));
            if (bar_steps === 0) bar_steps = 1;
            let step_width = (perc_full * width) / bar_steps;

            for (let i = 0; i < bar_steps; i++) {
                let current_perc = (i / bar_steps) * perc_full;
                let [r_col, g_col, b_col] = get_color_for_perc(current_perc);

                cr.setSourceRGB(r_col, g_col, b_col);
                cr.moveTo(i * step_width, y0);
                cr.lineTo((i + 1.05) * step_width, y0); // slight overlap to avoid gaps
                cr.stroke();
            }
            y0 += (7 * thickness) / 4;
        }
        cr.$dispose();
    }
    update_mounts(mounts) {
        this.mounts = mounts;
        this.height = mounts.length * 3 * this.extension._Style.bar_thickness();
        if (this._actorDestroyed || !this.actor)
            return;
        // not in _draw: a size set while painting leaves the open menu without
        // an allocation for that frame
        this.actor.set_height(this.height * this.scale_factor * this.text_scaling);
        this.actor.queue_repaint();
    }
    destroy() {
        if (this._mountsListener) {
            this.extension?._MountsMonitor?.remove_listener(this._mountsListener);
            this._mountsListener = null;
        }
        if (this._refresh_timeout) {
            GLib.Source.remove(this._refresh_timeout);
            this._refresh_timeout = null;
        }
        this._releaseGraphSignals();
        if (this.actor && !this._actorDestroyed && !this.actor.get_parent()) {
            try {
                this.actor.destroy();
            } catch (_) {}
        }
        this.actor = null;
    }
}

const Pie = class SystemMonitor_Pie extends Graph {
    constructor(extension) {
        super(extension, extension._Style.pie_size(), extension._Style.pie_size());
        this.mounts = extension._MountsMonitor.get_mounts();
        this._mountsListener = this.update_mounts.bind(this);
        extension._MountsMonitor.add_listener(this._mountsListener);
        // Started by the menu's open-state handler: a timer kept for the
        // whole session woke the main loop every 2 s only to do nothing
        // while the menu was closed.
        this._refresh_timeout = null;
    }
    start_refresh() {
        if (this._refresh_timeout)
            return;
        this._refresh_timeout = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 2, () => {
                if (this._actorDestroyed || !this.actor) {
                    this._refresh_timeout = null;
                    return GLib.SOURCE_REMOVE;
                }
                if (this.actor.visible)
                    this.actor.queue_repaint();
                return GLib.SOURCE_CONTINUE;
            });
    }
    stop_refresh() {
        if (this._refresh_timeout) {
            GLib.Source.remove(this._refresh_timeout);
            this._refresh_timeout = null;
        }
    }

    _draw() {
        if (!this.actor.visible) {
            return;
        }
        let [width, height] = this.actor.get_surface_size();
        let cr = this.actor.get_context();
        let xc = width / 2;
        let yc = height / 2;
        let pi = Math.PI;

        function arc(r, value, max, angle) {
            if (max === 0) {
                return angle;
            }
            let new_angle = angle + (value * 2 * pi / max);
            cr.arc(xc, yc, r, angle, new_angle);
            return new_angle;
        }

        // Set the ring thickness so that at least 7 rings can be displayed. If
        // there are more mounts, make the rings thinner. If the rings are too
        // thin to have a line height of 1.2 for the labels, shrink the labels.
        let rings = Math.max(this.mounts.length, 7);
        let ring_width = width / (2 * rings);
        let fontsize = this.extension._Style.pie_fontsize() * this.scale_factor * this.text_scaling;
        if (ring_width < 1.2 * fontsize) {
            fontsize = ring_width / 1.2;
        }
        let thickness = ring_width / 1.5;

        this._maybeRefreshFs();
        cr.setLineWidth(thickness);
        cr.setFontSize(fontsize);
        let r = (height - ring_width) / 2;
        let y = (ring_width + fontsize) / 2;
        for (let mount in this.mounts) {
            const { used, total, avail } = this._fsUsage(this.mounts[mount]);
            const perc_full = (used + avail) > 0 ? (used / (used + avail)) : 0;

            const get_color_for_perc = (p) => {
                let r_col, g_col, b_col;
                if (p < 0.5) {
                    let t = p / 0.5;
                    r_col = 0x90 + t * (0xf1 - 0x90);
                    g_col = 0xee + t * (0xf3 - 0xee);
                    b_col = 0x90 + t * (0x85 - 0x90);
                } else if (p < 0.85) {
                    let t = (p - 0.5) / 0.35;
                    r_col = 0xf1 + t * (0xd1 - 0xf1);
                    g_col = 0xf3 + t * (0x41 - 0xf3);
                    b_col = 0x85 + t * (0x3f - 0x85);
                } else {
                    r_col = 0xd1;
                    g_col = 0x41;
                    b_col = 0x3f;
                }
                return [r_col / 255, g_col / 255, b_col / 255];
            };

            let startAngle = -pi / 2;
            let endAngle = startAngle + (perc_full * 2 * pi);
            let steps = Math.max(10, Math.floor(perc_full * 100));
            if (steps === 0) steps = 1;
            let stepAngle = (endAngle - startAngle) / steps;

            cr.newPath();
            for (let i = 0; i < steps; i++) {
                let a1 = startAngle + i * stepAngle;
                let a2 = startAngle + (i + 1.05) * stepAngle;
                if (i === steps - 1) a2 = endAngle;

                let current_perc = (i / steps) * perc_full;
                let [r_col, g_col, b_col] = get_color_for_perc(current_perc);

                cr.setSourceRGB(r_col, g_col, b_col);
                cr.arc(xc, yc, r, a1, a2);
                cr.stroke();
            }

            let text = this.mounts[mount];
            if (text === '/') {
                text = '/';
            } else if (text.length > 10) {
                text = text.split('/').pop();
            }

            cr.setSourceRGBA(1.0, 1.0, 1.0, 0.9);
            cr.moveTo(0, y);
            cr.showText(text);

            const used_str = format_bytes(used);
            const total_str = format_bytes(total);
            const perc_str = Math.round(perc_full * 100) + '%';

            let curve_text = `used ${used_str}/${total_str} (${perc_str})`;

            // Draw curved text along the arc (current source colour applies)
            const drawCurved = () => {
                let textAngle = startAngle + 0.05;
                for (let i = 0; i < curve_text.length; i++) {
                    let char = curve_text[i];
                    let extents = cr.textExtents(char);
                    let charWidth = extents.x_advance || extents.xAdvance;
                    if (charWidth === undefined) {
                        charWidth = extents.width || (fontsize * 0.4);
                    }
                    if (charWidth === 0 && char === ' ') {
                        charWidth = fontsize * 0.4;
                    }

                    let charAngle = charWidth / r;

                    // Black over the used part of the ring, white over the unfilled part
                    const midAngle = textAngle + charAngle / 2;
                    if (midAngle >= startAngle && midAngle <= endAngle)
                        cr.setSourceRGB(0, 0, 0);
                    else
                        cr.setSourceRGBA(1, 1, 1, 0.92);

                    cr.save();
                    cr.translate(xc, yc);
                    cr.rotate(midAngle + pi / 2);
                    cr.translate(0, -r);

                    cr.moveTo(-charWidth / 2, fontsize * 0.3);
                    cr.showText(char);
                    cr.restore();

                    textAngle += charAngle;
                }
            };
            drawCurved();

            r -= ring_width;
            y += ring_width;
        }
        cr.$dispose();
    }

    update_mounts(mounts) {
        this.mounts = mounts;
        if (!this._actorDestroyed && this.actor)
            this.actor.queue_repaint();
    }
    destroy() {
        if (this._mountsListener) {
            this.extension?._MountsMonitor?.remove_listener(this._mountsListener);
            this._mountsListener = null;
        }
        if (this._refresh_timeout) {
            GLib.Source.remove(this._refresh_timeout);
            this._refresh_timeout = null;
        }
        this._releaseGraphSignals();
        if (this.actor && !this._actorDestroyed && !this.actor.get_parent()) {
            try {
                this.actor.destroy();
            } catch (_) {}
        }
        this.actor = null;
    }
}

const TipMenu = class SystemMonitor_TipMenu extends PopupMenu.PopupMenuBase {
    constructor(sourceActor) {
        // PopupMenu.PopupMenuBase.prototype._init.call(this, sourceActor, 'sm-tooltip-box');
        super(sourceActor, 'sm-tooltip-box');
        this.actor = new St.Widget({
            name: 'sm-tooltip-actor',
            layout_manager: new Clutter.BinLayout(),
            visible: false,
        });
        // this.actor.connect('get-preferred-width',
        //     this._boxGetPreferredWidth).bind(this);
        // this.actor.connect('get-preferred-height',
        //     this._boxGetPreferredHeight.bind(this));
        this.actor.add_child(this.box);
    }
    // _boxGetPreferredWidth (actor, forHeight, alloc) {
    //     // let columnWidths = this.getColumnWidths();
    //     // this.setColumnWidths(columnWidths);
    //
    //     [alloc.min_size, alloc.natural_size] = this.box.get_preferred_width(forHeight);
    // }
    // _boxGetPreferredHeight (actor, forWidth, alloc) {
    //     [alloc.min_size, alloc.natural_size] = this.box.get_preferred_height(forWidth);
    // }
    // _boxAllocate (actor, box, flags) {
    //     this.box.allocate(box, flags);
    // }
    _shift() {
        // Probably old but works
        let node = this.sourceActor.get_theme_node();
        let contentbox = node.get_content_box(this.sourceActor.get_allocation_box());

        let sourceTopLeftX = 0;
        let sourceTopLeftY = 0;
        if (typeof this.sourceActor.get_transformed_extents === 'function') {
            let extents = this.sourceActor.get_transformed_extents();
            let sourceTopLeft = extents.get_top_left();
            sourceTopLeftY = sourceTopLeft.y;
            sourceTopLeftX = sourceTopLeft.x;
        } else {
            let allocation = Shell.util_get_transformed_allocation(this.sourceActor);
            sourceTopLeftY = allocation.y1;
            sourceTopLeftX = allocation.x1;
        }
        let monitor = Main.layoutManager.findMonitorForActor(this.sourceActor) || Main.layoutManager.primaryMonitor || { x: 0, y: 0, width: 1920, height: 1080 };
        let [x, y] = [sourceTopLeftX + contentbox.x1,
        sourceTopLeftY + contentbox.y1];
        let [cx, cy] = [sourceTopLeftX + (contentbox.x1 + contentbox.x2) / 2,
        sourceTopLeftY + (contentbox.y1 + contentbox.y2) / 2];
        let [xm, ym] = [sourceTopLeftX + contentbox.x2,
        sourceTopLeftY + contentbox.y2];
        let width, height;
        if (this.box) {
            const [, , natW, natH] = this.box.get_preferred_size();
            const [curW, curH] = this.actor.get_size();
            width = natW || curW;
            height = natH || curH;
        } else {
            [width, height] = this.actor.get_size();
        }
        let tipx = cx - width / 2;
        tipx = Math.max(tipx, monitor.x);
        tipx = Math.min(tipx, monitor.x + monitor.width - width);
        tipx = Math.floor(tipx);
        let tipy = Math.floor(ym);
        // Hacky condition to determine if the status bar is at the top or at the bottom of the screen
        if (sourceTopLeftY / monitor.height > 0.3) {
            tipy = sourceTopLeftY - height; // If it is at the bottom, place the tooltip above instead of below
        }
        this.actor.set_position(tipx, tipy);
    }
    open(animate) {
        if (this.isOpen) {
            return;
        }

        this.isOpen = true;
        this._shift();
        this.actor.show();
        this.actor.get_parent()?.set_child_above_sibling(this.actor, null);
        this.emit('open-state-changed', true);
    }
    close(animate) {
        this.isOpen = false;
        this.actor.hide();
        this.emit('open-state-changed', false);
    }
}

const TipBox = class SystemMonitor_TipBox {
    constructor(extension) {
        this.extension = extension;
        this.actor = new St.BoxLayout({ reactive: true });
        this.actor._delegate = this;
        this.tipmenu = null;
        this.in_to = this.out_to = 0;
        this.actor.connect('enter-event', this.on_enter.bind(this));
        this.actor.connect('leave-event', this.on_leave.bind(this));
        // a panel cascade disposes the actor from C, before destroy() below
        this._actorDestroyed = false;
        this.actor.connect('destroy', () => {
            this._actorDestroyed = true;
        });
    }
    set_tip(tipmenu) {
        if (this.tipmenu) {
            this.tipmenu.destroy();
        }
        this.tipmenu = tipmenu;
        if (this.tipmenu) {
            Main.uiGroup.add_child(this.tipmenu.actor);
            this.hide_tip();
        }
    }
    show_tip() {
        if (!this.tipmenu)
            this.set_tip(new TipMenu(this.actor));
        this._ensureTipCard?.();
        if (this.tipmenu)
            this.tipmenu.open();
        return GLib.SOURCE_REMOVE;
    }
    hide_tip() {
        if (!this.tipmenu) {
            return;
        }
        this.tipmenu.close();
        this.stop_out_timer();
        this.stop_in_timer();
    }
    on_enter() {
        let show_tooltip = this.extension._Schema.get_boolean('show-tooltip');

        if (!show_tooltip) {
            return;
        }

        this.stop_out_timer();
        this.start_in_timer();
    }
    on_leave() {
        this.stop_in_timer();
        this.start_out_timer();
    }
    start_in_timer() {
        if (!this.in_to) {
            this.in_to = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                this.extension._Schema.get_int('tooltip-delay-ms'),
                () => {
                    this.in_to = 0;
                    return this.show_tip();
                },
            );
        }
    }
    stop_in_timer() {
        if (this.in_to) {
            GLib.Source.remove(this.in_to);
            this.in_to = 0;
        }
    }
    start_out_timer() {
        if (!this.out_to) {
            this.out_to = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                this.extension._Schema.get_int('tooltip-delay-ms'),
                () => {
                    this.out_to = 0;
                    return this.hide_tip();
                },
            );
        }
    }
    stop_out_timer() {
        if (this.out_to) {
            GLib.Source.remove(this.out_to);
            this.out_to = 0;
        }
    }
    destroy(skipActor = false) {
        if (this._isDestroyed)
            return;
        this._isDestroyed = true;
        this.stop_in_timer();
        this.stop_out_timer();
        if (this.tipmenu) {
            try {
                this.tipmenu.destroy();
            } catch (_) {}
            this.tipmenu = null;
        }
        if (!skipActor && this.actor && !this._actorDestroyed) {
            try {
                this.actor.destroy();
            } catch (_) {}
        }
    }
}

// This class swaps the vertical and horizontal dimensions of a child element,
// because rotating the child only changes how it is painted, not its geometry.
// It also moves the bounds on allocation so that the rotated child ends up in
// the right position.
const RotateBinLayout = GObject.registerClass(
    {
        GTypeName: 'RotateBinLayout'
    },
    class SystemMonitor_RotateBinLayout extends Clutter.BinLayout {
        vfunc_get_preferred_width(container, for_height) {
            return super.vfunc_get_preferred_height(container, for_height);
        }
        vfunc_get_preferred_height(container, for_width) {
            return super.vfunc_get_preferred_width(container, for_width);
        }
        vfunc_allocate(container, box) {
            const box2 = new Clutter.ActorBox({
                x1: box.x1,
                x2: box.x1 + box.y2 - box.y1,
                y1: box.y2,
                y2: box.y2 + box.x2 - box.x1,
            });
            return super.vfunc_allocate(container, box2);
        }
    }
);

const ElementBase = class SystemMonitor_ElementBase extends TipBox {
    constructor(extension, properties) {
        super(extension);
        this.elt = '';
        this.elt_short = '';
        this.item_name = _('');
        this.color_name = [];
        this.text_items = [];
        this.menu_items = [];
        this.menu_visible = true;
        this.menu_rows = 1;
        this.timeout = null;

        // Maximum value preserved during cooldown period
        this.graph_scale_max_including_cooldown = 0;
        this.graph_scale_cooldown_timer_id = null;
        this.graph_scale_cooldown_delay_minutes = 0;

        Object.assign(this, properties);

        //            TipBox.prototype._init.apply(this, arguments);
        this.vals = [];
        this.tip_labels = [];
        this.tip_vals = [];
        this._tip_shown = [];
        this.tip_unit_labels = [];

        // The panel can destroy this.actor from C (parent cascade on panel
        // rebuild / lock / disable) without calling destroy() below. The
        // refresh timer then kept firing and wrote .text on finalized
        // St.Labels ("clutter_text_set_text: assertion 'CLUTTER_IS_TEXT'
        // failed" + a JS stack trace every tick). Stop on actor destroy too.
        this.actor.connect('destroy', () => {
            this._disposed = true;
            this._stopUpdates();
            this.stop_in_timer();
            this.stop_out_timer();
            if (this.tipmenu) {
                try {
                    this.tipmenu.destroy();
                } catch (_) {}
                this.tipmenu = null;
            }
        });

        const Schema = extension._Schema;
        const Style = extension._Style;
        const IconSize = extension._IconSize;

        this.colors = [];
        for (let color in this.color_name) {
            let name = this.elt + '-' + this.color_name[color] + '-color';
            let idx = this.colors.length;
            let clutterColor = color_from_string(Schema.get_string(name));
            Schema.connect('changed::' + name, (schema, key) => {
                if (this._disposed)
                    return;
                this.colors[idx] = color_from_string(Schema.get_string(key));
                this.chart?.actor?.queue_repaint();
            });
            this.colors.push(clutterColor);
        }

        let element_width = Schema.get_int(this.elt + '-graph-width');
        if (Style.get('') === '-compact') {
            element_width = Math.round(element_width / 1.5);
        }
        this.chart = new Chart(this.extension, element_width, IconSize, this);

        Schema.connect('changed::background', () => {
            if (!this._disposed)
                this.chart?.actor?.queue_repaint();
        });

        this.actor.visible = Schema.get_boolean(this.elt + '-display');
        Schema.connect(
            'changed::' + this.elt + '-display', (schema, key) => {
                if (!this._disposed)
                    this.actor.visible = Schema.get_boolean(key);
            });

        this.menu_visible = Schema.get_boolean(this.elt + '-show-menu');
        this.actor.connect('notify::visible', () => this._syncUpdateTimer());
        this.restart_update_timer(l_limit(Schema.get_int(this.elt + '-refresh-time')));

        Schema.connect(
            'changed::' + this.elt + '-refresh-time',
            (schema, key) => {
                if (!this._disposed)
                    this.restart_update_timer(l_limit(Schema.get_int(key)));
            });
        Schema.connect('changed::' + this.elt + '-graph-width', () => {
            if (!this._disposed)
                this.resize();
        });

        if (this.elt === 'thermal') {
            Schema.connect('changed::thermal-threshold',
                () => {
                    this.reset_style();
                    this.restart_update_timer();
                });
        }

        this.label = new St.Label({
            text: _(this.elt_short || this.elt),
            style_class: Style.get('sm-status-label')
        });
        change_text.call(this);
        Schema.connect('changed::' + this.elt + '-show-text', change_text.bind(this));

        Schema.connect('changed::' + this.elt + '-show-menu', change_menu.bind(this));

        this.label_bin = new St.Bin({ child: this.label });
        const default_layout = this.label_bin.layout_manager;
        const change_rotate_labels = () => {
            if (Schema.get_boolean('rotate-labels')) {
                this.label.set_rotation_angle(Clutter.RotateAxis.Z_AXIS, -90);
                this.label.add_style_class_name('rotated');
                this.label_bin.layout_manager = new RotateBinLayout();
                this.label_bin.y_align = Clutter.ActorAlign.CENTER;
            } else {
                this.label.set_rotation_angle(Clutter.RotateAxis.Z_AXIS, 0);
                this.label.remove_style_class_name('rotated');
                this.label_bin.layout_manager = default_layout;
                this.label_bin.y_align = Clutter.ActorAlign.START;
            }
        };
        change_rotate_labels();
        Schema.connect('changed::rotate-labels', change_rotate_labels);

        this.actor.add_child(this.label_bin);
        this.text_box = new St.BoxLayout();

        this.actor.add_child(this.text_box);
        this.text_items = this.create_text_items();
        // Labels go in through slots so a new reading does not relayout the
        // whole panel and its clones; icons go in as they are
        for (const item of this.text_items)
            this.text_box.add_child(item instanceof St.Label ? slotReadout(item) : item);
        this.actor.add_child(this.chart.actor);
        change_style.call(this);
        Schema.connect('changed::' + this.elt + '-style', change_style.bind(this));

        this.restart_cooldown_timer();
        Schema.connect('changed::graph-cooldown-delay-m', () => {
            this.restart_cooldown_timer();
        });
    }
    /**
     * Initializes or restarts the graph scale cooldown timer. The graph
     * scale won't downscale during the cooldown period.
     *
     * max - Maximum value to preserve during cooldown
     */
    restart_cooldown_timer(max = 0) {
        // Schema handlers outlive a destroyed element; never re-arm then.
        if (this._disposed)
            return;
        if (this.graph_scale_cooldown_timer_id) {
            GLib.Source.remove(this.graph_scale_cooldown_timer_id);
            this.graph_scale_cooldown_timer_id = null;
        }
        this.graph_scale_max_including_cooldown = max;
        this.graph_scale_cooldown_delay_minutes = this.extension._Schema.get_int('graph-cooldown-delay-m');
        if (this.graph_scale_cooldown_delay_minutes !== 0) {
            this.graph_scale_cooldown_timer_id = GLib.timeout_add_seconds(
                GLib.PRIORITY_DEFAULT,
                this.graph_scale_cooldown_delay_minutes * 60,
                () => {
                    // Clear the id before restarting: the restart installs a new
                    // source, and leaving the firing (already dead) id behind
                    // makes destroy() report "Source ID not found".
                    this.graph_scale_cooldown_timer_id = null;
                    this.restart_cooldown_timer();
                    return GLib.SOURCE_REMOVE;
                });
        }
    }
    get _fontSize() {
        let size = this.extension._Schema.get_double(this.elt + '-font-size');
        if (this.extension._Style.get('') === '-compact')
            size = Math.max(6, size - 1);
        return size;
    }
    _applyFontSize(label, multiplier = 1, offset = 0) {
        if (!this._fontSizeLabels) {
            this._fontSizeLabels = [];
            this.extension._Schema.connect(
                `changed::${this.elt}-font-size`,
                () => {
                    this._fontSizeLabels = this._fontSizeLabels.filter(e => !e.label._smDisposed);
                    for (const {label: lbl, mult, offs} of this._fontSizeLabels)
                        this._applyFontSizeAt(lbl, mult, offs);
                },
            );
        }
        this._fontSizeLabels = this._fontSizeLabels.filter(e => !e.label._smDisposed);
        label.connect('destroy', () => {
            label._smDisposed = true;
        });
        this._fontSizeLabels.push({label, mult: multiplier, offs: offset});
        this._applyFontSizeAt(label, multiplier, offset);
    }
    _applyFontSizeAt(label, multiplier = 1, offset = 0) {
        const size = this._fontSize * multiplier;
        label.set_style(`font-size: ${size}pt !important;`);
    }

    restart_update_timer(interval = null) {
        if (this._disposed)
            return;
        interval = interval || this._lastInterval;
        if (!interval) {
            sm_log("Invalid call to restart_update_timer", 'error');
            return;
        }
        this._lastInterval = interval;
        this._syncUpdateTimer(true);
    }
    _syncUpdateTimer(restart = false) {
        if (this._disposed || !this._lastInterval)
            return;
        // Only park on gates with explicit wake paths. Lock animation and
        // hotplug can finish without a matching signal, so keep the tick guard.
        const park = this.extension._monitorsOff ||
            (!this.actor.visible && !(this.menu_visible && this.extension._menuIsOpen));
        if (this.timeout && (park || restart)) {
            GLib.Source.remove(this.timeout);
            this.timeout = null;
        }
        if (park || this.timeout)
            return;
        // Whole seconds: GLib fires all such timers on one shared offset, so
        // the redraws of elements due in the same second share a frame.
        const seconds = this._lastInterval % 1000 === 0;
        const add = seconds ? GLib.timeout_add_seconds : GLib.timeout_add;
        this.timeout = add(
            GLib.PRIORITY_DEFAULT_IDLE,
            seconds ? this._lastInterval / 1000 : this._lastInterval,
            () => {
                // update() bails out early on several paths and can throw on a
                // half-built graph; both used to drop the source while this.timeout
                // kept the dead id, which destroy() then reported.
                if (this._disposed) {
                    this.timeout = null;
                    return GLib.SOURCE_REMOVE;
                }
                this._sampleIfActive();
                return GLib.SOURCE_CONTINUE;
            },
        );
        // A short menu visit can end before the first tick. Reuse a recent
        // sample on quick reopens without shifting any active graph's cadence.
        if (!this.actor.visible && this.menu_visible)
            this._sampleIfActive(true);
    }
    _sampleIfActive(onlyIfDue = false) {
        // Never gate on actor.is_mapped(): fullscreen unmaps panelBox on the
        // primary monitor but CloneTopBar and graph history must stay live.
        if (this._disposed || shouldSkipElementUpdate({
            monitorsCount: Main.layoutManager.monitors?.length ?? 0,
            monitorsOff: Boolean(this.extension?._monitorsOff),
            isLocked: Boolean(Main.sessionMode?.isLocked),
            shieldLocked: Boolean(Main.screenShield?.locked),
            shieldActive: Boolean(Main.screenShield?.active),
            lockAnimating: isLockAnimating(),
            menuOpen: Boolean(this.extension?._menuIsOpen),
            actorVisible: Boolean(this.actor?.visible),
        }))
            return;
        const now = GLib.get_monotonic_time();
        if (onlyIfDue && this._lastSampleUs != null && now - this._lastSampleUs < this._lastInterval * 1000)
            return;
        try {
            this.update();
            this._lastSampleUs = now;
        } catch (e) {
            logError(e, '[system-monitor] graph update failed');
        }
    }
    tip_format(unit) {
        if (typeof (unit) === 'undefined') {
            unit = '%';
        }
        if (typeof (unit) === 'string') {
            let all_unit = unit;
            unit = [];
            for (let i = 0; i < this.color_name.length; i++) {
                unit.push(all_unit);
            }
        }
        this._tipUnits = unit.slice();
        if (this._tipCard) {
            for (let i = 0; i < this.color_name.length; i++)
                this.tip_unit_labels[i].text = unit[i];
            return;
        }
        for (let i = 0; i < this.color_name.length; i++)
            this.tip_vals[i] = this.tip_vals[i] ?? 0;
    }
    _ensureTipCard() {
        if (this._tipCard || !this.tipmenu)
            return;
        const unit = this._tipUnits ?? this.color_name.map(() => '%');

        const card = new St.BoxLayout({ vertical: true, style_class: 'sm-tip-card' });

        // header: title + optional subtitle
        const head = new St.BoxLayout({ vertical: true, style_class: 'sm-tip-head' });
        if (this.item_name)
            head.add_child(new St.Label({ text: capitalize(this.item_name), style_class: 'sm-tip-title' }));
        this._tipSubtitleLabel = new St.Label({ text: '', style_class: 'sm-tip-subtitle', visible: false });
        head.add_child(this._tipSubtitleLabel);
        card.add_child(head);

        // hero: the primary reading, large, with its unit
        const hero = new St.BoxLayout({ style_class: 'sm-tip-hero', x_expand: true });
        hero.add_child(new St.Label({
            text: this.color_name.length ? capitalize(_(this.color_name[0])) : '',
            style_class: 'sm-tip-hero-key',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        }));
        this._tipHeroValue = new St.Label({ text: '', style_class: 'sm-tip-hero-value', y_align: Clutter.ActorAlign.CENTER });
        hero.add_child(this._tipHeroValue);
        this._tipHeroUnit = new St.Label({ text: '', style_class: 'sm-tip-hero-unit', y_align: Clutter.ActorAlign.CENTER });
        hero.add_child(this._tipHeroUnit);
        card.add_child(hero);

        // rows: dot | name | value | unit, each followed by a bar track
        // (both only on percentage-style units, where the bar has a meaning)
        const grid = new St.Widget({
            x_expand: true,
            layout_manager: new Clutter.GridLayout({ column_spacing: 10, row_spacing: 4 }),
        });
        card.add_child(grid);
        this._tipCard = card;
        this.tipmenu.box.add_child(card);

        const layout = grid.layout_manager;
        this.tip_bars = [];
        this.tip_tracks = [];
        // CSS colour from a Clutter.Color, so the dot and bar keep their stylesheet shape
        const cssRGB = (c) => `rgb(${Math.round(c.red)},${Math.round(c.green)},${Math.round(c.blue)})`;
        for (let i = 0; i < this.color_name.length; i++) {
            const color = this.colors?.[i];
            const dot = new St.Widget({ style_class: 'sm-tip-dot', y_align: Clutter.ActorAlign.CENTER });
            dot.set_size(8, 8);
            if (color)
                dot.set_style(`background-color: ${cssRGB(color)};`);
            const name = new St.Label({
                text: capitalize(_(this.color_name[i])),
                style_class: 'sm-tip-name',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const initialText = this._tip_shown?.[i] ?? (this.tip_vals[i] !== undefined ? String(this.tip_vals[i]) : '');
            this.tip_labels[i] = new St.Label({
                text: initialText,
                style_class: 'sm-tip-value',
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this.tip_unit_labels[i] = new St.Label({
                text: unit[i] ?? '',
                style_class: 'sm-tip-unit',
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const fill = new St.Widget({ style_class: 'sm-tip-fill' });
            if (color)
                fill.set_style(`background-color: ${cssRGB(color)};`);
            fill.set_size(0, 3);
            // full row width; the fill is sized against it on each refresh
            const track = new St.Widget({ style_class: 'sm-tip-track', x_expand: true });
            track.set_height(3);
            track.add_child(fill);
            this.tip_bars[i] = fill;
            this.tip_tracks[i] = track;

            layout.attach(dot, 0, 2 * i, 1, 1);
            layout.attach(name, 1, 2 * i, 1, 1);
            layout.attach(this.tip_labels[i], 2, 2 * i, 1, 1);
            layout.attach(this.tip_unit_labels[i], 3, 2 * i, 1, 1);
            layout.attach(track, 0, 2 * i + 1, 4, 1);
        }
        const subtitle = this.tipSubtitle();
        if (this._tipSubtitleLabel) {
            this._tip_subtitle_shown = subtitle;
            this._tipSubtitleLabel.text = subtitle;
            this._tipSubtitleLabel.visible = subtitle !== '';
        }
        this._updateTipVisuals();
    }
    _setTipUnit(index, text) {
        if (this._tipUnits)
            this._tipUnits[index] = text;
        setText(this.tip_unit_labels[index], text);
        if (index === 0 && this._tipHeroUnit)
            setText(this._tipHeroUnit, text);
    }
    /** Keep the hero reading, the row bars and the labels in step with tip_vals */
    _updateTipVisuals() {
        if (!this._tipCard)
            return;
        const units = this._tipUnits ?? [];
        if (this._tipHeroValue) {
            const text = this.tip_vals[0] !== undefined ? String(this.tip_vals[0]) : '';
            if (this._tipHeroValue.text !== text)
                this._tipHeroValue.text = text;
            const unitText = units[0] ?? '';
            if (this._tipHeroUnit.text !== unitText)
                this._tipHeroUnit.text = unitText;
        }
        for (let i = 0; i < (this.tip_bars?.length ?? 0); i++) {
            // the bar only means something on percentage rows
            const isPercent = units[i] === '%';
            this.tip_tracks[i].visible = isPercent;
            const numeric = Number(this.tip_vals[i]);
            const frac = isPercent && Number.isFinite(numeric) ? Math.max(0, Math.min(1, numeric / 100)) : 0;
            const width = this.tip_tracks[i].get_width() || TIP_BAR_WIDTH;
            // an unchanged set_width still queues a relayout of the card
            const w = Math.round(frac * width);
            if (this.tip_bars[i].width !== w)
                this.tip_bars[i].set_width(w);
        }
    }
    /** Optional second line under the card title; '' hides it */
    tipSubtitle() {
        return '';
    }
    //        set_tip_unit: function(unit) {
    //           for (let i = 0;i < this.tip_unit_labels.length;i++) {
    //           this.tip_unit_labels[i].text = unit[i];
    //           }
    //           }
    update() {
        if (this._disposed)
            return GLib.SOURCE_REMOVE;
        if (!this.menu_visible && !this.actor.visible) {
            return false;
        }
        if (!this.actor.visible && this.menu_visible && !this.extension._menuIsOpen) {
            return GLib.SOURCE_CONTINUE;
        }
        this.refresh();
        this._apply();
        if (this.elt === 'thermal') {
            this.threshold();
        }
        this.chart.update();
        for (let i = 0; i < this.tip_vals.length; i++) {
            // Only touch the label when the value changed: an unchanged
            // set_text still re-shapes the Pango layout and queues a relayout.
            const text = this.tip_vals[i].toString();
            if (this._tip_shown[i] !== text) {
                this._tip_shown[i] = text;
                if (this.tip_labels[i])
                    this.tip_labels[i].text = text;
            }
        }
        const subtitle = this._tipSubtitleLabel ? this.tipSubtitle() : '';
        if (this._tipSubtitleLabel && this._tip_subtitle_shown !== subtitle) {
            this._tip_subtitle_shown = subtitle;
            this._tipSubtitleLabel.text = subtitle;
            this._tipSubtitleLabel.visible = subtitle !== '';
        }
        this._updateTipVisuals();
        return GLib.SOURCE_CONTINUE;
    }
    _stopUpdates() {
        this._disposed = true;
        if (this.timeout) {
            GLib.Source.remove(this.timeout);
            this.timeout = null;
        }
        if (this.graph_scale_cooldown_timer_id) {
            GLib.Source.remove(this.graph_scale_cooldown_timer_id);
            this.graph_scale_cooldown_timer_id = null;
        }
    }
    reset_style() {
        this.text_items[0].set_style('color: rgba(255, 255, 255, 1)');
    }
    threshold() {
        if (this.extension._Schema.get_int('thermal-threshold')) {
            // set_style re-resolves the CSS even for the same string; only
            // touch it when the over/under state flips
            const style = this.temp_over_threshold
                ? 'color: rgba(255, 0, 0, 1)'
                : 'color: rgba(255, 255, 255, 1)';
            if (this.text_items[0].get_style() !== style)
                this.text_items[0].set_style(style);
        }
    }
    resize() {
        let width = this.extension._Schema.get_int(this.elt + '-graph-width');
        if (this.extension._Style.get('') === '-compact') {
            width = Math.round(width / 1.5);
        }
        this.chart.resize(width);
    }
    destroy(skipActor = false) {
        // Stop the timers before tearing the actors down, not after.
        this._stopUpdates();
        try {
            this.chart?.destroy?.();
        } catch (_) {}
        TipBox.prototype.destroy.call(this, skipActor);
    }
}

const Battery = class SystemMonitor_Battery extends ElementBase {
    constructor(extension) {
        super(extension, {
            elt: 'battery',
            item_name: _('Battery'),
            color_name: ['batt0'],
            icon: '. GThemedIcon battery-good-symbolic battery-good'
        });

        this.max = 100;
        this.icon_hidden = false;
        this.percentage = 0;
        this.timeString = '-- ';
        // TODO: Figure out when Main.panel.statusArea.quickSettings._system becomes available
        // It's defined while poking around in Looking Glass, but not here during enable when
        // starting a new GS session.
        this._proxy = Main.panel.statusArea.quickSettings._system._systemItem._powerToggle._proxy;
        this.powerSigID = this._proxy.connect('g-properties-changed', this.update_battery.bind(this));

        // need to specify a default icon, since the contructor completes before UPower callback
        this.gicon = Gio.icon_new_for_string(this.icon);

        this.tip_format('%');

        this.update_battery();
        this.update_tips();
        this.update();

        extension._Schema.connect('changed::' + this.elt + '-time', this.update_tips.bind(this));
    }
    refresh() {
        // do nothing here?
    }
    update_battery() {
        // callback function for when battery stats updated.
        let battery_found = false;
        let isBattery = false;
        if (typeof (this._proxy.GetDevicesRemote) === 'undefined') {
            let device_type = this._proxy.Type;
            isBattery = (device_type === UPower.DeviceKind.BATTERY);
            if (isBattery) {
                battery_found = true;
                let icon = this._proxy.IconName;
                let percentage = this._proxy.Percentage;
                let seconds = this._proxy.TimeToEmpty;
                this.update_battery_value(seconds, percentage, icon);
            } else {
                // log("[System monitor] No battery found");
                this.actor.hide();
                this.menu_visible = false;
                this._syncUpdateTimer();
                build_menu_info(this.extension);
            }
        } else {
            this._proxy.GetDevicesRemote((devices, error) => {
                if (error) {
                    sm_log('Power proxy error: ' + error, 'error');
                    this.actor.hide();
                    this.menu_visible = false;
                    this._syncUpdateTimer();
                    build_menu_info(this.extension);
                    return;
                }

                let [result] = devices;
                for (let i = 0; i < result.length; i++) {
                    let [device_id, device_type, icon, percentage, state, seconds] = result[i];

                    isBattery = (device_type === UPower.DeviceKind.BATTERY);
                    if (isBattery) {
                        battery_found = true;
                        this.update_battery_value(seconds, percentage, icon);
                        break;
                    }
                }

                if (!battery_found) {
                    // log("[System monitor] No battery found");
                    this.actor.hide();
                    this.menu_visible = false;
                    this._syncUpdateTimer();
                    build_menu_info(this.extension);
                }
            });
        }
    }
    update_battery_value(seconds, percentage, icon) {
        if (seconds > 60) {
            let time = Math.round(seconds / 60);
            let minutes = time % 60;
            let hours = Math.floor(time / 60);
            this.timeString = C_('battery time remaining', '%d:%02d').format(hours, minutes);
        } else {
            this.timeString = '-- ';
        }
        this.percentage = Math.ceil(percentage);
        this.gicon = Gio.icon_new_for_string(icon);

        if (this.extension._Schema.get_boolean(this.elt + '-display')) {
            this.actor.show()
        }
        if (this.extension._Schema.get_boolean(this.elt + '-show-menu') && !this.menu_visible) {
            this.menu_visible = true;
            build_menu_info(this.extension);
            this._syncUpdateTimer();
        }
    }
    get_battery_unit() {
        let unitString;
        let value = this.extension._Schema.get_boolean(this.elt + '-time');

        if (value) {
            unitString = 'h';
        } else {
            unitString = '%';
        }

        return unitString;
    }
    update_tips() {
        let unitString = this.get_battery_unit();

        if (this.extension._Schema.get_boolean(this.elt + '-display')) {
            this.text_items[2].text = unitString;
        }
        if (this.extension._Schema.get_boolean(this.elt + '-show-menu')) {
            setText(this.menu_items[1], unitString);
        }

        if (this.actor?.visible)
            this.update();
    }
    _apply() {
        let displayString;
        let value = this.extension._Schema.get_boolean(this.elt + '-time');
        if (value) {
            displayString = this.timeString;
        } else {
            displayString = this.percentage.toString()
        }
        if (this.extension._Schema.get_boolean(this.elt + '-display')) {
            this.text_items[0].gicon = this.gicon;
            this.text_items[1].text = displayString;
        }
        if (this.extension._Schema.get_boolean(this.elt + '-show-menu')) {
            setText(this.menu_items[0], displayString);
        }
        this.vals = [this.percentage];
        this.tip_vals[0] = Math.round(this.percentage);
    }
    create_text_items() {
        const items = [
            new St.Icon({
                gicon: Gio.icon_new_for_string(this.icon),
                style_class: this.extension._Style.get('sm-status-icon')
            }),
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-status-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: this.get_battery_unit(),
                style_class: this.extension._Style.get('sm-perc-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[1]);
        this._applyFontSize(items[2], 1, -1);
        return items;
    }
    create_menu_items() {
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-value')
            }),
            new St.Label({
                text: this.get_battery_unit(),
                style_class: this.extension._Style.get('sm-label')
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        return items;
    }
    destroy(skipActor = false) {
        ElementBase.prototype.destroy.call(this, skipActor);
        if (this._proxy && this.powerSigID) {
            this._proxy.disconnect(this.powerSigID);
            this.powerSigID = 0;
        }
    }
}

const Cpu = class SystemMonitor_Cpu extends ElementBase {
    constructor(extension, cpuid) {
        super(extension, {
            elt: 'cpu',
            item_name: _('CPU'),
            color_name: ['user', 'system', 'nice', 'iowait', 'other'],
            cpuid: -1 // cpuid is -1 when all cores are displayed in the same graph
        });
        this.max = 100;

        this.cpuid = cpuid;
        this.gtop = new GTop.glibtop_cpu();
        // Counters: user, sys, nice, idle, iowait, irq + softirq. 'other' is the
        // last one; the old residual was always 0 because usage[] already held
        // every field, including idle, so the sum always reached 100.
        this.last = [0, 0, 0, 0, 0, 0];
        this.current = [0, 0, 0, 0, 0, 0];
        this.total_cores = cpuCount();
        if (cpuid === -1) {
            this.max *= this.total_cores;
        }
        this.last_total = 0;
        this.usage = [0, 0, 0, 0, 0, 0];
        this._measured = false;
        // Start from a snapshot. With a zero baseline the first sample was the
        // average since boot, and it stayed in the graph for minutes.
        this._primeCounters();
        this.item_name = _('CPU');
        if (cpuid !== -1) {
            this.item_name += ' ' + (cpuid + 1);
        } // append cpu number to cpu name in popup
        this.current_freq_ghz = '--';
        this.max_freq_ghz = '--';
        this._freqRead = false;
        let max_file = Gio.file_new_for_path('/sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq');
        max_file.load_contents_async(null, (source, result) => {
            try {
                const [, contents] = source.load_contents_finish(result);
                let max_freq = parseInt(parse_bytearray(contents));
                if (!isNaN(max_freq)) {
                    this.max_freq_ghz = (max_freq / 1000 / 1000).toFixed(2);
                }
            } catch (e) {}
        });

        // ElementBase.prototype._init.call(this);
        this.tip_format();
        if (this.actor?.visible)
            this.update();
    }
    // Fills this.current with this element's raw counters (all cores, or one
    // core) and returns the matching total.
    _readCounters() {
        GTop.glibtop_get_cpu(this.gtop);
        if (this.cpuid === -1) {
            this.current[0] = this.gtop.user;
            this.current[1] = this.gtop.sys;
            this.current[2] = this.gtop.nice;
            this.current[3] = this.gtop.idle;
            this.current[4] = this.gtop.iowait;
            this.current[5] = this.gtop.irq + this.gtop.softirq;
            return this.gtop.total;
        }
        this.current[0] = this.gtop.xcpu_user[this.cpuid];
        this.current[1] = this.gtop.xcpu_sys[this.cpuid];
        this.current[2] = this.gtop.xcpu_nice[this.cpuid];
        this.current[3] = this.gtop.xcpu_idle[this.cpuid];
        this.current[4] = this.gtop.xcpu_iowait[this.cpuid];
        this.current[5] = this.gtop.xcpu_irq[this.cpuid] + this.gtop.xcpu_softirq[this.cpuid];
        return this.gtop.xcpu_total[this.cpuid];
    }
    _primeCounters() {
        this.last_total = this._readCounters();
        this.last = this.current.slice();
    }
    refresh() {
        const total = this._readCounters();
        // The all-cores total spans every core, so it is scaled by the core count
        const delta = (total - this.last_total) / (this.cpuid === -1 ? 100 * this.total_cores : 100);

        // The first update comes right after the snapshot: a few clock ticks
        // say nothing yet.
        if (delta > 0.05) {
            this._measured = true;
            for (let i = 0; i < 6; i++) {
                this.usage[i] = Math.round((this.current[i] - this.last[i]) / delta);
                this.last[i] = this.current[i];
            }
            this.last_total = total;
        } else if (delta < 0) {
            // Counters went backwards (reset): rebaseline and keep the last
            // reading. Zeroing the baseline here made the next sample a
            // since-boot average again.
            this.last = this.current.slice();
            this.last_total = total;
        }

        // The average frequency is only shown in the open menu, so it is read
        // then, plus once for a first value.
        if (this.extension?._menuIsOpen || !this._freqRead)
            this.refresh_freq();
    }
    refresh_freq() {
        // The sampler sweeps the cores once per window for all readers; this
        // element only copies the result.
        const sampler = this.extension?._freqSampler;
        if (!sampler)
            return;
        sampler.kick();
        this._freqRead = sampler.hasSample;
        if (sampler.averageKHz)
            this.current_freq_ghz = (sampler.averageKHz / 1000 / 1000).toFixed(2);
    }
    _apply() {
        let percent = '--';
        if (!this._measured) {
            // nothing to show yet
        } else if (this.cpuid === -1) {
            percent = Math.round(((100 * this.total_cores) - this.usage[3]) /
                this.total_cores);
        } else {
            percent = Math.round((100 - this.usage[3]));
        }

        setText(this.text_items[0], percent.toString());
        setText(this.menu_items[0], percent.toString());

        if (this.menu_items[3]) {
            setText(this.menu_items[3], this.current_freq_ghz + '/' + this.max_freq_ghz);
        }

        // Order matches color_name: user, system, nice, iowait, other
        this.vals = [this.usage[0], this.usage[1],
        this.usage[2], this.usage[4], Math.max(0, this.usage[5])];
        // usage[] adds up the cores (so does the graph's max); the tooltip
        // shows the same share as the panel
        const cores = this.cpuid === -1 ? this.total_cores : 1;
        for (let i = 0; i < 5; i++) {
            this.tip_vals[i] = this._measured ? Math.round(this.vals[i] / cores) : '--';
        }
    }
    create_text_items() {
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-status-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: '%', style_class: this.extension._Style.get('sm-perc-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        return items;
    }
    create_menu_items() {
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-value')
            }),
            new St.Label({
                text: '%',
                style_class: this.extension._Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-value')
            }),
            new St.Label({
                text: 'GHz',
                style_class: this.extension._Style.get('sm-label')
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        this._applyFontSize(items[3]);
        this._applyFontSize(items[4], 1, -1);
        return items;
    }
}

// Check if one graph per core must be displayed and create the
//    appropriate number of cpu items
function createCpus(extension) {
    let array = [];
    let numcores = 1;

    if (extension._Schema.get_boolean('cpu-individual-cores')) {
        numcores = cpuCount();
    }

    // there are several cores to display,
    // instantiate each cpu
    if (numcores > 1) {
        for (let i = 0; i < numcores; i++) {
            array.push(new Cpu(extension, i));
        }
    } else {
        // individual cores option is not set or we failed to
        // get the number of cores, create a global cpu item
        array.push(new Cpu(extension, -1));
    }

    return array;
}

const Disk = class SystemMonitor_Disk extends ElementBase {
    constructor(extension) {
        super(extension, {
            elt: 'disk',
            item_name: _('Disk'),
            color_name: ['read', 'write']
        });
        this.mounts = extension._MountsMonitor.get_mounts();
        this._mountsListener = this.update_mounts.bind(this);
        extension._MountsMonitor.add_listener(this._mountsListener);
        this.last = [0, 0];
        this.usage = [null, null]; // MiB/s, null: not known
        this.last_time = 0;
        this.tip_format(_('MiB/s'));
        if (this.actor?.visible)
            this.update();
    }
    update_mounts(mounts) {
        this.mounts = mounts;
    }
    destroy(skipActor = false) {
        if (this._mountsListener) {
            this.extension?._MountsMonitor?.remove_listener(this._mountsListener);
            this._mountsListener = null;
        }
        super.destroy(skipActor);
    }
    // /proc/diskstats lists every whole disk *and* each of its partitions,
    // plus dm-crypt/LVM, md, loop and zram devices stacked on top of them,
    // so summing every line counts the same I/O two or three times. Only
    // count physical disks: they are the block devices with a backing
    // device in sysfs (/sys/block/<name>/device). The answer per name is
    // cached; a hot-plugged disk gets a new name and is looked up once.
    _isPhysicalDisk(name) {
        this._physicalDisk ??= new Map();
        let physical = this._physicalDisk.get(name);
        if (physical === undefined) {
            physical = GLib.file_test(`/sys/block/${name}/device`, GLib.FileTest.EXISTS);
            this._physicalDisk.set(name, physical);
        }
        return physical;
    }
    refresh() {
        // One read at a time: a slow /proc read must not stack behind itself.
        if (this._readBusy)
            return;
        this._readBusy = true;

        // Parked since the last reading (menu closed): that rate is over, and
        // the average since then is not the current one either.
        if (this._isStale(GLib.get_monotonic_time() / 1000))
            this.usage = [null, null];
        const unknown = this.usage[0] === null;

        let file = Gio.file_new_for_path('/proc/diskstats');
        file.load_contents_async(null, (source, result) => {
            try {
                this._parseDiskstats(source, result);
                // the first rate does not wait for the next tick
                if (unknown && this.usage[0] !== null && !this._disposed)
                    this._apply();
                else if (this.usage[0] === null)
                    this._armSecondRead();
            } catch (e) {
                // unreadable /proc entry: keep the previous rates
            } finally {
                this._readBusy = false;
            }
        });
    }
    // Only a baseline so far, and a short look at the menu would end before the
    // next tick: read once more after 1 s.
    _armSecondRead() {
        if (this._disposed || this._secondReadId || !(this._lastInterval > 1000))
            return;
        this._secondReadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 1000, () => {
            this._secondReadId = 0;
            // the gate of _syncUpdateTimer(): parked since, so stay quiet
            if (!this.extension._monitorsOff &&
                (this.actor.visible || (this.menu_visible && this.extension._menuIsOpen)))
                this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }
    // destroy() and the actor's own 'destroy' both end here
    _stopUpdates() {
        if (this._secondReadId) {
            GLib.Source.remove(this._secondReadId);
            this._secondReadId = 0;
        }
        super._stopUpdates();
    }
    _isStale(time) {
        return !this.last_time || time - this.last_time > 3 * this._lastInterval;
    }
    _parseDiskstats(source, result) {
        let accum = [0, 0];
        const [, contents] = source.load_contents_finish(result);
        let lines = parse_bytearray(contents).toString().split('\n');

        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            let entry = line.trim().split(/[\s]+/);
            if (typeof (entry[1]) === 'undefined') {
                break;
            }
            if (!this._isPhysicalDisk(entry[2]))
                continue;
            // fields 6 and 10: sectors read / written
            accum[0] += parseInt(entry[5]);
            accum[1] += parseInt(entry[9]);
        }

        let time = GLib.get_monotonic_time() / 1000;
        let delta = (time - this.last_time) / 1000;
        if (delta > 0) {
            const stale = this._isStale(time);
            for (let i = 0; i < 2; i++) {
                // diskstats sectors are always 512 bytes: MiB = sectors / 2048
                this.usage[i] = stale
                    ? null
                    : Math.max(0, (accum[i] - this.last[i]) / delta / 2048);
                this.last[i] = accum[i];
            }
        }
        this.last_time = time;
    }
    _apply() {
        this.vals = this.usage.map(v => v ?? 0);
        this.tip_vals = this.usage.map(v =>
            v === null ? '--' : v < 10 ? Math.round(10 * v) / 10 : Math.round(v));
        const read = this.tip_vals[0].toLocaleString(this.extension._Locale);
        const write = this.tip_vals[1].toLocaleString(this.extension._Locale);
        setText(this.menu_items[0], read);
        setText(this.text_items[1], read);
        setText(this.menu_items[3], write);
        setText(this.text_items[4], write);
    }
    create_text_items() {
        const Style = this.extension._Style;
        const items = [
            new St.Label({
                text: _('R'),
                style_class: Style.get('sm-status-label')
            }),
            new St.Label({
                text: '',
                style_class: Style.get('sm-disk-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: Style.diskunits(),
                style_class: Style.get('sm-disk-unit-label'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: _('W'),
                style_class: Style.get('sm-status-label')
            }),
            new St.Label({
                text: '',
                style_class: Style.get('sm-disk-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: Style.diskunits(),
                style_class: Style.get('sm-disk-unit-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[1]);
        this._applyFontSize(items[2], 1, -1);
        this._applyFontSize(items[4]);
        this._applyFontSize(items[5], 1, -1);
        return items;
    }
    create_menu_items() {
        const Style = this.extension._Style;
        const items = [
            new St.Label({
                text: '',
                style_class: Style.get('sm-value')
            }),
            new St.Label({
                text: Style.diskunits(),
                style_class: Style.get('sm-label')
            }),
            new St.Label({
                text: ' ' + _('R'),
                style_class: Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: Style.get('sm-value')
            }),
            new St.Label({
                text: Style.diskunits(),
                style_class: Style.get('sm-label')
            }),
            new St.Label({
                text: ' ' + _('W'),
                style_class: Style.get('sm-label')
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        this._applyFontSize(items[3]);
        this._applyFontSize(items[4], 1, -1);
        return items;
    }
}

const Freq = class SystemMonitor_Freq extends ElementBase {
    constructor(extension) {
        super(extension, {
            elt: 'freq',
            item_name: _('Freq'),
            color_name: ['freq']
        });
        this.freq = null;
        this.tip_format('MHz');

        extension._Schema.connect('changed::freq-display-mode', this.update.bind(this));

        if (this.actor?.visible)
            this.update();
    }
    refresh() {
        // The shared sampler does the sysfs reads; Cpu and Freq see one sweep.
        const sampler = this.extension._freqSampler;
        if (!sampler)
            return;
        sampler.kick();
        if (!sampler.hasSample)
            return;
        // 'max' mode (0) vs 'average' mode
        const display_mode = this.extension._Schema.get_enum('freq-display-mode');
        const khz = display_mode === 0 ? sampler.maxKHz : sampler.averageKHz;
        this.freq = khz ? Math.round(khz / 1000) : null;
    }
    _apply() {
        let value = this.freq === null ? '--' : this.freq.toString();
        setText(this.text_items[0], value + ' ');
        // a number, not the string: the chart drops non-numeric readings
        this.vals = [this.freq ?? 0];
        this.tip_vals[0] = value;
        if (this.extension._Style.get('') !== '-compact') {
            setText(this.menu_items[0], value);
        } else {
            setText(this.menu_items[0], this._pad(value, 4));
        }
    }
    // pad a string with leading spaces
    _pad(number, length) {
        let str = '' + number;
        while (str.length < length) {
            str = ' ' + str;
        }
        return str;
    }
    create_text_items() {
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-big-status-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: 'MHz', style_class: this.extension._Style.get('sm-perc-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        return items;
    }
    create_menu_items() {
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-value')
            }),
            new St.Label({
                text: 'MHz',
                style_class: this.extension._Style.get('sm-label')
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        return items;
    }
}

const Mem = class SystemMonitor_Mem extends ElementBase {
    constructor(extension) {
        super(extension, {
            elt: 'memory',
            elt_short: 'mem',
            item_name: _('Memory'),
            color_name: ['program', 'buffer', 'cache']
        });
        this.max = 1;
        this.swap = 0;

        this.gtop = new GTop.glibtop_mem();
        this.mem = [0, 0, 0];

        GTop.glibtop_get_mem(this.gtop);
        this.total = Math.round(this.gtop.total / 1024 / 1024);
        let threshold = 4 * 1024; // In MiB
        this.useGiB = false;
        this._unitConversion = 1024 * 1024;
        this._decimals = 100;
        if (this.total > threshold) {
            this.useGiB = true;
            this._unitConversion *= 1024 / this._decimals;
        }

        this.tip_format();
        if (this.actor?.visible)
            this.update();
    }
    refresh() {
        GTop.glibtop_get_mem(this.gtop);
        if (this.useGiB) {
            this.mem[0] = Math.round(this.gtop.user / this._unitConversion);
            this.mem[0] /= this._decimals;
            this.mem[1] = Math.round(this.gtop.buffer / this._unitConversion);
            this.mem[1] /= this._decimals;
            this.mem[2] = Math.round(this.gtop.cached / this._unitConversion);
            this.mem[2] /= this._decimals;
            this.total = Math.round(this.gtop.total / this._unitConversion);
            this.total /= this._decimals;
        } else {
            this.mem[0] = Math.round(this.gtop.user / this._unitConversion);
            this.mem[1] = Math.round(this.gtop.buffer / this._unitConversion);
            this.mem[2] = Math.round(this.gtop.cached / this._unitConversion);
            this.total = Math.round(this.gtop.total / this._unitConversion);
        }
    }
    _pad(number) {
        const Locale = this.extension._Locale;
        if (this.useGiB) {
            if (number < 1) {
                // examples: 0.01, 0.10, 0.88
                return number.toLocaleString(Locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            }
            // examples: 5.85, 16.0, 128
            return number.toLocaleString(Locale, { minimumSignificantDigits: 3, maximumSignificantDigits: 3 });
        }

        return number.toLocaleString(Locale);
    }
    _apply() {
        if (this.total === 0) {
            // Two arrays, not one: `vals = tip_vals = [...]` made the chart read
            // the rounded tooltip percentages.
            this.vals = [0, 0, 0];
            this.tip_vals = [0, 0, 0];
        } else {
            for (let i = 0; i < 3; i++) {
                this.vals[i] = this.mem[i] / this.total;
                this.tip_vals[i] = Math.round(this.vals[i] * 100);
            }
        }
        setText(this.text_items[0], this.tip_vals[0].toString());
        setText(this.menu_items[0], this.tip_vals[0].toLocaleString(this.extension._Locale));
        if (this.extension._Style.get('') !== '-compact') {
            setText(this.menu_items[3], this._pad(this.mem[0]) +
                ' / ' + this._pad(this.total));
        } else {
            setText(this.menu_items[3], this._pad(this.mem[0]) +
                '/' + this._pad(this.total));
        }
    }
    create_text_items() {
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-status-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: '%', style_class: this.extension._Style.get('sm-perc-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        return items;
    }
    create_menu_items() {
        let unit = _('MiB');
        if (this.useGiB) {
            unit = _('GiB');
        }
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-value')
            }),
            new St.Label({
                text: '%',
                style_class: this.extension._Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-value')
            }),
            new St.Label({
                text: unit,
                style_class: this.extension._Style.get('sm-label')
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        this._applyFontSize(items[3]);
        this._applyFontSize(items[4], 1, -1);
        return items;
    }
}

const Net = class SystemMonitor_Net extends ElementBase {
    constructor(extension) {
        super(extension, {
            elt: 'net',
            item_name: _('Net'),
            color_name: ['down', 'downerrors', 'up', 'uperrors', 'collisions']
        });
        this.speed_in_bits = false;
        this.ifs = [];
        this.client = null;
        this.NMsigID = [];
        this._nmDevices = [];
        this._nmCancellable = new Gio.Cancellable();
        // NM is async (withNmClient); the /proc fallback below covers the gap.
        try {
            withNmClient((client) => {
                // destroyed before NetworkManager answered
                if (this._nmCancellable === null)
                    return;
                this.client = client;
                try {
                    for (const dev of client.get_devices())
                        this._watchNmDevice(dev);
                    // hot-plugged devices (USB tether, VPN, dock NIC) were
                    // never picked up before
                    this._nmClientIds = [
                        client.connect('device-added', (_c, dev) => {
                            this._watchNmDevice(dev);
                            this.update_iface_list();
                        }),
                        client.connect('device-removed', (_c, dev) => {
                            this._unwatchNmDevice(dev);
                            this.update_iface_list();
                        }),
                    ];
                } catch (e) {
                    console.error('Please install Network Manager Gobject Introspection Bindings: ' + e);
                }
                // keep the /proc list if NM reports nothing active yet, as
                // the old synchronous path did
                this.update_iface_list(true);
            });
        } catch (e) {
            console.error('system-monitor: NM client unavailable: ' + e);
        }

        if (!this.ifs.length)
            this._discoverProcIfacesAsync();
        this.gtop = new GTop.glibtop_netload();
        this.last = [0, 0, 0, 0, 0];
        this.usage = [0, 0, 0, 0, 0];
        this.kbits = [0, 0, 0, 0, 0];
        this.last_time = 0;
        this.tip_format([_('KiB/s'), '/s', _('KiB/s'), '/s', '/s']);
        this.update_units();
        this.extension._Schema.connect('changed::' + this.elt + '-speed-in-bits', this.update_units.bind(this));
        // The first refresh only records the counters. With last_time = 0 the
        // first rate was the average since boot.
        this._rebaseline = true;
        if (this.actor?.visible)
            this.update();
    }
    _discoverProcIfacesAsync() {
        const cancellable = this._nmCancellable;
        if (!cancellable || cancellable.is_cancelled())
            return;
        const devFile = Gio.File.new_for_path('/proc/net/dev');
        devFile.load_contents_async(cancellable, (_f, res) => {
            if (cancellable.is_cancelled() || this._disposed || this.ifs.length)
                return;
            try {
                const [ok, bytes] = devFile.load_contents_finish(res);
                if (!ok)
                    return;
                const net_lines = new TextDecoder().decode(bytes).split('\n');
                for (let i = 2; i < net_lines.length - 1; i++) {
                    const ifc = net_lines[i].replace(/^\s+/g, '').split(':')[0];
                    if (!ifc || ifc.indexOf('br') >= 0 || ifc === 'lo')
                        continue;
                    const opFile = Gio.File.new_for_path(`/sys/class/net/${ifc}/operstate`);
                    opFile.load_contents_async(cancellable, (_of, ores) => {
                        if (cancellable.is_cancelled() || this._disposed)
                            return;
                        try {
                            const [opOk, opBytes] = opFile.load_contents_finish(ores);
                            if (opOk && new TextDecoder().decode(opBytes).replace(/\s/g, '') === 'up' &&
                                !this.ifs.includes(ifc)) {
                                this.ifs.push(ifc);
                            }
                        } catch (_) {}
                    });
                }
            } catch (_) {}
        });
    }
    _watchNmDevice(dev) {
        if (this._nmDevices.includes(dev))
            return;
        this._nmDevices.push(dev);
        this.NMsigID.push(dev.connect('state-changed', () => this.update_iface_list()));
    }
    _unwatchNmDevice(dev) {
        const i = this._nmDevices.indexOf(dev);
        if (i < 0)
            return;
        // not dev.disconnect(): NM.Device has its own, which takes the network
        // device down and leaves the signal connected
        GObject.signal_handler_disconnect(dev, this.NMsigID[i]);
        this._nmDevices.splice(i, 1);
        this.NMsigID.splice(i, 1);
    }
    destroy(skipActor = false) {
        this._nmCancellable?.cancel();
        this._nmCancellable = null;
        if (this.client && this._nmClientIds) {
            for (const id of this._nmClientIds) {
                try {
                    this.client.disconnect(id);
                } catch (_) {}
            }
        }
        this._nmClientIds = null;
        for (const dev of [...this._nmDevices])
            this._unwatchNmDevice(dev);
        this.client = null;
        if (this._digitWidthSignalIds) {
            // these ids also sit in the applet's _schemaSignalIds, which
            // disable() drops before destroying the elements
            const schema = this.extension._Schema;
            for (const id of this._digitWidthSignalIds) {
                try {
                    if (schema && GObject.signal_handler_is_connected(schema, id))
                        schema.disconnect(id);
                } catch (_) {}
            }
            this._digitWidthSignalIds = null;
        }
        super.destroy(skipActor);
    }
    tipSubtitle() {
        return this.ifs.join(', ');
    }
    update_units() {
        this.speed_in_bits = this.extension._Schema.get_boolean(this.elt + '-speed-in-bits');
    }
    update_iface_list(keepIfEmpty = false) {
        if (!this.client)
            return;
        try {
            const up = this.client.get_devices()
                .filter(dev => dev.state === NetworkManager.DeviceState.ACTIVATED);
            // Loopback never leaves the machine and a tunnel's bytes pass the
            // real device too; with no real device up, the software ones count.
            let counted = up.filter(dev => !dev.is_software());
            if (!counted.length)
                counted = up.filter(dev => dev.get_device_type() !== NetworkManager.DeviceType.LOOPBACK);
            const ifs = counted.map(dev => dev.get_ip_iface() || dev.get_iface());
            if (keepIfEmpty && !ifs.length)
                return;
            if (ifs.join('|') !== this.ifs.join('|')) {
                this.ifs = ifs;
                // the byte counters of a different interface set are not
                // comparable with the previous sample
                this._rebaseline = true;
            }
        } catch (e) {
            console.error('Please install Network Manager Gobject Introspection Bindings');
        }
    }
    refresh() {
        let accum = [0, 0, 0, 0, 0];

        for (let ifn in this.ifs) {
            GTop.glibtop_get_netload(this.gtop, this.ifs[ifn]);
            accum[0] += this.gtop.bytes_in;
            accum[1] += this.gtop.errors_in;
            accum[2] += this.gtop.bytes_out;
            accum[3] += this.gtop.errors_out;
            accum[4] += this.gtop.collisions;
        }

        let time = GLib.get_monotonic_time() * 0.001024;
        if (this._rebaseline) {
            // keep showing the previous values for this one tick instead of
            // a bogus spike (or negative rate) that would rescale the graph
            this._rebaseline = false;
            this.last = accum;
            this.last_time = time;
            return;
        }
        let delta = time - this.last_time;
        if (delta > 0) {
            this.kbits = [];
            for (let i = 0; i < 5; i++) {
                // A counter that moved backwards (driver reload, interface
                // recreated) gives a negative rate for one tick: clamp it.
                // delta counts 1024 a second, which makes bytes KiB/s; errors
                // and collisions (1, 3, 4) are plain counts a second.
                const scale = i === 1 || i === 3 || i === 4 ? 1024 : 1;
                const rate = Math.max(0, accum[i] - this.last[i]) * scale / delta;
                this.usage[i] = Math.round(rate);
                // not from the whole KiB/s: that moves in steps of 8 kbit/s
                this.kbits[i] = Math.round(rate * 8.192);
                this.last[i] = accum[i];
                this.vals[i] = this.usage[i];
            }
        }
        this.last_time = time;
    }

    // pad a string with leading spaces
    _pad(number, length) {
        let str = '' + number;
        while (str.length < length) {
            str = ' ' + str;
        }
        return str;
    }

    // three digits; toPrecision() alone writes 1010 as 1.01e+3
    _three(number) {
        return number < 999.5 ? number.toPrecision(3) : Math.round(number).toString();
    }

    _apply() {
        const Style = this.extension._Style;
        // A copy: the unit conversion below rewrites tip_vals, and must not
        // rewrite the raw rates in usage[], which the next tick builds on.
        this.tip_vals = this.usage.slice();
        // Each target gets its own string: the digit-mode label takes the
        // compact unit from the style manager, the menu and tooltip take the
        // long name. setText skips the writes when the text has not changed.
        if (this.speed_in_bits) {
            this.tip_vals[0] = this.kbits[0];
            this.tip_vals[2] = this.kbits[2];
            if (this.tip_vals[0] < 1000) {
                setText(this.text_items[2], Style.netunits_kbits());
                setText(this.menu_items[1], _('kbit/s'));
                this._setTipUnit(0, _('kbit/s'));
            } else if (this.tip_vals[0] < 1000000) {
                setText(this.text_items[2], Style.netunits_mbits());
                setText(this.menu_items[1], _('Mbit/s'));
                this._setTipUnit(0, _('Mbit/s'));
                this.tip_vals[0] = this._three(this.tip_vals[0] / 1000);
            } else {
                setText(this.text_items[2], Style.netunits_gbits());
                setText(this.menu_items[1], _('Gbit/s'));
                this._setTipUnit(0, _('Gbit/s'));
                this.tip_vals[0] = this._three(this.tip_vals[0] / 1000000);
            }
            if (this.tip_vals[2] < 1000) {
                setText(this.text_items[5], Style.netunits_kbits());
                setText(this.menu_items[4], _('kbit/s'));
                this._setTipUnit(2, _('kbit/s'));
            } else if (this.tip_vals[2] < 1000000) {
                setText(this.text_items[5], Style.netunits_mbits());
                setText(this.menu_items[4], _('Mbit/s'));
                this._setTipUnit(2, _('Mbit/s'));
                this.tip_vals[2] = this._three(this.tip_vals[2] / 1000);
            } else {
                setText(this.text_items[5], Style.netunits_gbits());
                setText(this.menu_items[4], _('Gbit/s'));
                this._setTipUnit(2, _('Gbit/s'));
                this.tip_vals[2] = this._three(this.tip_vals[2] / 1000000);
            }
        } else {
            if (this.tip_vals[0] < 1024) {
                setText(this.text_items[2], Style.netunits_kbytes());
                setText(this.menu_items[1], _('KiB/s'));
                this._setTipUnit(0, _('KiB/s'));
            } else if (this.tip_vals[0] < 1048576) {
                setText(this.text_items[2], Style.netunits_mbytes());
                setText(this.menu_items[1], _('MiB/s'));
                this._setTipUnit(0, _('MiB/s'));
                this.tip_vals[0] = this._three(this.tip_vals[0] / 1024);
            } else {
                setText(this.text_items[2], Style.netunits_gbytes());
                setText(this.menu_items[1], _('GiB/s'));
                this._setTipUnit(0, _('GiB/s'));
                this.tip_vals[0] = this._three(this.tip_vals[0] / 1048576);
            }
            if (this.tip_vals[2] < 1024) {
                setText(this.text_items[5], Style.netunits_kbytes());
                setText(this.menu_items[4], _('KiB/s'));
                this._setTipUnit(2, _('KiB/s'));
            } else if (this.tip_vals[2] < 1048576) {
                setText(this.text_items[5], Style.netunits_mbytes());
                setText(this.menu_items[4], _('MiB/s'));
                this._setTipUnit(2, _('MiB/s'));
                this.tip_vals[2] = this._three(this.tip_vals[2] / 1024);
            } else {
                setText(this.text_items[5], Style.netunits_gbytes());
                setText(this.menu_items[4], _('GiB/s'));
                this._setTipUnit(2, _('GiB/s'));
                this.tip_vals[2] = this._three(this.tip_vals[2] / 1048576);
            }
        }

        if (Style.get('') !== '-compact') {
            setText(this.menu_items[0], this.tip_vals[0].toString());
            setText(this.text_items[1], this.tip_vals[0].toString());
            setText(this.menu_items[3], this.tip_vals[2].toString());
            setText(this.text_items[4], this.tip_vals[2].toString());
        } else {
            setText(this.menu_items[0], this._pad(this.tip_vals[0].toString(), 4));
            setText(this.text_items[1], this._pad(this.tip_vals[0].toString(), 4));
            setText(this.menu_items[3], this._pad(this.tip_vals[2].toString(), 4));
            setText(this.text_items[4], this._pad(this.tip_vals[2].toString(), 4));
        }
    }
    create_text_items() {
        const Style = this.extension._Style;
        const IconSize = this.extension._IconSize;
        const MyIconScale = 1.3 * Style.iconsize();
        const items = [
            new St.Icon({
                icon_size: IconSize * MyIconScale,
                icon_name: 'go-down-symbolic',
                style_class: 'sm-net-unit-icon-down'
            }),
            new St.Label({
                text: '',
                style_class: Style.get('sm-net-value'),
                style: 'min-width: 80px; text-align: right;',
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: _('KiB/s'),
                style_class: Style.get('sm-net-unit-label'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Icon({
                icon_size: IconSize * MyIconScale,
                icon_name: 'go-up-symbolic',
                style_class: 'sm-net-unit-icon-up'
            }),
            new St.Label({
                text: '',
                style_class: Style.get('sm-net-value'),
                style: 'min-width: 80px; text-align: right;',
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: _('KiB/s'),
                style_class: Style.get('sm-net-unit-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[1]);
        this._applyFontSize(items[2], 1, -1);
        this._applyFontSize(items[4]);
        this._applyFontSize(items[5], 1, -1);

        // _applyFontSize replaces the inline style, so the width is set here
        // instead, after the font is applied
        this._digitValueLabels = [items[1], items[4]];
        this._digitUnitLabels = [items[2], items[5]];
        this._applyDigitWidths();
        if (!this._digitWidthSignalIds) {
            this._digitWidthSignalIds = ['net-digit-value-width', 'net-digit-unit-width'].map(key =>
                this.extension._Schema.connect(`changed::${key}`, () => this._applyDigitWidths()));
        }
        return items;
    }
    /**
     * Fixed widths for the digit-mode labels so the text does not shift when
     * the number or unit changes. 0 in the settings restores automatic width.
     */
    _applyDigitWidths() {
        const Schema = this.extension._Schema;
        const valueWidth = Schema.get_int('net-digit-value-width');
        const unitWidth = Schema.get_int('net-digit-unit-width');
        for (const lbl of this._digitValueLabels ?? []) {
            lbl.x_align = Clutter.ActorAlign.END;
            setFixedWidth(lbl, valueWidth);
        }
        for (const lbl of this._digitUnitLabels ?? []) {
            lbl.x_align = Clutter.ActorAlign.START;
            setFixedWidth(lbl, unitWidth);
        }
    }
    create_menu_items() {
        const Style = this.extension._Style;
        const items = [
            new St.Label({
                text: '',
                style_class: Style.get('sm-value')
            }),
            new St.Label({
                text: _('KiB/s'),
                style_class: Style.get('sm-label')
            }),
            new St.Label({
                text: _(' ↓'),
                style_class: Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: Style.get('sm-value')
            }),
            new St.Label({
                text: _(' KiB/s'),
                style_class: Style.get('sm-label')
            }),
            new St.Label({
                text: _(' ↑'),
                style_class: Style.get('sm-label')
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        this._applyFontSize(items[3]);
        this._applyFontSize(items[4], 1, -1);
        return items;
    }
}

const Swap = class SystemMonitor_Swap extends ElementBase {
    constructor(extension) {
        super(extension, {
            elt: 'swap',
            item_name: _('Swap'),
            color_name: ['used']
        });
        this.max = 1;
        this.swap = 0;
        this.gtop = new GTop.glibtop_swap();

        GTop.glibtop_get_swap(this.gtop);
        this.total = Math.round(this.gtop.total / 1024 / 1024);
        let threshold = 4 * 1024; // In MiB
        this.useGiB = false;
        this._unitConversion = 1024 * 1024;
        this._decimals = 100;
        if (this.total > threshold) {
            this.useGiB = true;
            this._unitConversion *= 1024 / this._decimals;
        }

        this.tip_format();
        if (this.actor?.visible)
            this.update();
    }
    refresh() {
        GTop.glibtop_get_swap(this.gtop);
        if (this.useGiB) {
            this.swap = Math.round(this.gtop.used / this._unitConversion);
            this.swap /= this._decimals;
            this.total = Math.round(this.gtop.total / this._unitConversion);
            this.total /= this._decimals;
        } else {
            this.swap = Math.round(this.gtop.used / this._unitConversion);
            this.total = Math.round(this.gtop.total / this._unitConversion);
        }
    }
    _pad(number) {
        if (this.useGiB) {
            if (number < 1) {
                // examples: 0.01, 0.10, 0.88
                return number.toLocaleString(this.extension._Locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            }
            // examples: 5.85, 16.0, 128
            return number.toLocaleString(this.extension._Locale, { minimumSignificantDigits: 3, maximumSignificantDigits: 3 });
        }

        return number.toLocaleString(this.extension._Locale);
    }
    _apply() {
        if (this.total === 0) {
            this.vals = [0];
            this.tip_vals = [0];
        } else {
            this.vals[0] = this.swap / this.total;
            this.tip_vals[0] = Math.round(this.vals[0] * 100);
        }
        setText(this.text_items[0], this.tip_vals[0].toString());
        setText(this.menu_items[0], this.tip_vals[0].toString());
        if (this.extension._Style.get('') !== '-compact') {
            setText(this.menu_items[3], this._pad(this.swap) +
                ' / ' + this._pad(this.total));
        } else {
            setText(this.menu_items[3], this._pad(this.swap) +
                '/' + this._pad(this.total));
        }
    }

    create_text_items() {
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-status-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: '%',
                style_class: this.extension._Style.get('sm-perc-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        return items;
    }
    create_menu_items() {
        let unit = 'MiB';
        if (this.useGiB) {
            unit = 'GiB';
        }
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-value')
            }),
            new St.Label({
                text: '%',
                style_class: this.extension._Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-value')
            }),
            new St.Label({
                text: _(unit),
                style_class: this.extension._Style.get('sm-label')
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        this._applyFontSize(items[3]);
        this._applyFontSize(items[4], 1, -1);
        return items;
    }
}

const Thermal = class SystemMonitor_Thermal extends ElementBase {
    constructor(extension) {
        super(extension, {
            elt: 'thermal',
            elt_short: 'thrm',
            item_name: _('Thermal'),
            color_name: ['tz0']
        });
        this.menu_rows = 2;
        this.max = 100;
        this.sensors = check_sensors("temp");

        this.item_name = _('Thermal');
        this.temperature = '-- ';
        this.fahrenheit_unit = extension._Schema.get_boolean(this.elt + '-fahrenheit-unit');
        this.display_error = true;
        this.tip_format(this.temperature_symbol());

        this.menu_sensors = [];
        this.menu_labels = ['', '', '', ''];
        this.menu_temps = ['--', '--', '--', '--'];
        // in-flight flags for the async sysfs reads, keyed by slot
        this._busy = {};

        const Schema = extension._Schema;
        Schema.connect('changed::' + this.elt + '-sensor-label', this.refresh.bind(this));
        for (let i = 1; i <= 4; i++) {
            const key = this.elt + '-menu-sensor-label-' + i;
            Schema.connect('changed::' + key, this.refresh.bind(this));
        }

        if (this.actor?.visible)
            this.update();
    }
    refresh() {
        if (this.sensors === undefined || Object.keys(this.sensors).length === 0) {
            return;
        }
        const Schema = this.extension._Schema;

        const configured = Schema.get_string(this.elt + '-sensor-label');
        const label = configured || pickDefaultSensor(this.sensors, 'temp') || '';
        let sfile = label ? this.sensors[label] : undefined;
        if (sfile === undefined && !this._rescanned) {
            // the cached scan may predate this chip's driver: rescan async
            this._rescanned = true;
            prefetch_sensors(['temp'], null).then(() => {
                if (!this.extension?._disposed)
                    this.sensors = check_sensors('temp');
            }).catch(() => {});
        }
        if (sfile === undefined) {
            // Never write the setting from the poll path. Hardware labels do
            // change between kernels, but a silent switch overwrote the user's
            // choice for good, and a sensor that loads later would never be
            // picked back up. Show "--" and say so once per label.
            this.temperature = '-- ';
            if (configured && this._missingLabel !== configured) {
                this._missingLabel = configured;
                const validLabels = Object.keys(this.sensors).join(', ');
                sm_log(`Thermal sensor "${configured}" not found; showing "--" ` +
                    `(valid choices: ${validLabels}). Pick one in preferences.`, 'warn');
            }
            return;
        }
        this._missingLabel = null;
        if (!try_read_int_file_once(this._busy, 'temp', sfile, value => this.temperature = Math.round(value / 1000)) &&
            this.display_error) {
            sm_log(`Error reading thermal sensor file: ${sfile}`, 'error');
            this.display_error = false;
        }

        const autoMenu = pickMenuSensors(this.sensors, 'temp', 4);
        const allMenuEmpty = [1, 2, 3, 4].every(i => !Schema.get_string(this.elt + '-menu-sensor-label-' + i));
        this.menu_sensors = [];
        this.menu_labels = [];
        for (let i = 1; i <= 4; i++) {
            const key = this.elt + '-menu-sensor-label-' + i;
            const ml = Schema.get_string(key) || (allMenuEmpty ? (autoMenu[i - 1] ?? '') : '');
            const mf = ml ? this.sensors[ml] : undefined;
            this.menu_labels.push(ml);
            this.menu_sensors.push(mf || null);
        }

        // The extra sensors are only shown in the open menu; read them then,
        // plus once so the menu never opens on empty values.
        if (this.extension?._menuIsOpen || !this._menuTempsRead) {
            this._menuTempsRead = true;
            this.read_menu_temps();
        }

        this.fahrenheit_unit = Schema.get_boolean(this.elt + '-fahrenheit-unit');
    }
    read_menu_temps() {
        for (let i = 0; i < 4; i++) {
            const sfile = this.menu_sensors[i];
            if (!sfile) {
                this.menu_temps[i] = '--';
                continue;
            }
            const idx = i;
            try_read_int_file_once(this._busy, 'menu' + idx, sfile, value => {
                this.menu_temps[idx] = Math.round(value / 1000);
            });
        }
    }
    _apply() {
        const text = this.temperature_text();
        setText(this.text_items[0], text);
        this.temp_over_threshold = this.temperature > this.extension._Schema.get_int('thermal-threshold');
        // a missing reading plots as 0; the string '-- ' would break the chart's sum
        this.vals = [Number.isFinite(this.temperature) ? this.temperature : 0];
        this.tip_vals[0] = text;
        const sym = this.temperature_symbol();
        setText(this.text_items[1], sym);
        this._setTipUnit(0, _(sym));

        const Schema = this.extension._Schema;
        for (let i = 0; i < 4; i++) {
            const t = this.menu_temps[i];
            const val = typeof t === 'number' ? this.temperature_text(t) : '--';
            const fullLabel = this.menu_labels?.[i] || Schema.get_string(this.elt + '-menu-sensor-label-' + (i + 1));
            const sn = this._short_name(fullLabel);

            if (this.menu_item_labels && this.menu_item_labels[i]) {
                setText(this.menu_item_labels[i], sn ? sn + ': ' + val : '--');
            }
            if (this.menu_item_symbols && this.menu_item_symbols[i]) {
                setText(this.menu_item_symbols[i], typeof t === 'number' ? sym : '');
            }
        }
    }
    _short_name(fullLabel) {
        if (!fullLabel) return '';
        const parts = fullLabel.split(' - ');
        const last = parts[parts.length - 1];
        return last.length > 12 ? last.substring(0, 10) + '..' : last;
    }
    create_text_items() {
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-status-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: this.temperature_symbol(),
                style_class: this.extension._Style.get('sm-temp-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        return items;
    }
    create_menu_items() {
        const Style = this.extension._Style;
        const items = [];
        this.menu_item_labels = [];
        this.menu_item_symbols = [];

        const create_cell = () => {
            const valLabel = new St.Label({
                text: '',
                style_class: Style.get('sm-value')
            });
            this._applyFontSize(valLabel);

            const symLabel = new St.Label({
                text: '',
                style_class: Style.get('sm-label')
            });
            this._applyFontSize(symLabel, 1, -1);

            this.menu_item_labels.push(valLabel);
            this.menu_item_symbols.push(symLabel);

            return [valLabel, symLabel];
        };

        // Row 0
        let [v0, s0] = create_cell();
        let spacer0 = new St.Label({ text: '', style_class: Style.get('sm-label') });
        let [v1, s1] = create_cell();
        items.push(v0, s0, spacer0, v1, s1);

        // Row 1
        let [v2, s2] = create_cell();
        let spacer1 = new St.Label({ text: '', style_class: Style.get('sm-label') });
        let [v3, s3] = create_cell();
        items.push(v2, s2, spacer1, v3, s3);

        return items;
    }
    temperature_text(t) {
        let temperature = t !== undefined ? t : this.temperature;
        if (temperature === '-- ') temperature = '--';
        if (this.fahrenheit_unit && typeof temperature === 'number') {
            temperature = Math.round(temperature * 1.8 + 32);
        }
        return temperature.toString();
    }
    temperature_symbol() {
        return this.fahrenheit_unit ? '°F' : '°C';
    }
}

const Fan = class SystemMonitor_Fan extends ElementBase {
    constructor(extension) {
        super(extension, {
            elt: 'fan',
            item_name: _('Fan'),
            color_name: ['fan0']
        });
        this.sensors = check_sensors("fan");
        this.rpm = '--';
        this.display_error = true;
        this.tip_format(_('rpm'));

        this.menu_rpms = [-1, -1];
        this.menu_labels = ['', ''];
        this._busy = {};

        const Schema = extension._Schema;
        Schema.connect('changed::' + this.elt + '-sensor-label', this.refresh.bind(this));
        Schema.connect('changed::' + this.elt + '-menu-sensor-label-1', this.refresh.bind(this));
        Schema.connect('changed::' + this.elt + '-menu-sensor-label-2', this.refresh.bind(this));
        if (this.actor?.visible)
            this.update();
    }
    refresh() {
        if (this.sensors === undefined || Object.keys(this.sensors).length === 0) {
            return;
        }
        const Schema = this.extension._Schema;

        const configured = Schema.get_string(this.elt + '-sensor-label');
        const label = configured || pickDefaultSensor(this.sensors, 'fan') || '';
        let sfile = label ? this.sensors[label] : undefined;
        if (sfile === undefined && !this._rescanned) {
            // the cached scan may predate this chip's driver: rescan async
            this._rescanned = true;
            prefetch_sensors(['fan'], null).then(() => {
                if (!this.extension?._disposed)
                    this.sensors = check_sensors('fan');
            }).catch(() => {});
        }
        if (sfile === undefined) {
            // Same rule as Thermal: never rewrite the setting from the poll
            // path. Show "--" and report once per label.
            this.rpm = '--';
            if (configured && this._missingLabel !== configured) {
                this._missingLabel = configured;
                const validLabels = Object.keys(this.sensors).join(', ');
                sm_log(`Fan sensor "${configured}" not found; showing "--" (valid choices: ${validLabels})`, 'warn');
            }
            return;
        }
        this._missingLabel = null;
        if (!try_read_int_file_once(this._busy, 'rpm', sfile, value => this.rpm = value) && this.display_error) {
            sm_log(`Error reading fan sensor file: ${sfile}`, 'error');
            this.display_error = false;
        }
        // The limits belong to the sensor file, so read them once per file
        // rather than on every tick.
        if (sfile !== this._limitsFile) {
            this._limitsFile = sfile;
            try_read_int_file(sfile.replace(/_input$/, '_min'), value => this.min = value);
            try_read_int_file(sfile.replace(/_input$/, '_max'), value => this.max = value);
        }

        if (this.extension?._menuIsOpen || !this._menuFansRead) {
            this._menuFansRead = true;
            const autoMenu = pickMenuSensors(this.sensors, 'fan', 2);
            const allMenuEmpty = [1, 2].every(i => !Schema.get_string(this.elt + '-menu-sensor-label-' + i));
            this.menu_labels = [];
            for (let i = 1; i <= 2; i++) {
                const key = this.elt + '-menu-sensor-label-' + i;
                const ml = Schema.get_string(key) || (allMenuEmpty ? (autoMenu[i - 1] ?? '') : '');
                this.menu_labels.push(ml);
                const mf = ml ? this.sensors[ml] : undefined;
                if (mf) {
                    const idx = i - 1;
                    try_read_int_file_once(this._busy, 'menu' + idx, mf, value => {
                        this.menu_rpms[idx] = value;
                    });
                } else {
                    this.menu_rpms[i - 1] = -1;
                }
            }
        }
    }
    _apply() {
        const known = Number.isFinite(this.rpm);
        const text = known ? this.rpm.toString() : '--';
        setText(this.text_items[0], text);
        // a missing reading plots as 0, never as the string '--'
        this.vals = [known ? this.rpm : 0];
        this.tip_vals[0] = text;

        const Schema = this.extension._Schema;
        for (let i = 0; i < 2; i++) {
            const rpm = this.menu_rpms[i];
            const val = rpm >= 0 ? rpm.toString() : '--';
            const fullLabel = this.menu_labels?.[i] || Schema.get_string(this.elt + '-menu-sensor-label-' + (i + 1));
            const sn = fullLabel ? this._short_name(fullLabel) : '';

            if (this.menu_item_labels && this.menu_item_labels[i]) {
                setText(this.menu_item_labels[i], sn ? sn + ': ' + val : '--');
            }
            if (this.menu_item_symbols && this.menu_item_symbols[i]) {
                setText(this.menu_item_symbols[i], rpm >= 0 ? _('rpm') : '');
            }
        }
    }
    _short_name(fullLabel) {
        if (!fullLabel) return '';
        const parts = fullLabel.split(' - ');
        const last = parts[parts.length - 1];
        return last.length > 12 ? last.substring(0, 10) + '..' : last;
    }
    create_text_items() {
        const items = [
            new St.Label({
                text: '',
                style_class: this.extension._Style.get('sm-status-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: _('rpm'), style_class: this.extension._Style.get('sm-unit-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        return items;
    }
    create_menu_items() {
        const Style = this.extension._Style;
        const items = [];
        this.menu_item_labels = [];
        this.menu_item_symbols = [];

        const create_cell = () => {
            const valLabel = new St.Label({
                text: '',
                style_class: Style.get('sm-value')
            });
            this._applyFontSize(valLabel);

            const symLabel = new St.Label({
                text: '',
                style_class: Style.get('sm-label')
            });
            this._applyFontSize(symLabel, 1, -1);

            this.menu_item_labels.push(valLabel);
            this.menu_item_symbols.push(symLabel);

            return [valLabel, symLabel];
        };

        let [v0, s0] = create_cell();
        let spacer = new St.Label({ text: '', style_class: Style.get('sm-label') });
        let [v1, s1] = create_cell();
        items.push(v0, s0, spacer, v1, s1);

        return items;
    }
}

// When no GPU tool answers, the probe chain (nvidia-smi, lsmod, glxinfo) is
// not run again until this much time has passed.
const GPU_RETRY_US = 60 * 1000000;
// A failed direct nvidia-smi call (driver busy, GPU waking up) is retried
// after this long, instead of re-running the whole probe chain next tick.
const GPU_NVIDIA_RETRY_US = 10 * 1000000;
// glxinfo creates a GL context on every run (slow, wakes a dGPU) and only
// reports vRAM, so the glx backend is read at most this often.
const GPU_GLX_INTERVAL_US = 30 * 1000000;

let _cachedGpuBackend = undefined;
let _cachedNvRuntimeStatus = undefined;
// One gpu_reader.sh process answers every refresh (gpuReader.js says why).
// It outlives the Gpu element across a lock: the suite is disabled while the
// screen is locked and rebuilt on unlock, and the idle reader keeps a spawn
// out of every unlock. Any other teardown ends it.
let _gpuReader = null;
// A request still unanswered after this long means a wedged reader (the
// script already stops nvidia-smi after 15 s): end it, a later tick starts
// a new one.
const GPU_READER_STUCK_US = 30 * 1000000;

const Gpu = class SystemMonitor_Gpu extends ElementBase {
    constructor(extension) {
        super(extension, {
            elt: 'gpu',
            item_name: _('GPU'),
            color_name: ['used', 'memory']
        });
        this.max = 100;

        this.item_name = _('GPU');
        this.mem = 0;
        this.total = 0;
        // 'nvidia' | 'amdgpu' | 'glx', set by the first script run that answers.
        // undefined means probe again on the next refresh.
        this._gpuBackend = _cachedGpuBackend;
        this._gpuRetryAt = 0;
        this.tip_format();
        // The first refresh may spawn the reader (login, or after the reader
        // ended); run it after the panel is built instead of inside the
        // enable() burst.
        this._firstUpdateId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._firstUpdateId = 0;
            if (!this._gpuDestroyed)
                this.update();
            return GLib.SOURCE_REMOVE;
        });
        // a parent cascade destroys the actor without calling destroy()
        this.actor.connect('destroy', () => this._gpuTeardown());
    }
    _unit(total) {
        this.total = total;
        let threshold = 4 * 1024; // In MiB
        this.useGiB = false;
        this._unitConversion = 1;
        this._decimals = 100;
        if (this.total > threshold) {
            this.useGiB = true;
            this._unitConversion *= 1024 / this._decimals;
        }
    }
    destroy(skipActor = false) {
        this._gpuTeardown();
        super.destroy(skipActor);
    }
    // destroy() and a parent cascade (the actor's 'destroy') both end here.
    _gpuTeardown() {
        if (this._gpuDestroyed)
            return;
        this._gpuDestroyed = true;
        if (this._firstUpdateId) {
            GLib.source_remove(this._firstUpdateId);
            this._firstUpdateId = 0;
        }
        this._gpuCancellable?.cancel();
        this._gpuCancellable = null;
        // A lock tears the suite down and the unlock builds it again: the
        // idle reader waits for the new element, so the unlock spawns
        // nothing. Any other teardown (disable, logout) ends it.
        let locking = true;
        try {
            locking = Boolean(Main.sessionMode?.isLocked) || isLockAnimating();
        } catch (_e) {
            locking = false;
        }
        if (!locking) {
            _gpuReader?.close();
            _gpuReader = null;
        }
    }
    _gpuScriptDir() {
        return this.extension.dir
            ? this.extension.dir.get_child('subsystems').get_child('system-monitor').get_path()
            : (this.extension.path + '/subsystems/system-monitor');
    }
    refresh() {
        // The reader answers asynchronously, so a slow nvidia-smi (driver
        // wake-up, GPU in D3) never blocks the shell, and it takes one
        // request at a time: a request is never stacked on a running one.
        if (this._gpuDestroyed)
            return;
        this._gpuCancellable ??= new Gio.Cancellable();
        // A runtime-suspended NVIDIA dGPU (hybrid laptop, nothing rendering
        // on it) is idle by definition. Running nvidia-smi every refresh
        // would wake it from D3 and keep it awake (battery + heat + fans).
        // Reading sysfs power state does not wake the device.
        this._pollNvidiaSuspendedAsync();
        if (this._nvSuspendedCached) {
            this.percentage = 0;
            this.mem = 0;
            return;
        }
        // Nothing answered recently: wait before probing again, rather than
        // running bash + lsmod + glxinfo on every tick of a machine with no GPU tool.
        const now = GLib.get_monotonic_time();
        if (this._gpuBackend === undefined && now < this._gpuRetryAt)
            return;
        if (this._gpuBackend === 'glx' && now < (this._glxNextAt ?? 0))
            return; // keep the last vRAM reading

        if (_gpuReader && !_gpuReader.alive)
            _gpuReader = null;
        const reader = _gpuReader;
        if (reader?.busySince) {
            // An answer is still due: this element's last request, or the
            // one of the element a lock destroyed. The script stops a wedged
            // nvidia-smi after 15 s; past this the reader itself hangs: end
            // it (an own request then fails over), a later tick starts anew.
            if (now - reader.busySince > GPU_READER_STUCK_US) {
                reader.close();
                if (_gpuReader === reader)
                    _gpuReader = null;
            }
            return;
        }
        // Known backend: only that one runs (nvidia-smi directly, no bash
        // and no probing); unknown: the script probes every backend.
        const mode = this._gpuBackend ?? 'probe';
        try {
            // The only spawn: once per session, or after the reader ended.
            _gpuReader ??= new GpuReader(this._gpuScriptDir() + '/gpu_reader.sh');
            const sent = _gpuReader.request(mode, (output, ok) => this._handleOutput(mode, output, ok));
            if (sent && mode === 'glx')
                this._glxNextAt = now + GPU_GLX_INTERVAL_US;
        } catch (err) {
            _gpuReader?.close();
            _gpuReader = null;
            // a reader that cannot start would fail on every tick: probe again later instead
            this._gpuBackend = undefined;
            _cachedGpuBackend = undefined;
            this._gpuRetryAt = GLib.get_monotonic_time() + GPU_RETRY_US;
            console.error(err.message);
        }
    }
    _nvidiaSuspended() {
        return !!this._nvSuspendedCached;
    }
    _pollNvidiaSuspendedAsync() {
        if (this._nvStatusInFlight || this._nvStatusProbing)
            return;
        if (_cachedNvRuntimeStatus === undefined) {
            _cachedNvRuntimeStatus = null;
            this._nvStatusProbing = true;
            const dir = Gio.File.new_for_path('/sys/bus/pci/drivers/nvidia');
            dir.enumerate_children_async('standard::name', Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_LOW, this._gpuCancellable ?? null, (src, res) => {
                    this._nvStatusProbing = false;
                    try {
                        const en = src.enumerate_children_finish(res);
                        let info;
                        while ((info = en.next_file(null)) !== null) {
                            const name = info.get_name();
                            if (/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(name)) {
                                _cachedNvRuntimeStatus = dir.get_child(name).get_child('power').get_child('runtime_status');
                                break;
                            }
                        }
                        en.close(null);
                        if (_cachedNvRuntimeStatus)
                            this._pollNvidiaSuspendedAsync();
                    } catch (e) {
                        if (this._gpuDestroyed || e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            _cachedNvRuntimeStatus = undefined;
                    }
                });
            return;
        }
        if (!_cachedNvRuntimeStatus)
            return;
        this._nvStatusInFlight = true;
        _cachedNvRuntimeStatus.load_contents_async(this._gpuCancellable ?? null, (src, res) => {
            this._nvStatusInFlight = false;
            try {
                const [, bytes] = src.load_contents_finish(res);
                this._nvSuspendedCached = parse_bytearray(bytes).trim() === 'suspended';
            } catch (_e) {
                this._nvSuspendedCached = false;
            }
        });
    }
    // output: the command's stdout, or null when the reader ended before
    // answering (killed, or ended by close()); succeeded: exit status 0.
    _handleOutput(mode, output, succeeded) {
        if (this._gpuDestroyed)
            return;
        if (output === null)
            console.warn('[system-monitor] GPU reader ended before answering');
        output = output ?? '';

        if (mode === 'nvidia') {
            // Direct nvidia-smi prints "total, used, utilization". On failure
            // go back to the script, which probes every backend again.
            const values = output.trim().split(/\s*,\s*/);
            if (succeeded && values.length === 3) {
                this._readTemperature(values.join('\n'));
            } else {
                this._gpuBackend = undefined;
                _cachedGpuBackend = undefined;
                this._gpuRetryAt = GLib.get_monotonic_time() + GPU_NVIDIA_RETRY_US;
            }
            return;
        }

        // The script's last line names the backend that answered.
        const lines = output.trim().split('\n');
        const tag = lines[lines.length - 1];
        const accepted = mode === 'probe' ? ['nvidia', 'amdgpu', 'glx'] : [mode];
        if (succeeded && accepted.includes(tag)) {
            if (tag === 'glx' && this._gpuBackend !== 'glx')
                this._glxNextAt = GLib.get_monotonic_time() + GPU_GLX_INTERVAL_US;
            this._gpuBackend = tag;
            _cachedGpuBackend = tag;
        } else {
            // Nothing answered: wait before probing again, instead of running the
            // whole chain on every tick.
            this._gpuBackend = undefined;
            _cachedGpuBackend = undefined;
            this._gpuRetryAt = GLib.get_monotonic_time() + GPU_RETRY_US;
        }
        this._readTemperature(output);
    }
    _sanitizeUsageValue(val) {
        val = parseInt(val);
        if (isNaN(val)) {
            val = 0
        }
        return val;
    }
    _readTemperature(procOutput) {
        let usage = procOutput.split('\n');
        let memTotal = this._sanitizeUsageValue(usage[0]);
        let memUsed = this._sanitizeUsageValue(usage[1]);
        this.percentage = this._sanitizeUsageValue(usage[2]);
        if (typeof this.useGiB === 'undefined') {
            this._unit(memTotal);
            this._update_unit();
        }

        if (this.useGiB) {
            this.mem = Math.round(memUsed / this._unitConversion);
            this.mem /= this._decimals;
            this.total = Math.round(memTotal / this._unitConversion);
            this.total /= this._decimals;
        } else {
            this.mem = Math.round(memUsed / this._unitConversion);
            this.total = Math.round(memTotal / this._unitConversion);
        }
    }
    _pad(number) {
        if (this.useGiB) {
            if (number < 1) {
                // examples: 0.01, 0.10, 0.88
                return number.toFixed(2);
            }
            // examples: 5.85, 16.0, 128
            return number.toPrecision(3);
        }

        return number;
    }
    _update_unit() {
        let unit = _('MiB');
        if (this.useGiB) {
            unit = _('GiB');
        }
        setText(this.menu_items[4], unit);
    }
    _apply() {
        const Style = this.extension._Style;
        const Locale = this.extension._Locale;
        const unit = this.useGiB ? _('GiB') : _('MiB');
        this._setTipUnit(1, this.total ? "/ " + this.total + " " + unit : '');
        if (this.total === 0) {
            this.vals = [0, 0];
            this.tip_vals = [0, '--'];
        } else {
            // we subtract percentage from memory because we do not want memory to be
            // "accumulated" in the chart with utilization; these two measures should be
            // independent
            this.vals = [this.percentage, this.mem / this.total * 100 - this.percentage];
            this.tip_vals = [Math.round(this.vals[0]), this.mem];
        }
        // No answer (yet), or glxinfo, which knows no usage: 0 % would read as an
        // idle GPU. A suspended one is idle.
        if (!this._nvSuspendedCached && (this.total === 0 || this._gpuBackend === 'glx'))
            this.tip_vals[0] = '--';
        setText(this.text_items[0], this.tip_vals[0].toString());
        setText(this.menu_items[0], this.tip_vals[0].toLocaleString(Locale));

        const memText = this.total === 0 ? '--' : Style.get('') !== '-compact'
            ? this._pad(this.mem).toLocaleString(Locale) + '  /  ' + this._pad(this.total).toLocaleString(Locale)
            : this._pad(this.mem).toLocaleString(Locale) + '/' + this._pad(this.total).toLocaleString(Locale);
        setText(this.menu_items[3], memText);
    }
    create_text_items() {
        const Style = this.extension._Style;
        const items = [
            new St.Label({
                text: '',
                style_class: Style.get('sm-status-value'),
                y_align: Clutter.ActorAlign.CENTER
            }),
            new St.Label({
                text: '%',
                style_class: Style.get('sm-perc-label'),
                y_align: Clutter.ActorAlign.CENTER
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        return items;
    }
    create_menu_items() {
        const Style = this.extension._Style;
        let unit = _('MiB');
        if (this.useGiB) {
            unit = _('GiB');
        }
        const items = [
            new St.Label({
                text: '',
                style_class: Style.get('sm-value')
            }),
            new St.Label({
                text: '%',
                style_class: Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: Style.get('sm-label')
            }),
            new St.Label({
                text: '',
                style_class: Style.get('sm-value')
            }),
            new St.Label({
                text: unit,
                style_class: Style.get('sm-label')
            })
        ];
        this._applyFontSize(items[0]);
        this._applyFontSize(items[1], 1, -1);
        this._applyFontSize(items[3]);
        this._applyFontSize(items[4], 1, -1);
        return items;
    }
}

const Icon = class SystemMonitor_Icon {
    constructor(extension) {
        this.extension = extension;
        this._disposed = false;
        this.actor = new St.Icon({
            icon_name: 'org.gnome.SystemMonitor-symbolic',
            style_class: 'system-status-icon'
        });
        this.actor.connect('destroy', () => {
            this._disposed = true;
        });
        this.actor.visible = this.extension._Schema.get_boolean('icon-display');
        this.extension._Schema.connect(
            'changed::icon-display',
            () => {
                if (!this._disposed)
                    this.actor.visible = this.extension._Schema.get_boolean('icon-display');
            }
        );
    }
}

export default class SystemMonitorExtension extends Extension {
    openSystemMonitor() {
        const _appSys = Shell.AppSystem.get_default();
        const fallbackIds = [
            'io.missioncenter.MissionCenter.desktop',
            'net.nokyan.Resources.desktop',
            'org.gnome.SystemMonitor.desktop',
            'gnome-system-monitor.desktop',
        ];
        const activateDefault = () => {
            for (const id of fallbackIds) {
                const app = _appSys.lookup_app(id);
                if (app) {
                    app.activate();
                    return;
                }
            }
            sm_log('No system monitor application found', 'error');
        };
        let customCmd = this._Schema.get_string('custom-monitor-command');

        if (!customCmd || customCmd.trim() === '') {
            activateDefault();
            return;
        }

        sm_log("Executing custom system monitor command: " + customCmd);
        try {
            let [success, argv] = GLib.shell_parse_argv(customCmd);
            if (!success || !argv.length) {
                sm_log('Failed to parse custom monitor command: ' + customCmd, 'error');
                activateDefault();
                return;
            }

            const startedAt = GLib.get_monotonic_time();
            let proc = new Gio.Subprocess({
                argv: argv,
                flags: Gio.SubprocessFlags.NONE
            });
            proc.init(null);
            proc.wait_async(null, (proc, result) => {
                try {
                    proc.wait_finish(result);
                    const status = proc.get_exit_status();
                    const elapsedMs = (GLib.get_monotonic_time() - startedAt) / 1000;
                    sm_log('Custom system monitor command completed with exit code: ' + status);
                    // A command that exits non-zero right away (e.g. an uninstalled
                    // Flatpak) falls back to whichever monitor app is installed.
                    if (status !== 0 && elapsedMs < 3000)
                        activateDefault();
                } catch (e) {
                    sm_log('Error waiting for process completion: ' + e.message, 'error');
                }
            });
        } catch (e) {
            sm_log('Failed to execute custom monitor command: ' + e.message, 'error');
            activateDefault();
        }
    }

    _syncElementTimers() {
        if (this._disposed || !this.__sm)
            return;
        for (const elt of this.__sm.elts)
            elt._syncUpdateTimer();
    }

    // DisplayConfig PowerSaveMode is 0 while outputs are on and 1..3 in DPMS
    // standby/suspend/off (including idle screen blank when lock is disabled).
    _syncPowerSaveMode() {
        if (!this._powerSaveCancellable || this._powerSaveCancellable.is_cancelled())
            return;
        // Only the newest DPMS read may change the sampling gate. Rapid power
        // transitions can complete their D-Bus reads out of order.
        this._powerSaveCancellable.cancel();
        const cancellable = new Gio.Cancellable();
        this._powerSaveCancellable = cancellable;
        Gio.DBus.session.call(
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode']),
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            500,
            cancellable,
            (conn, res) => {
                let off;
                try {
                    const [mode] = conn.call_finish(res).recursiveUnpack();
                    off = [1, 2, 3].includes(Number(mode)); // -1 means DPMS is unsupported
                } catch (e) {
                    if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    off = false;
                }
                if (!cancellable.is_cancelled() && this._monitorsOff !== off) {
                    this._monitorsOff = off;
                    this._syncElementTimers();
                }
            },
        );
    }

    enable() {
        this._enableBegin();
        const positionList = {};
        const addPos = (posKey, eltOrList) => {
            const pos = this._Schema.get_int(posKey);
            (positionList[pos] ??= []).push(...(Array.isArray(eltOrList) ? eltOrList : [eltOrList]));
        };
        addPos('cpu-position', createCpus(this));
        addPos('freq-position', new Freq(this));
        addPos('memory-position', new Mem(this));
        addPos('swap-position', new Swap(this));
        addPos('net-position', new Net(this));
        addPos('disk-position', new Disk(this));
        addPos('gpu-position', new Gpu(this));
        addPos('thermal-position', new Thermal(this));
        addPos('fan-position', new Fan(this));
        this._enableFinish(positionList);
    }

    /**
     * Frame-paced async enable used during suite startup/unlock: constructs
     * elements in 3 chunks separated by painted frames so no single turn
     * stalls the cursor or compositor.
     * @param {Turns} turns
     */
    async enableAsync(turns) {
        this._enableBegin();
        const positionList = {};
        const addChunk = (posKey, eltOrList) => {
            const pos = this._Schema.get_int(posKey);
            const list = Array.isArray(eltOrList) ? eltOrList : [eltOrList];
            (positionList[pos] ??= []).push(...list);
            // Track partially built elements immediately so disable() mid-build
            // destroys their timers and tipmenus without leaking.
            if (this.__sm)
                this.__sm.elts.push(...list);
        };

        addChunk('cpu-position', createCpus(this));
        addChunk('freq-position', new Freq(this));
        addChunk('memory-position', new Mem(this));
        if (turns && (!(await turns.nextFrame()) || this._disposed))
            return;

        addChunk('swap-position', new Swap(this));
        addChunk('net-position', new Net(this));
        addChunk('disk-position', new Disk(this));
        if (turns && (!(await turns.nextFrame()) || this._disposed))
            return;

        addChunk('gpu-position', new Gpu(this));
        addChunk('thermal-position', new Thermal(this));
        addChunk('fan-position', new Fan(this));
        if (turns && (!(await turns.nextFrame()) || this._disposed))
            return;

        this._enableFinish(positionList);
    }

    _enableBegin() {
        this._disposed = false;
        this._menuBuilt = false;

        sm_log('applet enable from ' + this.path);

        migrateSettings(this);

        // Get locale, needed as an argument for toLocaleString() since GNOME Shell 3.24
        // See: mozjs library bug https://bugzilla.mozilla.org/show_bug.cgi?id=999003
        this._Locale = GLib.get_language_names()[0];
        if (this._Locale.indexOf('_') !== -1) {
            this._Locale = this._Locale.split('_')[0];
        }

        // fallback to en for unsupported locale
        try {
            new Date().toLocaleString(this._Locale);
        } catch (e) {
            sm_log('fallback to EN: ' + e.message, 'warn')
            this._Locale = 'en'
        }

        this._IconSize = Math.round(PANEL_ICON_SIZE * 4 / 5);

        this._Schema = this.getSettings();
        // Every element connects ~15 'changed::' handlers on this Settings
        // object and none of them kept the id. Record them centrally so
        // disable() can drop them all; otherwise each lock/unlock (and each
        // restartApplet) left a full set firing into destroyed actors.
        this._schemaSignalIds = [];
        {
            const schema = this._Schema;
            const ids = this._schemaSignalIds;
            const connect = schema.connect.bind(schema);
            schema.connect = (...args) => {
                const id = connect(...args);
                ids.push(id);
                return id;
            };
        }

        this._Style = new smStyleManager(this);
        try {
            this._MountsMonitor = new smMountsMonitor();
        } catch (e) {
            sm_log('Failed to init smMountsMonitor: ' + e, 'warn');
            this._MountsMonitor = {
                get_mounts: () => ['/'],
                add_listener: () => {},
                remove_listener: () => {},
                connect: () => {},
                disconnect: () => {},
            };
        }

        this._Background = color_from_string(this._Schema.get_string('background'));

        this._menuIsOpen = false;
        this.menuTimeout = null;
        this._monitorsOff = false;
        this._powerSaveCancellable = new Gio.Cancellable();
        this._monitorManager = global.backend?.get_monitor_manager?.() ?? null;
        this._powerSaveSignalId = this._monitorManager
            ? this._monitorManager.connect('power-save-mode-changed', () => this._syncPowerSaveMode())
            : 0;
        this._syncPowerSaveMode();
        // Created before the CPU and Freq items, which read through it on their
        // first update, and destroyed in disable().
        this._freqSampler = new CpuFreqSampler(cpuCount());

        if (this._MountsMonitor) {
            this._MountsMonitor.connect();
        }

        // Debug
        this.__sm = {
            tray: new PanelMenu.Button(0.5),
            icon: new Icon(this),
            pie: new Pie(this),
            bar: new Bar(this),
            elts: [],
        };
        // the whole dropdown is one dark, translucent surface (see stylesheet.css)
        this.__sm.tray.menu.box.add_style_class_name('sm-main-menu');
    }

    _enableFinish(positionList) {
        if (this._disposed || !this.__sm)
            return;

        // Items to Monitor
        let tray = this.__sm.tray;

        this._Schema.connect('changed::background', (schema, key) => {
            this._Background = color_from_string(this._Schema.get_string(key));
        });
        // Hide the original clock on the topbar and place the System Monitor
        // in the center box to replace its position.
        DateMenuVisibility.setOccupied(true);
        PanelHost.addStatusItem('system-monitor', tray, 0, 'center');

        // The spacing adds a distance between the graphs/text on the top bar
        let spacing = this._Schema.get_boolean('compact-display') ? '6' : '12';
        let box = new St.BoxLayout({ style: 'spacing: ' + spacing + 'px;' });
        tray.add_child(box);
        box.add_child(this.__sm.icon.actor);

        // Need to convert the positionList object into an array
        // (sorted by object key) and then expand out the CPUs list
        const sortedPLEntries = Object.entries(positionList).sort((a, b) => a[0] - b[0]);
        const sortedPLValues = sortedPLEntries.map(([key, value]) => value);
        this.__sm.elts = sortedPLValues.flat();

        // Add items to panel box
        for (const elt of this.__sm.elts) {
            box.add_child(elt.actor);
        }

        this._Schema.connect('changed::disk-usage-style', () => {
            if (this._menuBuilt)
                change_usage(this);
        });

        // Keys that change the layout rebuild the whole applet (~200 ms each).
        // Changing several at once, as a preferences edit does, used to queue
        // several rebuilds. One idle callback now does a single rebuild;
        // disable() removes it, so a lock in between cancels the rebuild.
        const restartApplet = () => {
            if (!this.__sm || this._restartSourceId)
                return;
            this._restartSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                // clear first: disable() would otherwise remove the running source
                this._restartSourceId = 0;
                if (!this.__sm)
                    return GLib.SOURCE_REMOVE;
                this.disable();
                this.enable();
                return GLib.SOURCE_REMOVE;
            });
        };

        // Not listed: battery-position (the battery item is not built, so the
        // key has no effect). cpu-individual-cores changes the number of CPU
        // items, which only a rebuild can do.
        const restartKeys = [
            'compact-display',
            'cpu-position',
            'cpu-individual-cores',
            'freq-position',
            'memory-position',
            'swap-position',
            'net-position',
            'disk-position',
            'gpu-position',
            'thermal-position',
            'fan-position',
        ];
        for (const k of restartKeys) {
            this._Schema.connect(`changed::${k}`, restartApplet);
        }

        const origOpen = tray.menu.open.bind(tray.menu);
        tray.menu.open = animate => {
            if (!this._menuBuilt) {
                this._menuBuilt = true;
                this._buildMenu();
            }
            return origOpen(animate);
        };
        tray.menu.connect(
            'open-state-changed',
            (menu, isOpen) => {
                this._menuIsOpen = isOpen;
                this._syncElementTimers();
                if (isOpen) {
                    if (!this.__sm.pie._actorDestroyed)
                        this.__sm.pie.actor.queue_repaint();
                    if (!this.__sm.bar._actorDestroyed)
                        this.__sm.bar.actor.queue_repaint();
                    this.__sm.pie.start_refresh();
                    this.__sm.bar.start_refresh();
                } else {
                    this.__sm.pie.stop_refresh();
                    this.__sm.bar.stop_refresh();
                }
            }
        );

        // PanelHost.addStatusItem('system-monitor', tray, 0, 'center') already
        // registered tray.menu with Main.panel.menuManager.
    }

    _buildMenu() {
        const tray = this.__sm.tray;

        // Build Menu Info Box Table
        let menu_info = new PopupMenu.PopupBaseMenuItem({ reactive: false });
        let menu_info_box = new St.BoxLayout();
        menu_info.actor.add_child(menu_info_box);
        tray.menu.addMenuItem(menu_info, 0);

        build_menu_info(this);

        tray.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        let pie_item = this.__sm.pie;
        pie_item.create_menu_item();
        tray.menu.addMenuItem(pie_item.menu_item);

        let bar_item = this.__sm.bar;
        bar_item.create_menu_item();
        tray.menu.addMenuItem(bar_item.menu_item);

        change_usage(this);

        tray.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        let item = new PopupMenu.PopupMenuItem(_('System Monitoring'));
        item.label.x_expand = true;
        item.label.x_align = Clutter.ActorAlign.CENTER;
        item.connect('activate', () => {
            this.openSystemMonitor();
        });
        tray.menu.addMenuItem(item);
    }

    disable() {
        this._disposed = true;
        // the occupied flag outlives this object (module-level state), so a
        // throw anywhere below must still give the clock its place back
        try {
            if (this.menuTimeout) {
                GLib.Source.remove(this.menuTimeout);
                this.menuTimeout = null;
            }

            // a restart queued by a settings change must not run after this
            if (this._restartSourceId) {
                GLib.Source.remove(this._restartSourceId);
                this._restartSourceId = 0;
            }
            if (this._powerSaveCancellable) {
                this._powerSaveCancellable.cancel();
                this._powerSaveCancellable = null;
            }
            if (this._powerSaveSignalId && this._monitorManager) {
                try {
                    this._monitorManager.disconnect(this._powerSaveSignalId);
                } catch (_) {}
            }
            this._powerSaveSignalId = 0;
            this._monitorManager = null;
            this._monitorsOff = false;

            if (this._Schema && this._schemaSignalIds) {
                for (const id of this._schemaSignalIds) {
                    try {
                        this._Schema.disconnect(id);
                    } catch (_) {}
                }
                this._schemaSignalIds = [];
            }

            if (this._MountsMonitor) {
                this._MountsMonitor.destroy ? this._MountsMonitor.destroy() : this._MountsMonitor.disconnect();
                this._MountsMonitor = null;
            }

            if (this._Style) {
                this._Style = null;
            }

            // Not get_parent(): a panel button always sits in its container.
            // Before _enableFinish() PanelHost does not know the tray, so a
            // disable() during the build has to destroy it and the elements.
            const attached = Boolean(this.__sm) &&
                PanelHost.getStatusItem('system-monitor') === this.__sm.tray;
            if (this.__sm) {
                for (let eltName in this.__sm.elts) {
                    try {
                        this.__sm.elts[eltName]?.destroy?.(attached);
                    } catch (_) {}
                }
                if (this.__sm.pie) {
                    try {
                        this.__sm.pie?.destroy?.();
                    } catch (_) {}
                }
                if (this.__sm.bar) {
                    try {
                        this.__sm.bar?.destroy?.();
                    } catch (_) {}
                }
                if (!attached) {
                    try { this.__sm.icon?.actor?.destroy?.(); } catch (_) {}
                    try { this.__sm.tray?.destroy?.(); } catch (_) {}
                }
            }
            // after the elements: their last reads may still be in flight
            this._freqSampler?.destroy();
            this._freqSampler = null;
            PanelHost.removeStatusItem('system-monitor');
            this.__sm = null;
        } finally {
            DateMenuVisibility.setOccupied(false);
        }

        sm_log('applet disable');
    }
}
