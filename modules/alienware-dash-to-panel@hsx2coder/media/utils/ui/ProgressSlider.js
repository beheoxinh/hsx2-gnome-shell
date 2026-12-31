import St from "gi://St";
import GObject from "gi://GObject";
import GLib from "gi://GLib";
import Gio from "gi://Gio";
import Clutter from "gi://Clutter";
import * as Slider from "resource:///org/gnome/shell/ui/slider.js";

export const ProgressSlider = GObject.registerClass(
  {
    Signals: {
      seek: { param_types: [GObject.TYPE_DOUBLE] },
      "drag-begin": {},
      "drag-end": {},

      "slider-ratio-changed": { param_types: [GObject.TYPE_DOUBLE] },
    },
  },
  class ProgressSlider extends St.BoxLayout {
    _init() {
      super._init({
        vertical: true,
        style: "spacing: 4px; margin-bottom: 14px;",
      });

      this._updateInterval = null;
      this._resumeTimeout = null;
      this._sliderDragging = false;
      this._currentPosition = 0;
      this._trackLength = 0;
      this._isPlaying = false;
      this._playerName = null;
      this._trackId = null;
      this._canSeek = true;
      this._isDestroyed = false;
      this._pendingPositionCall = false;
      this._loggedPositionWarn = false;
      this._playerPositionLost = false;

      // Per-player snapshot so switching tabs never causes a jump or flicker
      this._playerCache = new Map();

      // Root fix: the actor is frequently destroyed by a parent cascade
      // (a grandparent tears the tree down), which does NOT invoke this
      // class's destroy() override, so _isDestroyed stayed false and the
      // 1s position source kept writing .text on finalized St.Labels.
      // Clutter emits ::destroy for every destroyed actor, cascades included.
      this.connect('destroy', () => {
        this._isDestroyed = true;
        this.stopPositionUpdate();
        if (this._resumeTimeout) {
          GLib.source_remove(this._resumeTimeout);
          this._resumeTimeout = null;
        }
        this._playerCache.clear();
      });

      // The 1 s position timer only runs while the slider is on screen. It is
      // started by notify::mapped when the popup opens, so no idle timer
      // wakes the shell while the popup is closed.
      this.connect('notify::mapped', () => {
        if (this._isDestroyed) return;
        if (!this.is_mapped()) this.stopPositionUpdate();
        else if (this._isPlaying) this.startPositionUpdate();
      });

      this._buildUI();
    }

    _buildUI() {
      const sliderContainer = new St.BoxLayout({ style: "margin: 0 8px;" });

      this._positionSlider = new Slider.Slider(0);
      // GNOME Shell 50's BarLevel (Slider extends BarLevel) reads the
      // -barlevel-* custom properties during repaint. Shell themes that never
      // define them (e.g. Qogir-Square-Dark) leave the colors undefined, so
      // cr.setSourceColor() throws "TypeError: color is undefined" on every
      // position tick and the progress bar never paints. The class below is
      // styled in the module stylesheet so the widget is theme-independent.
      this._positionSlider.add_style_class_name("amc-media-progress-bar");
      this._positionSlider.accessible_name = "Position";

      this._sliderChangedId = this._positionSlider.connect(
        "notify::value",
        () => {
          if (this._sliderDragging) this._onDragMove();
        },
      );

      this._positionSlider.connect("drag-begin", () => {
        this._sliderDragging = true;
        this.stopPositionUpdate();
        this.emit("drag-begin");
      });

      this._positionSlider.connect("drag-end", () => {
        if (!this._sliderDragging) return;
        this._sliderDragging = false;
        const pos = this._positionSlider.value * this._trackLength;
        this.emit("seek", pos / 1_000_000);
        this.emit("drag-end");
        this._saveCacheForCurrentPlayer();

        if (this._resumeTimeout) {
          GLib.source_remove(this._resumeTimeout);
          this._resumeTimeout = null;
        }
        this._resumeTimeout = GLib.timeout_add(
          GLib.PRIORITY_DEFAULT,
          200,
          () => {
            this._resumeTimeout = null;
            if (!this._isDestroyed && this._isPlaying)
              this.startPositionUpdate();
            return GLib.SOURCE_REMOVE;
          },
        );
      });

      sliderContainer.add_child(this._positionSlider);
      this.add_child(sliderContainer);

      const timeBox = new St.BoxLayout({ style: "margin: 0 8px;" });

      // Styled by .amc-time-label (tabular digits so the width does not
      // jitter every second). Dimmed via opacity: St CSS has no
      // color-mix(), the old inline value was dropped by the parser.
      this._currentTimeLabel = new St.Label({
        text: "0:00",
        style_class: "amc-time-label",
        opacity: 175,
      });
      this._totalTimeLabel = new St.Label({
        text: "0:00",
        style_class: "amc-time-label",
        opacity: 125,
        x_align: Clutter.ActorAlign.END,
        x_expand: true,
      });

      timeBox.add_child(this._currentTimeLabel);
      timeBox.add_child(this._totalTimeLabel);
      this.add_child(timeBox);
    }

    setPlayerName(name) {
      if (this._playerName === name) return;
      if (this._isDestroyed) return;
      this._saveCacheForCurrentPlayer();
      this._playerName = name;
      this._loggedPositionWarn = false;
      this._playerPositionLost = false;
      this._restoreCacheForCurrentPlayer();
    }

    updatePlaybackState(isPlaying, metadata, _status, canSeek = true) {
      if (this._isDestroyed) return;
      this._isPlaying = isPlaying;

      // A player that restarts under the same bus name (crash, relaunch)
      // never goes through setPlayerName(); a playback state update is
      // the proof it is back, so stop treating its position as lost.
      if (isPlaying && this._playerPositionLost) {
        this._playerPositionLost = false;
        this._loggedPositionWarn = false;
      }

      if (metadata) {
        this._trackLength = metadata["mpris:length"] || 0;
        this._trackId = metadata["mpris:trackid"] || null;
        this._totalTimeLabel.text = this._formatTime(
          this._trackLength / 1_000_000,
        );

        if (!this._trackId || !this._trackLength) {
          this.stopPositionUpdate();
          this._canSeek = false;
          this._positionSlider.reactive = false;
          this.visible = false;
          return;
        }
        // Player may advertise CanSeek=false (e.g. live streams): show the bar, lock it.
        this._canSeek = canSeek !== false;
        this._positionSlider.reactive = this._canSeek;
        this.visible = true;
      }

      if (isPlaying) this.startPositionUpdate();
      else this.stopPositionUpdate();
    }

    startPositionUpdate() {
      if (this._isDestroyed) return;
      // Hidden: notify::mapped starts the timer once the popup is shown.
      if (!this.is_mapped()) return;
      this.stopPositionUpdate();
      this._updateSliderPosition();

      this._updateInterval = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        1000,
        () => {
          if (this._isDestroyed) return GLib.SOURCE_REMOVE;
          // Nobody sees the slider while the popup is closed: stop the 1s
          // timer until notify::mapped restarts it on reopen.
          if (!this.is_mapped()) {
            this._updateInterval = null;
            return GLib.SOURCE_REMOVE;
          }
          if (!this._sliderDragging && this._isPlaying)
            this._updateSliderPosition();
          return GLib.SOURCE_CONTINUE;
        },
      );
    }

    stopPositionUpdate() {
      if (this._updateInterval) {
        GLib.source_remove(this._updateInterval);
        this._updateInterval = null;
      }
    }

    onSeeked(position) {
      if (this._isDestroyed) return;
      this._currentPosition = position;
      if (!this._sliderDragging) {
        this._applyPosition(position);
        this._saveCacheForCurrentPlayer();
      }
    }

    _hardReset() {
      this.stopPositionUpdate();
      this._currentPosition = 0;
      this._sliderDragging = false;

      this._positionSlider.block_signal_handler(this._sliderChangedId);
      this._positionSlider.value = 0;
      this._positionSlider.unblock_signal_handler(this._sliderChangedId);

      this._currentTimeLabel.text = "0:00";
      this._totalTimeLabel.text = "0:00";
    }

    get currentPosition() {
      return this._currentPosition;
    }
    get trackLength() {
      return this._trackLength;
    }
    set trackLength(v) {
      this._trackLength = v;
    }
    get sliderValue() {
      return this._positionSlider.value;
    }

    _onDragMove() {
      if (!this._trackLength) return;
      const ratio = this._positionSlider.value;
      this._currentTimeLabel.text = this._formatTime(
        (ratio * this._trackLength) / 1_000_000,
      );
      this._emitRatio(ratio);
    }

    // Emit slider-ratio-changed, guarded so a destroyed widget never throws
    _emitRatio(ratio) {
      if (this._isDestroyed) return;
      try {
        this.emit("slider-ratio-changed", ratio);
      } catch (_) {console.warn('[dash-to-panel] _emitRatio: ' + ((_ && _.message) ? _.message : _)) }
    }

    _saveCacheForCurrentPlayer() {
      if (!this._playerName) return;
      this._playerCache.set(this._playerName, {
        position: this._currentPosition,
        length: this._trackLength,
        sliderValue: this._positionSlider.value,
        currentTimeText: this._currentTimeLabel.text,
        totalTimeText: this._totalTimeLabel.text,
      });
    }

    _restoreCacheForCurrentPlayer() {
      const c = this._playerCache.get(this._playerName);
      if (c) {
        this._currentPosition = c.position;
        this._trackLength = c.length;
        this._positionSlider.block_signal_handler(this._sliderChangedId);
        this._positionSlider.value = c.sliderValue;
        this._positionSlider.unblock_signal_handler(this._sliderChangedId);
        this._currentTimeLabel.text = c.currentTimeText;
        this._totalTimeLabel.text = c.totalTimeText;
        // Sync vinyl rotation to restored position immediately
        this._emitRatio(c.sliderValue);
      } else {
        this._hardReset();
      }
    }

    _updateSliderPosition() {
      if (
        this._isDestroyed ||
        this._sliderDragging ||
        !this._playerName ||
        this._playerPositionLost ||
        !this._trackLength ||
        this._pendingPositionCall
      )
        return;

      this._pendingPositionCall = true;
      const askedPlayer = this._playerName;
      const askedTrackId = this._trackId;
      const cancellable = (this._cancellable ??= new Gio.Cancellable());
      Gio.DBus.session.call(
        askedPlayer,
        "/org/mpris/MediaPlayer2",
        "org.freedesktop.DBus.Properties",
        "Get",
        new GLib.Variant("(ss)", ["org.mpris.MediaPlayer2.Player", "Position"]),
        null,
        Gio.DBusCallFlags.NONE,
        1000,
        cancellable,
        (conn, result) => {
          if (cancellable.is_cancelled()) return;
          this._pendingPositionCall = false;
          // A reply for a player the user has since switched away from must not
          // land in the current player's snapshot or set its lost flag.
          if (this._isDestroyed || this._sliderDragging ||
              askedPlayer !== this._playerName || askedTrackId !== this._trackId) return;
          try {
            const reply = conn.call_finish(result);
            const pos = reply.recursiveUnpack()[0];
            if (pos !== null && pos !== undefined)
              this._currentPosition = pos;
          } catch (_e) {
            if (!this._loggedPositionWarn) {
              this._loggedPositionWarn = true;
              console.warn('[dash-to-panel] _updateSliderPosition: ' + ((_e && _e.message) ? _e.message : _e));
            }
              // Player loss: the bus name is no longer activatable (player closed).
              // Stop polling the dead player; cleared when a new player name is bound.
              const errMsg = (_e && _e.message) ? _e.message : String(_e);
              if (errMsg.includes('ServiceUnknown') || errMsg.includes('NameHasNoOwner'))
                this._playerPositionLost = true;
          }
          this._applyPosition(this._currentPosition);
          this._saveCacheForCurrentPlayer();
        },
      );
    }

    _applyPosition(position) {
      if (this._isDestroyed) return;
      position = Math.max(0, Math.min(position, this._trackLength));
      const ratio = this._trackLength > 0 ? position / this._trackLength : 0;

      this._positionSlider.block_signal_handler(this._sliderChangedId);
      this._positionSlider.value = ratio;
      this._positionSlider.unblock_signal_handler(this._sliderChangedId);

      this._currentTimeLabel.text = this._formatTime(position / 1_000_000);

      // Always notify so vinyl art stays locked to playback position
      this._emitRatio(ratio);
    }

    _formatTime(seconds) {
      if (!seconds || isNaN(seconds) || seconds < 0) return "0:00";
      seconds = Math.floor(seconds);
      const h = Math.floor(seconds / 3600);
      const m = Math.floor((seconds % 3600) / 60);
      const s = seconds % 60;
      if (h > 0)
        return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
      return `${m}:${String(s).padStart(2, "0")}`;
    }

    destroy() {
      this._isDestroyed = true;
      this._cancellable?.cancel();
      this._cancellable = null;
      this.stopPositionUpdate();

      if (this._resumeTimeout) {
        GLib.source_remove(this._resumeTimeout);
        this._resumeTimeout = null;
      }
      if (this._sliderChangedId) {
        this._positionSlider.disconnect(this._sliderChangedId);
        this._sliderChangedId = 0;
      }

      this._playerCache.clear();
      super.destroy();
    }
  },
);