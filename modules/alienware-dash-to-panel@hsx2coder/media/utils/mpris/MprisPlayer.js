import Gio from "gi://Gio";
import GLib from "gi://GLib";
import { MprisConstants } from "./MprisConstants.js";
import { MprisUtils } from "./MprisUtils.js";
import { stripInstanceSuffix } from "./MprisNames.js";

// Cover files looked for next to a local track when the player sends no art.
const LOCAL_COVER_NAMES = [
  "cover.jpg", "cover.png", "folder.jpg", "folder.png",
  "front.jpg", "front.png", "album.jpg", "album.png",
];
const LOCAL_ART_CACHE_MAX = 128;

export class MprisPlayer {
  constructor(manager) {
    this._manager = manager;
    this._cleanupProcessTimeout = null;
    this._nextCleanupTimeout = null;
    // "<call>:<bus name>" keys already logged; a player that keeps failing
    // on every reconnect would otherwise repeat the same journal line.
    this._warnedKeys = new Set();
  }

  _warnOnce(key, message) {
    if (this._warnedKeys.has(key)) return;
    this._warnedKeys.add(key);
    console.warn(message);
  }

  async addPlayer(name) {
    if (
      this._manager._proxies.has(name) ||
      this._manager._pendingProxies.has(name) ||
      this._manager._operationsPaused
    )
      return;

    this._manager._pendingProxies.add(name);

    try {
      const proxy = await this._createProxy(name);
      if (this._manager._operationsPaused) {
        this._manager._pendingProxies.delete(name);
        return;
      }

      this._manager._proxies.set(name, proxy);
      this._manager._errorCounts.set(name, 0);

      const signals = new Map();
      this._manager._proxySignals.set(name, signals);

      await this._fetchIdentity(name);
      await this._fetchDesktopEntry(name);

      if (this._manager._operationsPaused) {
        // No handler is connected yet, so drop the half-added player right
        // here. The cleanup queue skips its work while paused, which left
        // the proxy in _proxies with no signals: addPlayer() then refused
        // the name for good and the player never updated again.
        this._dropUnwiredPlayer(name);
        return;
      }

      const propSignalId = proxy.connect(
        "g-properties-changed",
        (p, changed) => {
          if (this._manager._operationsPaused) return;

          const props = changed.deep_unpack();
          if (
            "Metadata" in props ||
            "PlaybackStatus" in props ||
            "Shuffle" in props ||
            "LoopStatus" in props ||
            "Position" in props
          ) {
            this._updateInstanceMetadata(name);

            if ("Position" in props) {
              const pos = MprisUtils.getInt64(props["Position"]);
              if (pos !== null) {
                this._manager._playerPositions.set(name, pos);
              }
            }

            if (!this._manager._operationsPaused) {
              this._manager._onPlayerChanged?.(name);
            }

            this._manager._errorCounts.set(name, 0);
          }
        },
      );
      signals.set("properties", propSignalId);

      const seekSignalId = proxy.connectSignal(
        "Seeked",
        (proxy, sender, [position]) => {
          if (this._manager._operationsPaused) return;

          this._manager._playerPositions.set(name, position);
          if (!this._manager._operationsPaused) {
            this._manager._onSeeked?.(name, position);
          }
        },
      );
      signals.set("seeked", seekSignalId);

      this._updateInstanceMetadata(name);
      this._manager._pendingProxies.delete(name);

      if (!this._manager._operationsPaused) {
        this._manager._onPlayerAdded?.(name);
      }
    } catch (e) {
      this._dropUnwiredPlayer(name);
    }
  }

  _dropUnwiredPlayer(name) {
    const m = this._manager;
    m._proxies.delete(name);
    m._proxySignals.delete(name);
    m._pendingProxies.delete(name);
    m._identities.delete(name);
    m._desktopEntries.delete(name);
    m._errorCounts.delete(name);
  }

  handlePlayerError(name, error, context) {
    if (this._manager._operationsPaused) return;

    const errorCount = (this._manager._errorCounts.get(name) || 0) + 1;
    this._manager._errorCounts.set(name, errorCount);

    if (
      errorCount >= this._manager._maxErrorsPerPlayer &&
      !this._manager._operationsPaused
    ) {
      this.schedulePlayerRemoval(name);
    }
  }

  _updateInstanceMetadata(name) {
    if (this._manager._operationsPaused) return;

    const info = this.getPlayerInfo(name);
    if (info) {
      this._manager._instanceMetadata.set(name, {
        title: info.title,
        artists: info.artists,
        trackId: info.trackId,
        status: info.status,
        artUrl: info.artUrl,
      });
    }
  }

  async _fetchIdentity(name) {
    if (this._manager._operationsPaused) return;

    return new Promise((resolve) => {
      this._manager._bus.call(
        name,
        MprisConstants.MPRIS_PATH,
        "org.freedesktop.DBus.Properties",
        "Get",
        new GLib.Variant("(ss)", [MprisConstants.MPRIS_IFACE, "Identity"]),
        null,
        // NO_AUTO_START: a metadata read must not launch the player's service.
        Gio.DBusCallFlags.NO_AUTO_START,
        MprisConstants.DBUS_TIMEOUT,
        null,
        (conn, result) => {
          if (this._manager._operationsPaused) {
            resolve();
            return;
          }

          try {
            const reply = conn.call_finish(result);
            const identity = reply.deep_unpack()[0].unpack();
            this._manager._identities.set(name, identity);
          } catch (e) {
            const shortName = name.replace(
              `${MprisConstants.MPRIS_PREFIX}.`,
              "",
            );
            this._manager._identities.set(name, shortName);
          }
          resolve();
        },
      );
    });
  }

  async _fetchDesktopEntry(name) {
    if (this._manager._operationsPaused) return;

    return new Promise((resolve) => {
      this._manager._bus.call(
        name,
        MprisConstants.MPRIS_PATH,
        "org.freedesktop.DBus.Properties",
        "Get",
        new GLib.Variant("(ss)", [MprisConstants.MPRIS_IFACE, "DesktopEntry"]),
        null,
        Gio.DBusCallFlags.NO_AUTO_START,
        MprisConstants.DBUS_TIMEOUT,
        null,
        (conn, result) => {
          if (this._manager._operationsPaused) {
            resolve();
            return;
          }

          try {
            const reply = conn.call_finish(result);
            const entryVariant = reply.deep_unpack()[0];
            const desktopEntry = entryVariant ? entryVariant.unpack() : null;
            if (typeof desktopEntry !== "string" || desktopEntry.length === 0) {
              // Property missing / player gone mid-call: return early so a NULL
              // value is never cached and later re-wrapped as a GObject.
              this._warnOnce(`DesktopEntry-missing:${name}`,
                '[dash-to-panel] _fetchDesktopEntry: no DesktopEntry value for ' + name);
              resolve();
              return;
            }
            this._manager._desktopEntries.set(name, desktopEntry);
          } catch (e) {
            this._warnOnce(`DesktopEntry:${name}`,
              '[dash-to-panel] _fetchDesktopEntry: ' + ((e && e.message) ? e.message : e));
          }
          resolve();
        },
      );
    });
  }

  schedulePlayerRemoval(name) {
    // Remove existing timeout before creating new one
    if (this._manager._cleanupTimers.has(name)) {
      GLib.source_remove(this._manager._cleanupTimers.get(name));
      this._manager._cleanupTimers.delete(name);
    }

    const timerId = GLib.timeout_add(GLib.PRIORITY_LOW, 500, () => {
      if (!this._manager._operationsPaused) {
        this._queueProxyCleanup(name);
      }
      this._manager._cleanupTimers.delete(name);
      return GLib.SOURCE_REMOVE;
    });

    this._manager._cleanupTimers.set(name, timerId);
  }

  // A player that vanished and re-registered within the 500 ms removal grace
  // period must not be torn down by the stale timer.
  cancelPlayerRemoval(name) {
    const timerId = this._manager._cleanupTimers.get(name);
    if (timerId) {
      GLib.source_remove(timerId);
      this._manager._cleanupTimers.delete(name);
    }
  }

  _queueProxyCleanup(name) {
    if (!this._manager._proxies.has(name)) return;

    this._manager._proxyCleanupQueue.push(name);

    if (!this._manager._cleanupInProgress) {
      this._processCleanupQueue();
    }
  }

  _processCleanupQueue() {
    if (this._manager._proxyCleanupQueue.length === 0) {
      this._manager._cleanupInProgress = false;
      return;
    }

    this._manager._cleanupInProgress = true;
    const name = this._manager._proxyCleanupQueue.shift();

    // Remove existing timeout before creating new one
    if (this._cleanupProcessTimeout) {
      GLib.source_remove(this._cleanupProcessTimeout);
      this._cleanupProcessTimeout = null;
    }

    this._cleanupProcessTimeout = GLib.timeout_add(
      GLib.PRIORITY_LOW,
      150,
      () => {
        if (!this._manager._operationsPaused) {
          this.removePlayerSafe(name);
        }

        // Remove existing timeout before creating new one
        if (this._nextCleanupTimeout) {
          GLib.source_remove(this._nextCleanupTimeout);
          this._nextCleanupTimeout = null;
        }

        this._nextCleanupTimeout = GLib.timeout_add(
          GLib.PRIORITY_LOW,
          100,
          () => {
            this._processCleanupQueue();
            this._nextCleanupTimeout = null;
            return GLib.SOURCE_REMOVE;
          },
        );

        this._cleanupProcessTimeout = null;
        return GLib.SOURCE_REMOVE;
      },
    );
  }

  removePlayerSafe(name) {
    if (!this._manager._proxies.has(name)) return;

    const signals = this._manager._proxySignals.get(name);
    const proxy = this._manager._proxies.get(name);

    if (signals && proxy) {
      for (const [signalType, signalId] of signals) {
        // "seeked" comes from proxy.connectSignal(): a GJS-side id (1, 2...)
        // that must go through disconnectSignal(). Passing it to the GObject
        // disconnect() logged "has no handler with id '1'" on every player
        // removal and left the Seeked handler (and its closure) alive.
        try {
          if (signalType === "seeked") proxy.disconnectSignal(signalId);
          else proxy.disconnect(signalId);
        } catch (_e) {}
      }
      this._manager._proxySignals.delete(name);
    }

    this._manager._proxies.delete(name);
    this._manager._identities.delete(name);
    this._manager._desktopEntries.delete(name);
    this._manager._instanceMetadata.delete(name);
    this._manager._errorCounts.delete(name);
    this._manager._playerPositions.delete(name);

    if (!this._manager._operationsPaused) {
      this._manager._onPlayerRemoved?.(name);
    }
  }

  async _createProxy(name) {
    return new Promise((resolve, reject) => {
      Gio.DBusProxy.new(
        this._manager._bus,
        Gio.DBusProxyFlags.DO_NOT_AUTO_START,
        null,
        name,
        MprisConstants.MPRIS_PATH,
        MprisConstants.MPRIS_PLAYER_IFACE,
        null,
        (source, result) => {
          if (this._manager._operationsPaused) {
            reject(new Error("Manager destroyed or paused"));
            return;
          }

          try {
            const proxy = Gio.DBusProxy.new_finish(result);
            resolve(proxy);
          } catch (e) {
            reject(e);
          }
        },
      );
    });
  }

  getPlayerInfo(name) {
    if (this._manager._operationsPaused) return null;

    const proxy = this._manager._proxies.get(name);
    if (!proxy) return null;

    const statusV = proxy.get_cached_property("PlaybackStatus");
    const status = statusV ? statusV.deep_unpack() : "Stopped";

    if (status !== "Playing" && status !== "Paused" && status !== "Stopped") {
      return null;
    }

    // Metadata is optional: many local players clear it on stop, and a
    // missing dict used to hide the player entirely instead of reporting
    // its (Stopped) state.
    const metaV = proxy.get_cached_property("Metadata");
    const meta = {};
    const len = metaV ? metaV.n_children() : 0;

    for (let i = 0; i < len; i++) {
      const item = metaV.get_child_value(i);
      const key = MprisUtils.getString(item.get_child_value(0));
      const valueVariant = item.get_child_value(1).get_variant();

      if (!key) continue;
      meta[key] = valueVariant;
    }

    const positionV = proxy.get_cached_property("Position");
    const shuffleV = proxy.get_cached_property("Shuffle");
    const loopStatusV = proxy.get_cached_property("LoopStatus");
    const volumeV = proxy.get_cached_property("Volume");

    // Capability flags are optional in the spec; a missing one means "allowed".
    const flag = (prop) => {
      const v = proxy.get_cached_property(prop);
      return v ? !!v.unpack() : true;
    };

    const lengthMicroseconds = MprisUtils.getInt64(meta["mpris:length"]);
    const xesamUrl = MprisUtils.getString(meta["xesam:url"]);
    const artUrl =
      MprisUtils.getString(meta["mpris:artUrl"]) ||
      this._localCoverFor(xesamUrl);
    const trackId = MprisUtils.getString(meta["mpris:trackid"]) || "/";

    let currentPosition = 0;

    if (positionV) {
      currentPosition = positionV.unpack();
    }

    const savedPosition = this._manager._playerPositions.get(name);
    if (currentPosition === 0 && savedPosition) {
      currentPosition = savedPosition;
    }

    if (currentPosition === 0 && status === "Playing") {
      this._queryPositionAsync(name);
    }

    return {
      title: MprisUtils.getString(meta["xesam:title"]),
      artists: meta["xesam:artist"]?.deep_unpack() ?? null,
      album: MprisUtils.getString(meta["xesam:album"]),
      artUrl: artUrl,
      trackId: trackId,
      trackNumber: MprisUtils.getInt32(meta["xesam:trackNumber"]),
      discNumber: MprisUtils.getInt32(meta["xesam:discNumber"]),
      genres: meta["xesam:genre"]?.deep_unpack() ?? null,
      contentCreated: MprisUtils.getString(meta["xesam:contentCreated"]),
      status: status,
      position: currentPosition,
      length: lengthMicroseconds || 0,
      shuffle: shuffleV ? shuffleV.unpack() : false,
      loopStatus: loopStatusV ? loopStatusV.unpack() : "None",
      volume: volumeV ? volumeV.unpack() : null,
      canControl: flag("CanControl"),
      canPlay: flag("CanPlay"),
      canPause: flag("CanPause"),
      canGoNext: flag("CanGoNext"),
      canGoPrevious: flag("CanGoPrevious"),
      canSeek: flag("CanSeek"),
    };
  }

  /**
   * Cover file sitting next to a local track (cover.jpg, folder.jpg, ...).
   * Cached per directory, so the filesystem is probed once per album folder.
   */
  _localCoverFor(fileUrl) {
    if (!fileUrl || !fileUrl.startsWith("file://")) return null;

    const trackPath = Gio.File.new_for_uri(fileUrl).get_path();
    if (!trackPath) return null;
    const dirPath = GLib.path_get_dirname(trackPath);

    const cache = this._manager._localArtCache;
    if (cache.has(dirPath)) return cache.get(dirPath);

    let found = null;
    const dir = Gio.File.new_for_path(dirPath);
    for (const candidate of LOCAL_COVER_NAMES) {
      const file = dir.get_child(candidate);
      if (file.query_exists(null)) {
        found = file.get_uri();
        break;
      }
    }

    if (cache.size >= LOCAL_ART_CACHE_MAX) cache.clear();
    cache.set(dirPath, found);
    return found;
  }

  _queryPositionAsync(name) {
    if (this._manager._operationsPaused) return;

    // getPlayerInfo runs on many hot paths; allow at most one query per second per player.
    const now = GLib.get_monotonic_time();
    const stamps = this._manager._positionQueryAt;
    const last = stamps.get(name) ?? 0;
    if (now - last < 1_000_000) return;
    stamps.set(name, now);

    this._manager._bus.call(
      name,
      MprisConstants.MPRIS_PATH,
      "org.freedesktop.DBus.Properties",
      "Get",
      new GLib.Variant("(ss)", [MprisConstants.MPRIS_PLAYER_IFACE, "Position"]),
      null,
      Gio.DBusCallFlags.NONE,
      1000,
      null,
      (conn, result) => {
        if (this._manager._operationsPaused) return;

        try {
          const reply = conn.call_finish(result);
          const position = reply.deep_unpack()[0].unpack();
          this._manager._playerPositions.set(name, position);

          if (!this._manager._operationsPaused) {
            this._manager._onPlayerChanged?.(name);
          }
        } catch (e) {console.warn('[dash-to-panel] _queryPositionAsync: ' + ((e && e.message) ? e.message : e)) }
      },
    );
  }

  getPlayerDisplayLabel(name) {
    const baseApp = this._getBaseAppName(name);
    const instances = this._getInstancesOfApp(baseApp);

    if (instances.length <= 1) {
      return this._manager.getPlayerIdentity(name);
    }

    const metadata = this._manager._instanceMetadata.get(name);
    if (metadata && metadata.title) {
      const shortTitle =
        metadata.title.length > 25
          ? metadata.title.substring(0, 25) + "..."
          : metadata.title;
      return `${this._manager.getPlayerIdentity(name)}: ${shortTitle}`;
    }

    return this._manager.getPlayerIdentity(name);
  }

  _getBaseAppName(name) {
    return stripInstanceSuffix(name);
  }

  _getInstancesOfApp(baseAppName) {
    const instances = [];
    for (const name of this._manager._proxies.keys()) {
      if (this._getBaseAppName(name) === baseAppName) {
        instances.push(name);
      }
    }
    return instances;
  }

  getGroupedPlayers() {
    const groups = new Map();

    for (const name of this._manager._proxies.keys()) {
      const baseApp = this._getBaseAppName(name);
      if (!groups.has(baseApp)) {
        groups.set(baseApp, []);
      }
      groups.get(baseApp).push(name);
    }

    return groups;
  }

  destroy() {
    // Remove cleanup timeouts
    if (this._cleanupProcessTimeout) {
      GLib.source_remove(this._cleanupProcessTimeout);
      this._cleanupProcessTimeout = null;
    }

    if (this._nextCleanupTimeout) {
      GLib.source_remove(this._nextCleanupTimeout);
      this._nextCleanupTimeout = null;
    }
  }
}
