import Gio from "gi://Gio";
import GLib from "gi://GLib";
import { MprisPlayer } from "./MprisPlayer.js";
import { MprisUtils } from "./MprisUtils.js";
import { MprisConstants } from "./MprisConstants.js";
import { isNonPlayerBus, shortAppName } from "./MprisNames.js";

// Only a vanished bus name ends position polling for a player; timeouts and
// busy players are transient and must not stop the tick until the menu reopens.
function _isBusNameGone(e) {
  const msg = (e && e.message) ? e.message : String(e);
  return msg.includes("ServiceUnknown") || msg.includes("NameHasNoOwner");
}

export class MprisManager {
  constructor() {
    this._bus = null;
    this._proxies = new Map();
    this._identities = new Map();
    this._desktopEntries = new Map();
    this._instanceMetadata = new Map();
    this._playerPositions = new Map();
    this._positionStamps = new Map();
    // dir path -> cover file URI (or null); bounded in MprisPlayer
    this._localArtCache = new Map();
    // bus name -> monotonic time of last Position query (throttle)
    this._positionQueryAt = new Map();
    this._subscriptions = [];
    this._onPlayerAdded = null;
    this._onPlayerRemoved = null;
    this._onPlayerChanged = null;
    this._onSeeked = null;
    this._proxySignals = new Map();
    this._pendingProxies = new Set();
    this._errorCounts = new Map();
    this._maxErrorsPerPlayer = 10;
    this._operationsPaused = false;
    this._cleanupTimers = new Map();
    // bus name -> pending addPlayer debounce timer
    this._addPlayerTimers = new Map();
    this._proxyCleanupQueue = [];
    this._cleanupInProgress = false;
    this._pollingPlayers = new Set();
    this._positionPollingInterval = null;

    // Settings reference for player filtering
    this._settings = null;

    this._player = new MprisPlayer(this);
  }

  /**
   * @param {Gio.Settings} settings
   */
  setSettings(settings) {
    this._settings = settings;
  }

  //  Player filter

  /**
   * @param {string} busName  full MPRIS bus name
   * @returns {boolean}
   */
  _shouldIncludePlayer(busName) {
    if (isNonPlayerBus(busName)) return false;

    if (!this._settings) return true;

    let mode;
    try {
      mode = this._settings.get_int("player-filter-mode");
    } catch (_e) {
      return true;
    }

    if (mode === 0) return true; // Off – allow everything

    let listStr;
    try {
      listStr = this._settings.get_string("player-filter-list") || "";
    } catch (_e) {
      return true;
    }

    const listed = listStr
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((s) => !s.startsWith("~"))
      .map((s) => s.toLowerCase());

    if (listed.length === 0) return true;

    const short = shortAppName(busName).replace(/\.\d+$/, "");

    // Also check identity or desktop entry if cached
    const identity = (this._identities.get(busName) || "").toLowerCase();
    const desktopEntry = (this._desktopEntries.get(busName) || "").toLowerCase();

    const inList =
      listed.includes(short) ||
      (identity && listed.includes(identity)) ||
      (desktopEntry && listed.includes(desktopEntry));

    if (mode === 1) return !inList; // Blacklist – exclude if found in active list
    if (mode === 2) return inList; // Whitelist – allow only if found in active list

    return true;
  }

  // Position polling

  startPositionPolling(name) {
    if (!name) return;
    this._pollingPlayers.add(name);
    this._ensurePositionTimer();
  }

  /**
   * Restart the Position poll after it parked itself (the popup was closed).
   * Called when the popup opens.
   */
  resumePositionPolling() {
    if (this._positionPollingInterval) return;
    // Nothing was refreshed while parked: drop the old values so nothing
    // reads them as the current position (MprisPlayer falls back to a fresh
    // query when it has none) and restart the seek-detection baseline.
    for (const name of this._pollingPlayers) {
      this._playerPositions.delete(name);
      this._positionStamps.delete(name);
    }
    this._ensurePositionTimer();
  }

  _wantsPositionPoll() {
    try {
      return !this._shouldPollPosition || this._shouldPollPosition();
    } catch (_e) {
      return true;
    }
  }

  _ensurePositionTimer() {
    if (this._positionPollingInterval || this._pollingPlayers.size === 0)
      return;
    // With the popup closed the timer stays off instead of waking the shell
    // every second for a skipped tick; resumePositionPolling() starts it.
    if (!this._wantsPositionPoll()) return;

    this._positionPollingInterval = GLib.timeout_add(
      GLib.PRIORITY_LOW,
      1000,
      () => {
        if (!this._wantsPositionPoll()) {
          for (const playerName of this._pollingPlayers) {
            this._playerPositions.delete(playerName);
            this._positionStamps.delete(playerName);
          }
          this._positionPollingInterval = null;
          return GLib.SOURCE_REMOVE;
        }

        for (const playerName of this._pollingPlayers)
          this._pollPlayerPosition(playerName);

        return GLib.SOURCE_CONTINUE;
      },
    );
  }

  stopPositionPolling(name) {
    this._pollingPlayers.delete(name);
    this._positionStamps.delete(name);

    if (this._pollingPlayers.size === 0 && this._positionPollingInterval) {
      GLib.source_remove(this._positionPollingInterval);
      this._positionPollingInterval = null;
    }
  }

  _pollPlayerPosition(name) {
    if (this._operationsPaused) return;

    const proxy = this._proxies.get(name);
    if (!proxy) return;

    const statusV = proxy.get_cached_property("PlaybackStatus");
    const status = statusV ? statusV.deep_unpack() : "Stopped";

    if (status !== "Playing") return;

    const owner = proxy.g_name_owner;
    if (!owner) return;
    this._bus.call(
      owner,
      MprisConstants.MPRIS_PATH,
      "org.freedesktop.DBus.Properties",
      "Get",
      new GLib.Variant("(ss)", [MprisConstants.MPRIS_PLAYER_IFACE, "Position"]),
      null,
      Gio.DBusCallFlags.NONE,
      1000,
      null,
      (conn, result) => {
        // Neither the old position nor its NoOwner error belongs to the
        // replacement, even when both players share the same bus name.
        if (this._operationsPaused || this._proxies.get(name) !== proxy ||
            proxy.g_name_owner !== owner) return;

        try {
          const reply = conn.call_finish(result);
          const position = reply.deep_unpack()[0].unpack();
          const oldPosition = this._playerPositions.get(name) || 0;
          const now = GLib.get_monotonic_time();
          const lastStamp = this._positionStamps.get(name) ?? now;
          this._positionStamps.set(name, now);
          this._playerPositions.set(name, position);

          // Normal playback advances ~1 s per tick; comparing against the
          // raw previous value fired a full indicator update every second
          // while anything played, menu closed or not. Only a real jump
          // (seek or track change the player did not signal) needs one.
          const expected = oldPosition + (now - lastStamp);
          if (Math.abs(position - expected) > 1500000)
            this._onPlayerChanged?.(name);
        } catch (e) {
          if (_isBusNameGone(e)) this.stopPositionPolling(name);
        }
      },
    );
  }

  pauseOperations() {
    this._operationsPaused = true;
    // Resume already reconciles live names; don't carry a stale add across it.
    for (const timerId of this._addPlayerTimers.values())
      GLib.source_remove(timerId);
    this._addPlayerTimers.clear();
    for (const name of this._pendingProxies)
      this._player.removePlayerSafe(name);
  }

  resumeOperations() {
    if (this._resumeTimeout) {
      GLib.source_remove(this._resumeTimeout);
      this._resumeTimeout = null;
    }

    this._resumeTimeout = GLib.timeout_add(GLib.PRIORITY_LOW, 500, () => {
      this._operationsPaused = false;
      this._resumeTimeout = null;
      this._reconcilePlayers();
      return GLib.SOURCE_REMOVE;
    });
  }

  /**
   * While paused, NameOwnerChanged is ignored and pending add/remove timers
   * skip their work, so a player that started or quit in that window was
   * never added, or stays as a proxy for a vanished name. Compare against
   * the bus once operations resume.
   */
  _reconcilePlayers() {
    if (!this._bus || this._operationsPaused || !this._player) return;

    this._bus.call(
      "org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus",
      "ListNames",
      null,
      null,
      Gio.DBusCallFlags.NONE,
      MprisConstants.DBUS_TIMEOUT,
      null,
      (conn, result) => {
        if (this._operationsPaused || !this._player) return;

        let names;
        try {
          [names] = conn.call_finish(result).deep_unpack();
        } catch (_e) {
          return;
        }

        const live = new Set(
          names.filter((n) => n.startsWith(`${MprisConstants.MPRIS_PREFIX}.`)),
        );

        for (const name of [...this._proxies.keys()]) {
          if (!live.has(name)) this._player.schedulePlayerRemoval(name);
        }

        for (const name of live) {
          if (this._proxies.has(name) || this._pendingProxies.has(name))
            continue;
          if (this._addPlayerTimers.has(name)) continue;
          if (this._shouldIncludePlayer(name)) this._player.addPlayer(name);
        }
      },
    );
  }

  async init(callbacks) {
    this._bus = Gio.DBus.session;
    this._onPlayerAdded = callbacks.added || null;
    this._onPlayerRemoved = callbacks.removed || null;
    this._onPlayerChanged = callbacks.changed || null;
    this._onSeeked = callbacks.seeked || null;
    this._shouldPollPosition = callbacks.shouldPollPosition || null;

    const watchId = this._bus.signal_subscribe(
      "org.freedesktop.DBus",
      "org.freedesktop.DBus",
      "NameOwnerChanged",
      "/org/freedesktop/DBus",
      null,
      Gio.DBusSignalFlags.NONE,
      this._onNameOwnerChanged.bind(this),
    );
    this._subscriptions.push(watchId);

    await this._scanExistingPlayers();
  }

  async _scanExistingPlayers() {
    return new Promise((resolve) => {
      this._bus.call(
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
        "ListNames",
        null,
        null,
        Gio.DBusCallFlags.NONE,
        MprisConstants.DBUS_TIMEOUT,
        null,
        async (conn, result) => {
          try {
            const reply = conn.call_finish(result);
            const [names] = reply.deep_unpack();
            const players = names.filter(
              (name) =>
                name.startsWith(`${MprisConstants.MPRIS_PREFIX}.`) &&
                this._shouldIncludePlayer(name),
            );

            await Promise.all(players.map((name) => this._player.addPlayer(name)));
            resolve();
          } catch (e) {
            resolve();
          }
        },
      );
    });
  }

  async _onNameOwnerChanged(conn, sender, path, iface, signal, params) {
    if (this._operationsPaused) return;

    const [name, oldOwner, newOwner] = params.deep_unpack();
    if (!name.startsWith(`${MprisConstants.MPRIS_PREFIX}.`)) return;

    if (newOwner && oldOwner !== newOwner) {
      this._player.cancelPlayerRemoval(name);
      // A direct handoff has no separate loss/appearance pair. Retire the
      // previous add before debouncing B, without unpublishing a pending A.
      if (oldOwner)
        this._player.removePlayerSafe(name, !this._pendingProxies.has(name));

      // One debounce timer per bus name: a shared timer let a second player
      // appearing within 800 ms cancel the first player's addPlayer().
      const pending = this._addPlayerTimers.get(name);
      if (pending) {
        GLib.source_remove(pending);
        this._addPlayerTimers.delete(name);
      }
      if (!this._shouldIncludePlayer(name)) return;

      const timerId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT_IDLE,
        800,
        () => {
          this._addPlayerTimers.delete(name);
          if (!this._operationsPaused) {
            this._player?.addPlayer(name);
          }
          return GLib.SOURCE_REMOVE;
        },
      );
      this._addPlayerTimers.set(name, timerId);
    } else if (oldOwner && !newOwner) {
      const pending = this._addPlayerTimers.get(name);
      if (pending) {
        GLib.source_remove(pending);
        this._addPlayerTimers.delete(name);
      }
      this._player.schedulePlayerRemoval(name);
    }
  }

  getPlayerInfo(name) {
    return this._player.getPlayerInfo(name);
  }

  getPlayerDisplayLabel(name) {
    return this._player.getPlayerDisplayLabel(name);
  }

  getGroupedPlayers() {
    return this._player.getGroupedPlayers();
  }

  getPlayerIdentity(name) {
    return (
      this._identities.get(name) ||
      name.replace(`${MprisConstants.MPRIS_PREFIX}.`, "")
    );
  }

  getAppInfo(name) {
    return MprisUtils.getAppInfo(name, this._desktopEntries);
  }

  getAppIcon(name) {
    return MprisUtils.getAppIcon(name, this._desktopEntries);
  }

  async callMethod(name, method, params = null) {
    if (this._operationsPaused) throw new Error("Manager not available");

    const proxy = this._proxies.get(name);
    if (!proxy) throw new Error(`No proxy for ${name}`);

    return new Promise((resolve, reject) => {
      proxy.call(
        method,
        params,
        Gio.DBusCallFlags.NO_AUTO_START,
        MprisConstants.DBUS_TIMEOUT,
        null,
        (p, result) => {
          if (!p || this._operationsPaused) {
            reject(new Error("Call failed or manager unavailable"));
            return;
          }

          try {
            p.call_finish(result);
            this._errorCounts.set(name, 0);
            resolve();
          } catch (e) {
            this._player.handlePlayerError(name, e, `method ${method}`);
            reject(e);
          }
        },
      );
    });
  }

  async setProperty(name, property, value) {
    if (this._operationsPaused || !this._bus)
      throw new Error("Manager not available");

    return new Promise((resolve, reject) => {
      this._bus.call(
        name,
        MprisConstants.MPRIS_PATH,
        "org.freedesktop.DBus.Properties",
        "Set",
        new GLib.Variant("(ssv)", [
          MprisConstants.MPRIS_PLAYER_IFACE,
          property,
          value,
        ]),
        null,
        Gio.DBusCallFlags.NO_AUTO_START,
        MprisConstants.DBUS_TIMEOUT,
        null,
        (conn, result) => {
          if (this._operationsPaused) {
            reject(new Error("Manager unavailable"));
            return;
          }

          try {
            conn.call_finish(result);
            this._errorCounts.set(name, 0);
            resolve();
          } catch (e) {
            this._player.handlePlayerError(name, e, `set property ${property}`);
            reject(e);
          }
        },
      );
    });
  }

  playPause(name) {
    return this.callMethod(name, "PlayPause");
  }

  next(name) {
    return this.callMethod(name, "Next");
  }

  previous(name) {
    return this.callMethod(name, "Previous");
  }

  setPosition(name, trackId, position) {
    const positionUs = Math.floor(position * 1000000);
    this._playerPositions.set(name, positionUs);
    const trackIdStr = trackId.toString();

    return new Promise((resolve, reject) => {
      try {
        // Async call: call_sync blocks the shell main loop. Not a short
        // timeout: a timeout counts as a player error, and a player that is
        // only slow to answer would lose its tab.
        this._bus.call(
          name,
          "/org/mpris/MediaPlayer2",
          "org.mpris.MediaPlayer2.Player",
          "SetPosition",
          new GLib.Variant("(ox)", [trackIdStr, positionUs]),
          null,
          Gio.DBusCallFlags.NONE,
          MprisConstants.DBUS_TIMEOUT,
          null,
          (conn, res) => {
            try {
              conn.call_finish(res);
              if (!this._bus) {
                resolve();
                return;
              }
              this._errorCounts.set(name, 0);
              resolve();
            } catch (e) {
              this._player?.handlePlayerError(name, e, "setPosition");
              reject(e);
            }
          },
        );
      } catch (e) {
        this._player.handlePlayerError(name, e, "setPosition");
        reject(e);
      }
    });
  }

  toggleShuffle(name) {
    const info = this.getPlayerInfo(name);
    if (info) {
      return this.setProperty(
        name,
        "Shuffle",
        new GLib.Variant("b", !info.shuffle),
      );
    }
    return Promise.reject(new Error("No player info available"));
  }

  /** Set the MPRIS Volume (0.0 - 1.0). Clamped; no-op if the player lacks it. */
  setVolume(name, volume) {
    const v = Math.min(1, Math.max(0, Number(volume) || 0));
    return this.setProperty(name, "Volume", new GLib.Variant("d", v));
  }

  cycleLoopStatus(name) {
    const info = this.getPlayerInfo(name);
    if (info) {
      const statuses = ["None", "Track", "Playlist"];
      const current = statuses.indexOf(info.loopStatus);
      const next = statuses[(current + 1) % statuses.length];
      return this.setProperty(name, "LoopStatus", new GLib.Variant("s", next));
    }
    return Promise.reject(new Error("No player info available"));
  }

  getPlayers() {
    return Array.from(this._proxies.keys());
  }

  destroy() {
    this._operationsPaused = true;

    if (this._positionPollingInterval) {
      GLib.source_remove(this._positionPollingInterval);
      this._positionPollingInterval = null;
    }
    this._pollingPlayers.clear();

    for (const timerId of this._cleanupTimers.values()) {
      GLib.source_remove(timerId);
    }
    this._cleanupTimers.clear();

    if (this._resumeTimeout) {
      GLib.source_remove(this._resumeTimeout);
      this._resumeTimeout = null;
    }

    for (const timerId of this._addPlayerTimers.values()) {
      GLib.source_remove(timerId);
    }
    this._addPlayerTimers.clear();

    // Unsubscribe from signals
    if (this._bus) {
      for (const id of this._subscriptions) {
        this._bus.signal_unsubscribe(id);
      }
    }

    // Clean up players
    const proxyNames = Array.from(this._proxies.keys());
    for (const name of proxyNames) {
      this._player.removePlayerSafe(name);
    }

    if (this._player) {
      this._player.destroy();
      this._player = null;
    }

    this._finalCleanup();
  }

  _finalCleanup() {
    this._subscriptions = [];
    this._proxies.clear();
    this._identities.clear();
    this._desktopEntries.clear();
    this._instanceMetadata.clear();
    this._proxySignals.clear();
    this._errorCounts.clear();
    this._pendingProxies.clear();
    this._playerPositions.clear();
    this._positionStamps.clear();
    this._positionQueryAt.clear();
    this._localArtCache.clear();
    this._proxyCleanupQueue = [];
    this._settings = null;
    this._bus = null;
    this._onPlayerAdded = null;
    this._onPlayerRemoved = null;
    this._onPlayerChanged = null;
    this._onSeeked = null;
  }
}
