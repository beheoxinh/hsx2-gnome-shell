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
    classifyFanPress,
    computeFanSizeMetrics,
    fanIconSizeFor,
    computeTaskbarWidthLimit,
    isIdlePin,
    stackPillsForCount,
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

function readModuleText(relPath) {
    const path = `${GLib.get_current_dir()}/${relPath}`;
    const [ok, bytes] = GLib.file_get_contents(path);
    if (!ok)
        throw new Error(`Failed to read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

function sliceBetween(src, startMarker, endMarker) {
    const start = src.indexOf(startMarker);
    if (start === -1)
        throw new Error(`Start marker not found: ${startMarker}`);
    const end = endMarker ? src.indexOf(endMarker, start + startMarker.length) : src.length;
    if (end === -1)
        throw new Error(`End marker not found: ${endMarker}`);
    return src.slice(start, end);
}

const ids = list => list.map(it => it.id).join(',');

// Idle pins, a pinned app that is open, then open apps: 7 icons and a divider.
function fanLayoutItems() {
    return [
        {id: 'p1', isPinned: true, isRunning: false},
        {id: 'p2', isPinned: true, isRunning: false},
        {id: 'p3', isPinned: true, isRunning: false},
        {id: 'p4', isPinned: true, isRunning: true, lastActiveSeq: 5},
        {id: 'u1', isPinned: false, isRunning: true, lastActiveSeq: 10},
        {id: 'u2', isPinned: false, isRunning: true, isFocused: true, lastActiveSeq: 2},
        {id: 'u3', isPinned: false, isRunning: true, lastActiveSeq: 30},
    ];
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

        // ── Taskbar width limit ────────────────────────────────────────────
        ['computeTaskbarWidthLimit: no limit leaves only the panel space', () => {
            assertEqual(computeTaskbarWidthLimit({}), Infinity, 'default');
            assertEqual(computeTaskbarWidthLimit({mode: 'NONE', iconsSize: 100, panelLength: 1920}),
                Infinity, 'NONE ignores the sizes');
        }],
        ['computeTaskbarWidthLimit: icons take their length plus controls and divider', () => {
            assertEqual(computeTaskbarWidthLimit({mode: 'ICONS', iconsSize: 512}), 512, 'icons only');
            assertEqual(computeTaskbarWidthLimit({
                mode: 'ICONS', iconsSize: 512, controlsSize: 70, dividerSize: 10,
            }), 592, 'with the overflow pill');
            assertEqual(computeTaskbarWidthLimit({mode: 'ICONS', iconsSize: 0, controlsSize: 70}),
                Infinity, 'an empty taskbar is not limited to its controls');
        }],
        ['computeTaskbarWidthLimit: percent of the panel length, kept within 0..100', () => {
            assertEqual(computeTaskbarWidthLimit({mode: 'PERCENT', percent: 40, panelLength: 1920}), 768, '40%');
            assertEqual(computeTaskbarWidthLimit({mode: 'PERCENT', percent: 140, panelLength: 1000}), 1000, 'capped');
            assertEqual(computeTaskbarWidthLimit({mode: 'PERCENT', percent: 40, panelLength: 0}),
                Infinity, 'no panel length yet');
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

        ['partitionStackedFanItems: stable range only holds sizes with the same split', () => {
            const items = [
                {id: 'a', isPinned: true, isRunning: false, width: 60},
                {id: 'b', isPinned: true, isRunning: true, width: 40, lastActiveSeq: 3},
                {id: 'c', isPinned: false, isRunning: true, width: 70, lastActiveSeq: 99},
                {id: 'd', isPinned: false, isRunning: true, width: 50, lastActiveSeq: 1},
                {id: 'e', isPinned: false, isRunning: true, width: 30, isFocused: true},
            ];
            for (const preferMru of [true, false]) {
                const splits = [];
                for (let size = 0; size <= 320; size++) {
                    splits.push(partitionStackedFanItems({
                        items, availableSize: size, slotSize: 50, triggerSize: 40,
                        dividerSize: 10, preferMru,
                    }));
                }
                const key = r => `${r.visibleIds}|${r.hiddenIds}|${r.dividerBeforeId}`;
                splits.forEach((r, size) => {
                    const {from, below} = r.stable;
                    assert(from <= size && size < below, `size ${size} lies in its own range`);
                    for (let other = from; other < Math.min(below, splits.length); other++)
                        assertEqual(key(splits[other]), key(r), `${preferMru}: ${other} splits like ${size}`);
                });
            }
        }],

        // A delayed ease removed before it starts emits no 'stopped', and GNOME
        // Shell would keep its handlers for the rest of the session.
        ['stopAnimations: says stopped for delayed transitions that never started', () => {
            const src = readModuleText('modules/alienware-dash-to-panel@hsx2coder/utils.js');
            const from = src.indexOf('const EASED_PROPERTIES');
            const to = src.indexOf('export const getIndicators');
            assert(from >= 0 && to > from, 'stopAnimations found');
            const stop = new Function(
                `${src.slice(from, to).replace('export const', 'const')}\nreturn stopAnimations`)();
            const said = [];
            const transition = (name, delay, playing) => ({
                delay,
                is_playing: () => playing,
                emit: (signal, finished) => said.push(`${name} ${signal} ${finished}`),
            });
            const transitions = {
                'opacity': transition('opacity', 40, false),
                'translation-x': transition('translation-x', 40, true),
                'scale-x': transition('scale-x', 0, false),
            };
            let removed = false;
            stop({
                get_transition: property => transitions[property] ?? null,
                remove_all_transitions: () => (removed = true),
            });
            assertEqual(said.join(), 'opacity stopped false', 'only the one still waiting');
            assert(removed, 'all removed');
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

        // ── Fan layouts: which fan takes what does not fit ─────────────────
        ['partitionStackedFanItems: SPLIT moves apps out one at a time, idle pins first', () => {
            const at = availableSize => partitionStackedFanItems({
                items: fanLayoutItems(), availableSize, slotSize: 50,
                triggerSize: 40, dividerSize: 10, layout: 'SPLIT',
            });
            const fit = at(360);
            assertEqual(`${fit.showStartTrigger}${fit.showEndTrigger}`, 'falsefalse', 'all fit: no fan');

            const one = at(350);
            assertEqual(ids(one.hiddenStart), 'p3', 'the last idle pin leaves first, to the left fan');
            assertEqual(ids(one.hiddenEnd), '', 'no right fan yet');
            assertEqual(ids(one.visibleItems), 'p1,p2,p4,u1,u2,u3', 'one app out, the bar stays full');

            const tight = at(200);
            assertEqual(ids(tight.hiddenStart), 'p1,p2,p3', 'idle pins in bar order');
            assertEqual(ids(tight.hiddenEnd), 'u1,p4', 'open apps go right, likeliest first');
            assertEqual(ids(tight.visibleItems), 'u2,u3', 'focused and most recent stay');
        }],

        ['partitionStackedFanItems: PINNED moves every idle pin left as soon as something does not fit', () => {
            const at = availableSize => partitionStackedFanItems({
                items: fanLayoutItems(), availableSize, slotSize: 50,
                triggerSize: 40, dividerSize: 10, layout: 'PINNED',
            });
            assertEqual(ids(at(360).hiddenItems), '', 'all fit: pins stay on the bar');

            const over = at(350);
            assertEqual(ids(over.hiddenStart), 'p1,p2,p3', 'every idle pin, not just one');
            assertEqual(ids(over.hiddenEnd), '', 'open apps still fit');
            assertEqual(ids(over.visibleItems), 'p4,u1,u2,u3', 'open apps keep their order');
            assertEqual(over.dividerBeforeId, 'u1', 'divider after the open pinned app');

            const both = at(180);
            assertEqual(ids(both.hiddenStart), 'p1,p2,p3', 'left fan unchanged');
            assertEqual(ids(both.hiddenEnd), 'u1,p4', 'second fan for the open apps');
            assertEqual(ids(both.visibleItems), 'u2,u3', 'focused and most recent stay');
        }],

        ['partitionStackedFanItems: END without priorities hides only the right-most apps', () => {
            const res = partitionStackedFanItems({
                items: fanLayoutItems(), availableSize: 250, slotSize: 50,
                triggerSize: 40, dividerSize: 10, layout: 'SINGLE', preferMru: false,
            });
            assertEqual(ids(res.visibleItems), 'p1,p2,p3,p4', 'the left part of the bar');
            assertEqual(ids(res.hiddenEnd), 'u1,u2,u3', 'the right part, in bar order');
            assertEqual(res.showStartTrigger, false, 'no left fan');
        }],

        ['partitionStackedFanItems: a launcher counts as an idle pin even while its app is focused', () => {
            const items = [
                {id: 'launcher', isPinned: true, isLauncher: true, isRunning: true, isFocused: true},
                {id: 'window', isPinned: false, isRunning: true, lastActiveSeq: 1},
                {id: 'other', isPinned: false, isRunning: true, lastActiveSeq: 2},
            ];
            const res = partitionStackedFanItems({
                items, availableSize: 140, slotSize: 50, triggerSize: 40, layout: 'SPLIT',
            });
            assertEqual(ids(res.hiddenStart), 'launcher', 'left fan');
            assertEqual(ids(res.visibleItems), 'window,other', 'windows stay');
        }],

        ['partitionStackedFanItems: every layout fits its room and keeps its stable ranges', () => {
            const items = [
                {id: 'a', isPinned: true, isRunning: false, width: 60},
                {id: 'b', isPinned: true, isRunning: true, width: 40, lastActiveSeq: 3},
                {id: 'f', isPinned: true, isRunning: false, width: 45},
                {id: 'c', isPinned: false, isRunning: true, width: 70, lastActiveSeq: 99},
                {id: 'd', isPinned: false, isRunning: true, width: 50, lastActiveSeq: 1},
                {id: 'e', isPinned: false, isRunning: true, width: 30, isFocused: true},
            ];
            for (const layout of ['SINGLE', 'PINNED', 'SPLIT']) {
                for (const preferMru of [true, false]) {
                    const splits = [];
                    for (let size = 0; size <= 420; size++) {
                        splits.push(partitionStackedFanItems({
                            items, availableSize: size, slotSize: 50, triggerSize: 40,
                            startTriggerSize: 36, dividerSize: 10, preferMru, layout,
                        }));
                    }
                    const key = r => `${ids(r.visibleItems)}|${ids(r.hiddenStart)}|${ids(r.hiddenEnd)}|${r.dividerBeforeId}`;
                    splits.forEach((r, size) => {
                        const name = `${layout}/${preferMru}/${size}`;
                        const used = r.visibleItems.reduce((n, it) => n + it.width, 0) +
                            (r.showDivider ? 10 : 0) +
                            (r.showStartTrigger ? 36 : 0) + (r.showEndTrigger ? 40 : 0);
                        // one app stays on the bar however little room there is
                        assert(used <= size || r.visibleItems.length <= 1, `${name}: ${used} fits`);
                        assertEqual(r.visibleItems.length + r.hiddenItems.length, items.length, `${name}: nothing lost`);
                        if (layout === 'SINGLE')
                            assertEqual(r.hiddenStart.length, 0, `${name}: one fan`);
                        else
                            assert(r.hiddenStart.every(it => it.isPinned && !it.isRunning) &&
                                r.hiddenEnd.every(it => it.isRunning), `${name}: each in its own fan`);
                        const {from, below} = r.stable;
                        assert(from <= size && size < below, `${name}: lies in its own range [${from}, ${below})`);
                        for (let other = from; other < Math.min(below, splits.length); other++)
                            assertEqual(key(splits[other]), key(r), `${name}: ${other} splits alike`);
                    });
                }
            }
        }],

        ['partitionStackedFanItems: a count limit holds even when the pixels would fit', () => {
            const items = fanLayoutItems();
            const room = {items, availableSize: 2000, slotSize: 48, preferMru: false};
            for (const layout of ['SINGLE', 'PINNED', 'SPLIT']) {
                const part = partitionStackedFanItems({...room, layout, maxVisible: items.length - 1});
                assert(part.visibleItems.length <= items.length - 1, `${layout} shows no more than the limit`);
                assert(part.hiddenItems.length >= 1, `${layout} puts the rest in a fan`);
                const all = partitionStackedFanItems({...room, layout, maxVisible: items.length});
                assertEqual(all.hiddenItems.length, 0, `${layout} hides nothing at the limit itself`);
            }
        }],

        ['stackPillsForCount matches what the partition hides under a count limit', () => {
            const items = fanLayoutItems();
            const idle = items.filter(isIdlePin).length;
            for (const layout of ['SINGLE', 'PINNED', 'SPLIT']) {
                for (let count = 1; count <= items.length + 1; count++) {
                    const part = partitionStackedFanItems({
                        items, availableSize: 2000, slotSize: 48, layout, maxVisible: count,
                    });
                    const pills = stackPillsForCount({total: items.length, idle, count, layout});
                    assertEqual(pills.start, part.showStartTrigger, `${layout} ${count}: left pill`);
                    assertEqual(pills.end, part.showEndTrigger, `${layout} ${count}: right pill`);
                }
            }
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

        ['computeCurvedFanLayout: caps visible count by ~72% height, clamps scrollOffset, populates morePill and staggers rows', () => {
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

            // rows are level and unscaled (their text stays sharp), staggerMs >= 0
            let prevStagger = -1;
            for (let i = 0; i < layout.items.length; i++) {
                const it = layout.items[i];
                assert(!('angleDeg' in it) && !('scale' in it), `row ${i} is not rotated or scaled`);
                assert(it.staggerMs >= 0 && it.staggerMs >= prevStagger, `staggerMs monotonic >= 0 at ${i}`);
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

        ['computeCurvedFanLayout: matches the macOS Fan Stack curve direction, mirrored for RIGHT labels', () => {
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
                if (i > 0) {
                    assert(fanRight.items[i].x > fanRight.items[i - 1].x, `item ${i} x strictly increases`);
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
                if (i > 0) {
                    assert(fanLeft.items[i].x < fanLeft.items[i - 1].x, `mirrored item ${i} x strictly decreases`);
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
            // An unchanged visual fingerprint is not enough: after a workspace
            // round trip the app can be the same while the click target is new.
            const refresh = sliceBetween(src, '    _computeItemsFingerprint(items,', '    close(immediate');
            const overlay = new Function('SETTINGS', `return new class { ${refresh} }`)(
                {get_int: () => 8});
            const first = {app: {get_id: () => 'a'}, appIcon: {}, label: 'A'};
            let builds = 0;
            Object.assign(overlay, {
                opened: true, _items: [first], _maxVisible: 8, _fanIconSize: 32,
                _rows: [{_itemIndex: 0, _item: first}],
                _resolveFanIconSize: () => 32,
                _renderLayout() {
                    builds++;
                    this._rows = this._items.map((_item, _itemIndex) => ({_item, _itemIndex}));
                },
            });
            overlay._itemsFingerprint = overlay._computeItemsFingerprint([first], 8, 32);
            overlay.updateItems([{...first}]);
            assertEqual(builds, 0, 'same fingerprint and targets must not rebuild rows');
            const replacement = {...first, appIcon: {}};
            overlay.updateItems([replacement]);
            assert(overlay._rows[0]._item.appIcon === replacement.appIcon, 'row must use the live delegate');
            assert(overlay._items[0].appIcon === replacement.appIcon, 'subsequent refresh uses the live delegate');
            const afterReplacement = builds;
            overlay.updateItems([{...replacement}]);
            assertEqual(builds, afterReplacement, 'the replacement is reused on the next identical refresh');
            assert(
                !src.includes('Utils.trackChrome(row') && !src.includes('Utils.trackChrome(moreBtn'),
                'overflowFan.js must not call per-row Utils.trackChrome on animated children',
            );
            assert(
                src.includes('_openedByHover') && src.includes('promoteFromHover'),
                'overflowFan.js must support _openedByHover click promotion and Escape handling',
            );
        }],

        ['computeElasticSqueeze: multi-stage hysteresis (3->2, 2->1, 1->0) and extraItemSize ungrouped support', () => {
            // minSlot = 22 + 4 = 26 -> 10 * 26 = 260. At 262 (< 260 + 4), prevStage=3 must hold Stage 3!
            const holdStage3 = computeElasticSqueeze({
                availableSize: 262,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
                prevStage: 3,
                prevIconSize: 22,
                prevPadding: 2,
                prevMargin: 0,
                hysteresisPx: 4,
            });
            assertEqual(holdStage3.stage, 3, 'hysteresis holds Stage 3 within 4px of minTotal');
            assertEqual(holdStage3.needsFallback, true, 'needsFallback remains true in Stage 3 hold');

            // At 265 (>= 260 + 4), Stage 3 -> Stage 2 succeeds
            const relaxTo2 = computeElasticSqueeze({
                availableSize: 265,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
                prevStage: 3,
                prevIconSize: 22,
                prevPadding: 2,
                prevMargin: 0,
                hysteresisPx: 4,
            });
            assertEqual(relaxTo2.stage, 2, 'Stage 3 relaxes to Stage 2 once minTotal + hysteresis is cleared');

            // minPadTotal = 10 * 40 = 400. At 402 (< 400 + 4), prevStage=2 holds Stage 2!
            const holdStage2 = computeElasticSqueeze({
                availableSize: 402,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
                prevStage: 2,
                prevIconSize: 35,
                prevPadding: 2,
                prevMargin: 0,
                hysteresisPx: 4,
            });
            assertEqual(holdStage2.stage, 2, 'hysteresis holds Stage 2 within 4px of minPadTotal');

            // baseTotal = 10 * 56 = 560. At 562 (< 560 + 4), prevStage=1 holds Stage 1!
            const holdStage1 = computeElasticSqueeze({
                availableSize: 562,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
                prevStage: 1,
                prevMargin: 3,
                prevPadding: 6,
                hysteresisPx: 4,
            });
            assertEqual(holdStage1.stage, 1, 'hysteresis holds Stage 1 within 4px of baseTotal');

            // extraItemSize = 100 adds 100px per ungrouped window item
            const ungrouped = computeElasticSqueeze({
                availableSize: 1200,
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                extraItemSize: 100,
            });
            assert(ungrouped.isSqueezed, '10 items at baseSlot 156 > 1200 triggers squeeze');
            assertEqual(ungrouped.slotSize, ungrouped.iconSize + 2 * ungrouped.padding + 2 * ungrouped.margin + 100,
                'slotSize includes extraItemSize');
        }],

        ['computePageSnapState & computePageSnapTarget: horizontal RTL normalization', () => {
            // 10 items of 50px in RTL order (item 0 at [450, 500], item 9 at [0, 50])
            const rtlOffsets = [450, 400, 350, 300, 250, 200, 150, 100, 50, 0];
            const sizes = Array(10).fill(50);

            // At logical START (rightmost edge): scrollValue = 300 (showing [300, 500] = items 0..3)
            const atStart = computePageSnapState({
                scrollValue: 300,
                upper: 500,
                pageSize: 200,
                itemOffsets: rtlOffsets,
                itemSizes: sizes,
                isRtl: true,
            });
            assertEqual(atStart.canScrollPrev, false, 'RTL start cannot scroll prev');
            assertEqual(atStart.canScrollNext, true, 'RTL start can scroll next');
            assertEqual(atStart.hiddenPrevCount, 0, 'RTL start has 0 hidden prev');
            assertEqual(atStart.hiddenNextIndices.join(','), '4,5,6,7,8,9', 'RTL start hides items 4..9 off left');
            assertEqual(atStart.railThumbStart, 0, 'RTL start logical railThumbStart is 0');

            // Next snap in RTL advances toward left edge (scrollValue < 300)
            const nextVal = computePageSnapTarget({
                scrollValue: 300,
                upper: 500,
                pageSize: 200,
                itemOffsets: rtlOffsets,
                itemSizes: sizes,
                direction: +1,
                isRtl: true,
            });
            assertEqual(nextVal, 100, 'RTL forward snap moves scrollValue from 300 to 100');

            // Prev snap from 100 returns cleanly to start (300)
            const prevVal = computePageSnapTarget({
                scrollValue: 100,
                upper: 500,
                pageSize: 200,
                itemOffsets: rtlOffsets,
                itemSizes: sizes,
                direction: -1,
                isRtl: true,
            });
            assertEqual(prevVal, 300, 'RTL backward snap returns to start 300');
        }],

        ['computeCurvedFanLayout: TOP wrap uses Start label and windowSize=1 prevents morePill overlap', () => {
            const top = computeCurvedFanLayout({
                totalCount: 15,
                scrollOffset: 99,
                maxVisible: 5,
                anchorX: 1600,
                anchorY: 44,
                monitorRect: { x: 0, y: 0, width: 1920, height: 1080 },
                panelPosition: 'TOP',
                triggerSide: 'END',
            });
            assertEqual(top.dirY, 1, 'TOP panel returns dirY = 1');
            assertEqual(top.morePill.isWrap, true, 'TOP wrapped');
            assert(top.morePill.label.includes('Start'), 'TOP wrap label mentions Start');

            const tiny = computeCurvedFanLayout({
                totalCount: 4,
                scrollOffset: 0,
                maxVisible: 5,
                anchorX: 1800,
                anchorY: 110,
                monitorRect: { x: 0, y: 0, width: 1920, height: 120 },
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
                itemHeight: 44,
            });
            assertEqual(tiny.items.length, 1, 'tiny height clamps windowSize to 1');
            assert(
                Math.abs(tiny.morePill.y - tiny.items[0].y) >= 20,
                `morePill.y (${tiny.morePill.y}) must not overlap items[0].y (${tiny.items[0].y})`,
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

        // ── 10. Hardened pure-logic cycles & multi-edge coverage ───────────
        ['computeElasticSqueeze: full 0->1->2->3->2->1->0 cycle and ungrouped extraItemSize Stage 3 fallback', () => {
            const baseArgs = {
                itemCount: 10,
                baseIconSize: 36,
                basePadding: 6,
                baseMargin: 4,
                minIconSize: 22,
                minPadding: 2,
                minMargin: 0,
                hysteresisPx: 4,
            };
            const stepFrom = (availableSize, prev) => computeElasticSqueeze({
                ...baseArgs,
                availableSize,
                prevStage: prev ? prev.stage : 0,
                prevMargin: prev ? prev.margin : null,
                prevPadding: prev ? prev.padding : null,
                prevIconSize: prev ? prev.iconSize : null,
            });

            const s0 = stepFrom(600, null);
            assertEqual(s0.stage, 0, 'cycle starts at stage 0');
            const s1a = stepFrom(520, s0);
            assertEqual(s1a.stage, 1, '0 -> 1 margin compression');
            const s1b = stepFrom(440, s1a);
            assertEqual(s1b.stage, 1, '1a -> 1b padding compression');
            const s2 = stepFrom(330, s1b);
            assertEqual(s2.stage, 2, '1 -> 2 icon shrink');
            const s3 = stepFrom(240, s2);
            assertEqual(s3.stage, 3, '2 -> 3 fallback');
            assertEqual(s3.needsFallback, true, 'stage 3 sets needsFallback');

            const hold3 = stepFrom(262, s3);
            assertEqual(hold3.stage, 3, 'hysteresis holds stage 3 at 262 (< 264)');
            const relax2 = stepFrom(265, hold3);
            assertEqual(relax2.stage, 2, '3 -> 2 relaxation at 265 (>= 264)');
            const hold2 = stepFrom(402, relax2);
            assertEqual(hold2.stage, 2, 'hysteresis holds stage 2 at 402 (< 404)');
            const relax1 = stepFrom(405, hold2);
            assertEqual(relax1.stage, 1, '2 -> 1 relaxation at 405 (>= 404)');
            const hold1 = stepFrom(562, relax1);
            assertEqual(hold1.stage, 1, 'hysteresis holds stage 1 at 562 (< 564)');
            const relax0 = stepFrom(565, hold1);
            assertEqual(relax0.stage, 0, '1 -> 0 relaxation at 565 (>= 564)');
            assertEqual(relax0.isSqueezed, false, 'stage 0 clears isSqueezed');

            // Ungrouped extraItemSize=100 Stage 3 fallback: minSlot = 22 + 4 + 100 = 126 -> 10 * 126 = 1260
            const ungroupedFallback = computeElasticSqueeze({
                ...baseArgs,
                availableSize: 1200,
                extraItemSize: 100,
            });
            assertEqual(ungroupedFallback.stage, 3, 'ungrouped extraItemSize triggers Stage 3 fallback');
            assertEqual(ungroupedFallback.needsFallback, true, 'ungrouped Stage 3 needsFallback');
            assertEqual(ungroupedFallback.slotSize, 126, 'ungrouped Stage 3 slotSize includes extraItemSize');
            assertEqual(ungroupedFallback.totalNeeded, 1260, 'ungrouped Stage 3 totalNeeded');
        }],

        ['computePageSnapState & computePageSnapTarget: RTL START, MID, END states and edge clamping', () => {
            const rtlOffsets = [450, 400, 350, 300, 250, 200, 150, 100, 50, 0];
            const sizes = Array(10).fill(50);

            // START (scrollValue = 300)
            const start = computePageSnapState({
                scrollValue: 300,
                upper: 500,
                pageSize: 200,
                itemOffsets: rtlOffsets,
                itemSizes: sizes,
                isRtl: true,
            });
            assertEqual(start.canScrollPrev, false, 'RTL START canScrollPrev false');
            assertEqual(start.canScrollNext, true, 'RTL START canScrollNext true');
            assertEqual(start.railThumbStart, 0, 'RTL START railThumbStart 0');
            assertEqual(
                computePageSnapTarget({
                    scrollValue: 300,
                    upper: 500,
                    pageSize: 200,
                    itemOffsets: rtlOffsets,
                    itemSizes: sizes,
                    direction: -1,
                    isRtl: true,
                }),
                300,
                'RTL START backward target clamps at 300',
            );

            // MID (scrollValue = 150 -> logical clampedScroll = 150, showing items 3..6)
            const mid = computePageSnapState({
                scrollValue: 150,
                upper: 500,
                pageSize: 200,
                itemOffsets: rtlOffsets,
                itemSizes: sizes,
                isRtl: true,
            });
            assertEqual(mid.canScrollPrev, true, 'RTL MID canScrollPrev true');
            assertEqual(mid.canScrollNext, true, 'RTL MID canScrollNext true');
            assertEqual(mid.hiddenPrevIndices.join(','), '0,1,2', 'RTL MID hiddenPrevIndices');
            assertEqual(mid.hiddenNextIndices.join(','), '7,8,9', 'RTL MID hiddenNextIndices');
            assert(
                mid.railThumbStart > 0 && mid.railThumbStart + mid.railThumbSize < 1 - 1e-6,
                'RTL MID railThumbStart strictly interior',
            );

            // END (scrollValue = 0 -> showing items 6..9)
            const end = computePageSnapState({
                scrollValue: 0,
                upper: 500,
                pageSize: 200,
                itemOffsets: rtlOffsets,
                itemSizes: sizes,
                isRtl: true,
            });
            assertEqual(end.canScrollPrev, true, 'RTL END canScrollPrev true');
            assertEqual(end.canScrollNext, false, 'RTL END canScrollNext false');
            assertEqual(end.hiddenPrevIndices.join(','), '0,1,2,3,4,5', 'RTL END hiddenPrevIndices');
            assertEqual(end.hiddenNextCount, 0, 'RTL END hiddenNextCount 0');
            assertClose(assert, end.railThumbStart + end.railThumbSize, 1, 1e-6, 'RTL END thumb reaches 1');
            assertEqual(
                computePageSnapTarget({
                    scrollValue: 0,
                    upper: 500,
                    pageSize: 200,
                    itemOffsets: rtlOffsets,
                    itemSizes: sizes,
                    direction: +1,
                    isRtl: true,
                }),
                0,
                'RTL END forward target clamps at 0',
            );
        }],

        ['computeCurvedFanLayout: dirY across all 4 panel positions and TOP windowSize=1 non-overlap', () => {
            const monitor = { x: 0, y: 0, width: 1920, height: 1080 };
            assertEqual(
                computeCurvedFanLayout({ totalCount: 4, anchorX: 1800, anchorY: 1032, monitorRect: monitor, panelPosition: 'BOTTOM' }).dirY,
                -1,
                'BOTTOM dirY = -1',
            );
            assertEqual(
                computeCurvedFanLayout({ totalCount: 4, anchorX: 1800, anchorY: 44, monitorRect: monitor, panelPosition: 'TOP' }).dirY,
                1,
                'TOP dirY = +1',
            );
            assertEqual(
                computeCurvedFanLayout({ totalCount: 4, anchorX: 44, anchorY: 180, monitorRect: monitor, panelPosition: 'LEFT' }).dirY,
                1,
                'LEFT upper half dirY = +1',
            );
            assertEqual(
                computeCurvedFanLayout({ totalCount: 4, anchorX: 44, anchorY: 900, monitorRect: monitor, panelPosition: 'LEFT' }).dirY,
                -1,
                'LEFT lower half dirY = -1',
            );
            assertEqual(
                computeCurvedFanLayout({ totalCount: 4, anchorX: 1876, anchorY: 180, monitorRect: monitor, panelPosition: 'RIGHT' }).dirY,
                1,
                'RIGHT upper half dirY = +1',
            );
            assertEqual(
                computeCurvedFanLayout({ totalCount: 4, anchorX: 1876, anchorY: 900, monitorRect: monitor, panelPosition: 'RIGHT' }).dirY,
                -1,
                'RIGHT lower half dirY = -1',
            );

            const tinyTop = computeCurvedFanLayout({
                totalCount: 4,
                scrollOffset: 0,
                maxVisible: 5,
                anchorX: 1800,
                anchorY: 10,
                monitorRect: { x: 0, y: 0, width: 1920, height: 120 },
                panelPosition: 'TOP',
                triggerSide: 'END',
                itemHeight: 44,
            });
            assertEqual(tinyTop.dirY, 1, 'TOP tiny height dirY = 1');
            assertEqual(tinyTop.items.length, 1, 'TOP tiny height clamps windowSize to 1');
            assert(
                tinyTop.morePill.y - tinyTop.items[0].y >= 20,
                `TOP morePill.y (${tinyTop.morePill.y}) must stay below items[0].y (${tinyTop.items[0].y})`,
            );
        }],

        // ── 11. Hardened source-regression invariants ──────────────────────
        ['Source regression (overflowFan.js): menu cleanup, pending deferral, smooth scroll, hover-bridge, Escape, LTR', () => {
            const src = readModuleText('modules/alienware-dash-to-panel@hsx2coder/overflowFan.js');

            assert(
                !src.includes('Utils.trackChrome(row') &&
                    !src.includes('Utils.trackChrome(moreBtn') &&
                    !src.includes('untrackChrome('),
                'no per-row trackChrome or untrackChrome calls',
            );
            assert(
                src.includes('source._confirmDialogOwner = this'),
                'context menu source tags _confirmDialogOwner',
            );

            const closeMenuBody = sliceBetween(src, '_closeActiveMenu(deferred = false) {', '_onScrollEvent(event) {');
            const closeIdx = closeMenuBody.indexOf('menu.close(');
            const removeIdx = closeMenuBody.indexOf('this._menuManager.removeMenu(menu)');
            assert(closeIdx !== -1 && removeIdx !== -1 && closeIdx < removeIdx,
                '_closeActiveMenu calls menu.close() before removeMenu(menu)');
            assert(
                closeMenuBody.includes('source._signalsHandler.destroy()') &&
                    closeMenuBody.includes('source._signalsHandler = new Utils.GlobalSignalsHandler()'),
                '_closeActiveMenu resets source._signalsHandler',
            );
            assert(
                closeMenuBody.includes('this._pendingItems') && closeMenuBody.includes('this.updateItems(pending)'),
                '_closeActiveMenu drains deferred _pendingItems',
            );

            const updateBody = sliceBetween(src, 'updateItems(items) {', 'this._renderLayout(');
            assert(
                updateBody.includes('if (this._activeMenu)') && updateBody.includes('this._pendingItems = items'),
                'updateItems defers _pendingItems while _activeMenu is open',
            );

            const scrollBody = sliceBetween(src, '_onScrollEvent(event) {', null);
            assert(
                scrollBody.includes('GLib.get_monotonic_time()') && scrollBody.includes('this._fanScrollAcc'),
                '_onScrollEvent uses GLib.get_monotonic_time() and _fanScrollAcc smooth scroll accumulator',
            );

            const insideBody = sliceBetween(src, '_isPointerInsideFanOrTrigger() {', '_installStageCapture() {');
            assert(
                insideBody.includes('Hover-bridge corridor') &&
                    insideBody.includes('bx1') &&
                    insideBody.includes('by1'),
                '_isPointerInsideFanOrTrigger preserves hover-bridge corridor',
            );

            const promoteBody = sliceBetween(src, 'promoteFromHover() {', 'scheduleClose(');
            assert(promoteBody.includes('this._openedByHover = false'), 'promoteFromHover clears _openedByHover');

            const captureBody = sliceBetween(src, '_onStageCapturedEvent(event) {', 'open({');
            assert(
                captureBody.includes('!this._openedByHover || this._isPointerInsideFanOrTrigger()') &&
                    captureBody.includes('shouldStop ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE'),
                '_onStageCapturedEvent propagates Escape when _openedByHover and pointer is outside fan/trigger',
            );

            const buildRowBody = sliceBetween(src, '_buildFanRow(item, labelSide) {', '_buildMorePill(layout) {');
            const buildMoreBody = sliceBetween(src, '_buildMorePill(layout) {', '_openSecondaryMenu(row, item) {');
            assert(buildRowBody.includes('Clutter.TextDirection.LTR'), 'fan rows force Clutter.TextDirection.LTR');
            assert(buildMoreBody.includes('Clutter.TextDirection.LTR'), 'fan morePill forces Clutter.TextDirection.LTR');
        }],

        ['Source regression (appIcons.js): ConfirmDialog owners, _hideApp guards, ShowAppsIconWrapper padding', () => {
            const src = readModuleText('modules/alienware-dash-to-panel@hsx2coder/appIcons.js');

            const confirmHide = sliceBetween(src, '_confirmHideApp(app) {', '_hideApp(app) {');
            const confirmQuit = sliceBetween(src, '_confirmForceQuit() {', '_showAppProperty(');
            assert(
                confirmHide.includes('owner: this.sourceActor?._confirmDialogOwner ?? this'),
                '_confirmHideApp passes sourceActor?._confirmDialogOwner ?? this',
            );
            assert(
                confirmQuit.includes('owner: this.sourceActor?._confirmDialogOwner ?? this'),
                '_confirmForceQuit passes sourceActor?._confirmDialogOwner ?? this',
            );

            const hideApp = sliceBetween(src, '_hideApp(app) {', '_confirmForceQuit() {');
            assert(
                hideApp.includes("settings.set_strv('hidden-apps', hiddenApps)") &&
                    !hideApp.includes('this.sourceActor.destroy()'),
                '_hideApp relies on changed::hidden-apps redisplay instead of destroying sourceActor directly',
            );

            const showAppsPad = sliceBetween(src, 'setShowAppsPadding() {', 'createMenu() {');
            assert(
                showAppsPad.includes('getIconPadding(this.realShowAppsIcon._dtpPanel)'),
                'ShowAppsIconWrapper.setShowAppsPadding uses base getIconPadding',
            );
        }],

        ['Source regression (intellihide.js): keeps panel visible while overflowFan._closing', () => {
            const src = readModuleText('modules/alienware-dash-to-panel@hsx2coder/intellihide.js');
            const body = sliceBetween(src, '_checkIfShouldBeVisible(fromRevealMechanism) {', '_checkIfGrab() {');
            assert(
                body.includes('this._dtpPanel.taskbar.overflowFan?.opened') &&
                    body.includes('this._dtpPanel.taskbar.overflowFan?._closing'),
                'intellihide holds panel visible on overflowFan?.opened || overflowFan?._closing',
            );
        }],

        ['Source regression (panel.js): fullMonitorSpan before geom.dynamic shrink and cached _elasticCenteringEnabled', () => {
            const src = readModuleText('modules/alienware-dash-to-panel@hsx2coder/panel.js');
            const allocBody = sliceBetween(src, 'vfunc_allocate(box) {', 'let allocateGroup =');
            const fullAllocBody = sliceBetween(src, 'vfunc_allocate(box) {', '_samePanelBoxPadding(a, b) {');
            assert(
                allocBody.includes('const fullMonitorSpan = box[this.varCoord.c2] - box[this.varCoord.c1]'),
                'vfunc_allocate captures fullMonitorSpan before geom.dynamic shrinks box',
            );
            const spanIdx = fullAllocBody.indexOf('const fullMonitorSpan =');
            const dynamicIdx = fullAllocBody.indexOf('if (this.geom.dynamic && this._elementGroups.length == 1)');
            assert(spanIdx !== -1 && dynamicIdx !== -1 && spanIdx < dynamicIdx,
                'fullMonitorSpan is captured before geom.dynamic branch');
            assert(
                fullAllocBody.includes('this._elasticCenteringEnabled') &&
                    !fullAllocBody.includes('SETTINGS.get_boolean') &&
                    !fullAllocBody.includes('SETTINGS.get_int'),
                'vfunc_allocate reads cached _elasticCenteringEnabled without GSettings reads',
            );
        }],

        ['Source regression (taskbar.js): GPU rail translation, cached page-snap, no Date.now, window MRU, stack key, DND', () => {
            const src = readModuleText('modules/alienware-dash-to-panel@hsx2coder/taskbar.js');

            const setThumb = sliceBetween(src, 'setThumbRatios(startFrac, sizeFrac) {', 'vfunc_allocate(box) {');
            const steadyBranch = setThumb.slice(setThumb.indexOf('if (thumbLen !== this._lastThumbLen)'));
            assert(
                steadyBranch.includes('this._thumb.translation_x = thumbPos') &&
                    steadyBranch.includes('this._thumb.translation_y = thumbPos'),
                'OverflowRailActor.setThumbRatios updates GPU translation_x/translation_y on steady thumbLen',
            );
            assert(
                steadyBranch.indexOf('this.queue_relayout()') < steadyBranch.indexOf('this._thumb.translation_y = thumbPos'),
                'steady thumbLen translation branch does not call queue_relayout()',
            );

            const scrollOnly = sliceBetween(src, '_updatePageSnapScrollViewOnly(adjustment) {', '_updatePageSnapState(descriptors) {');
            assert(
                scrollOnly.includes('this._cachedPageSnapOffsets') &&
                    scrollOnly.includes('this._cachedPageSnapSizes') &&
                    scrollOnly.includes('this._pageSnapDescriptors') &&
                    scrollOnly.includes('relayoutRail: false'),
                '_updatePageSnapScrollViewOnly uses cached descriptors/offsets and skips rail relayout',
            );

            assert(!src.includes('Date.now()'), 'taskbar.js must not call Date.now()');

            assert(
                src.includes('`w:${win.get_id()}`') && src.includes('this._mruSeq.get(mruKey)'),
                'taskbar.js tracks window-keyed _mruSeq entries',
            );
            const running = sliceBetween(src, '  _getRunningApps() {', '  _createAppInfos(');
            const applyOverflow = sliceBetween(src, '  _applyOverflowLayout() {', 'const mode = this._getOverflowMode()');
            assert(
                running.includes('Utils.getAllMetaWindows()') && running.includes('liveMruKeys') &&
                    running.includes('this._mruSeq.delete(key)') && !applyOverflow.includes('this._mruSeq.delete(key)'),
                'prune MRU against all live windows, never just the current isolated partition',
            );

            const stackPill = sliceBetween(src, '_updateStackPill(pill, hiddenDescriptors) {', '_applyStackPill(');
            assert(
                stackPill.includes('hiddenDescriptors.slice(0, 4)') && stackPill.includes('pill._previewKey'),
                '_updateStackPill keys 4-item preview per pill',
            );
            assert(
                src.includes("'changed::taskbar-overflow-fan-layout'") &&
                    src.includes("this._makeStackPill('START')") &&
                    src.includes("this._makeStackPill('END')"),
                'taskbar.js follows the fan layout and has a pill at each end',
            );

            const dragOver = sliceBetween(src, 'handleDragOver(source, actor, x, y) {', 'acceptDrop(source) {');
            assert(
                dragOver.includes('const realSourceIndex = allAppIcons.indexOf(source)') &&
                    dragOver.includes('this._dragInfo = [realSourceIndex, source]') &&
                    dragOver.includes('this._dragInfo[0] !== realSourceIndex'),
                'DND handleDragOver tracks realSourceIndex against allAppIcons',
            );
        }],

        ['Source regression (prefs.js & stylesheet.css): overflow sync/disconnect and rail CSS invariants', () => {
            const prefsSrc = readModuleText('modules/alienware-dash-to-panel@hsx2coder/prefs.js');
            const overflowSection = sliceBetween(
                prefsSrc,
                'const overflowSignalIds = [',
                "get_object('taskbar_overflow_options_button')",
            );
            assert(
                overflowSection.includes("'changed::taskbar-overflow-mode'") &&
                    overflowSection.includes("'changed::taskbar-overflow-fan-max-items'") &&
                    overflowSection.includes("'changed::taskbar-overflow-squeeze-min-icon-size'"),
                'prefs.js binds two-way overflow settings listeners',
            );
            assert(
                overflowSection.includes("this.notebook.connect('close-request'") &&
                    overflowSection.includes('this._settings.disconnect(sigId)'),
                'prefs.js disconnects overflow settings listeners on close-request',
            );

            const cssSrc = readModuleText('modules/alienware-dash-to-panel@hsx2coder/stylesheet.css');
            assert(!cssSrc.includes('.scrollview-fade'), 'stylesheet.css must not keep dead .scrollview-fade rule');
            assert(cssSrc.includes('.dtp-overflow-rail-track'), 'stylesheet.css defines .dtp-overflow-rail-track');
        }],

        // ── 12. Curved Fan press classification & adjustable fan size ──────
        ['classifyFanPress: null/undefined returns unknown, direct/descendant targets return inside, unrelated returns outside', () => {
            const row1 = { id: 'row1', parent: null };
            const row1Child = { id: 'row1Child', parent: row1 };
            const moreBtn = { id: 'moreBtn', parent: null };
            const moreChild = { id: 'moreChild', parent: moreBtn };
            const trigger = { id: 'trigger', parent: null };
            const triggerChild = { id: 'triggerChild', parent: trigger };
            const menu = { id: 'menu', parent: null };
            const menuChild = { id: 'menuChild', parent: menu };
            const unrelated = { id: 'windowActor', parent: null };

            const isDescendantOf = (actor, ancestor) => {
                let cur = actor;
                while (cur) {
                    if (cur === ancestor) return true;
                    cur = cur.parent || null;
                }
                return false;
            };

            const baseCtx = {
                rows: [row1],
                moreButton: moreBtn,
                triggerActor: trigger,
                menuActor: menu,
                isDescendantOf,
            };

            assertEqual(classifyFanPress({ ...baseCtx, target: null }), 'unknown', 'null target returns unknown');
            assertEqual(classifyFanPress({ ...baseCtx, target: undefined }), 'unknown', 'undefined target returns unknown');
            assertEqual(classifyFanPress({}), 'unknown', 'empty call returns unknown');

            for (const [label, target] of [
                ['direct row', row1],
                ['row descendant', row1Child],
                ['direct moreButton', moreBtn],
                ['moreButton descendant', moreChild],
                ['direct triggerActor', trigger],
                ['triggerActor descendant', triggerChild],
                ['direct menuActor', menu],
                ['menuActor descendant', menuChild],
            ]) {
                assertEqual(classifyFanPress({ ...baseCtx, target }), 'inside', `${label} returns inside`);
            }

            // Default equality check without custom isDescendantOf
            assertEqual(classifyFanPress({ rows: [row1], target: row1 }), 'inside', 'direct match without callback');
            assertEqual(classifyFanPress({ ...baseCtx, target: unrelated }), 'outside', 'unrelated actor returns outside');
        }],

        ['fanIconSizeFor: a chosen size stays, 0 follows the taskbar icons', () => {
            assertEqual(fanIconSizeFor(0, 48), 48, 'as on the taskbar');
            assertEqual(fanIconSizeFor(32, 48), 32, 'a chosen size stays');
            assertEqual(fanIconSizeFor(0, undefined), 32, 'no taskbar to follow');
            const large = computeFanSizeMetrics(48);
            const base = computeFanSizeMetrics(32);
            for (const key of ['fontSize', 'labelMaxWidth', 'labelPadV', 'labelPadH', 'rowSpacing']) {
                assertEqual(large[key], base[key], `${key} does not grow with the icon`);
            }
        }],

        ['computeFanSizeMetrics: baseline 32px, [20, 96] & non-finite clamping, and monotonic scaling', () => {
            const baseline = computeFanSizeMetrics(32);
            const expectedBaseline = {
                iconSize: 32,
                iconBoxSize: 40,
                rowHeight: 46,
                fontSize: 12,
                labelMaxWidth: 210,
                labelPadV: 5,
                labelPadH: 12,
                labelRadius: 14,
                rowSpacing: 8,
                moreIconSize: 20,
                curveSweepPx: 115,
            };
            for (const [k, v] of Object.entries(expectedBaseline)) {
                assertEqual(baseline[k], v, `baseline 32px ${k}`);
            }

            // Default argument matches 32px baseline
            assertEqual(JSON.stringify(computeFanSizeMetrics()), JSON.stringify(baseline), 'default equals 32px');

            // Clamping: < 20 -> 20, > 96 -> 96, non-finite -> 32
            assertEqual(computeFanSizeMetrics(10).iconSize, 20, 'clamps < 20 to 20');
            assertEqual(computeFanSizeMetrics(-5).iconSize, 20, 'clamps negative to 20');
            assertEqual(computeFanSizeMetrics(128).iconSize, 96, 'clamps > 96 to 96');
            assertEqual(computeFanSizeMetrics(NaN).iconSize, 32, 'NaN falls back to 32');
            assertEqual(computeFanSizeMetrics(Infinity).iconSize, 32, 'Infinity falls back to 32');
            assertEqual(computeFanSizeMetrics(null).iconSize, 32, 'null falls back to 32');

            // Monotonic scaling across 20 -> 32 -> 48 -> 64
            const sizes = [20, 32, 48, 64].map((px) => computeFanSizeMetrics(px));
            for (let i = 1; i < sizes.length; i++) {
                for (const key of ['iconSize', 'iconBoxSize', 'rowHeight', 'curveSweepPx']) {
                    assert(
                        sizes[i][key] > sizes[i - 1][key],
                        `${key} strictly increases from ${sizes[i - 1].iconSize}px (${sizes[i - 1][key]}) to ${sizes[i].iconSize}px (${sizes[i][key]})`,
                    );
                }
            }
        }],

        ['computeCurvedFanLayout: custom maxCurvePx and large itemHeight stay bounded, cap windowSize, and widen sweep', () => {
            const monitor = { x: 0, y: 0, width: 1920, height: 1080 };
            const smallMetrics = computeFanSizeMetrics(20);
            const largeMetrics = computeFanSizeMetrics(64);

            const smallLayout = computeCurvedFanLayout({
                totalCount: 15,
                maxVisible: 15,
                anchorX: 1600,
                anchorY: 1032,
                monitorRect: monitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
                itemHeight: smallMetrics.rowHeight,
                maxCurvePx: smallMetrics.curveSweepPx,
            });
            const largeLayout = computeCurvedFanLayout({
                totalCount: 15,
                maxVisible: 15,
                anchorX: 1600,
                anchorY: 1032,
                monitorRect: monitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
                itemHeight: largeMetrics.rowHeight,
                maxCurvePx: largeMetrics.curveSweepPx,
            });

            assert(
                largeLayout.visibleIndices.length < smallLayout.visibleIndices.length,
                `64px rowHeight (${largeLayout.visibleIndices.length}) caps windowSize tighter than 20px (${smallLayout.visibleIndices.length})`,
            );
            for (const it of largeLayout.items) {
                assertInsideMonitor(assert, it.x, it.y, monitor, `large fan item ${it.index}`);
            }
            if (largeLayout.morePill) {
                assertInsideMonitor(assert, largeLayout.morePill.x, largeLayout.morePill.y, monitor, 'large fan morePill');
            }

            // Equal item count comparison: larger maxCurvePx widens arc sweep
            const fixedCountSmall = computeCurvedFanLayout({
                totalCount: 6,
                maxVisible: 6,
                anchorX: 1500,
                anchorY: 1032,
                monitorRect: monitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
                itemHeight: smallMetrics.rowHeight,
                maxCurvePx: smallMetrics.curveSweepPx,
            });
            const fixedCountLarge = computeCurvedFanLayout({
                totalCount: 6,
                maxVisible: 6,
                anchorX: 1500,
                anchorY: 1032,
                monitorRect: monitor,
                panelPosition: 'BOTTOM',
                triggerSide: 'END',
                itemHeight: largeMetrics.rowHeight,
                maxCurvePx: largeMetrics.curveSweepPx,
            });
            const smallSweep = Math.abs(fixedCountSmall.items.at(-1).x - fixedCountSmall.items[0].x);
            const largeSweep = Math.abs(fixedCountLarge.items.at(-1).x - fixedCountLarge.items[0].x);
            assert(
                largeSweep > smallSweep,
                `64px maxCurvePx sweep (${largeSweep.toFixed(1)}px) widens arc over 20px (${smallSweep.toFixed(1)}px)`,
            );
        }],

        ['Source regression (overflowFan.js, prefs.js, UI): Clutter-18 click fix & adjustable fan size wiring', () => {
            const fanSrc = readModuleText('modules/alienware-dash-to-panel@hsx2coder/overflowFan.js');
            assert(!fanSrc.includes('event.get_source('), 'overflowFan.js must not call event.get_source()');
            assert(
                fanSrc.includes('global.stage.get_event_actor(event)') &&
                    fanSrc.includes('classifyFanPress('),
                'overflowFan.js resolves press target via global.stage.get_event_actor(event) and classifyFanPress',
            );
            assert(
                fanSrc.includes('menu.blockSourceEvents = true'),
                'overflowFan.js sets menu.blockSourceEvents = true on secondary menu',
            );

            const rowPressBody = sliceBetween(fanSrc, "row.connect('button-press-event'", "row.connect('scroll-event'");
            const btn3Idx = rowPressBody.indexOf('if (button === 3)');
            const btn2Idx = rowPressBody.indexOf('if (button === 2)');
            assert(btn3Idx !== -1 && btn2Idx !== -1, 'row button-press-event handles button 3 and button 2');
            assert(
                rowPressBody.slice(btn3Idx, btn2Idx).includes('row.fake_release'),
                'button 3 calls row.fake_release?.() before opening menu',
            );
            assert(
                rowPressBody.slice(btn2Idx).includes('row.fake_release'),
                'button 2 calls row.fake_release?.() before launching new window',
            );
            assert(
                fanSrc.includes("SETTINGS.get_int('taskbar-overflow-fan-icon-size')") &&
                    fanSrc.includes("'changed::taskbar-overflow-fan-icon-size'"),
                'overflowFan.js reads and listens to taskbar-overflow-fan-icon-size',
            );

            const prefsSrc = readModuleText('modules/alienware-dash-to-panel@hsx2coder/prefs.js');
            assert(
                prefsSrc.includes("'taskbar_overflow_fan_icon_size_spinbutton'") &&
                    prefsSrc.includes("'taskbar-overflow-fan-icon-size'") &&
                    prefsSrc.includes("'changed::taskbar-overflow-fan-icon-size'"),
                'prefs.js wires taskbar_overflow_fan_icon_size_spinbutton <-> taskbar-overflow-fan-icon-size two-way',
            );
            const sensitivityBody = sliceBetween(prefsSrc, 'const updateOverflowSensitivity = () => {', 'updateOverflowSensitivity()');
            assert(
                sensitivityBody.includes("'taskbar_overflow_fan_icon_size_spinbutton'"),
                'prefs.js updates sensitivity for taskbar_overflow_fan_icon_size_spinbutton',
            );
            const resetBody = sliceBetween(prefsSrc, "get_object('taskbar_overflow_options_button')", 'dialog.present()');
            assert(
                resetBody.includes("'taskbar-overflow-fan-icon-size'") &&
                    resetBody.includes('fanIconSizeSpin.set_value('),
                'prefs.js resets taskbar-overflow-fan-icon-size and updates spinbutton',
            );

            const uiSrc = readModuleText('modules/alienware-dash-to-panel@hsx2coder/ui/BoxTaskbarOverflowOptions.ui');
            assert(
                uiSrc.includes('id="taskbar_overflow_fan_icon_size_adjustment"') &&
                    uiSrc.includes('id="taskbar_overflow_fan_icon_size_spinbutton"') &&
                    uiSrc.includes('<property name="adjustment">taskbar_overflow_fan_icon_size_adjustment</property>'),
                'BoxTaskbarOverflowOptions.ui defines fan icon size adjustment and spinbutton',
            );
        }],

        // ── 13. Curved Fan <-> TaskbarAppIcon parity ──────────────────────
        ['classifyFanPress: modalGroup (ConfirmDialog / ModalDialog) returns inside while unrelated stays outside', () => {
            const modalGroup = { id: 'modalDialogGroup', parent: null };
            const confirmDialog = { id: 'confirmDialog', parent: modalGroup };
            const confirmBtn = { id: 'confirmButton', parent: confirmDialog };
            const row = { id: 'row', parent: null };
            const unrelated = { id: 'desktopActor', parent: null };

            const isDescendantOf = (actor, ancestor) => {
                let cur = actor;
                while (cur) {
                    if (cur === ancestor) return true;
                    cur = cur.parent || null;
                }
                return false;
            };

            const ctx = {
                rows: [row],
                modalGroup,
                isDescendantOf,
            };

            assertEqual(classifyFanPress({ ...ctx, target: modalGroup }), 'inside', 'direct modalGroup returns inside');
            assertEqual(classifyFanPress({ ...ctx, target: confirmBtn }), 'inside', 'modalGroup descendant returns inside');
            assertEqual(classifyFanPress({ ...ctx, target: unrelated }), 'outside', 'unrelated actor returns outside');
            assertEqual(classifyFanPress({ ...ctx, target: null }), 'unknown', 'null target still returns unknown');
        }],

        ['Source regression (taskbar.js & appIcons.js): delegate passing, disablePreview guard, mapped launch animation', () => {
            const taskbarSrc = readModuleText('modules/alienware-dash-to-panel@hsx2coder/taskbar.js');
            const stackBody = sliceBetween(
                taskbarSrc,
                '_updateStackPill(pill, hiddenDescriptors) {',
                '_syncNotifSubscriptions(',
            );
            const pageSnapHiddenBody = sliceBetween(
                taskbarSrc,
                '_getPageSnapHiddenFanItems(side) {',
                '_snapPage(direction) {',
            );
            assert(stackBody.includes('appIcon: d.delegate'), '_updateStackPill passes appIcon: d.delegate');
            assert(
                pageSnapHiddenBody.includes('appIcon: d.delegate'),
                '_getPageSnapHiddenFanItems passes appIcon: d.delegate',
            );

            const appIconsSrc = readModuleText('modules/alienware-dash-to-panel@hsx2coder/appIcons.js');
            const activateBody = sliceBetween(
                appIconsSrc,
                'activate(button, modifiers, handleAsGrouped, options = null) {',
                '_launchNewInstance(ctrlPressed) {',
            );
            assert(
                activateBody.includes('const { disablePreview = false } = options || {}'),
                'TaskbarAppIcon.activate unpacks { disablePreview = false }',
            );
            const togglePreviewBody = sliceBetween(activateBody, "case 'TOGGLE-SHOWPREVIEW':", "case 'TOGGLE-CYCLE':");
            const disableIdx = togglePreviewBody.indexOf('else if (disablePreview)');
            const previewOpenIdx = togglePreviewBody.indexOf('this._previewMenu.open(this)');
            assert(
                disableIdx !== -1 && previewOpenIdx !== -1 && disableIdx < previewOpenIdx,
                'TOGGLE-SHOWPREVIEW handles disablePreview before _previewMenu.open(this)',
            );

            const launchBody = sliceBetween(appIconsSrc, '_launchNewInstance(ctrlPressed) {', '_updateWindows() {');
            assert(
                launchBody.includes('this.mapped') && launchBody.includes('this.animateLaunch()'),
                '_launchNewInstance guards animateLaunch() with this.mapped',
            );
        }],

        ['Source regression (overflowFan.js): TaskbarAppIcon parity, modalGroup, menu lifecycle, keyboard nav, touch timers', () => {
            const fanSrc = readModuleText('modules/alienware-dash-to-panel@hsx2coder/overflowFan.js');

            // 1. modalDialogGroup passed to classifyFanPress & deferred _closeActiveMenu(true) in capture/close
            const captureBody = sliceBetween(fanSrc, '_onStageCapturedEvent(event) {', 'open({');
            assert(
                captureBody.includes('modalGroup: Main.layoutManager?.modalDialogGroup ?? null'),
                '_onStageCapturedEvent passes modalDialogGroup to classifyFanPress',
            );
            assert(
                captureBody.includes('this._closeActiveMenu(true)'),
                '_onStageCapturedEvent uses deferred _closeActiveMenu(true)',
            );

            const closeBody = sliceBetween(fanSrc, 'close(immediate = false) {', '_clearRows() {');
            assert(
                closeBody.includes('this._closeActiveMenu(!immediate && !this._destroyed)'),
                'close(false) defers menu destruction via _closeActiveMenu(!immediate && !this._destroyed)',
            );

            // 2. updateItems checks _activeMenu BEFORE empty items guard
            const updateBody = sliceBetween(fanSrc, 'updateItems(items) {', 'this._renderLayout(');
            const activeMenuIdx = updateBody.indexOf('if (this._activeMenu)');
            const emptyItemsIdx = updateBody.indexOf('if (!items || items.length === 0)');
            assert(
                activeMenuIdx !== -1 && emptyItemsIdx !== -1 && activeMenuIdx < emptyItemsIdx,
                'updateItems checks if (this._activeMenu) before !items || items.length === 0',
            );

            // 3. Click delegation through item.appIcon.activate(..., { disablePreview: true })
            const activateBody = sliceBetween(
                fanSrc,
                '_activateItem(',
                '_openSecondaryMenu(row, item) {',
            );
            assert(
                activateBody.includes('item.appIcon.activate(') && activateBody.includes('disablePreview: true'),
                '_activateItem delegates through item.appIcon.activate(..., { disablePreview: true })',
            );

            // 4. menu.itemActivated hook auto-closes fan, and vertical panels anchor menu on row
            const menuBody = sliceBetween(
                fanSrc,
                '_openSecondaryMenu(row, item) {',
                '_flushPendingMenuDestroys() {',
            );
            assert(
                menuBody.includes('menu.itemActivated') &&
                    menuBody.includes('menu._dtpItemActivated = true') &&
                    menuBody.includes('if (wasActivated)') &&
                    menuBody.includes('this.close(false)'),
                '_openSecondaryMenu hooks menu.itemActivated to auto-close fan',
            );
            assert(
                menuBody.includes("const isVertical = panelPos === 'LEFT' || panelPos === 'RIGHT'") &&
                    menuBody.includes('const source = isVertical ? row : row._iconBox'),
                '_openSecondaryMenu anchors vertical panel context menus cleanly on row',
            );

            // 5. Keyboard navigation (Up/Down/Enter/Space/Menu/Shift+F10) & popup-menu signal
            assert(
                captureBody.includes('Clutter.KEY_Up') &&
                    captureBody.includes('Clutter.KEY_Down') &&
                    captureBody.includes('Clutter.KEY_Return') &&
                    captureBody.includes('Clutter.KEY_KP_Enter') &&
                    captureBody.includes('Clutter.KEY_space') &&
                    captureBody.includes('Clutter.KEY_Menu'),
                '_onStageCapturedEvent handles Up/Down/Enter/Space/Menu keyboard navigation',
            );

            const rowBuildBody = sliceBetween(fanSrc, '_buildFanRow(item, labelSide) {', '_buildMorePill(layout) {');
            assert(
                rowBuildBody.includes("row.connect('popup-menu'") &&
                    rowBuildBody.includes("row.connect('touch-event'"),
                '_buildFanRow connects popup-menu and touch-event long-press handler',
            );

            // 6. Touch long-press timer cancelled on release/leave/destroy/_clearRows
            for (const hook of [
                "row.connect('notify::hover'",
                "row.connect('leave-event'",
                "row.connect('destroy'",
                "row.connect('button-press-event'",
                'Clutter.EventType.TOUCH_END',
                'Clutter.EventType.TOUCH_CANCEL',
            ]) {
                assert(
                    rowBuildBody.includes(hook) && rowBuildBody.includes('_cancelRowTouchTimer(row)'),
                    `_buildFanRow cancels touch timer alongside ${hook}`,
                );
            }
            const clearRowsBody = sliceBetween(fanSrc, '_clearRows() {', '_getSizeMetrics() {');
            assert(
                clearRowsBody.includes('this._cancelRowTouchTimer(row)') &&
                    clearRowsBody.includes('this._cancelRowTouchTimer(child)'),
                '_clearRows cancels any remaining _touchMenuTimerId on rows and layer children',
            );
        }],
    ];
}
