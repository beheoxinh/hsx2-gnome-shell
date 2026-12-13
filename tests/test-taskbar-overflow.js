// Pure unit tests for taskbarOverflowLogic.js (TDD — written before implementation).
// Runs headlessly under plain `gjs -m tests/run.js tests/test-taskbar-overflow.js`.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {
    OverflowMode,
    computeElasticCenterLayout,
    computeElasticSqueeze,
    computeAdaptiveHoverZoom,
    partitionStackedFanItems,
    computePageSnapState,
    computePageSnapTarget,
    computeCurvedFanLayout,
    aggregateHiddenNotifications,
} from '../modules/alienware-dash-to-panel@hsx2coder/taskbarOverflowLogic.js';

function assertClose(assert, actual, expected, eps, msg) {
    assert(
        typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
        `${msg || 'not close'}: ${actual} vs ${expected} (eps=${eps})`,
    );
}

function assertInsideMonitor(assert, x, y, monitorRect, label) {
    assert(
        Number.isFinite(x) && Number.isFinite(y),
        `${label}: coordinates must be finite numbers (${x}, ${y})`,
    );
    assert(
        x >= monitorRect.x && x <= monitorRect.x + monitorRect.width,
        `${label}: x=${x} outside [${monitorRect.x}, ${monitorRect.x + monitorRect.width}]`,
    );
    assert(
        y >= monitorRect.y && y <= monitorRect.y + monitorRect.height,
        `${label}: y=${y} outside [${monitorRect.y}, ${monitorRect.y + monitorRect.height}]`,
    );
}

export function run({ assert, assertEqual }) {
    return [
        // ── 1. OverflowMode ────────────────────────────────────────────────
        ['OverflowMode is frozen with exact enum values', () => {
            assert(Object.isFrozen(OverflowMode), 'OverflowMode must be frozen');
            assertEqual(Object.keys(OverflowMode).length, 4, 'OverflowMode key count');
            assertEqual(OverflowMode.NONE, 'NONE', 'NONE');
            assertEqual(OverflowMode.STACKED_FAN, 'STACKED_FAN', 'STACKED_FAN');
            assertEqual(OverflowMode.PAGE_SNAP, 'PAGE_SNAP', 'PAGE_SNAP');
            assertEqual(OverflowMode.ELASTIC_SQUEEZE, 'ELASTIC_SQUEEZE', 'ELASTIC_SQUEEZE');
        }],

        // ── 2. computeElasticCenterLayout ──────────────────────────────────
        ['computeElasticCenterLayout: non-centered fits without shrinking', () => {
            const res = computeElasticCenterLayout({
                tlLimit: 0,
                brLimit: 1920,
                tlSize: 200,
                brSize: 300,
                groupSize: 600,
                expandableNatSize: 550,
                isCentered: false,
                isExpandableCentered: false,
                elasticEnabled: true,
            });
            assertEqual(res.adjustedExpandableNatSize, 550, 'no shrink when fitting');
            assertEqual(res.groupSize, 600, 'groupSize unchanged');
            assertEqual(res.shifted, false, 'non-centered never shifts elastically');
            assert(Number.isFinite(res.startPosition), 'startPosition is finite');
        }],

        ['computeElasticCenterLayout: non-centered deficit shrinks and respects floor', () => {
            const res = computeElasticCenterLayout({
                tlLimit: 0,
                brLimit: 1000,
                tlSize: 300,
                brSize: 400,
                groupSize: 500,
                expandableNatSize: 450,
                isCentered: false,
                isExpandableCentered: false,
                elasticEnabled: true,
            });
            // available = 1000 - 300 - 400 = 300; deficit = 500 - 300 = 200
            assertEqual(res.adjustedExpandableNatSize, 250, 'shrunk by 200px deficit');
            assertEqual(res.groupSize, 300, 'groupSize reduced by 200px');
            assertEqual(res.shifted, false, 'shifted false');

            const extreme = computeElasticCenterLayout({
                tlLimit: 0,
                brLimit: 800,
                tlSize: 450,
                brSize: 450,
                groupSize: 400,
                expandableNatSize: 300,
                isCentered: false,
                isExpandableCentered: false,
                elasticEnabled: true,
                minExpandableSize: 40,
            });
            assert(extreme.adjustedExpandableNatSize >= 0 && Number.isFinite(extreme.adjustedExpandableNatSize),
                'non-centered never produces negative or NaN adjustedExpandableNatSize');
            assertEqual(extreme.adjustedExpandableNatSize, 0,
                'clamps to min(minExpandableSize, max(0, available)) = 0 when available < 0');
        }],

        ['computeElasticCenterLayout: centered with elastic disabled preserves symmetric legacy shrink', () => {
            // Asymmetric sides: tlSize=100, brSize=450 -> symmetric available = 1920 - 450*2 = 1020
            // groupSize = 1100 > 1020 -> legacy shrinks by 80 even though true slack is 1920-550=1370!
            const res = computeElasticCenterLayout({
                tlLimit: 0,
                brLimit: 1920,
                tlSize: 100,
                brSize: 450,
                groupSize: 1100,
                expandableNatSize: 1000,
                isCentered: true,
                isExpandableCentered: true,
                elasticEnabled: false,
            });
            assertEqual(res.shifted, false, 'legacy symmetric mode does not shift');
            assertEqual(res.adjustedExpandableNatSize, 920, 'legacy symmetric shrink by 80');
            assertEqual(res.groupSize, 1020, 'legacy groupSize shrunk to symmetric available');
            assertClose(assert, res.startPosition, (1920 - 1020) * 0.5, 0.5, 'legacy centered startPosition');

            const clamped = computeElasticCenterLayout({
                tlLimit: 0,
                brLimit: 1000,
                tlSize: 100,
                brSize: 600,
                groupSize: 500,
                expandableNatSize: 200,
                isCentered: true,
                isExpandableCentered: true,
                elasticEnabled: false,
                minExpandableSize: 50,
            });
            assert(clamped.adjustedExpandableNatSize >= 0 && Number.isFinite(clamped.adjustedExpandableNatSize),
                'legacy mode still guards against negative adjustedExpandableNatSize');
        }],

        ['computeElasticCenterLayout: elastic Case 1 fits centered with zero shift and zero shrink', () => {
            const res = computeElasticCenterLayout({
                tlLimit: 100,
                brLimit: 1900,
                tlSize: 200,
                brSize: 250,
                groupSize: 600,
                expandableNatSize: 600,
                isCentered: true,
                isExpandableCentered: true,
                elasticEnabled: true,
            });
            // centeredStart = 100 + (1800 - 600)*0.5 = 700; bounds [300, 1650]
            assertEqual(res.startPosition, 700, 'centered startPosition');
            assertEqual(res.adjustedExpandableNatSize, 600, 'no shrink');
            assertEqual(res.groupSize, 600, 'groupSize unchanged');
            assertEqual(res.shifted, false, 'no shift needed');
        }],

        ['computeElasticCenterLayout: elastic Case 2 shifts into left slack when right side is heavier', () => {
            const res = computeElasticCenterLayout({
                tlLimit: 0,
                brLimit: 1920,
                tlSize: 100,
                brSize: 520,
                groupSize: 1000,
                expandableNatSize: 960,
                isCentered: true,
                isExpandableCentered: true,
                elasticEnabled: true,
            });
            // centeredStart = 460, ends at 1460 > brBound (1400). totalAvailable = 1400 - 100 = 1300 >= 1000.
            assertEqual(res.shifted, true, 'elastically shifted');
            assertEqual(res.startPosition, 400, 'clamped to brBound - groupSize = 1400 - 1000 = 400');
            assertEqual(res.adjustedExpandableNatSize, 960, 'ZERO shrink when asymmetric slack absorbs group');
            assertEqual(res.groupSize, 1000, 'groupSize preserved');
        }],

        ['computeElasticCenterLayout: elastic Case 2b shifts into right slack when left side is heavier', () => {
            const res = computeElasticCenterLayout({
                tlLimit: 0,
                brLimit: 1920,
                tlSize: 600,
                brSize: 120,
                groupSize: 1000,
                expandableNatSize: 950,
                isCentered: true,
                isExpandableCentered: true,
                elasticEnabled: true,
            });
            // centeredStart = 460 < tlBound (600); brBound = 1800; totalAvailable = 1200 >= 1000.
            assertEqual(res.shifted, true, 'elastically shifted right');
            assertEqual(res.startPosition, 600, 'clamped to tlBound = 600');
            assertEqual(res.adjustedExpandableNatSize, 950, 'ZERO shrink');
            assertEqual(res.groupSize, 1000, 'groupSize preserved');
        }],

        ['computeElasticCenterLayout: elastic Case 3 shrinks only excess beyond totalAvailable and handles full saturation', () => {
            const res = computeElasticCenterLayout({
                tlLimit: 0,
                brLimit: 1920,
                tlSize: 200,
                brSize: 420,
                groupSize: 1400,
                expandableNatSize: 1300,
                isCentered: true,
                isExpandableCentered: true,
                elasticEnabled: true,
            });
            // tlBound = 200, brBound = 1500, totalAvailable = 1300. Excess = 1400 - 1300 = 100.
            assertEqual(res.shifted, true, 'shifted to tlBound');
            assertEqual(res.startPosition, 200, 'startPosition at tlBound');
            assertEqual(res.adjustedExpandableNatSize, 1200, 'shrunk by only 100 (not symmetric 1080)');
            assertEqual(res.groupSize, 1300, 'groupSize equals totalAvailable');

            // Saturated: tlSize + brSize >= brLimit - tlLimit
            const saturated = computeElasticCenterLayout({
                tlLimit: 0,
                brLimit: 1000,
                tlSize: 600,
                brSize: 500,
                groupSize: 300,
                expandableNatSize: 250,
                isCentered: true,
                isExpandableCentered: true,
                elasticEnabled: true,
                minExpandableSize: 24,
            });
            assert(Number.isFinite(saturated.adjustedExpandableNatSize), 'saturated natSize finite');
            assert(saturated.adjustedExpandableNatSize >= 0, 'saturated natSize non-negative');
            assert(Number.isFinite(saturated.startPosition), 'saturated startPosition finite');
        }],

        // ── 3. computeElasticSqueeze ───────────────────────────────────────
        ['computeElasticSqueeze: empty or fitting bar returns stage 0 base dimensions', () => {
            const empty = computeElasticSqueeze({
                availableSize: 500,
                itemCount: 0,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
            });
            assertEqual(empty.stage, 0, 'empty stage');
            assertEqual(empty.isSqueezed, false, 'empty not squeezed');
            assertEqual(empty.needsFallback, false, 'empty no fallback');
            assertEqual(empty.iconSize, 36, 'empty base iconSize');
            assertEqual(empty.padding, 6, 'empty base padding');
            assertEqual(empty.margin, 4, 'empty base margin');

            // baseSlot = 36 + 12 + 8 = 56; 8 * 56 + 12 = 460
            const exact = computeElasticSqueeze({
                availableSize: 460,
                itemCount: 8,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                dividerSize: 12,
            });
            assertEqual(exact.stage, 0, 'exact fit stage 0');
            assertEqual(exact.isSqueezed, false, 'exact fit not squeezed');
            assertEqual(exact.needsFallback, false, 'exact fit no fallback');
            assertEqual(exact.slotSize, 56, 'exact slotSize');
            assertEqual(exact.totalNeeded, 460, 'exact totalNeeded');
        }],

        ['computeElasticSqueeze: Stage 1 compresses margin first, then padding, preserving baseIconSize', () => {
            // baseSlot = 36 + 2*6 + 2*4 = 56; 10 items = 560.
            // Reducing margin from 4 to 2 gives slot = 52 -> 520.
            const marginOnly = computeElasticSqueeze({
                availableSize: 520,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
            });
            assertEqual(marginOnly.stage, 1, 'margin compression stage 1');
            assertEqual(marginOnly.isSqueezed, true, 'isSqueezed true');
            assertEqual(marginOnly.needsFallback, false, 'needsFallback false');
            assertEqual(marginOnly.iconSize, 36, 'iconSize preserved in stage 1');
            assertEqual(marginOnly.padding, 6, 'padding preserved before margin hits minMargin');
            assert(marginOnly.margin >= 0 && marginOnly.margin < 4, 'margin compressed');
            assert(marginOnly.totalNeeded <= 520, 'fits availableSize');

            // Margin at 0 -> slot = 48 (480). Need 440 -> padding must drop to 4 (slot=44, total=440).
            const padAlso = computeElasticSqueeze({
                availableSize: 440,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
            });
            assertEqual(padAlso.stage, 1, 'padding compression stage 1');
            assertEqual(padAlso.isSqueezed, true, 'isSqueezed true');
            assertEqual(padAlso.needsFallback, false, 'needsFallback false');
            assertEqual(padAlso.iconSize, 36, 'iconSize still preserved in stage 1');
            assertEqual(padAlso.margin, 0, 'margin exhausted to minMargin');
            assert(padAlso.padding >= 2 && padAlso.padding < 6, 'padding compressed');
            assert(padAlso.totalNeeded <= 440, 'fits availableSize');
        }],

        ['computeElasticSqueeze: Stage 2 shrinks iconSize cleanly and Stage 3 triggers fallback', () => {
            // At minPadding=2, minMargin=0: overhead=4.
            // baseIcon=36 -> minPadSlot=40 (400). minIcon=22 -> minSlot=26 (260).
            const stage2 = computeElasticSqueeze({
                availableSize: 330,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
            });
            assertEqual(stage2.stage, 2, 'stage 2 icon shrink');
            assertEqual(stage2.isSqueezed, true, 'isSqueezed true');
            assertEqual(stage2.needsFallback, false, 'needsFallback false');
            assertEqual(stage2.margin, 0, 'margin at minMargin');
            assertEqual(stage2.padding, 2, 'padding at minPadding');
            assert(stage2.iconSize >= 22 && stage2.iconSize < 36, 'iconSize within [minIconSize, baseIconSize)');
            assertEqual(stage2.iconSize % 1, 0, 'iconSize is integer');
            assert(stage2.totalNeeded <= 330, 'totalNeeded fits availableSize');

            // dividerSize pushes exact Stage 2 fit into Stage 3 fallback
            const fallback = computeElasticSqueeze({
                availableSize: 265,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
                dividerSize: 12,
            });
            // 10 * 26 + 12 = 272 > 265
            assertEqual(fallback.stage, 3, 'stage 3 fallback');
            assertEqual(fallback.isSqueezed, true, 'isSqueezed true');
            assertEqual(fallback.needsFallback, true, 'needsFallback true');
            assertEqual(fallback.iconSize, 22, 'clamped to minIconSize');
            assertEqual(fallback.padding, 2, 'clamped to minPadding');
            assertEqual(fallback.margin, 0, 'clamped to minMargin');
            assertEqual(fallback.totalNeeded, 272, 'reports exact min totalNeeded including divider');
        }],

        ['computeElasticSqueeze: Stage 2 hysteresis prevents jitter on tiny growth and yields on shrink or large growth', () => {
            // prevIconSize = 28 -> prevTotal = 10 * (28 + 4) = 320.
            // Small growth to 340 (raw target 30, delta 2 < hysteresisPx=4) holds 28.
            const hold = computeElasticSqueeze({
                availableSize: 340,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
                prevIconSize: 28,
                hysteresisPx: 4,
            });
            assertEqual(hold.stage, 2, 'hold stays in stage 2');
            assertEqual(hold.iconSize, 28, 'hysteresis holds prevIconSize on small availableSize increase');

            // Large growth to 380 (raw target 34, delta 6 > hysteresisPx=4) steps up.
            const grow = computeElasticSqueeze({
                availableSize: 380,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
                prevIconSize: 28,
                hysteresisPx: 4,
            });
            assert(grow.iconSize > 28, 'large growth breaks hysteresis upward');

            // Shrink to 300: prevIconSize=28 no longer fits (320 > 300), must shrink!
            const shrink = computeElasticSqueeze({
                availableSize: 300,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
                prevIconSize: 28,
                hysteresisPx: 4,
            });
            assert(shrink.iconSize < 28 && shrink.totalNeeded <= 300,
                'must shrink below prevIconSize when prevIconSize no longer fits');
        }],

        // ── 4. computeAdaptiveHoverZoom ────────────────────────────────────
        ['computeAdaptiveHoverZoom: returns baseZoom when unsqueezed or non-positive, boosts and clamps when squeezed', () => {
            assertEqual(
                computeAdaptiveHoverZoom({ baseIconSize: 36, currentIconSize: 36, baseZoom: 1.25 }),
                1.25,
                'unsqueezed returns baseZoom',
            );
            assertEqual(
                computeAdaptiveHoverZoom({ baseIconSize: 36, currentIconSize: 42, baseZoom: 1.25 }),
                1.25,
                'larger icon returns baseZoom',
            );
            assertEqual(
                computeAdaptiveHoverZoom({ baseIconSize: 36, currentIconSize: 0, baseZoom: 1.25 }),
                1.25,
                'zero currentIconSize guards against divide-by-zero',
            );
            assertEqual(
                computeAdaptiveHoverZoom({ baseIconSize: 36, currentIconSize: -8, baseZoom: 1.25 }),
                1.25,
                'negative currentIconSize returns baseZoom',
            );

            const boosted = computeAdaptiveHoverZoom({
                baseIconSize: 36,
                currentIconSize: 24,
                baseZoom: 1.2,
                maxZoom: 2.2,
            });
            // (36/24) * max(1.08, 1.2*0.92) = 1.5 * 1.104 = 1.656
            assertClose(assert, boosted, 1.656, 1e-6, 'squeezed zoom boost');
            assert(boosted > 1.2 && boosted <= 2.2, 'boosted strictly above baseZoom and within maxZoom');

            const capped = computeAdaptiveHoverZoom({
                baseIconSize: 48,
                currentIconSize: 16,
                baseZoom: 1.2,
                maxZoom: 2.2,
            });
            assertEqual(capped, 2.2, 'extreme squeeze clamps to maxZoom');

            const floorZoom = computeAdaptiveHoverZoom({
                baseIconSize: 36,
                currentIconSize: 35,
                baseZoom: 1.6,
                maxZoom: 2.2,
            });
            assert(floorZoom >= 1.6, 'never drops below baseZoom on mild squeeze');
        }],

        // ── 5. partitionStackedFanItems ────────────────────────────────────
        ['partitionStackedFanItems: empty list and fitting lists with/without divider', () => {
            const empty = partitionStackedFanItems({
                items: [],
                availableSize: 400,
                slotSize: 48,
                triggerSize: 40,
                dividerSize: 12,
            });
            assertEqual(empty.visibleItems.length, 0, 'empty visibleItems');
            assertEqual(empty.hiddenItems.length, 0, 'empty hiddenItems');
            assertEqual(empty.visibleIds.length, 0, 'empty visibleIds');
            assertEqual(empty.hiddenIds.length, 0, 'empty hiddenIds');
            assertEqual(empty.showTrigger, false, 'empty showTrigger');
            assertEqual(empty.showDivider, false, 'empty showDivider');
            assert(!empty.dividerBeforeId, 'empty dividerBeforeId nullish');

            // 4 pinned items * 50 = 200 <= 200 (no divider needed, so dividerSize=12 must NOT force overflow)
            const allPinned = [
                { id: 'p1', isPinned: true, isRunning: true },
                { id: 'p2', isPinned: true, isRunning: false },
                { id: 'p3', isPinned: true, isRunning: false },
                { id: 'p4', isPinned: true, isRunning: true },
            ];
            const fitNoDiv = partitionStackedFanItems({
                items: allPinned,
                availableSize: 200,
                slotSize: 50,
                triggerSize: 40,
                dividerSize: 12,
            });
            assertEqual(fitNoDiv.showTrigger, false, 'all pinned fits without trigger');
            assertEqual(fitNoDiv.showDivider, false, 'no divider without unpinned running');
            assertEqual(fitNoDiv.visibleIds.join(','), 'p1,p2,p3,p4', 'all visible');

            // 2 pinned + 2 unpinned running = 200; dividerSize=12 -> needs 212
            const mixed = [
                { id: 'p1', isPinned: true, isRunning: false },
                { id: 'p2', isPinned: true, isRunning: true },
                { id: 'u1', isPinned: false, isRunning: true, lastActiveSeq: 10 },
                { id: 'u2', isPinned: false, isRunning: true, lastActiveSeq: 20 },
            ];
            const fitWithDiv = partitionStackedFanItems({
                items: mixed,
                availableSize: 212,
                slotSize: 50,
                triggerSize: 40,
                dividerSize: 12,
            });
            assertEqual(fitWithDiv.showTrigger, false, 'fits with divider');
            assertEqual(fitWithDiv.showDivider, true, 'divider shown');
            assertEqual(fitWithDiv.dividerBeforeId, 'u1', 'divider sits before first unpinned running');

            // Exact divider boundary overflow: availableSize = 211 < 212
            const divOverflow = partitionStackedFanItems({
                items: mixed,
                availableSize: 211,
                slotSize: 50,
                triggerSize: 40,
                dividerSize: 12,
            });
            assertEqual(divOverflow.showTrigger, true, 'dividerSize triggers overflow at 211 < 212');
            assert(divOverflow.hiddenItems.length >= 1, 'at least one hidden when overflowing');
        }],

        ['partitionStackedFanItems: preferMru prioritizes focused > MRU running > pinned and preserves display order', () => {
            const items = [
                { id: 'p1', isPinned: true, isRunning: false, lastActiveSeq: 0 },
                { id: 'p2', isPinned: true, isRunning: true, lastActiveSeq: 5 },
                { id: 'p3', isPinned: true, isRunning: false, lastActiveSeq: 0 },
                { id: 'u1', isPinned: false, isRunning: true, lastActiveSeq: 10 },
                { id: 'u2', isPinned: false, isRunning: true, isFocused: true, lastActiveSeq: 2 },
                { id: 'u3', isPinned: false, isRunning: true, lastActiveSeq: 30 },
            ];
            // Total 6*50 + 10(div) = 310. availableSize = 250 -> reserve trigger 40 -> 210 left.
            // With divider (10), 200 left = 4 slots!
            // Priority order: u2 (focused), u3 (seq 30), u1 (seq 10), p2 (seq 5).
            // Display order in visibleItems: pinned [p2], then unpinned running [u1, u2, u3]
            // Hidden: idle pinned [p1, p3]
            const res = partitionStackedFanItems({
                items,
                availableSize: 250,
                slotSize: 50,
                triggerSize: 40,
                dividerSize: 10,
                preferMru: true,
            });
            assertEqual(res.showTrigger, true, 'trigger shown');
            assertEqual(res.showDivider, true, 'divider shown between p2 and u1');
            assertEqual(res.dividerBeforeId, 'u1', 'dividerBeforeId is first visible unpinned running');
            assertEqual(res.visibleIds.join(','), 'p2,u1,u2,u3', 'visible keeps original display order');
            assertEqual(res.hiddenIds.join(','), 'p1,p3', 'hidden gets remaining idle pinned items');

            // Tighter budget: availableSize = 150 -> trigger 40 -> 110 left.
            // 2 slots fit (with div 10 -> 110): u2 (focused) + u3 (seq 30). No pinned visible -> no divider!
            // Hidden: running first by MRU (u1 seq 10, p2 seq 5), then idle pinned in original order (p1, p3).
            const tight = partitionStackedFanItems({
                items,
                availableSize: 150,
                slotSize: 50,
                triggerSize: 40,
                dividerSize: 10,
                preferMru: true,
            });
            assertEqual(tight.showTrigger, true, 'tight trigger shown');
            assertEqual(tight.showDivider, false, 'no divider when no pinned items remain visible');
            assert(!tight.dividerBeforeId, 'dividerBeforeId nullish when showDivider false');
            assertEqual(tight.visibleIds.join(','), 'u2,u3', 'top 2 priority items visible');
            assertEqual(tight.hiddenIds.join(','), 'u1,p2,p1,p3', 'hidden orders running by MRU then idle pinned');
        }],

        ['partitionStackedFanItems: preferMru=false keeps prefix, handles variable widths and oversized single item', () => {
            const items = [
                { id: 'a', isPinned: true, isRunning: false, width: 60 },
                { id: 'b', isPinned: true, isRunning: true, width: 40 },
                { id: 'c', isPinned: false, isRunning: true, width: 70, lastActiveSeq: 99 },
                { id: 'd', isPinned: false, isRunning: true, width: 50, lastActiveSeq: 1 },
            ];
            // available=180, trigger=30 -> 150 budget. a(60)+b(40)=100; +div(10)+c(70)=180 > 150!
            // So prefix only keeps a, b (100 <= 150).
            const fifo = partitionStackedFanItems({
                items,
                availableSize: 180,
                slotSize: 50,
                triggerSize: 30,
                dividerSize: 10,
                preferMru: false,
            });
            assertEqual(fifo.showTrigger, true, 'fifo overflows');
            assertEqual(fifo.visibleIds.join(','), 'a,b', 'preferMru=false keeps fitting prefix');
            assertEqual(fifo.hiddenIds.join(','), 'c,d', 'preferMru=false puts tail into hiddenItems');
            assertEqual(fifo.showDivider, false, 'no unpinned running in visibleItems');

            // Single item wider than availableSize must not hang or return empty visibleItems
            const giant = partitionStackedFanItems({
                items: [
                    { id: 'wide', isPinned: false, isRunning: true, width: 300 },
                    { id: 'next', isPinned: false, isRunning: true, width: 40 },
                ],
                availableSize: 120,
                slotSize: 48,
                triggerSize: 36,
                preferMru: false,
            });
            assert(giant.visibleItems.length >= 1, 'keeps at least 1 visible item when oversized');
            assertEqual(
                giant.visibleItems.length + giant.hiddenItems.length,
                2,
                'no lost or duplicated items on oversized input',
            );
        }],

        // ── 6. computePageSnapState ────────────────────────────────────────
        ['computePageSnapState: non-overflowing and empty states', () => {
            const fit = computePageSnapState({
                scrollValue: 0,
                upper: 300,
                pageSize: 400,
                itemOffsets: [0, 50, 100, 150, 200, 250],
                itemSizes: [50, 50, 50, 50, 50, 50],
            });
            assertEqual(fit.isOverflowing, false, 'not overflowing');
            assertEqual(fit.canScrollPrev, false, 'cannot scroll prev');
            assertEqual(fit.canScrollNext, false, 'cannot scroll next');
            assertEqual(fit.hiddenPrevCount, 0, '0 hidden prev');
            assertEqual(fit.hiddenNextCount, 0, '0 hidden next');
            assertEqual(fit.totalPages, 1, 'totalPages 1');
            assertEqual(fit.railThumbStart, 0, 'railThumbStart 0');
            assert(fit.railThumbSize >= 0.08 && fit.railThumbSize <= 1, 'railThumbSize valid');

            const zero = computePageSnapState({
                scrollValue: 0,
                upper: 0,
                pageSize: 0,
                itemOffsets: [],
                itemSizes: [],
            });
            assertEqual(zero.totalPages, 1, 'totalPages >= 1 even when upper=0 and pageSize=0');
            assertEqual(zero.isOverflowing, false, 'empty not overflowing');
        }],

        ['computePageSnapState: hidden index detection, epsilon tolerance, and rail thumb clamping', () => {
            const offsets = [0, 50, 100, 150, 200, 250, 300, 350, 400, 450];
            const sizes = Array(10).fill(50);

            // scrollValue = 100, pageSize = 200 (visible window [100, 300])
            const mid = computePageSnapState({
                scrollValue: 100,
                upper: 500,
                pageSize: 200,
                itemOffsets: offsets,
                itemSizes: sizes,
                epsilon: 1,
            });
            assertEqual(mid.isOverflowing, true, 'overflowing');
            assertEqual(mid.canScrollPrev, true, 'can scroll prev');
            assertEqual(mid.canScrollNext, true, 'can scroll next');
            assertEqual(mid.hiddenPrevIndices.join(','), '0,1', 'items 0..1 before 100');
            assertEqual(mid.hiddenPrevCount, 2, 'hiddenPrevCount 2');
            assertEqual(mid.hiddenNextIndices.join(','), '6,7,8,9', 'items 6..9 past 300');
            assertEqual(mid.hiddenNextCount, 4, 'hiddenNextCount 4');
            assertEqual(mid.totalPages, 3, 'ceil(500/200) = 3');
            assert(Number.isInteger(mid.currentPage), 'currentPage integer');
            assert(mid.railThumbStart > 0 && mid.railThumbStart + mid.railThumbSize <= 1 + 1e-9,
                'thumb in [0, 1]');

            // Epsilon boundary test: offset 99.5 (>= 100 - 1) NOT hiddenPrev; 98.5 (< 99) IS hiddenPrev.
            // end 300.5 (<= 300 + 1) NOT hiddenNext; 301.5 (> 301) IS hiddenNext.
            const epsState = computePageSnapState({
                scrollValue: 100,
                upper: 400,
                pageSize: 200,
                itemOffsets: [98.5, 99.5, 250.5, 251.5],
                itemSizes: [50, 50, 50, 50],
                epsilon: 1,
            });
            assertEqual(epsState.hiddenPrevIndices.join(','), '0', 'epsilon prev boundary');
            assertEqual(epsState.hiddenNextIndices.join(','), '3', 'epsilon next boundary');

            // Huge upper enforces railThumbSize >= 0.08 and end clamping
            const huge = computePageSnapState({
                scrollValue: 9800,
                upper: 10000,
                pageSize: 200,
                itemOffsets: [0, 9800],
                itemSizes: [200, 200],
            });
            assert(huge.railThumbSize >= 0.08, 'minimum railThumbSize 0.08');
            assert(huge.railThumbStart + huge.railThumbSize <= 1 + 1e-9,
                'railThumbStart + railThumbSize <= 1 at end');
            assertEqual(huge.canScrollNext, false, 'at end cannot scroll next');
        }],

        // ── 7. computePageSnapTarget ───────────────────────────────────────
        ['computePageSnapTarget: snaps cleanly to item boundaries, clamps, and never stalls', () => {
            const offsets = [0, 50, 100, 150, 200, 250, 300, 350, 400, 450];
            const sizes = Array(10).fill(50);
            const upper = 500;
            const pageSize = 220; // maxScroll = 280

            // From 0, item at offset 200 spans 200..250 (clipped by 220), so next snap is 200!
            const fwd1 = computePageSnapTarget({
                scrollValue: 0,
                upper,
                pageSize,
                itemOffsets: offsets,
                itemSizes: sizes,
                direction: +1,
            });
            assertEqual(fwd1, 200, 'snaps forward to whole boundary of clipped item (200)');

            // From 200, advancing clamps to maxScroll = 280
            const fwd2 = computePageSnapTarget({
                scrollValue: 200,
                upper,
                pageSize,
                itemOffsets: offsets,
                itemSizes: sizes,
                direction: +1,
            });
            assertEqual(fwd2, 280, 'clamps forward target to maxScroll = 280');

            // Already at maxScroll -> stays at 280
            const fwdEnd = computePageSnapTarget({
                scrollValue: 280,
                upper,
                pageSize,
                itemOffsets: offsets,
                itemSizes: sizes,
                direction: +1,
            });
            assertEqual(fwdEnd, 280, 'clamped at maxScroll');

            // Backward from 280 -> moves back to an item boundary < 280 and >= 0
            const back1 = computePageSnapTarget({
                scrollValue: 280,
                upper,
                pageSize,
                itemOffsets: offsets,
                itemSizes: sizes,
                direction: -1,
            });
            assert(back1 >= 0 && back1 < 280, 'backward target moves strictly left');
            assert(offsets.includes(back1), 'backward target aligns to an item boundary');

            // Backward at 0 -> stays 0
            const backStart = computePageSnapTarget({
                scrollValue: 0,
                upper,
                pageSize,
                itemOffsets: offsets,
                itemSizes: sizes,
                direction: -1,
            });
            assertEqual(backStart, 0, 'backward at 0 stays 0');

            // Oversized item wider than pageSize never stalls
            const narrowPageFwd = computePageSnapTarget({
                scrollValue: 0,
                upper: 180,
                pageSize: 40,
                itemOffsets: [0, 60, 120],
                itemSizes: [60, 60, 60],
                direction: +1,
            });
            assert(narrowPageFwd > 0 && narrowPageFwd <= 140, 'advances at least 1 item without stalling');

            const narrowPageBack = computePageSnapTarget({
                scrollValue: 60,
                upper: 180,
                pageSize: 40,
                itemOffsets: [0, 60, 120],
                itemSizes: [60, 60, 60],
                direction: -1,
            });
            assert(narrowPageBack < 60 && narrowPageBack >= 0, 'retreats at least 1 item without stalling');

            // Non-overflowing returns 0
            const noOverflow = computePageSnapTarget({
                scrollValue: 0,
                upper: 150,
                pageSize: 200,
                itemOffsets: [0, 50, 100],
                itemSizes: [50, 50, 50],
                direction: +1,
            });
            assertEqual(noOverflow, 0, 'no overflow clamps to 0');
        }],

        // ── 8. computeCurvedFanLayout ──────────────────────────────────────
        ['computeCurvedFanLayout: zero items and fitting items without morePill', () => {
            const monitor = { x: 0, y: 0, width: 1920, height: 1080 };
            const empty = computeCurvedFanLayout({
                totalCount: 0,
                anchorX: 1850,
                anchorY: 1032,
                monitorRect: monitor,
            });
            assertEqual(empty.items.length, 0, 'empty items');
            assertEqual(empty.visibleIndices.length, 0, 'empty visibleIndices');
            assertEqual(empty.clampedOffset, 0, 'empty clampedOffset');
            assertEqual(empty.hasMoreTop, false, 'empty hasMoreTop');
            assertEqual(empty.moreCount, 0, 'empty moreCount');

            const small = computeCurvedFanLayout({
                totalCount: 4,
                maxVisible: 10,
                anchorX: 1850,
                anchorY: 1032,
                monitorRect: monitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
            });
            assertEqual(small.visibleIndices.length, 4, 'all 4 visible');
            assertEqual(small.items.length, 4, '4 item entries');
            assertEqual(small.hasMoreTop, false, 'no moreTop when all fit');
            assertEqual(small.moreCount, 0, 'moreCount 0');
            assert(!small.morePill, 'no morePill when all fit');
            assertEqual(small.canScrollUp, false, 'cannot scroll up');
            assertEqual(small.canScrollDown, false, 'cannot scroll down');
        }],

        ['computeCurvedFanLayout: auto-flips labelSide and curveSign at opposite monitor edges and stays inside monitorRect', () => {
            const monitor = { x: 0, y: 0, width: 1920, height: 1080 };

            const rightEdge = computeCurvedFanLayout({
                totalCount: 8,
                maxVisible: 10,
                anchorX: 1880,
                anchorY: 1032,
                monitorRect: monitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
            });
            assertEqual(rightEdge.labelSide, 'LEFT', 'right edge places labels to LEFT');

            const leftEdge = computeCurvedFanLayout({
                totalCount: 8,
                maxVisible: 10,
                anchorX: 40,
                anchorY: 1032,
                monitorRect: monitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'START',
            });
            assertEqual(leftEdge.labelSide, 'RIGHT', 'left edge places labels to RIGHT');
            assert(
                rightEdge.curveSign !== leftEdge.curveSign,
                `curveSign must flip between right (${rightEdge.curveSign}) and left (${leftEdge.curveSign}) edges`,
            );

            for (const item of rightEdge.items)
                assertInsideMonitor(assert, item.x, item.y, monitor, `rightEdge item ${item.index}`);
            for (const item of leftEdge.items)
                assertInsideMonitor(assert, item.x, item.y, monitor, `leftEdge item ${item.index}`);
        }],

        ['computeCurvedFanLayout: caps visible count by ~72% height, clamps scrollOffset, populates morePill and monotonic angles', () => {
            const shortMonitor = { x: 0, y: 0, width: 1280, height: 400 };
            const layout = computeCurvedFanLayout({
                totalCount: 15,
                scrollOffset: -5,
                maxVisible: 10,
                anchorX: 1220,
                anchorY: 360,
                monitorRect: shortMonitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
                itemHeight: 44,
            });
            // 0.72 * 400 = 288 -> cannot fit 10 * 44 = 440, must cap below 10
            assert(layout.visibleIndices.length > 0 && layout.visibleIndices.length < 10,
                `short monitor caps visibleIndices (${layout.visibleIndices.length}) < maxVisible (10)`);
            assertEqual(layout.clampedOffset, 0, 'negative scrollOffset clamped to 0');
            assertEqual(layout.hasMoreTop, true, 'hasMoreTop true when overflowing');
            assert(layout.moreCount > 0, 'moreCount > 0');
            assert(layout.morePill !== null && layout.morePill !== undefined, 'morePill present');
            assertInsideMonitor(assert, layout.morePill.x, layout.morePill.y, shortMonitor, 'morePill');
            assert(layout.morePill.remainingCount > 0, 'morePill.remainingCount > 0');
            assert(typeof layout.morePill.label === 'string' && layout.morePill.label.length > 0,
                'morePill.label non-empty string');

            // Monotonic |angleDeg| capped around 22-28 deg and non-decreasing staggerMs >= 0
            let prevAbsAngle = -1;
            let prevStagger = -1;
            for (let i = 0; i < layout.items.length; i++) {
                const it = layout.items[i];
                const absAngle = Math.abs(it.angleDeg);
                assert(absAngle >= prevAbsAngle - 1e-6, `angleDeg magnitude non-decreasing at ${i}`);
                assert(absAngle <= 28.5, `angleDeg magnitude (${absAngle}) capped <= 28 deg`);
                assert(it.staggerMs >= 0 && it.staggerMs >= prevStagger, `staggerMs monotonic >= 0 at ${i}`);
                prevAbsAngle = absAngle;
                prevStagger = it.staggerMs;
            }

            // Mid-scroll decrements remainingCount accurately
            const mid = computeCurvedFanLayout({
                totalCount: 15,
                scrollOffset: 3,
                maxVisible: 6,
                anchorX: 1220,
                anchorY: 360,
                monitorRect: shortMonitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
                itemHeight: 44,
            });
            const midWinSize = mid.visibleIndices.length;
            assertEqual(mid.clampedOffset, 3, 'mid scrollOffset preserved');
            assertEqual(mid.hasMoreTop, true, 'mid hasMoreTop true');
            assert(mid.morePill !== null, 'mid morePill present');
            assertEqual(mid.morePill.isWrap, false, 'mid morePill not wrapping yet');
            assertEqual(
                mid.morePill.remainingCount,
                15 - (3 + midWinSize),
                'mid morePill.remainingCount equals remaining items after window',
            );
            assert(
                mid.morePill.remainingCount < layout.morePill.remainingCount,
                'mid remainingCount decrements compared to offset 0',
            );

            // Excessive scrollOffset clamps cleanly to max offset and switches morePill to wrap-back state
            const scrolledEnd = computeCurvedFanLayout({
                totalCount: 15,
                scrollOffset: 999,
                maxVisible: 6,
                anchorX: 1220,
                anchorY: 360,
                monitorRect: shortMonitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
                itemHeight: 44,
            });
            const winSize = scrolledEnd.visibleIndices.length;
            assertEqual(scrolledEnd.clampedOffset, 15 - winSize, 'scrollOffset clamped to totalCount - windowSize');
            assertEqual(scrolledEnd.visibleIndices[winSize - 1], 14, 'last item index is 14');
            assertEqual(scrolledEnd.hasMoreTop, true, 'hasMoreTop stays true at maxOffset so apex pill wraps to top');
            assert(scrolledEnd.morePill !== null, 'morePill stays clickable at maxOffset');
            assertEqual(scrolledEnd.morePill.remainingCount, 0, 'morePill.remainingCount is 0 at maxOffset');
            assertEqual(scrolledEnd.morePill.isWrap, true, 'morePill.isWrap is true at maxOffset');
            assert(typeof scrolledEnd.morePill.label === 'string' && scrolledEnd.morePill.label.length > 0,
                'scrolledEnd morePill.label non-empty string');
        }],

        ['computeCurvedFanLayout: supports TOP, LEFT, RIGHT panel positions and non-zero monitorRect origin', () => {
            const secMonitor = { x: 1920, y: 120, width: 1920, height: 1080 };

            const topPanel = computeCurvedFanLayout({
                totalCount: 6,
                anchorX: 3780,
                anchorY: 168,
                monitorRect: secMonitor,
                panelPosition: 'TOP',
                triggerSide: 'END',
            });
            assertEqual(topPanel.items.length, 6, 'TOP panel renders 6 items');
            for (const it of topPanel.items) {
                assertInsideMonitor(assert, it.x, it.y, secMonitor, `TOP item ${it.index}`);
                assert(it.y >= 168, 'TOP panel fans downward below anchorY');
            }

            const leftPanel = computeCurvedFanLayout({
                totalCount: 6,
                anchorX: 1968,
                anchorY: 1120,
                monitorRect: secMonitor,
                panelPosition: 'LEFT',
                triggerSide: 'END',
            });
            assertEqual(leftPanel.items.length, 6, 'LEFT panel renders 6 items');
            for (const it of leftPanel.items)
                assertInsideMonitor(assert, it.x, it.y, secMonitor, `LEFT item ${it.index}`);

            const rightPanel = computeCurvedFanLayout({
                totalCount: 6,
                anchorX: 3792,
                anchorY: 1120,
                monitorRect: secMonitor,
                panelPosition: 'RIGHT',
                triggerSide: 'END',
            });
            assertEqual(rightPanel.items.length, 6, 'RIGHT panel renders 6 items');
            for (const it of rightPanel.items)
                assertInsideMonitor(assert, it.x, it.y, secMonitor, `RIGHT item ${it.index}`);
        }],

        ['computeCurvedFanLayout: matches macOS Fan Stack curve direction, positive CW tilt for LEFT labels, and mirrored CCW tilt', () => {
            const monitor = { x: 0, y: 0, width: 1920, height: 1080 };

            const fanRight = computeCurvedFanLayout({
                totalCount: 10,
                maxVisible: 10,
                anchorX: 1500,
                anchorY: 1032,
                monitorRect: monitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
            });
            assertEqual(fanRight.labelSide, 'LEFT', 'END trigger places labels on LEFT');
            assertEqual(fanRight.curveSign, 1, 'LEFT labels curve rightward (+1)');
            assertEqual(fanRight.items.length, 10, '10 items rendered');
            assert(
                fanRight.items[9].x - fanRight.items[0].x >= 60,
                `visible rightward curve sweep (${fanRight.items[9].x - fanRight.items[0].x}px >= 60px)`,
            );
            for (let i = 0; i < fanRight.items.length; i++) {
                assert(fanRight.items[i].angleDeg > 0, `item ${i} has positive CW angleDeg (${fanRight.items[i].angleDeg})`);
                if (i > 0) {
                    assert(fanRight.items[i].x > fanRight.items[i - 1].x, `item ${i} x strictly increases`);
                    assert(fanRight.items[i].angleDeg > fanRight.items[i - 1].angleDeg, `item ${i} angleDeg strictly increases`);
                }
            }

            const fanLeft = computeCurvedFanLayout({
                totalCount: 10,
                maxVisible: 10,
                anchorX: 300,
                anchorY: 1032,
                monitorRect: monitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'START',
            });
            assertEqual(fanLeft.labelSide, 'RIGHT', 'START trigger places labels on RIGHT');
            assertEqual(fanLeft.curveSign, -1, 'RIGHT labels curve leftward (-1)');
            for (let i = 0; i < fanLeft.items.length; i++) {
                assert(fanLeft.items[i].angleDeg < 0, `mirrored item ${i} has negative CCW angleDeg`);
                if (i > 0) {
                    assert(fanLeft.items[i].x < fanLeft.items[i - 1].x, `mirrored item ${i} x strictly decreases`);
                    assert(fanLeft.items[i].angleDeg < fanLeft.items[i - 1].angleDeg, `mirrored item ${i} angleDeg decreases`);
                }
            }
        }],

        ['OverflowFanOverlay source regression: valid 2-float set_pivot_point, early row tracking, and updateItems dedup', () => {
            const path = GLib.get_current_dir() + '/modules/alienware-dash-to-panel@hsx2coder/overflowFan.js';
            const [ok, bytes] = Gio.File.new_for_path(path).load_contents(null);
            assert(ok, 'overflowFan.js readable');
            const src = new TextDecoder().decode(bytes);

            assert(
                !/set_pivot_point\s*\(\s*new\s+Graphene/.test(src),
                'overflowFan.js must pass 2 floats to set_pivot_point, never Graphene.Point',
            );
            const pushIdx = src.indexOf('this._rows.push(row)');
            const pivotIdx = src.indexOf('row.set_pivot_point(');
            assert(pushIdx !== -1 && pivotIdx !== -1 && pushIdx < pivotIdx,
                'this._rows.push(row) must happen before row.set_pivot_point() to prevent orphan leaks');
            assert(
                src.includes('_computeItemsFingerprint') && src.includes('if (nextFp === this._itemsFingerprint) return'),
                'updateItems must deduplicate unchanged item refreshes via fingerprint guard',
            );
        }],

        // ── 9. aggregateHiddenNotifications ──────────────────────────────
        ['aggregateHiddenNotifications: handles empty/nullish inputs, counts, urgent flags, and 9+ cap', () => {
            const empty = aggregateHiddenNotifications([]);
            assertEqual(empty.totalCount, 0, 'empty totalCount');
            assertEqual(empty.hasUrgent, false, 'empty hasUrgent');
            assertEqual(empty.badgeText, '', 'empty badgeText');
            assertEqual(empty.active, false, 'empty active');

            const nullInput = aggregateHiddenNotifications(null);
            assertEqual(nullInput.totalCount, 0, 'null array tolerated');
            assertEqual(nullInput.active, false, 'null array inactive');

            // Tolerates null entries and prefers total without double counting {count: 4, total: 4}
            const mixed = aggregateHiddenNotifications([
                null,
                undefined,
                { count: 2 },
                { total: 3 },
                { count: 4, total: 4 },
            ]);
            assertEqual(mixed.totalCount, 9, '2 + 3 + 4 = 9 without double counting');
            assertEqual(mixed.hasUrgent, false, 'no urgent flag');
            assertEqual(mixed.badgeText, '9', 'badgeText at 9 is "9"');
            assertEqual(mixed.active, true, 'active true');

            // Over 9 caps at '9+'
            const overNine = aggregateHiddenNotifications([
                { total: 6 },
                { count: 4 },
            ]);
            assertEqual(overNine.totalCount, 10, 'totalCount 10');
            assertEqual(overNine.badgeText, '9+', 'badgeText caps at 9+ when > 9');
            assertEqual(overNine.active, true, 'active true');

            // Each urgent flag activates badge even with zero count
            for (const flag of ['urgent', 'trayUrgent', 'unityUrgent']) {
                const res = aggregateHiddenNotifications([{ count: 0, total: 0, [flag]: true }]);
                assertEqual(res.totalCount, 0, `${flag}: totalCount 0`);
                assertEqual(res.hasUrgent, true, `${flag}: hasUrgent true`);
                assertEqual(res.badgeText, '', `${flag}: badgeText empty when count 0`);
                assertEqual(res.active, true, `${flag}: active true when urgent`);
            }
        }],
    ];
}
