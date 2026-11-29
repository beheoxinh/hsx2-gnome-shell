/**
 * Lock screen style: the unlock dialog drawn over the blurred desktop
 * wallpaper, a clock sized from the screen height (time above date), a large
 * avatar, the "Back" button on its own row and short intro animations.
 *
 * The suite only runs in the 'user' session mode, yet this still works: the
 * shell builds the UnlockDialog (ScreenShield._ensureUnlockDialog) *before* it
 * pushes 'unlock-dialog' and disables us. So a stop() while locking leaves the
 * method overrides in place for the dialog that is about to show, and the next
 * start() after unlock adopts them. Only a stop() in the unlocked session
 * (module or setting turned off) restores GNOME's own methods.
 *
 * The matching CSS (classes hsx2-*) ships with the hsx2-square-dark shell theme,
 * because the suite's own stylesheets are unloaded on lock along with the suite.
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import {UnlockDialog} from 'resource:///org/gnome/shell/ui/unlockDialog.js';
import {AuthPrompt} from 'resource:///org/gnome/shell/gdm/authPrompt.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const M = Clutter.AnimationMode;
const KEY_ENABLED = 'lock-screen-style';
const KEY_CLOCK = 'lock-screen-clock-size';
const KEY_BLUR = 'lock-screen-blur';
const STATE = '__alienwareLockScreen';

const DIM = [0.95, 0.74];     // background brightness: [clock, password prompt]
const BG_ZOOM = 0.035;        // extra background zoom while the prompt shows
const INTRO_ZOOM = 1.09;      // background settles from this scale to 1 on open
const WELL_SHIFT = 46;        // logical px: spinner sits inside the entry, next to its icon
const BACK_LABEL = (GLib.get_language_names()[0] ?? '').startsWith('vi') ? 'Quay lại' : 'Back';

const sf = () => St.ThemeContext.get_for_stage(global.stage).scale_factor;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

function enter(actor, {delay = 0, dy = 24, scale = 1, duration = 700, bounce = false} = {}) {
    if (!actor)
        return;
    actor.remove_all_transitions();
    actor.set_pivot_point(0.5, 0.5);
    actor.set({opacity: 0, translation_y: dy * sf(), scale_x: scale, scale_y: scale});
    actor.ease({opacity: 255, delay, duration: Math.round(duration * 0.6), mode: M.EASE_OUT_QUAD});
    actor.ease({
        translation_y: 0, scale_x: 1, scale_y: 1, delay, duration,
        mode: bounce ? M.EASE_OUT_BACK : M.EASE_OUT_EXPO,
    });
}

class LockScreenStyle {
    constructor(settings) {
        this.settings = settings;
        this._im = new InjectionManager();
        this._timeouts = new Set();
        this._prompts = new Set();
        this._inject();
        this.refresh();
    }

    destroy() {
        this._im.clear();
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
        for (const p of this._prompts)
            this._restoreBackRow(p);
        this._prompts.clear();
        this._destroyed = true;
        this.refresh();
    }

    // Sizes follow the primary monitor's logical height, so 720p and 4K look alike.
    _sizes() {
        const m = Main.layoutManager.primaryMonitor;
        const h = m ? m.height / sf() : 1080;
        const pct = this.settings.get_int(KEY_CLOCK) / 100;
        return {
            time: Math.round(clamp(h * pct, 48, 260)),
            date: Math.round(clamp(h * 0.024, 15, 30)),
            avatar: Math.round(clamp(h * 0.22, 150, 280)),
        };
    }

    _blur(p) {
        return Math.max(1, Math.round(lerp(0, this.settings.get_int(KEY_BLUR), p) * sf()));
    }

    _inject() {
        const self = this;
        const U = UnlockDialog.prototype;
        this._im.overrideMethod(U, '_createBackground', () => function (monitorIndex) {
            const p = this._hsx2Progress ?? 0;
            const [widget, bgManager] = self._makeBackground(monitorIndex, self._blur(p), lerp(DIM[0], DIM[1], p));
            this._bgManagers.push(bgManager);   // GNOME's _updateBackgrounds() destroys it
            this._backgroundGroup.add_child(widget);
        });
        this._im.overrideMethod(U, '_updateBackgroundEffects', () => function () {
            self._lockBackground(this);
        });
        this._im.overrideMethod(U, '_setTransitionProgress', orig => function (progress) {
            orig.call(this, progress);
            this._hsx2Progress = progress;
            self._lockBackground(this);
        });
        this._im.overrideMethod(U, 'open', orig => function (...args) {
            const wasVisible = this.visible;
            const ret = orig.apply(this, args);
            self._clockStyle(this);
            if (!wasVisible)
                self._intro(this);
            return ret;
        });

        const A = AuthPrompt.prototype;
        this._im.overrideMethod(A, 'setUser', orig => function (user) {
            self._backRow(this);
            const prev = this._hsx2User;
            const ret = orig.call(this, user);
            this._hsx2User = user;
            if (user && prev !== user)
                self._promptIntro(this);
            return ret;
        });
        this._im.overrideMethod(A, 'startSpinning', orig => function (...args) {
            self._backRow(this);
            self._verifying(this, true);
            return orig.apply(this, args);
        });
        this._im.overrideMethod(A, 'stopSpinning', orig => function (...args) {
            self._verifying(this, false);
            return orig.apply(this, args);
        });
        this._im.overrideMethod(A, '_onVerificationFailed', orig => function (...args) {
            const ret = orig.apply(this, args);
            self._flashError(this._entry);
            return ret;
        });
    }

    // Re-apply to a dialog that already exists (setting changed while it shows).
    refresh() {
        const dialog = Main.screenShield?._dialog;
        if (!(dialog instanceof UnlockDialog) || !dialog._updateBackgrounds)
            return;
        try {
            dialog._updateBackgrounds();
            if (!this._destroyed)
                this._clockStyle(dialog);
            else
                this._clearClockStyle(dialog);
        } catch (e) {
            logError(e, '[GCM] lock screen refresh failed');
        }
    }

    // One background per monitor: the desktop wallpaper through GNOME's own
    // BackgroundManager (jxl, xml slideshows, light/dark variants), blur effect 'blur'.
    _makeBackground(monitorIndex, radius, brightness) {
        const monitor = Main.layoutManager.monitors[monitorIndex];
        const widget = new St.Widget({
            style: 'background-color: #10121a;',
            x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height,
            effect: new Shell.BlurEffect({name: 'blur', radius, brightness}),
        });
        widget.set_pivot_point(0.5, 0.5);
        const bgManager = new Background.BackgroundManager({container: widget, monitorIndex, controlPosition: false});
        // dark bands top and bottom keep the clock and the top bar readable
        const band = Math.round(monitor.height * 0.32);
        const scrims = [
            new St.Widget({style_class: 'hsx2-scrim-top', width: monitor.width, height: band}),
            new St.Widget({style_class: 'hsx2-scrim-bottom', y: monitor.height - band, width: monitor.width, height: band}),
        ];
        scrims.forEach(c => widget.add_child(c));
        // a wallpaper change adds the new actor on top; push the bands back up
        bgManager.connect('changed', () => scrims.forEach(c => widget.set_child_above_sibling(c, null)));
        return [widget, bgManager];
    }

    _lockBackground(dialog) {
        const p = clamp(dialog._hsx2Progress ?? 0, 0, 1);
        for (const w of dialog._backgroundGroup) {
            w.get_effect('blur')?.set({radius: this._blur(p), brightness: lerp(DIM[0], DIM[1], p)});
            w.set_pivot_point(0.5, 0.5);
            w.scale_x = w.scale_y = 1 + BG_ZOOM * p;
        }
    }

    _clockStyle(dialog) {
        const clock = dialog._clock;
        if (!clock?._time)
            return;
        const z = this._sizes();
        clock._time.set_style(`font-size: ${z.time}px;`);
        clock._date.set_style(`font-size: ${z.date}px; margin-top: ${Math.round(z.time * 0.1)}px;`);
        if (clock.get_child_at_index(0) !== clock._time)
            clock.set_child_below_sibling(clock._time, clock._date);
    }

    _clearClockStyle(dialog) {
        const clock = dialog._clock;
        if (!clock?._time)
            return;
        clock._time.set_style(null);
        clock._date.set_style(null);
        if (clock.get_child_at_index(0) === clock._time)
            clock.set_child_above_sibling(clock._time, clock._date);
    }

    _intro(dialog) {
        const g = dialog._backgroundGroup;
        g.remove_all_transitions();
        g.set_pivot_point(0.5, 0.5);
        g.set({scale_x: INTRO_ZOOM, scale_y: INTRO_ZOOM});
        g.ease({scale_x: 1, scale_y: 1, duration: 1800, mode: M.EASE_OUT_EXPO});
        enter(dialog._clock?._time, {delay: 250, dy: -30, scale: 0.94, duration: 1200});
        enter(dialog._clock?._date, {delay: 420, dy: 18, duration: 1000});
    }

    _promptIntro(prompt) {
        const w = prompt._userWell?.child;
        if (w) {
            const avatar = w._avatar;
            avatar?.set_style(`icon-size: ${this._sizes().avatar}px;`);
            enter(avatar ?? w, {dy: 0, scale: 0.8, duration: 700, bounce: true});
            enter(w._label, {delay: 110, dy: 14, duration: 700});
        }
        enter(prompt._inputWell, {delay: 210, dy: 18, duration: 750});
        if (prompt._hsx2Back?.visible)
            enter(prompt._hsx2Back, {delay: 300, dy: 14, duration: 750});
    }

    // Move the cancel button out of the [cancel][entry][spinner] row onto its own row.
    _backRow(prompt) {
        if (this._destroyed || !prompt || prompt._hsx2Back || !prompt.cancelButton || !prompt._mainBox)
            return;
        const btn = prompt.cancelButton, well = prompt._defaultButtonWell;
        prompt._hsx2Orig = {
            styleClass: btn.style_class, xAlign: btn.x_align, iconName: btn.icon_name,
            constraints: well ? well.get_constraints() : [],
        };
        const box = new St.BoxLayout({style_class: 'hsx2-back-box', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(new St.Icon({icon_name: 'go-previous-symbolic', style_class: 'hsx2-back-icon'}));
        box.add_child(new St.Label({text: BACK_LABEL, y_align: Clutter.ActorAlign.CENTER}));
        btn.set({style_class: 'hsx2-back-button', x_align: Clutter.ActorAlign.CENTER, child: box});
        if (!prompt._hasCancelButton)
            btn.visible = false;
        prompt._mainBox.remove_child(btn);
        prompt._inputWell.add_child(btn);
        if (well) {
            well.clear_constraints();
            well.set({width: 0, translation_x: -WELL_SHIFT * sf()});
        }
        prompt._mainBox.add_style_class_name('hsx2-input-row');
        prompt._hsx2Back = btn;
        this._prompts.add(prompt);
        prompt.connectObject('destroy', () => this._prompts.delete(prompt), this);
    }

    _restoreBackRow(prompt) {
        const btn = prompt._hsx2Back, o = prompt._hsx2Orig;
        if (!btn || !o)
            return;
        try {
            prompt.disconnectObject(this);
            prompt._inputWell.remove_child(btn);
            prompt._mainBox.insert_child_at_index(btn, 0);
            btn.set({style_class: o.styleClass, x_align: o.xAlign});
            btn.icon_name = o.iconName;
            if (!prompt._hasCancelButton)
                btn.visible = true;
            const well = prompt._defaultButtonWell;
            if (well) {
                well.set({width: -1, translation_x: 0});
                o.constraints.forEach(c => well.add_constraint(c));
            }
            prompt._mainBox.remove_style_class_name('hsx2-input-row');
        } catch (e) {
            logError(e, '[GCM] lock screen restore failed');
        }
        delete prompt._hsx2Back;
        delete prompt._hsx2Orig;
    }

    _verifying(prompt, on) {
        const avatar = prompt._userWell?.child?._avatar;
        if (!avatar)
            return;
        if (on)
            avatar.add_style_class_name('hsx2-verifying');
        else
            avatar.remove_style_class_name('hsx2-verifying');
    }

    _flashError(entry) {
        if (!entry || this._destroyed)
            return;
        entry.add_style_class_name('hsx2-error');
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1100, () => {
            this._timeouts.delete(id);
            try {
                entry.remove_style_class_name('hsx2-error');
            } catch {}
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }
}

export class LockScreenSubsystem {
    #settings = null;

    constructor(settings) {
        this.#settings = settings;
    }

    start() {
        // adopt the overrides a locked stop() left behind
        const style = globalThis[STATE];
        if (style)
            style.settings = this.#settings;
        this.#settings.connectObject(
            `changed::${KEY_ENABLED}`, () => this.#sync(),
            `changed::${KEY_CLOCK}`, () => globalThis[STATE]?.refresh(),
            `changed::${KEY_BLUR}`, () => globalThis[STATE]?.refresh(),
            this);
        this.#sync();
    }

    stop() {
        this.#settings?.disconnectObject(this);
        this.#settings = null;
        const locking = Main.sessionMode?.isLocked ||
            Main.sessionMode?.currentMode === 'unlock-dialog' || Main.screenShield?.locked;
        if (!locking)
            this.#teardown();
    }

    #sync() {
        if (!this.#settings.get_boolean(KEY_ENABLED)) {
            this.#teardown();
            return;
        }
        if (!globalThis[STATE])
            globalThis[STATE] = new LockScreenStyle(this.#settings);
    }

    #teardown() {
        const style = globalThis[STATE];
        delete globalThis[STATE];
        style?.destroy();
    }
}
