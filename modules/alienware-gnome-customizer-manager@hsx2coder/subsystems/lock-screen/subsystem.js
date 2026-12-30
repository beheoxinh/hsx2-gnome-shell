/**
 * Lock screen style "đường mảnh" (thin lines): the unlock dialog over a blurred
 * wallpaper (the desktop one, or a lock-only image from lock-screen-background),
 * an LED dot-matrix 24h clock (Doto, with the ":" in Bitcount Single), the
 * date in capitals, a bottom status strip (music · weather · battery), and on the
 * password page an avatar in a thin frame, an underline-only entry with a focus
 * line, a sweep while verifying and a shake on a wrong password. The quick
 * settings button keeps its icons but does not open (see _lockQuickSettings).
 * Notifications are slim cards, one per app with its newest message, in a list
 * capped at about three and a half cards (see _notifications).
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
 * The AuthPrompt part is mirrored in hsx2theme's GDM extension (hsx2-lockscreen),
 * so the login screen behaves the same; keep the two in step.
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import {UnlockDialog} from 'resource:///org/gnome/shell/ui/unlockDialog.js';
import {AuthPrompt} from 'resource:///org/gnome/shell/gdm/authPrompt.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import {formatDateWithCFormatString} from 'resource:///org/gnome/shell/misc/dateUtils.js';
import {fixMarkup} from 'resource:///org/gnome/shell/misc/util.js';

import {easeDelayed, releaseDelayed} from '../../../../lib/delayedEase.js';
import {getLiveHub, peekLiveHub} from '../../../../lib/liveWallpaper/hub.js';
import {isVideoPath, mediaKind, posterFor} from '../../../../lib/liveWallpaper/media.js';
import {isLockAnimating, onLockFadeStart} from '../../../../lib/shieldFx.js';
import {GLOW, SCRIM_BOTTOM, SCRIM_TOP, VIGNETTE, linearPixels, radialPixels} from './radial.js';
import {LockStatusStrip, StatusSources} from './strip.js';

const M = Clutter.AnimationMode;
const KEY_ENABLED = 'lock-screen-style';
const KEY_CLOCK = 'lock-screen-clock-size';
const KEY_BLUR = 'lock-screen-blur';
const KEY_BACKGROUND = 'lock-screen-background';
const KEY_STRIP = 'lock-screen-status-bar';
const STATE = '__alienwareLockScreen';
const LIVE_OWNER = 'lock-screen';

// Background per page, [clock, password prompt]. Blur is in CSS px at 1080p
// (the prompt value comes from lock-screen-blur); contrast is Clutter's
// BrightnessContrastEffect value, where tan((c + 1)·π/4) is the CSS contrast()
// factor: 0.037 ≈ 1.06, 0.072 ≈ 1.12.
const BLUR_CLOCK = 3;
const DIM = [0.92, 0.72];
const CONTRAST = [0.037, 0.072];
// under the picture (shows while it loads): the theme's #lockDialogGroup colour
const BASE = new Cogl.Color({red: 0x10, green: 0x12, blue: 0x1a, alpha: 255});
const BG_ZOOM = 0.05;         // background zooms to 1.05 while the prompt shows
const INTRO_ZOOM = 1.04;      // background settles from this scale to 1 on open
// Shell.BlurEffect radius per CSS blur px. [Calibrated by eye against the demo]
const BLUR_K = 2;
// The prompt copy of the background never goes below this opacity, so it is
// painted (and its blur cached) while the lock screen opens, not on the first
// frame of the page change.
const MIN_FADE = 1;
// Password page at 1080p: the avatar keeps its size, everything else is compact.
const PROMPT = {
    avatar: 200, frame: 10,
    nameGap: 14, name: 16,      // avatar → name, name font size
    width: 240, gap: 18,        // column (just wider than the framed avatar), name → entry
    font: 13, minH: 18,
    pad: [6, 8, 6, 26],         // entry padding; the left side balances the eye icon
    well: 26,                   // spinner sits inside the entry, left of the eye icon
};
const SHAKE = [-14, 11, -7, 4, -1, 0];
const VI = (GLib.get_language_names()[0] ?? '').startsWith('vi');
const BACK_LABEL = VI ? 'Quay lại' : 'Back';
// Notifications at 1080p: list width and font size (the cards' CSS is in em), the
// list's height cap (about three and a half compact cards; the rest scrolls under a fade)
// and the room kept free below it for the unlock hint, and the strip when shown.
const NOTIFS = {width: 380, font: 12, maxH: 160, top: 34, gap: 108, gapStrip: 206};
const newCount = n => (VI ? `${n} thông báo mới` : `${n} new notification${n === 1 ? '' : 's'}`);
const COLON = '<span font_family="Bitcount Single" font_weight="400">:</span>';
// Doto Black is the heaviest weight there is: thicken the dots by drawing the
// digits again shifted this fraction of the font size in the 8 directions.
const CLOCK_BOLD = 0.008;
const BOLD_DIRS = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];

const sf = () => St.ThemeContext.get_for_stage(global.stage).scale_factor;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// Label text with letter spacing in CSS px (Pango units are 1/1024 device px).
// Pango ellipsizes a letter-spaced line laid out at exactly its own natural
// width, so these labels never ellipsize (they are short and centred).
function spaced(label, text, spacingPx) {
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    const units = Math.round((spacingPx ?? 0) * sf() * 1024);
    label.clutter_text.set_markup(
        `<span letter_spacing="${units}">${GLib.markup_escape_text(text, -1)}</span>`);
}

// Avatar size that survives the theme: on every style change GNOME's Avatar
// reads icon-size from the theme (128px for the prompt) and resizes itself, and
// its update() replaces the inline style, so re-apply the size after it.
// size 0 restores GNOME's own size.
function avatarSize(av, size, owner) {
    if (!av)
        return;
    av.disconnectObject(owner);
    if (!size) {
        if (av._hsx2Icon) {
            av._iconSize = av._hsx2Icon;
            delete av._hsx2Icon;
            av.update();
        }
        return;
    }
    av._hsx2Icon ??= av._iconSize;
    const apply = () => {
        const s = size * sf();
        av._iconSize = size;
        av.set_size(s, s);
        if (av.child instanceof St.Icon)
            av.child.icon_size = size;
    };
    // after the class handler (Avatar.vfunc_style_changed), which resets the size
    av.connectObject('style-changed', apply, GObject.ConnectFlags.AFTER, owner);
    apply();
}

// St gives the placeholder its natural width at the start of the text area;
// the design centres it in the entry.
// The hint actor is created when hint_text is first set (AuthPrompt.setQuestion),
// so follow notify::hint-actor too.
function centreHint(entry, owner, on = true) {
    if (!entry)
        return;
    entry.disconnectObject(owner);
    const hint = entry.hint_actor;
    hint?.disconnectObject(owner);
    if (hint)
        hint.translation_x = 0;
    if (!on)
        return;
    entry.connectObject('notify::hint-actor', () => centreHint(entry, owner), owner);
    if (!hint)
        return;
    const sync = () => {
        const b = hint.get_allocation_box();
        hint.translation_x = Math.round(entry.width / 2 - (b.x1 + b.x2) / 2);
    };
    hint.connectObject('notify::allocation', sync, owner);
    sync();
}

// Fade in while sliding dy px and growing from `scale`. Ease-out cubic spreads
// the motion over the whole duration; expo crammed it into the first frames,
// where one slow frame shows as a jump.
function enter(actor, {delay = 0, dy = 12, scale = 1, duration = 500} = {}) {
    if (!actor)
        return;
    releaseDelayed(actor);
    actor.remove_all_transitions();
    actor.set_pivot_point(0.5, 0.5);
    // _hsx2Y: resting offset the actor eases back to (the lock clock is lifted)
    const y0 = actor._hsx2Y ?? 0;
    actor.set({opacity: 0, translation_y: y0 + dy * sf(), scale_x: scale, scale_y: scale});
    easeDelayed(actor, {opacity: 255, delay, duration: Math.round(duration * 0.7), mode: M.EASE_OUT_QUAD});
    easeDelayed(actor, {translation_y: y0, scale_x: 1, scale_y: 1, delay, duration, mode: M.EASE_OUT_CUBIC});
}

// Run now, or as soon as the actor is on stage.
function whenMapped(actor, run) {
    if (!actor)
        return;
    if (actor.mapped) {
        run();
        return;
    }
    const id = actor.connect('notify::mapped', () => {
        if (!actor.mapped)
            return;
        actor.disconnect(id);
        run();
    });
}

// The shell calls the overrides below on the way into and out of the lock
// screen. A failure in the style must never keep the screen from locking or
// the password prompt from working: log it and let GNOME's part go on.
function guarded(what, fn) {
    try {
        fn();
    } catch (e) {
        logError(e, `[GCM] lock screen ${what}`);
    }
}

// Gradients over the background (radial.js): the dark bands, the accent glow
// and the vignette. Each is computed once, the radial ones at 1/RADIAL_DOWN of
// the screen and stretched over it (they are smooth), a band as one column
// stretched across, then kept from one lock to the next: GNOME builds a new
// unlock dialog every time. St's own radial gradient has only two stops, too
// few for a soft vignette, and nothing here may be a St widget (see
// _makeBackground): St.DrawingAreas redrew their Cairo picture on every
// restyle, ~20 ms for the six radial ones of three monitors.
const RADIAL_DOWN = 4;
const GRADIENT_KEEP = 16;         // pictures kept between locks: 4 per monitor size
const gradientCache = new Map();  // key -> St.ImageContent, most recently used last

// The picture, w×h, whose premultiplied RGBA bytes pixels() computes; made
// only when no equal one is cached
function gradientContent(w, h, spec, pixels) {
    const key = `${w}x${h} ${JSON.stringify(spec)}`;
    let content = gradientCache.get(key);
    if (!content) {
        content = new St.ImageContent({preferred_width: w, preferred_height: h});
        const args = [new GLib.Bytes(pixels()), Cogl.PixelFormat.RGBA_8888_PRE, w, h, w * 4];
        // GNOME 48+ takes the Cogl context first
        if (content.set_bytes.length === 6)
            args.unshift(global.stage.context.get_backend().get_cogl_context());
        content.set_bytes(...args);
    }
    gradientCache.delete(key);
    gradientCache.set(key, content);
    while (gradientCache.size > GRADIENT_KEEP)
        gradientCache.delete(gradientCache.keys().next().value);
    return content;
}

// An actor showing a gradient; one whose picture failed (upload error) stays
// empty rather than keeping the screen from locking.
function gradientArea(props, content) {
    const actor = new Clutter.Actor(props);
    guarded('gradient', () => {
        actor.content = content();
    });
    return actor;
}

function radialArea(width, height, spec) {
    return gradientArea({width, height}, () => {
        const w = Math.ceil(width / RADIAL_DOWN), h = Math.ceil(height / RADIAL_DOWN);
        return gradientContent(w, h, spec, () => radialPixels(w, h, spec));
    });
}

// a vertical gradient band, `height` px tall at `y`
function bandArea(y, width, height, spec) {
    return gradientArea({y, width, height},
        () => gradientContent(1, height, spec, () => linearPixels(height, spec)));
}

class LockScreenStyle {
    constructor(settings) {
        this.settings = settings;
        this._im = new InjectionManager();
        this._timeouts = new Set();
        this._prompts = new Set();
        this._sources = null;
        this._inject();
        this.refresh();
    }

    destroy() {
        this._im.clear();
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
        for (const p of this._prompts)
            this._restorePrompt(p);
        this._prompts.clear();
        this._destroyed = true;
        this.refresh();
        this._heldImage = null;
        this._heldFile = null;
        this._sources?.destroy();
        this._sources = null;
        peekLiveHub()?.release(LIVE_OWNER);
        // a dialog still showing keeps the pictures it uses
        gradientCache.clear();
    }

    // Sizes follow the primary monitor's logical height, so 720p and 4K look alike;
    // k scales the 1080p design values.
    _sizes() {
        const m = Main.layoutManager.primaryMonitor;
        const h = m ? m.height / sf() : 1080;
        const k = clamp(h / 1080, 0.6, 2.4);
        const pct = this.settings.get_int(KEY_CLOCK) / 100;
        return {
            h, k,
            time: Math.round(clamp(h * pct, 48, 300)),
            date: Math.round(21 * k),
            avatar: Math.round(PROMPT.avatar * k),
        };
    }

    // Shell.BlurEffect radius for a CSS blur in px at 1080p
    _radius(css) {
        return Math.max(0, Math.round(css * BLUR_K * this._sizes().k * sf()));
    }

    _inject() {
        const self = this;
        const U = UnlockDialog.prototype;
        // The dialog is built inside ScreenShield.lock(): a throw here would
        // leave the session unlocked. GNOME's own background instead.
        this._im.overrideMethod(U, '_createBackground', orig => function (monitorIndex) {
            const made = {holder: null, managers: []};
            try {
                self._makeBackground(monitorIndex, made);
            } catch (e) {
                logError(e, '[GCM] lock screen background, using GNOME\'s');
                // the managers destroy their own actors, the holder the rest
                for (const m of made.managers)
                    guarded('background', () => m.destroy());
                guarded('background', () => made.holder?.destroy());
                orig.call(this, monitorIndex);
                return;
            }
            this._bgManagers.push(...made.managers);   // GNOME's _updateBackgrounds() destroys them
            this._backgroundGroup.add_child(made.holder);
        });
        // GNOME's part only touches its own backgrounds (a 'blur' effect on the
        // monitor's actor), which exist only after a failed _makeBackground
        this._im.overrideMethod(U, '_updateBackgroundEffects', orig => function () {
            orig.call(this);
            guarded('effects', () => {
                self._lockBackground(this);
                self._syncOverlay(this);
            });
        });
        this._im.overrideMethod(U, '_setTransitionProgress', orig => function (progress) {
            orig.call(this, progress);
            this._hsx2Progress = progress;
            guarded('page change', () => self._lockBackground(this));
        });
        this._im.overrideMethod(U, 'open', orig => function (...args) {
            const wasVisible = this.visible;
            const ret = orig.apply(this, args);
            guarded('open', () => {
                self._lockQuickSettings(this);
                self._clockStyle(this);
                self._notifications(this);
                self._syncOverlay(this);
                if (!wasVisible)
                    self._intro(this);
            });
            return ret;
        });

        const A = AuthPrompt.prototype;
        this._im.overrideMethod(A, 'setUser', orig => function (user) {
            guarded('prompt', () => self._backRow(this));
            const prev = this._hsx2User;
            const ret = orig.call(this, user);
            guarded('prompt', () => {
                self._promptStyle(this);
                this._hsx2User = user;
                if (user && prev !== user)
                    self._promptIntro(this);
            });
            return ret;
        });
        this._im.overrideMethod(A, 'startSpinning', orig => function (...args) {
            guarded('verifying', () => {
                self._backRow(this);
                self._verifying(this, true);
            });
            return orig.apply(this, args);
        });
        this._im.overrideMethod(A, 'stopSpinning', orig => function (...args) {
            guarded('verifying', () => self._verifying(this, false));
            return orig.apply(this, args);
        });
        this._im.overrideMethod(A, '_onVerificationFailed', orig => function (...args) {
            const ret = orig.apply(this, args);
            guarded('error', () => self._flashError(this));
            return ret;
        });
    }

    // Re-apply to a dialog that already exists (setting changed while it shows).
    refresh() {
        this._holdImage();
        const dialog = Main.screenShield?._dialog;
        if (!(dialog instanceof UnlockDialog) || !dialog._updateBackgrounds)
            return;
        try {
            dialog._updateBackgrounds();
            if (!this._destroyed) {
                this._clockStyle(dialog);
                this._notifications(dialog);
                this._syncOverlay(dialog, true);
            } else {
                this._clearClockStyle(dialog);
                this._plainNotifications(dialog);
            }
        } catch (e) {
            logError(e, '[GCM] lock screen refresh failed');
        }
    }

    // ---------- background ----------

    // lock-screen-background: a path or URI; empty or missing = the desktop wallpaper
    _customFile() {
        const s = this.settings.get_string(KEY_BACKGROUND).trim();
        if (!s)
            return null;
        const file = s.includes('://') ? Gio.File.new_for_uri(s) : Gio.File.new_for_path(s);
        return file.query_exists(null) ? file : null;
    }

    // Keep the lock-only picture loaded between locks. GNOME builds a new unlock
    // dialog, and so a new Meta.Background, on every lock; the image cache only
    // keeps a picture while something references it, so each lock decoded and
    // uploaded the file again while the screen faded in. One texture (~26 MB for
    // 2560²) while the style is on. The desktop wallpaper needs no hold: the
    // desktop's own background keeps it loaded.
    _holdImage() {
        const file = this._destroyed ? null : this._customFile();
        this._claimLive(file);
        const still = this._stillOf(file);
        if (still && this._heldFile?.equal(still))
            return;
        this._heldFile = still;
        this._heldImage = still ? Meta.BackgroundImageCache.get_default().load(still) : null;
    }

    // A lock-only video or animation is played by the live wallpaper hub, which
    // has to exist before the dialog is built
    _claimLive(file) {
        const path = file?.get_path();
        if (path && mediaKind(path) !== 'image')
            guarded('live wallpaper', () => getLiveHub().retain(LIVE_OWNER));
        else
            peekLiveHub()?.release(LIVE_OWNER);
    }

    // The picture GNOME can show by itself: a video's poster, once it has one
    _stillOf(file) {
        const path = file?.get_path();
        if (!path || !isVideoPath(path))
            return file;
        const poster = posterFor(path);
        return poster && GLib.file_test(poster, GLib.FileTest.EXISTS) ? Gio.File.new_for_path(poster) : null;
    }

    // The quick settings menu on the lock screen is GNOME's stock one: the suite is
    // off while locked, so none of its quick settings changes apply there. Keep the
    // icons as a status line but don't let the menu open. setSensitive(false) blocks
    // clicks, takes the button out of keyboard focus and also stops the shortcut
    // (Panel._toggleMenu skips a button that isn't reactive). Handed back when GNOME
    // destroys the dialog after unlock. hsx2theme's GDM extension does the same on
    // the login screen.
    _lockQuickSettings(dialog) {
        const qs = Main.panel?.statusArea?.quickSettings;
        if (dialog._hsx2QuickSettings || !qs?.reactive)
            return;
        qs.menu?.close();
        qs.setSensitive(false);
        dialog._hsx2QuickSettings = true;
        // The dialog can outlive this quickSettings (panel rebuilt while
        // locked); touching a destroyed actor only logs "already disposed".
        let qsGone = false;
        const qsDestroyId = qs.connect('destroy', () => {
            qsGone = true;
        });
        dialog.connect('destroy', () => {
            if (qsGone)
                return;
            qs.disconnect(qsDestroyId);
            qs.setSensitive(true);
        });
    }

    // One holder per monitor. The picture twice, each blurred once and then left
    // alone: the clock copy (light blur) under the prompt copy (heavy blur, darker).
    // The page change only fades the prompt copy and zooms their wrapper: opacity
    // and scale on a parent reuse the copies' cached blur, where animating the
    // radius re-blurred the whole screen every frame. Unblurred layers on top:
    // dark bands, accent glow, vignette. The holder and the background managers
    // go into `made` ({holder, managers}) as they are made, so the caller can
    // undo them if this throws.
    //
    // Nothing in the holder is a St widget. St restyles every widget below one
    // whose pseudo classes change, and a restyled widget redraws. The shield
    // changes several on the way in and out: :focus as the dialog takes and
    // drops the key focus, :first-child and :last-child (applied by St from an
    // idle) as the lock raises the shield in uiGroup and shows GNOME's lock
    // screen group. Each restyle used to reach the St.Widget under each blur,
    // so every monitor blurred both copies of its picture again, in the very
    // frame the fade started (~40 ms on three monitors) and again as it ended.
    // Plain actors keep the blur cached through all of it.
    //
    //   holder           the monitor, clipped to it
    //     intro          settles from INTRO_ZOOM when the dialog opens (_intro)
    //       zoom         page change (_lockBackground)
    //         fade → bg → picture      clock copy, then prompt copy
    //       bands, glow, vignette
    _makeBackground(monitorIndex, made) {
        const monitor = Main.layoutManager.monitors[monitorIndex];
        const {width, height} = monitor;
        const holder = made.holder = new Clutter.Actor({x: monitor.x, y: monitor.y, width, height, clip_to_allocation: true});
        const intro = new Clutter.Actor({width, height});
        intro.set_pivot_point(0.5, 0.5);
        holder.add_child(intro);
        const zoom = new Clutter.Actor({width, height});
        zoom.set_pivot_point(0.5, 0.5);
        intro.add_child(zoom);

        const custom = this._customFile();
        // null when live wallpapers are turned off
        const live = custom ? peekLiveHub()?.describe(custom.get_path()) ?? null : null;
        const file = custom ? this._stillOf(custom) : null;
        let background = null;
        // a video with neither a poster nor a player: the desktop wallpaper
        if (file || live) {
            background = new Meta.Background({meta_display: global.display});
            if (file)
                background.set_file(file, GDesktopEnums.BackgroundStyle.ZOOM);
            else
                background.set_color(BASE);
        }
        const pictures = [];
        const layer = (blur, i) => {
            const fade = new Clutter.Actor({width, height});
            const bg = new Clutter.Actor({
                width, height,
                background_color: BASE,
                effect: new Shell.BlurEffect({name: 'blur', radius: this._radius(blur), brightness: DIM[i]}),
            });
            const contrast = new Clutter.BrightnessContrastEffect();
            contrast.set_contrast(CONTRAST[i]);
            bg.add_effect_with_name('contrast', contrast);
            fade.add_child(bg);
            zoom.add_child(fade);
            pictures.push(bg);
            if (background) {
                // both copies share the one Meta.Background (and its texture)
                const actor = new Meta.BackgroundActor({meta_display: global.display, monitor: monitorIndex, width, height});
                actor.content.set({background, vignette: false});
                bg.add_child(actor);
            } else {
                // GNOME's BackgroundManager: jxl, xml slideshows, light/dark variants;
                // its cache hands both copies the same Meta.Background
                made.managers.push(new Background.BackgroundManager({container: bg, monitorIndex, controlPosition: false}));
            }
            return fade;
        };
        layer(BLUR_CLOCK, 0);
        const prompt = layer(this.settings.get_int(KEY_BLUR), 1);
        if (live) {
            for (const bg of pictures)
                peekLiveHub()?.attach(bg, live, {monitorIndex});
        }
        // Moving pictures: a blur cannot be cached. The clock page shows them
        // sharp, and the blurred copy is hidden (unmapped) until the prompt is up.
        // When live-on-lock is off ("lock-still"), the frame stays frozen so both
        // blurs can remain cached like a static wallpaper.
        const hub = peekLiveHub();
        const hasLive = Boolean(live) || made.managers.some(m => m.backgroundActor?.content?.background?._hsx2Live);
        const moving = hasLive && Boolean(hub?.animatesOnLock);
        if (moving) {
            const blur = pictures[0].get_effect('blur');
            blur.radius = 0;
            blur.enabled = false;
            // the blur effect dimmed; without it the contrast effect does
            pictures[0].get_effect('contrast').set_brightness(DIM[0] - 1);
        }
        const floor = moving ? 0 : MIN_FADE;
        prompt.opacity = floor;
        prompt.visible = floor > 0;
        prompt._hsx2Floor = floor;

        // dark bands top and bottom keep the clock, top bar and strip readable
        const band = Math.round(height * 0.32);
        intro.add_child(bandArea(0, width, band, SCRIM_TOP));
        intro.add_child(bandArea(height - band, width, band, SCRIM_BOTTOM));
        // accent glow behind the avatar (prompt only), then the vignette
        const glow = radialArea(width, height, GLOW);
        glow.opacity = 0;
        intro.add_child(glow);
        intro.add_child(radialArea(width, height, VIGNETTE));

        holder._hsx2 = {intro, zoom, prompt, glow};
    }

    // Every frame of the page change: opacity and scale only (see _makeBackground)
    _lockBackground(dialog) {
        const p = clamp(dialog._hsx2Progress ?? 0, 0, 1);
        for (const holder of dialog._backgroundGroup) {
            const parts = holder._hsx2;
            if (!parts)
                continue;
            const opacity = Math.max(parts.prompt._hsx2Floor, Math.round(255 * p));
            parts.prompt.opacity = opacity;
            parts.prompt.visible = opacity > 0;
            parts.zoom.scale_x = parts.zoom.scale_y = 1 + BG_ZOOM * p;
            parts.glow.opacity = Math.round(255 * p);
        }
        if (dialog._hsx2Overlay)
            dialog._hsx2Overlay.opacity = Math.round(255 * (1 - p));
    }

    // ---------- clock page ----------

    _clockStyle(dialog) {
        const clock = dialog._clock;
        if (!clock?._time || this._destroyed)
            return;
        const z = this._sizes();
        if (!clock._hsx2) {
            // the digits over shifted copies of their text (not of the label, which
            // would repeat its shadow 8 times). Everything centred at its natural
            // size: a clone stretched by the layout scales the text it copies.
            // The label keeps GNOME's padding; _boldClock moves the copies onto the text.
            const C = Clutter.ActorAlign.CENTER;
            const row = new St.Widget({layout_manager: new Clutter.BinLayout(), x_align: C});
            const bold = BOLD_DIRS.map(dir => {
                const c = new Clutter.Clone({source: clock._time.clutter_text, x_align: C, y_align: C});
                c._hsx2Dir = dir;
                row.add_child(c);
                return c;
            });
            const align = {x: clock._time.x_align, y: clock._time.y_align};
            clock.remove_child(clock._time);
            clock._time.set({x_align: C, y_align: C});
            row.add_child(clock._time);
            clock.insert_child_at_index(row, 0);
            clock._time.add_style_class_name('hsx2-clock-time');
            // runs after GNOME's own _updateClock (connected first), then re-formats;
            // do not disconnect _wallClock on clock destroy because GNOME's
            // Clock._onDestroy() already runs _wallClock.run_dispose() first
            // (which disconnects all handlers in C).
            const id = clock._wallClock.connect('notify::clock', () => this._formatClock(clock));
            const allocId = clock._time.connect('notify::allocation', () => this._boldClock(clock));
            const destroyId = clock.connect('destroy', () => {
                delete clock._hsx2;
            });
            clock._hsx2 = {row, bold, align, id, allocId, destroyId};
        }
        clock._time.set_style(`font-size: ${z.time}px;`);
        clock._hsx2.d = Math.max(1, Math.round(z.time * CLOCK_BOLD * sf()));
        this._boldClock(clock);
        clock._date.set_style(`font-size: ${z.date}px; margin-top: ${Math.round(22 * z.k)}px;`);
        // Letter spacing goes through Pango markup: St's CSS letter-spacing is left
        // out of the label's natural width, so the text ended in "…".
        clock._hsx2.dateSpacing = z.date * 0.18;
        // GNOME puts the stack at a third of the height and Doto has a tall ascent;
        // lift the digits and date so the glyphs start at ~38% like the design.
        const lift = -Math.round(z.h * 0.029 * sf());
        for (const a of [clock._hsx2.row, clock._date]) {
            a._hsx2Y = lift;
            a.translation_y = lift;
        }
        this._formatClock(clock);
    }

    // Copies sit centred in the row, the text sits inside the label's padding
    _boldClock(clock) {
        const h = clock._hsx2, label = clock._time, text = label.clutter_text;
        if (!h)
            return;
        const ox = text.x + text.width / 2 - label.width / 2;
        const oy = text.y + text.height / 2 - label.height / 2;
        for (const c of h.bold)
            c.set({translation_x: Math.round(ox + c._hsx2Dir[0] * h.d), translation_y: Math.round(oy + c._hsx2Dir[1] * h.d)});
    }

    // Always 24h, whatever clock-format says; seconds when GNOME shows them
    _formatClock(clock) {
        // "14:24:05", "2∶24∶05 PM" (GNOME uses U+2236 in 12h mode)
        const seconds = /\d\s*[:∶]\s*\d{2}\s*[:∶]\s*\d{2}/u.test(clock._wallClock.clock);
        const now = GLib.DateTime.new_now_local();
        const parts = ['%H', '%M', ...seconds ? ['%S'] : []].map(f => now.format(f));
        clock._time.clutter_text.set_markup(parts.join(COLON));
        const date = formatDateWithCFormatString(new Date(), '%A · %-d %B');
        spaced(clock._date, date.toLocaleUpperCase(), clock._hsx2.dateSpacing);
    }

    _clearClockStyle(dialog) {
        this._dropOverlay(dialog);
        const clock = dialog._clock;
        if (!clock?._time)
            return;
        const h = clock._hsx2;
        if (h) {
            if (h.destroyId)
                clock.disconnect(h.destroyId);
            clock._wallClock.disconnect(h.id);
            clock._time.disconnect(h.allocId);
            h.row.remove_child(clock._time);
            clock._time.set({x_align: h.align.x, y_align: h.align.y});
            clock.insert_child_at_index(clock._time, 0);
            h.row.destroy();
            delete clock._hsx2;
        }
        clock._time.remove_style_class_name('hsx2-clock-time');
        clock._time.set_style(null);
        clock._date.set_style(null);
        clock._date.translation_y = 0;
        delete clock._date._hsx2Y;
        clock._date.clutter_text.use_markup = false;
        clock._date.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        clock.set_style(null);
        clock._time.clutter_text.use_markup = false;
        clock._updateClock?.();
    }

    // Overlay on the primary monitor, above the background and below the dialog:
    // the unlock hint and the status strip. It fades out with the clock.
    _syncOverlay(dialog, force = false) {
        if (this._destroyed || !dialog._clock?._hint)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const strip = this.settings.get_boolean(KEY_STRIP);
        const key = [mon.x, mon.y, mon.width, mon.height, sf(), strip].join();
        if (!force && dialog._hsx2Overlay?._hsx2Key === key)
            return;
        this._dropOverlay(dialog);

        const {k} = this._sizes();
        const px = n => Math.round(n * k);
        const ov = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x: mon.x, y: mon.y, width: mon.width, height: mon.height,
        });
        ov._hsx2Key = key;

        const hint = dialog._clock._hint;
        dialog._clock.remove_child(hint);
        hint.set_style(`margin-top: 0; font-size: ${px(13)}px;`);
        const hintBin = new St.Bin({
            child: hint,
            x_expand: true, y_expand: true,
            y_align: Clutter.ActorAlign.END,
            style: `margin-bottom: ${px(strip ? 170 : 72)}px;`,
        });
        ov.add_child(hintBin);
        ov._hsx2Hint = hintBin;

        if (strip) {
            this._sources ??= new StatusSources();
            ov._hsx2Strip = new LockStatusStrip(this._sources, k);
            ov.add_child(ov._hsx2Strip.actor);
        }
        // notifications sit at the bottom of GNOME's column: keep them above the
        // hint (and the strip), and cap their height
        dialog._notificationsBox?.set_style(
            `padding-top: ${px(NOTIFS.top)}px; padding-bottom: ${px(strip ? NOTIFS.gapStrip : NOTIFS.gap)}px; max-height: ${px(NOTIFS.maxH)}px;`);
        dialog._notificationsBox?._notificationBox.set_style(
            `width: ${px(NOTIFS.width)}px; font-size: ${px(NOTIFS.font)}px;`);

        dialog.insert_child_above(ov, dialog._backgroundGroup);
        ov.opacity = Math.round(255 * (1 - clamp(dialog._hsx2Progress ?? 0, 0, 1)));
        dialog._hsx2Overlay = ov;
    }

    _dropOverlay(dialog) {
        const ov = dialog._hsx2Overlay;
        if (!ov)
            return;
        delete dialog._hsx2Overlay;
        const hint = dialog._clock?._hint;
        if (hint && ov._hsx2Hint && hint.get_parent() === ov._hsx2Hint) {
            ov._hsx2Hint.set_child(null);
            hint.set_style(null);
            dialog._clock.add_child(hint);
        }
        ov.destroy();
        dialog._notificationsBox?.set_style(null);
        dialog._notificationsBox?._notificationBox.set_style(null);
    }

    // ---------- notifications ----------

    // GNOME gives every app with unread notifications a card with a 48px icon and,
    // for an app allowed to show details on the lock screen (a chat app such as
    // Ferdium), one line per unread message, each styled as the count badge. A dozen
    // chats filled the column and pushed the clock up. Here each app is one slim
    // card: icon, app name, count and time of the newest, then that newest message
    // ("N new notifications" for an app that hides details). NotificationsBox is not
    // exported, so its two card builders are replaced on the dialog's instance and
    // the cards it already built are rebuilt, as GNOME does on a policy change.
    _notifications(dialog) {
        const nb = dialog._notificationsBox;
        if (!nb?._sources || nb._hsx2 || this._destroyed)
            return;
        nb._hsx2 = true;
        nb._makeNotificationSource = (source, box) => this._notifCard(source, box, false);
        nb._makeNotificationDetailedSource = (source, box) => this._notifCard(source, box, true);
        nb._notificationBox.add_style_class_name('hsx2-notifications');
        nb._scrollView.add_style_class_name('hsx2-notifications-scroll');
        nb._scrollView.overlay_scrollbars = true;
        this._rebuildNotifications(nb);
    }

    _plainNotifications(dialog) {
        const nb = dialog._notificationsBox;
        if (!nb?._hsx2)
            return;
        delete nb._hsx2;
        delete nb._makeNotificationSource;
        delete nb._makeNotificationDetailedSource;
        nb._notificationBox.remove_style_class_name('hsx2-notifications');
        nb._scrollView.remove_style_class_name('hsx2-notifications-scroll');
        nb._scrollView.overlay_scrollbars = false;
        this._rebuildNotifications(nb);
    }

    _rebuildNotifications(nb) {
        for (const [source, obj] of nb._sources) {
            obj.sourceBox.destroy_all_children();
            obj.sourceBox.remove_style_class_name('hsx2-notif');
            obj.titleLabel = obj.countLabel = null;
            nb._showSource(source, obj, obj.sourceBox);
        }
        nb._updateVisibility();
    }

    // Returns [titleLabel, countLabel] like GNOME's builders. GNOME rebuilds a
    // detailed card on every count change but updates a plain one in place through
    // countLabel.text, so a plain card gets a stand-in that refreshes the card.
    _notifCard(source, box, detailed) {
        const center = Clutter.ActorAlign.CENTER;
        box.add_style_class_name('hsx2-notif');
        const icon = new St.Icon({
            style_class: 'unlock-dialog-notification-icon hsx2-notif-icon',
            fallback_icon_name: 'application-x-executable',
            y_align: center,
        });
        source.bind_property('icon', icon, 'gicon', GObject.BindingFlags.SYNC_CREATE);

        const app = new St.Label({style_class: 'hsx2-notif-app', y_align: center});
        source.bind_property_full('title', app, 'text', GObject.BindingFlags.SYNC_CREATE,
            (_b, v) => [true, v?.replace(/\n/g, ' ') ?? ''], null);
        const count = new St.Label({style_class: 'hsx2-notif-count', y_align: center});
        const time = new St.Label({
            style_class: 'hsx2-notif-time',
            x_expand: true, x_align: Clutter.ActorAlign.END, y_align: center,
        });
        const head = new St.BoxLayout({style_class: 'hsx2-notif-head'});
        head.add_child(app);
        head.add_child(count);
        head.add_child(time);

        // an app that hides details only says how many: dimmer than a message
        const body = new St.Label({style_class: detailed ? 'hsx2-notif-body' : 'hsx2-notif-body hsx2-notif-hidden'});
        body.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const text = new St.BoxLayout({
            style_class: 'hsx2-notif-text',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true, y_align: center,
        });
        text.add_child(head);
        text.add_child(body);
        box.add_child(icon);
        box.add_child(text);

        const update = () => {
            const unseen = source.notifications.filter(n => !n.acknowledged);
            const last = unseen.at(-1);
            count.text = `${unseen.length}`;
            count.visible = unseen.length > 1;
            time.text = last?.datetime?.format('%H:%M') ?? '';
            if (detailed && last) {
                const title = fixMarkup((last.title ?? '').replace(/\n/g, ' '), false);
                const msg = last.body ? fixMarkup(last.body.replace(/\n/g, ' '), last.useBodyMarkup) : '';
                body.clutter_text.set_markup([title && `<b>${title}</b>`, msg].filter(Boolean).join('  '));
            } else {
                body.text = newCount(unseen.length);
            }
        };
        update();
        box.visible = source.unseenCount > 0;   // GNOME's _showSource also applies the policy
        if (detailed)
            return [app, null];
        return [app, {
            set text(_v) {
                update();
            },
            set visible(_v) {},
        }];
    }

    // The dialog opens inside ScreenShield.activate(), but the suite's lock fade
    // (lib/shieldFx.js) first paints it at an invisible opacity for a few
    // hundred ms while the blurs are made: the intro would be nearly over by the
    // time anyone saw it. So it plays again from the start as the fade starts.
    _intro(dialog) {
        this._playIntro(dialog);
        if (!isLockAnimating())
            return;
        let gone = false;
        const cancel = onLockFadeStart(() => guarded('intro', () => {
            if (!gone && !this._destroyed)
                this._playIntro(dialog);
        }));
        dialog.connect('destroy', () => {
            gone = true;
            cancel();
        });
    }

    // Each monitor's background settles from INTRO_ZOOM about its own centre
    // (zooming the background group, which spans every monitor, moved each
    // picture off centre and let its neighbour in at the edges); the clock,
    // the date and the strip rise into place.
    _playIntro(dialog) {
        for (const holder of dialog._backgroundGroup) {
            const intro = holder._hsx2?.intro;
            if (!intro)
                continue;
            intro.remove_all_transitions();
            intro.set({scale_x: INTRO_ZOOM, scale_y: INTRO_ZOOM});
            intro.ease({scale_x: 1, scale_y: 1, duration: 1000, mode: M.EASE_OUT_CUBIC});
        }
        enter(dialog._clock?._hsx2?.row ?? dialog._clock?._time, {delay: 120, dy: -16, scale: 0.97, duration: 800});
        enter(dialog._clock?._date, {delay: 220, dy: 10, duration: 700});
        dialog._hsx2Overlay?._hsx2Strip?.intro();
    }

    // ---------- password page (mirrored in the GDM extension) ----------

    _promptStyle(prompt) {
        if (this._destroyed || !prompt?._inputWell)
            return;
        const {k, avatar} = this._sizes();
        const px = n => Math.round(n * k);
        const P = PROMPT;
        this._underline(prompt);

        const w = prompt._userWell?.child;
        if (w?._avatar && !w._hsx2Frame) {
            // thin frame 10px around the picture
            const av = w._avatar;
            const frame = new St.Bin({
                style_class: 'hsx2-avatar-frame',
                style: `padding: ${px(P.frame)}px;`,
                x_align: Clutter.ActorAlign.CENTER,
            });
            w.remove_child(av);
            frame.set_child(av);
            w.insert_child_at_index(frame, 0);
            w._hsx2Frame = frame;
        }
        if (w) {
            avatarSize(w._avatar, avatar, this);
            w.set_style(`spacing: ${px(P.nameGap)}px;`);
            const labels = w._label instanceof St.Label ? [w._label]
                : [w._label?._realNameLabel, w._label?._userNameLabel];
            labels.forEach(l => l?.set_style(`font-size: ${px(P.name)}px; margin: 0; padding: 0;`));
        }

        // GNOME pads both prompt layouts (24px top, 12px bottom): the design has none
        prompt.set_style(`width: ${px(P.width)}px; spacing: ${px(P.gap)}px; padding: 0;`);
        prompt._inputWell.set_style(`width: ${px(P.width)}px; padding: 0;`);
        const pad = P.pad.map(v => `${px(v)}px`).join(' ');
        for (const e of [prompt._passwordEntry, prompt._textEntry]) {
            if (!e)
                continue;
            // wide left padding, narrow right + eye icon: the text area is centred in the column
            e.set_style(`font-size: ${px(P.font)}px; min-height: ${px(P.minH)}px; padding: ${pad};`);
            e.clutter_text.x_align = Clutter.ActorAlign.CENTER;
            centreHint(e, this);
        }
        if (prompt._defaultButtonWell && prompt._hsx2Back)
            prompt._defaultButtonWell.translation_x = -P.well * k * sf();
    }

    // Underline under the entry: 1px base, an accent line that opens from the centre
    // on focus, and a short accent bar that sweeps back and forth while verifying.
    _underline(prompt) {
        if (prompt._hsx2Line || !prompt._mainBox)
            return;
        const line = new St.Widget({style_class: 'hsx2-line', layout_manager: new Clutter.BinLayout(), x_expand: true});
        const base = new St.Widget({style_class: 'hsx2-line-base', x_expand: true, y_expand: true, y_align: Clutter.ActorAlign.END});
        const fill = new St.Widget({style_class: 'hsx2-line-fill', x_expand: true, y_expand: true, scale_x: 0});
        const sweep = new St.Widget({style_class: 'hsx2-line-sweep', x_align: Clutter.ActorAlign.START, y_expand: true, opacity: 0});
        fill.set_pivot_point(0.5, 0.5);
        line.add_child(base);
        line.add_child(fill);
        line.add_child(sweep);
        let sweepLaterId = 0;
        line.connect('notify::width', () => {
            const targetW = Math.round(line.width * 0.28);
            if (targetW === sweep.width || sweepLaterId)
                return;
            // Defer width mutation out of allocation so Mutter does not warn
            // "needs an allocation" on the AuthPrompt ancestor chain.
            sweepLaterId = global.compositor.get_laters().add(
                Meta.LaterType.BEFORE_REDRAW, () => {
                    sweepLaterId = 0;
                    const w = Math.round(line.width * 0.28);
                    if (w !== sweep.width)
                        sweep.width = w;
                    return GLib.SOURCE_REMOVE;
                });
        });
        line.connect('destroy', () => {
            if (sweepLaterId) {
                global.compositor.get_laters().remove(sweepLaterId);
                sweepLaterId = 0;
            }
        });
        const idx = prompt._inputWell.get_children().indexOf(prompt._mainBox);
        prompt._inputWell.insert_child_at_index(line, idx + 1);
        prompt._hsx2Line = {line, fill, sweep};
        for (const e of [prompt._passwordEntry, prompt._textEntry]) {
            e?.clutter_text.connectObject(
                'key-focus-in', () => this._focusLine(prompt),
                'key-focus-out', () => this._focusLine(prompt), this);
        }
        this._track(prompt);
        this._focusLine(prompt, true);
    }

    _hasFocus(prompt) {
        const f = global.stage.key_focus;
        return !!f && (f === prompt._passwordEntry?.clutter_text || f === prompt._textEntry?.clutter_text);
    }

    _focusLine(prompt, instant = false) {
        const L = prompt._hsx2Line;
        if (!L || prompt._hsx2Verifying || prompt._hsx2Error)
            return;
        const scale = this._hasFocus(prompt) ? 1 : 0;
        if (instant)
            L.fill.scale_x = scale;
        else
            L.fill.ease({scale_x: scale, duration: 350, mode: M.EASE_OUT_CUBIC});
    }

    _track(prompt) {
        if (this._prompts.has(prompt))
            return;
        this._prompts.add(prompt);
        prompt.connectObject('destroy', () => this._prompts.delete(prompt), this);
    }

    // setUser() runs while the password page is still hidden, where an ease
    // jumps straight to its end: each part rises in once it is on stage.
    _promptIntro(prompt) {
        const rise = (actor, opts) => whenMapped(actor, () => guarded('prompt', () => {
            if (!this._destroyed)
                enter(actor, opts);
        }));
        const w = prompt._userWell?.child;
        // GNOME already grows the whole prompt from 0.3 over 300ms: keep these subtle
        if (w) {
            rise(w._hsx2Frame ?? w._avatar ?? w, {dy: 0, scale: 0.94, duration: 550});
            rise(w._label, {delay: 60, dy: 8, duration: 500});
        }
        rise(prompt._inputWell, {delay: 120, dy: 10, duration: 500});
        if (prompt._hsx2Back?.visible)
            rise(prompt._hsx2Back, {delay: 170, dy: 8, duration: 500});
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
            well.set({width: 0, translation_x: -PROMPT.well * this._sizes().k * sf()});
        }
        prompt._mainBox.add_style_class_name('hsx2-input-row');
        prompt._hsx2Back = btn;
        this._track(prompt);
    }

    _restorePrompt(prompt) {
        try {
            prompt.disconnectObject(this);
            for (const e of [prompt._passwordEntry, prompt._textEntry])
                e?.clutter_text.disconnectObject(this);
            prompt._hsx2Line?.line.destroy();
            delete prompt._hsx2Line;
            const w = prompt._userWell?.child, frame = w?._hsx2Frame;
            if (frame && w._avatar) {
                frame.set_child(null);
                w.insert_child_at_index(w._avatar, 0);
                frame.destroy();
                delete w._hsx2Frame;
            }
            avatarSize(w?._avatar, 0, this);
            w?.set_style(null);
            prompt.set_style(null);
            prompt._inputWell?.set_style(null);
            [prompt._passwordEntry, prompt._textEntry].forEach(e => {
                e?.set_style(null);
                centreHint(e, this, false);
            });
        } catch (e) {
            logError(e, '[GCM] lock screen restore failed');
        }
        this._restoreBackRow(prompt);
    }

    _restoreBackRow(prompt) {
        const btn = prompt._hsx2Back, o = prompt._hsx2Orig;
        if (!btn || !o)
            return;
        try {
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

    // Verifying: accent frame + ring, the focus line gives way to a sweeping bar.
    _verifying(prompt, on) {
        const frame = prompt._userWell?.child?._hsx2Frame;
        if (on)
            frame?.add_style_class_name('hsx2-verifying');
        else
            frame?.remove_style_class_name('hsx2-verifying');
        const L = prompt._hsx2Line;
        if (!L || !!prompt._hsx2Verifying === on)
            return;
        prompt._hsx2Verifying = on;
        L.sweep.remove_all_transitions();
        if (on) {
            L.fill.ease({scale_x: 0, duration: 200, mode: M.EASE_OUT_QUAD});
            L.sweep.set({translation_x: 0, opacity: 255});
            L.sweep.ease({
                translation_x: Math.max(0, L.line.width - L.sweep.width),
                duration: 1100, mode: M.EASE_IN_OUT_QUAD, repeatCount: -1, autoReverse: true,
            });
        } else {
            L.sweep.set({opacity: 0, translation_x: 0});
            this._focusLine(prompt);
        }
    }

    // Wrong password: frame and underline turn red, the column shakes hard.
    _flashError(prompt) {
        if (!prompt || this._destroyed)
            return;
        this._verifying(prompt, false);
        const frame = prompt._userWell?.child?._hsx2Frame;
        const L = prompt._hsx2Line;
        frame?.add_style_class_name('hsx2-error');
        prompt._hsx2Error = true;
        if (L) {
            L.fill.remove_all_transitions();
            L.fill.add_style_class_name('hsx2-error');
            L.fill.scale_x = 1;
        }
        this._shake(prompt);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1100, () => {
            this._timeouts.delete(id);
            // closed meanwhile (unlocked, or back to the clock): nothing to reset
            if (!this._prompts.has(prompt))
                return GLib.SOURCE_REMOVE;
            try {
                prompt._hsx2Error = false;
                prompt._userWell?.child?._hsx2Frame?.remove_style_class_name('hsx2-error');
                prompt._hsx2Line?.fill.remove_style_class_name('hsx2-error');
                this._focusLine(prompt);
            } catch {}
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    _shake(actor) {
        const s = this._sizes().k * sf();
        actor.remove_transition('translation-x');
        const step = i => {
            if (i >= SHAKE.length)
                return;
            actor.ease({
                translation_x: SHAKE[i] * s,
                duration: i === 0 ? 80 : 95,
                mode: M.EASE_OUT_QUAD,
                onStopped: finished => finished && step(i + 1),
            });
        };
        step(0);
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
        const refresh = () => globalThis[STATE]?.refresh();
        this.#settings.connectObject(
            `changed::${KEY_ENABLED}`, () => this.#sync(),
            `changed::${KEY_CLOCK}`, refresh,
            `changed::${KEY_BLUR}`, refresh,
            `changed::${KEY_BACKGROUND}`, refresh,
            `changed::${KEY_STRIP}`, refresh,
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
