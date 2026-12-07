// Transfer bubble API compat: FileProgressManager keeps its public API and
// exposes external-op queue hooks used by the AutoAr bridge. Static checks
// only (no Gtk display needed).
const Gio = await import('gi://Gio').then(m => m.default).catch(() => null);

function readFile(path) {
    const f = Gio.File.new_for_path(path);
    const [, bytes] = f.load_contents(null);
    return new TextDecoder().decode(bytes);
}

const DM = 'modules/alienware-desktop-enable-gnome@hsx2coder/app/desktopManager.js';
const LFO = 'modules/alienware-desktop-enable-gnome@hsx2coder/app/localFileOps.js';
const AAR = 'modules/alienware-desktop-enable-gnome@hsx2coder/app/autoAr.js';
const FPM = 'modules/alienware-desktop-enable-gnome@hsx2coder/app/fileProgressManager.js';
const CSS = 'modules/alienware-desktop-enable-gnome@hsx2coder/app/stylesheet.css';

export default [
    ['fpm keeps legacy FileProgressItem API', () => {
        const s = readFile(FPM);
        for (const m of ['setLabel(', 'setSecondaryLabel(', 'setProgress(',
            'setCompleted(', 'setError(', 'setCancelled(',
            'incrementCompleted(', 'get completedItems()', 'get totalItems()',
            'get cancellable()', 'get cancelled()', 'get cancelledByUser()']) {
            if (!s.includes(m))
                throw new Error(`missing FileProgressItem API: ${m}`);
        }
    }],
    ['fpm keeps manager add/removeOperation + inhibit/notify', () => {
        const s = readFile(FPM);
        for (const m of ['addOperation(id, type, totalItems, message)',
            'removeOperation()', '_inhibitCookie', '_notify(']) {
            if (!s.includes(m))
                throw new Error(`missing manager API: ${m}`);
        }
    }],
    ['fpm no longer uses centered Gtk.Window popup', () => {
        const s = readFile(FPM);
        if (s.includes('CENTER_ALWAYS') || s.includes('_ensureWindow'))
            throw new Error('centered popup remnants present');
        for (const m of ['Gtk.Revealer', 'Gtk.Overlay', 'SLIDE_UP',
            'halign: Gtk.Align.START', 'valign: Gtk.Align.END']) {
            if (!s.includes(m))
                throw new Error(`missing bubble construct: ${m}`);
        }
    }],
    ['fpm exposes external queue hooks for autoAr', () => {
        const s = readFile(FPM);
        for (const m of ['registerExternal(op)', 'unregisterExternal(op)',
            '_refreshBubbleVisibility()']) {
            if (!s.includes(m))
                throw new Error(`missing external hook: ${m}`);
        }
    }],
    ['autoAr bridges progress into bubble, keeps password prompt', () => {
        const s = readFile(AAR);
        for (const m of ['_bubbleOp', '_hookBubbleMirror()',
            '_finishBubble(', 'registerExternal', 'unregisterExternal',
            '_passEntry', '_updateLegacyWindowVisibility()']) {
            if (!s.includes(m))
                throw new Error(`missing autoAr bridge piece: ${m}`);
        }
        // legacy window never presented for plain progress
        if (s.includes('this._progressWindow.present()') &&
            !s.includes('_updateLegacyWindowVisibility'))
            throw new Error('legacy window still presented unconditionally');
    }],
    ['stylesheet has transfer card classes', () => {
        const s = readFile(CSS);
        for (const m of ['.ding-transfer-pill', '.ding-transfer-bar',
            '.ding-transfer-stack', '.ding-transfer-stop',
            '.ding-transfer-done']) {
            if (!s.includes(m))
                throw new Error(`missing stylesheet piece: ${m}`);
        }
        // dead popover styles must be gone
        for (const m of ['.ding-transfer-queue', '.ding-transfer-row-v']) {
            if (s.includes(m))
                throw new Error(`dead popover style still present: ${m}`);
        }
        // opaque card background, no translucent pill
        if (!s.includes('background-color: #1e1e22'))
            throw new Error('card background is not opaque');
    }],
    ['card stack: one card per op, no popover', () => {
        const s = readFile(FPM);
        for (const m of ['_paintStack(b)', '_buildCard(op)',
            'ding-transfer-stack', 'requestCancel()']) {
            if (!s.includes(m))
                throw new Error(`missing invariant: ${m}`);
        }
        // no expand/popover machinery may remain
        for (const m of ['_toggleExpanded', '_expanded', '_paintQueueCard',
            'queueCard', '_pointerInCard', 'Terminal state: collapse']) {
            if (s.includes(m))
                throw new Error(`popover remnant still present: ${m}`);
        }
    }],
    ['cancel paints terminal state immediately (no async wait)', () => {
        const s = readFile(FPM);
        for (const m of ['requestCancel()', "_('Cancelling…')"]) {
            if (!s.includes(m))
                throw new Error(`missing invariant: ${m}`);
        }
    }],
    ['error cards styled distinctly, no duplicate status label', () => {
        const s = readFile(FPM);
        if (!s.includes("add_class('ding-transfer-error')"))
            throw new Error('error card class missing');
        if (s.includes("add_class('ding-transfer-row-status')"))
            throw new Error('duplicate finished status label still present');
        const css = readFile(CSS);
        if (!css.includes('.ding-transfer-pill.ding-transfer-error'))
            throw new Error('error CSS missing');
    }],
    ['detail merges filename + bytes/time/rate', () => {
        const s = readFile(FPM);
        if (!s.includes("detailParts.join(' — ')"))
            throw new Error('secondary label no longer merged into detail');
    }],
    ['setCancelled single body, honors late message', () => {
        const s = readFile(FPM);
        if (s.includes('mgr._stopPulse();\n        mgr._stopPulse();'))
            throw new Error('duplicate stopPulse still present');
        if (!s.includes('still honor the'))
            throw new Error('late cancel message not honored');
    }],
    ['status icon per state + dismiss + tooltip', () => {
        const s = readFile(FPM);
        for (const m of ['emblem-ok-symbolic', 'dialog-error-symbolic',
            '_dismissOp', '_tooltipText', 'set_tooltip_text',
            'ding-transfer-status-icon', "_('Dismiss')"]) {
            if (!s.includes(m))
                throw new Error(`missing invariant: ${m}`);
        }
        if (s.includes('buildQueueRow') || s.includes('queueCard'))
            throw new Error('popover remnant back');
    }],
    ['single-item ops never show bare counts', () => {
        const s = readFile(FPM);
        if (!s.includes('this._totalItems > 1'))
            throw new Error('meaningless 0/1 guard missing');
    }],
    ['delete/trash report real progress: confirm before card, local Gio helper', () => {
        const s = readFile(DM);
        if (s.includes('DBusUtils.RemoteFileOperations.TrashURIsRemote'))
            throw new Error('trash still delegated to Nautilus (no real progress)');
        if (s.includes('DBusUtils.RemoteFileOperations.DeleteURIsRemote'))
            throw new Error('delete still delegated to Nautilus (no real progress)');
        for (const m of ['_removeLocalWithCard', 'removeItemsWithProgress',
                         '_confirmDeleteDirectly', '_confirmEmptyTrash',
                         '_emptyTrashWithCard']) {
            if (!s.includes(m))
                throw new Error('missing local progress path: ' + m);
        }
        const conf = s.indexOf('_confirmDeleteDirectly(toDelete)');
        const card = s.indexOf("_removeLocalWithCard(toDelete, 'delete')");
        if (conf < 0 || card < 0 || conf > card)
            throw new Error('delete confirm must precede card creation');
        const lfo = readFile('modules/alienware-desktop-enable-gnome@hsx2coder/app/localFileOps.js');
        for (const m of ['removeItemsWithProgress', 'trash_async', 'delete_async',
                         'setSecondaryLabel', 'incrementCompleted']) {
            if (!lfo.includes(m))
                throw new Error('missing helper piece: ' + m);
        }
    }],
    ['local paste confirms overwrite before card (no silent OVERWRITE)', () => {
        const s = readFile(DM);
        for (const m of ['_confirmOverwrite(conflicts)', 'query_exists(null)',
            'Replace %d existing files', 'destructive-action']) {
            if (!s.includes(m))
                throw new Error(`missing overwrite-confirm invariant: ${m}`);
        }
        // confirm must run BEFORE addOperation in _doPaste
        const paste = s.slice(s.indexOf('async _doPaste()'), s.indexOf('_parseClipboardText'));
        if (paste.indexOf('_confirmOverwrite') > paste.indexOf('addOperation'))
            throw new Error('overwrite confirm runs after card creation');
    }],
    ['autoAr bubble registers lazily after password + first progress', () => {
        const s = readFile(AAR);
        if (!s.includes('Deferred register'))
            throw new Error('autoAr eager register back');
        if (!s.includes('if (this._waitingForPassword)\n            return;'))
            throw new Error('password gate missing in _syncBubble');
        const fpm = readFile(FPM);
        if (!fpm.includes('if (!op || this._queue.includes(op))'))
            throw new Error('registerExternal not idempotent');
    }],
    ['indeterminate bars pulse on a timer (never freeze)', () => {
        const s = readFile(FPM);
        if (!s.includes('_armPulseTimer'))
            throw new Error('pulse timer missing');
    }],
    ['transfer prefs wiring: schema keys + FPM config + prefs tab', () => {
        const schema = readFile('modules/alienware-desktop-enable-gnome@hsx2coder/schemas/org.gnome.shell.extensions.ding.gschema.xml');
        for (const k of ['transfer-show-detail', 'transfer-show-rate',
            'transfer-show-elapsed', 'transfer-position', 'transfer-margin',
            'transfer-card-width', 'transfer-hide-delay', 'transfer-animation']) {
            if (!schema.includes(`name="${k}"`))
                throw new Error(`schema key missing: ${k}`);
        }
        const s = readFile(FPM);
        for (const m of ['_bubbleConfig', '_applyBubbleLayout', '_transferGet',
            'TRANSFER_POSITIONS', 'showRate = true', 'cardWidth']) {
            if (!s.includes(m))
                throw new Error(`missing FPM prefs invariant: ${m}`);
        }
        const prefs = readFile('modules/alienware-desktop-enable-gnome@hsx2coder/prefs.js');
        for (const m of ["title: 'Transfers'", 'transferPosition', 'transferMargin',
            'transferCardWidth', 'transferHideDelay', '#spin', '#connectInt',
            '#connectPosition', 'ding-transfers-symbolic']) {
            if (!prefs.includes(m))
                throw new Error(`missing prefs tab invariant: ${m}`);
        }
    }],
    ['cut+paste uses fast rename path, copy fallback preserves Moving label', () => {
        const s = readFile(LFO);
        if (!s.includes('moveItemsWithProgress'))
            throw new Error('moveItemsWithProgress missing in localFileOps');
        if (!s.includes('move_async_promise'))
            throw new Error('same-disk Gio.move fast path missing');
        // the MOVE branch must route to the rename path, not the Copy painter
        const dm = readFile(DM);
        // _doPaste snapshots the flag (wasCut) so a cut clipboard is only
        // consumed after the move succeeded
        let mvStart = dm.indexOf('if (wasCut) {');
        if (mvStart < 0)
            mvStart = dm.indexOf('if (this._isCut) {');
        if (mvStart < 0)
            throw new Error('MOVE branch not found in _doPaste');
        const mvElse = dm.indexOf('} else {', mvStart);
        const mvBranch = dm.slice(mvStart, mvElse);
        if (!mvBranch.includes('LocalFileOps.moveItemsWithProgress'))
            throw new Error('MOVE branch does not use moveItemsWithProgress');
        if (mvBranch.includes('copyItemsWithProgress'))
            throw new Error('MOVE branch still routes to copy painter');
        // source-delete failure must surface an error card, not silent print
        if (!s.includes('could not remove the source'))
            throw new Error('partial-move error message missing');
        if (dm.includes('Error deleting source after move'))
            throw new Error('silent print loop still in _doPaste');
    }],
    ['dead transfer CSS removed (no orphan classes)', () => {
        const s = readFile(FPM);
        for (const dead of ['ding-transfer-row-status', 'ding-transfer-spinner']) {
            if (s.includes(dead))
                throw new Error(`JS still references dead class ${dead}`);
        }
        const css = readFile(CSS);
        for (const dead of ['.ding-transfer-row-status', '.ding-transfer-spinner']) {
            if (css.includes(dead))
                throw new Error(`CSS still defines dead class ${dead}`);
        }
    }],
    ['cards update in place, no rebuild (spinner/button survive)', () => {
            const s = readFile(FPM);
            const _a = s.indexOf('    _paintStack(b) {');
            const _b = s.indexOf('    _buildCard(op) {');
            const paint = s.slice(_a, _b);
            if (!(!paint.includes('child.destroy();\n        const seen'))) throw new Error('paint must not destroy-all + rebuild-all');
            if (!(paint.includes('card._dingOp = op'))) throw new Error('paint tags each card with its op');
            if (!(paint.includes('this._updateCard(child, child._dingOp)'))) throw new Error('paint refreshes existing cards via _updateCard');
            if (!(s.includes('_updateCard(card, op)'))) throw new Error('_updateCard exists');
            if (!(s.includes('card._dingRefs = { primary, detail, bar, statusSlot, actionSlot };'))) throw new Error('build stores refs for in-place update');
            if (!(s.includes("stopBtn._dingRole = 'stop'"))) throw new Error('stop button tagged for visibility swap');
            if (!(s.includes("dismiss._dingRole = 'dismiss'"))) throw new Error('dismiss button tagged for visibility swap');
        }
    ],
    ['per-card auto-hide on own delay, running siblings stay', () => {
            const s = readFile(FPM);
            if (!(s.includes('_hideDelayFor(op)'))) throw new Error('_hideDelayFor exists');
            if (!(s.includes('_hideOpNow(op)'))) throw new Error('_hideOpNow exists');
            const _c = s.indexOf('    _armHideTimerIfDone() {');
            const _d = s.indexOf('    _syncUI() {', _c);
            const arm = s.slice(_c, _d);
            if (!(arm.includes('o._finished && !o._hideArmed'))) throw new Error('arm tracks one timer per finished op');
            if (!(!arm.includes('hide all at once'))) throw new Error('blanket all-at-once hide gone');
            if (!(!arm.includes('this._queue.splice(i, 1)'))) throw new Error('arm no longer splices whole queue at once');
        }
    ],
    ['hover pauses per-card hide via op flag', () => {
            const s = readFile(FPM);
            if (!(s.includes('op._hoverIn = true'))) throw new Error('enter sets hover flag');
            if (!(s.includes('op._hoverIn = false'))) throw new Error('leave clears hover flag');
            if (!(s.includes('if (!op._hoverIn)'))) throw new Error('hide timer respects hover flag');
        }
    ],
    ['confirm dialogs match Nautilus AdwAlertDialog layout and wording', () => {
            const dm = readFile(DM);
            for (const marker of [
                '_showConfirmDialog(',
                '_displayNameForUri(',
                'Permanently Delete “%s”?',
                'Permanently Delete %d Selected Items?',
                'Permanently deleted items can not be restored',
                'All items in the Trash will be permanently deleted',
            ]) {
                if (!dm.includes(marker))
                    throw new Error(`desktopManager missing Nautilus dialog marker: ${marker}`);
            }
            for (const method of ['_confirmOverwrite(', '_confirmDeleteDirectly(', '_confirmEmptyTrash(']) {
                const start = dm.indexOf(method);
                if (start < 0)
                    throw new Error(`missing ${method}`);
                const next = dm.indexOf('\n    }', start);
                const slice = dm.slice(start, next);
                if (slice.includes('Gtk.MessageDialog'))
                    throw new Error(`${method} still uses legacy Gtk.MessageDialog`);
            }
            const css = readFile('modules/alienware-desktop-enable-gnome@hsx2coder/app/stylesheet.css');
            for (const cls of [
                '.ding-alert-dialog',
                '.ding-alert-heading',
                '.ding-alert-body',
                '.ding-alert-actions button.destructive-action',
            ]) {
                if (!css.includes(cls))
                    throw new Error(`stylesheet.css missing ${cls}`);
            }
        }
    ],
];
