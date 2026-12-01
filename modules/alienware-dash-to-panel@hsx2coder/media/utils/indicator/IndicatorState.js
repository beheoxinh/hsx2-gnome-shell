import GLib from "gi://GLib";

export class IndicatorState {
  constructor() {
    this._currentPlayer = null;
    this._manuallySelected = false;

    //  Auto-switch gate flags
    this._menuOpen = false;
    this._tabPinned = false;

    // Multi-player auto-switch suppression
    // When >1 player is simultaneously Playing, auto-switch is suppressed
    // and is only re-enabled once at most one player is Playing
    this._multiPlayingActive = false;

    this._scrollTimeout = null;
    this._scrollPosition = 0;
    this._fullText = "";
    this._settingsChangedId = 0;
    this._sessionModeId = 0;
    this._updateThrottle = null;
    this._capturedEventId = null;
    this._windowFocusId = null;
    this._windowCreatedId = null;
    this._keyFocusId = null;
    this._windowStateChangedId = null;
    this._windowMinimizedId = null;
    this._windowUnminimizedId = null;
    this._windowMappedId = null;
    this._overviewShowingId = null;
    this._overviewHidingId = null;
    this._workspaceSwitchedId = null;
    this._modalId = null;
    this._lastUpdateTime = 0;
    this._pendingOperations = new Set();
    this._sessionChanging = false;
    this._managerInitialized = false;
    this._initTimeout = null;
    this._safetyLock = false;
    this._errorCount = 0;
    this._maxErrors = 10;
    this._lastErrorTime = 0;
    this._preventLogout = false;
    this._isDestroyed = false;
  }

  get autoSwitchBlocked() {
    if (this._tabPinned) return true;
    if (this._menuOpen && this._manuallySelected) return true;
    if (this._multiPlayingActive) return true;
    return false;
  }

  /**
   * Recalculate multiPlayingActive given the current set of players
   * Call this whenever a player's PlaybackStatus changes
   *
   * @param {object} manager  MprisManager instance (may be null)
   */
  refreshMultiPlayingState(manager) {
    if (!manager) {
      this._multiPlayingActive = false;
      return;
    }

    let playingCount = 0;
    for (const name of manager.getPlayers()) {
      const info = manager.getPlayerInfo(name);
      if (info && info.status === "Playing") playingCount++;
      if (playingCount > 1) break; // early exit
    }

    const wasActive = this._multiPlayingActive;
    this._multiPlayingActive = playingCount > 1;

    // If we just dropped back to ≤1 playing, clear any lingering
    // manually-selected flag so auto-switch can resume immediately
    if (wasActive && !this._multiPlayingActive) {
      this._manuallySelected = false;
    }
  }

  safeExecute(fn) {
    if (
      this._isDestroyed ||
      this._sessionChanging ||
      this._safetyLock ||
      this._preventLogout
    )
      return;

    const now = Date.now();
    if (
      now - this._lastErrorTime < 1000 &&
      this._errorCount >= this._maxErrors
    ) {
      return;
    }

    try {
      fn();
      this._errorCount = 0;
    } catch (e) {
      this._errorCount++;
      this._lastErrorTime = now;

      if (this._errorCount < this._maxErrors) {
      }

      if (this._errorRecoveryTimeout) {
        GLib.source_remove(this._errorRecoveryTimeout);
        this._errorRecoveryTimeout = null;
      }

      this._errorRecoveryTimeout = GLib.timeout_add(
        GLib.PRIORITY_LOW,
        5000,
        () => {
          this._errorCount = Math.max(0, this._errorCount - 1);
          this._errorRecoveryTimeout = null;
          return GLib.SOURCE_REMOVE;
        },
      );
    }
  }

  scheduleOperation(fn, delay = 0) {
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, delay, () => {
      this._pendingOperations.delete(id);
      // Only destruction cancels a scheduled operation. The session-change
      // flags must not: the only callers are the session 'updated' pause and
      // resume steps, which run *while* _sessionChanging is set and are the
      // ones that clear it. Gating on it skipped both callbacks, so the
      // indicator stayed paused for good and the callers kept stale source
      // ids that were removed a second time on teardown. safeExecute() gates
      // on the same flags, so call fn directly.
      if (!this._isDestroyed) {
        try {
          fn();
        } catch (e) {
          console.warn(`[dash-to-panel] scheduled operation failed: ${e?.message ?? e}`);
        }
      }
      return GLib.SOURCE_REMOVE;
    });

    this._pendingOperations.add(id);
    return id;
  }

  /** Cancel a scheduleOperation() source; it is removed exactly once. */
  cancelOperation(id) {
    if (!id || !this._pendingOperations.delete(id)) return;
    GLib.source_remove(id);
  }

  destroy() {
    // Set before touching anything: a pending MPRIS PropertiesChanged
    // callback can land on the next idle and every actor below is about to
    // go away. Without this flag updateVisibility() keeps calling
    // _indicator.show() on a disposed PopupBaseMenuItem.
    this._isDestroyed = true;
    this._sessionChanging = true;

    if (this._errorRecoveryTimeout) {
      GLib.source_remove(this._errorRecoveryTimeout);
      this._errorRecoveryTimeout = null;
    }

    for (const id of this._pendingOperations) {
      GLib.source_remove(id);
    }
    this._pendingOperations.clear();

    if (this._scrollTimeout) {
      GLib.source_remove(this._scrollTimeout);
      this._scrollTimeout = null;
    }

    if (this._updateThrottle) {
      GLib.source_remove(this._updateThrottle);
      this._updateThrottle = null;
    }

    if (this._initTimeout) {
      GLib.source_remove(this._initTimeout);
      this._initTimeout = null;
    }
  }
}
