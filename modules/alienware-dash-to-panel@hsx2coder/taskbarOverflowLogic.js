// Pure layout, overflow partitioning, page-snap, elastic squeeze, and
// notification aggregation logic for the 3-mode Taskbar Overflow system.
// Must remain pure JS with zero gi:// or resource:// imports so headless
// GJS unit tests run without a compositor.

export const OverflowMode = Object.freeze({
    NONE: 'NONE',
    STACKED_FAN: 'STACKED_FAN',
    PAGE_SNAP: 'PAGE_SNAP',
    ELASTIC_SQUEEZE: 'ELASTIC_SQUEEZE',
});

/**
 * Compute layout bounds and shrink for an expandable panel element group.
 * Supports elastic asymmetric centering (shifting into free slack before
 * shrinking) as well as legacy symmetric shrink and non-centered layout.
 *
 * @param {object} params
 * @returns {{startPosition: number, groupSize: number, adjustedExpandableNatSize: number, shifted: boolean}}
 */
export function computeElasticCenterLayout({
    tlLimit = 0,
    brLimit = 0,
    tlSize = 0,
    brSize = 0,
    groupSize = 0,
    expandableNatSize = 0,
    isCentered = false,
    isExpandableCentered = true,
    elasticEnabled = true,
    minExpandableSize = 0,
    groupPosition = 'STACKED_TL',
}) {
    const safeMin = Math.max(0, Number.isFinite(minExpandableSize) ? minExpandableSize : 0);
    const shrinkFactor = isCentered && !isExpandableCentered ? 0.5 : 1;

    if (!isCentered) {
        const available = (brLimit - tlLimit) - (tlSize + brSize);
        const startPosition = groupPosition === 'STACKED_BR'
            ? brLimit - Math.max(0, Math.min(groupSize, available))
            : tlLimit;

        if (groupSize <= available) {
            return {
                startPosition: groupPosition === 'STACKED_BR' ? brLimit - groupSize : tlLimit,
                groupSize,
                adjustedExpandableNatSize: expandableNatSize,
                shifted: false,
            };
        }

        const deficit = groupSize - available;
        const floor = Math.min(safeMin, Math.max(0, available));
        const adjusted = Math.max(0, floor, expandableNatSize - deficit);
        const delta = Math.max(0, expandableNatSize - adjusted);
        const nextGroupSize = Math.max(0, groupSize - delta);

        return {
            startPosition: groupPosition === 'STACKED_BR' ? brLimit - nextGroupSize : startPosition,
            groupSize: nextGroupSize,
            adjustedExpandableNatSize: adjusted,
            shifted: false,
        };
    }

    if (!elasticEnabled) {
        const symmetricAvailable = (brLimit - tlLimit) - Math.max(tlSize, brSize) * 2;
        if (groupSize <= symmetricAvailable) {
            return {
                startPosition: tlLimit + (brLimit - tlLimit - groupSize) * 0.5,
                groupSize,
                adjustedExpandableNatSize: expandableNatSize,
                shifted: false,
            };
        }

        const excess = groupSize - symmetricAvailable;
        const floor = Math.min(safeMin, Math.max(0, symmetricAvailable));
        const adjusted = Math.max(0, floor, expandableNatSize - excess * shrinkFactor);
        const actualDelta = Math.max(0, expandableNatSize - adjusted);
        const nextGroupSize = Math.max(0, groupSize - actualDelta / shrinkFactor);

        return {
            startPosition: tlLimit + (brLimit - tlLimit - nextGroupSize) * 0.5,
            groupSize: nextGroupSize,
            adjustedExpandableNatSize: adjusted,
            shifted: false,
        };
    }

    // Elastic centering: utilize asymmetric slack before shrinking
    const tlBound = tlLimit + tlSize;
    const brBound = brLimit - brSize;
    const totalAvailable = Math.max(0, brBound - tlBound);
    const centeredStart = tlLimit + (brLimit - tlLimit - groupSize) * 0.5;
    const centeredEnd = centeredStart + groupSize;

    // Case 1: Fits cleanly at true center without touching either bound
    if (groupSize <= totalAvailable && centeredStart >= tlBound && centeredEnd <= brBound) {
        return {
            startPosition: centeredStart,
            groupSize,
            adjustedExpandableNatSize: expandableNatSize,
            shifted: false,
        };
    }

    // Case 2: Fits within totalAvailable by shifting into slack on the lighter side
    if (groupSize <= totalAvailable) {
        const startPosition = centeredStart < tlBound
            ? tlBound
            : brBound - groupSize;
        return {
            startPosition,
            groupSize,
            adjustedExpandableNatSize: expandableNatSize,
            shifted: true,
        };
    }

    // Case 3: Overflow even after consuming all slack — shrink only the true excess
    const excess = groupSize - totalAvailable;
    const floor = Math.min(safeMin, totalAvailable);
    const adjusted = Math.max(0, floor, expandableNatSize - excess * shrinkFactor);
    const actualDelta = Math.max(0, expandableNatSize - adjusted);
    const nextGroupSize = Math.max(0, groupSize - actualDelta / shrinkFactor);

    return {
        startPosition: tlBound,
        groupSize: nextGroupSize,
        adjustedExpandableNatSize: adjusted,
        shifted: true,
    };
}

/**
 * The longest the user lets the taskbar be, in stage pixels. Infinity: only the
 * free space on the panel limits it.
 *
 * @param {object} params
 * @param {string} params.mode - 'NONE', 'ICONS' or 'PERCENT'
 * @param {number} params.iconsSize - length of the icons that fit the limit
 * @param {number} params.controlsSize - overflow controls shown next to them
 * @param {number} params.dividerSize - pinned/running divider
 * @param {number} params.percent - share of the panel
 * @param {number} params.panelLength
 * @returns {number}
 */
export function computeTaskbarWidthLimit({
    mode = 'NONE',
    iconsSize = 0,
    controlsSize = 0,
    dividerSize = 0,
    percent = 100,
    panelLength = 0,
}) {
    if (mode === 'ICONS' && iconsSize > 0)
        return Math.ceil(iconsSize + Math.max(0, controlsSize) + Math.max(0, dividerSize));
    if (mode === 'PERCENT' && panelLength > 0)
        return Math.round(panelLength * Math.min(100, Math.max(0, percent)) / 100);
    return Infinity;
}

/**
 * 3-stage Elastic Squeeze:
 * Stage 0: Everything fits at base dimensions.
 * Stage 1: Compress margin first, then padding, preserving baseIconSize.
 * Stage 2: Shrink iconSize cleanly down to minIconSize (with hysteresis).
 * Stage 3: Clamp at minimums and signal fallback to Stacked Fan.
 *
 * @param {object} params
 * @returns {{stage: number, isSqueezed: boolean, needsFallback: boolean, iconSize: number, padding: number, margin: number, slotSize: number, totalNeeded: number}}
 */
export function computeElasticSqueeze({
    availableSize = 0,
    itemCount = 0,
    baseIconSize = 36,
    basePadding = 6,
    baseMargin = 4,
    minIconSize = 22,
    minPadding = 2,
    minMargin = 0,
    dividerSize = 0,
    prevStage = 0,
    prevMargin = null,
    prevPadding = null,
    prevIconSize = null,
    extraItemSize = 0,
    hysteresisPx = 4,
}) {
    const extra = Math.max(0, Number.isFinite(extraItemSize) ? extraItemSize : 0);
    const baseSlot = baseIconSize + 2 * basePadding + 2 * baseMargin + extra;
    if (itemCount <= 0) {
        return {
            stage: 0,
            isSqueezed: false,
            needsFallback: false,
            iconSize: baseIconSize,
            padding: basePadding,
            margin: baseMargin,
            slotSize: baseSlot,
            totalNeeded: 0,
        };
    }

    const div = Math.max(0, Number.isFinite(dividerSize) ? dividerSize : 0);
    const hy = Math.max(0, Number.isFinite(hysteresisPx) ? hysteresisPx : 0);
    const pStage = Number.isFinite(prevStage) ? prevStage : 0;
    const baseTotal = itemCount * baseSlot + div;
    if ((pStage >= 1 ? baseTotal + hy : baseTotal) <= availableSize) {
        return {
            stage: 0,
            isSqueezed: false,
            needsFallback: false,
            iconSize: baseIconSize,
            padding: basePadding,
            margin: baseMargin,
            slotSize: baseSlot,
            totalNeeded: baseTotal,
        };
    }

    const effMinMargin = Math.min(baseMargin, Math.max(0, minMargin));
    const effMinPadding = Math.min(basePadding, Math.max(0, minPadding));
    const effMinIcon = Math.min(baseIconSize, Math.max(1, minIconSize));
    const overhead = 2 * effMinPadding + 2 * effMinMargin + extra;
    const minSlot = effMinIcon + overhead;
    const minTotal = itemCount * minSlot + div;

    // Stage 3 exit gate: require hysteresisPx slack to relax back to Stage 2
    if (minTotal > availableSize || (pStage >= 3 && minTotal + hy > availableSize)) {
        return {
            stage: 3,
            isSqueezed: true,
            needsFallback: true,
            iconSize: effMinIcon,
            padding: effMinPadding,
            margin: effMinMargin,
            slotSize: minSlot,
            totalNeeded: minTotal,
        };
    }

    const budgetPerItem = (availableSize - div) / itemCount;
    const slotAtMinMargin = baseIconSize + 2 * basePadding + 2 * effMinMargin + extra;
    const slotAtMinPad = baseIconSize + 2 * effMinPadding + 2 * effMinMargin + extra;
    const minPadTotal = itemCount * slotAtMinPad + div;

    const canStage1 =
        (effMinPadding < basePadding || effMinMargin < baseMargin) &&
        (pStage >= 2 ? minPadTotal + hy <= availableSize : minPadTotal <= availableSize);

    if (canStage1) {
        // Hysteresis hold band just inside baseTotal when expanding from Stage >= 1
        if (baseTotal <= availableSize) {
            let holdPad =
                prevPadding !== null && prevPadding !== undefined && Number.isFinite(prevPadding)
                    ? Math.min(basePadding, Math.max(effMinPadding, prevPadding))
                    : basePadding;
            let holdMargin =
                prevMargin !== null && prevMargin !== undefined && Number.isFinite(prevMargin)
                    ? Math.min(baseMargin, Math.max(effMinMargin, prevMargin))
                    : baseMargin;
            if (holdPad === basePadding && holdMargin === baseMargin) {
                if (holdMargin > effMinMargin) holdMargin -= 1;
                else if (holdPad > effMinPadding) holdPad -= 1;
            }
            const holdSlot = baseIconSize + 2 * holdPad + 2 * holdMargin + extra;
            return {
                stage: 1,
                isSqueezed: true,
                needsFallback: false,
                iconSize: baseIconSize,
                padding: holdPad,
                margin: holdMargin,
                slotSize: holdSlot,
                totalNeeded: itemCount * holdSlot + div,
            };
        }

        // Stage 1a: Compress margin first
        if (itemCount * slotAtMinMargin + div <= availableSize) {
            const maxMargin = Math.floor(
                (budgetPerItem - baseIconSize - 2 * basePadding - extra) / 2,
            );
            let margin = Math.max(effMinMargin, Math.min(baseMargin, maxMargin));
            if (
                pStage === 1 &&
                prevMargin !== null &&
                prevMargin !== undefined &&
                Number.isFinite(prevMargin) &&
                prevMargin >= effMinMargin &&
                prevMargin < baseMargin
            ) {
                const prevTotal =
                    itemCount * (baseIconSize + 2 * basePadding + 2 * prevMargin + extra) + div;
                if (prevTotal <= availableSize && margin > prevMargin && (availableSize - prevTotal) < hy) {
                    margin = prevMargin;
                }
            }
            const slotSize = baseIconSize + 2 * basePadding + 2 * margin + extra;
            return {
                stage: 1,
                isSqueezed: true,
                needsFallback: false,
                iconSize: baseIconSize,
                padding: basePadding,
                margin,
                slotSize,
                totalNeeded: itemCount * slotSize + div,
            };
        }

        // Stage 1b: Compress padding next, keeping margin at effMinMargin
        const maxPad = Math.floor(
            (budgetPerItem - baseIconSize - 2 * effMinMargin - extra) / 2,
        );
        let padding = Math.max(effMinPadding, Math.min(basePadding, maxPad));
        if (
            pStage === 1 &&
            (prevMargin === null || prevMargin === undefined || prevMargin <= effMinMargin) &&
            prevPadding !== null &&
            prevPadding !== undefined &&
            Number.isFinite(prevPadding) &&
            prevPadding >= effMinPadding &&
            prevPadding < basePadding
        ) {
            const prevTotal =
                itemCount * (baseIconSize + 2 * prevPadding + 2 * effMinMargin + extra) + div;
            if (prevTotal <= availableSize && padding > prevPadding && (availableSize - prevTotal) < hy) {
                padding = prevPadding;
            }
        }
        const slotSize = baseIconSize + 2 * padding + 2 * effMinMargin + extra;
        return {
            stage: 1,
            isSqueezed: true,
            needsFallback: false,
            iconSize: baseIconSize,
            padding,
            margin: effMinMargin,
            slotSize,
            totalNeeded: itemCount * slotSize + div,
        };
    }

    // Stage 2: Shrink iconSize down to effMinIcon
    if (effMinIcon < baseIconSize) {
        let iconSize = Math.max(
            effMinIcon,
            Math.min(baseIconSize - 1, Math.floor(budgetPerItem - overhead)),
        );

        if (
            prevIconSize !== null &&
            prevIconSize !== undefined &&
            Number.isFinite(prevIconSize) &&
            prevIconSize >= effMinIcon &&
            prevIconSize < baseIconSize
        ) {
            const prevTotal = itemCount * (prevIconSize + overhead) + div;
            if (
                prevTotal <= availableSize &&
                iconSize > prevIconSize &&
                ((iconSize - prevIconSize) < hy || (availableSize - prevTotal) < hy)
            ) {
                iconSize = prevIconSize;
            }
        }

        const slotSize = iconSize + overhead;
        return {
            stage: 2,
            isSqueezed: true,
            needsFallback: false,
            iconSize,
            padding: effMinPadding,
            margin: effMinMargin,
            slotSize,
            totalNeeded: itemCount * slotSize + div,
        };
    }

    if (baseTotal <= availableSize) {
        return {
            stage: 0,
            isSqueezed: false,
            needsFallback: false,
            iconSize: baseIconSize,
            padding: basePadding,
            margin: baseMargin,
            slotSize: baseSlot,
            totalNeeded: baseTotal,
        };
    }

    // Stage 3: Clamped at minimums, trigger Stacked Fan fallback
    return {
        stage: 3,
        isSqueezed: true,
        needsFallback: true,
        iconSize: effMinIcon,
        padding: effMinPadding,
        margin: effMinMargin,
        slotSize: minSlot,
        totalNeeded: minTotal,
    };
}

/**
 * Boost hover zoom proportionally when icons are squeezed, clamped to [baseZoom, maxZoom].
 *
 * @param {object} params
 * @returns {number}
 */
export function computeAdaptiveHoverZoom({
    baseIconSize,
    currentIconSize,
    baseZoom,
    maxZoom = 2.2,
}) {
    if (
        !Number.isFinite(currentIconSize) ||
        currentIconSize <= 0 ||
        !Number.isFinite(baseIconSize) ||
        currentIconSize >= baseIconSize
    ) {
        return baseZoom;
    }

    const boosted = (baseIconSize / currentIconSize) * Math.max(1.08, baseZoom * 0.92);
    return Math.min(maxZoom, Math.max(baseZoom, boosted));
}

function _itemWidth(item, defaultSlot) {
    return typeof item?.width === 'number' && Number.isFinite(item.width) && item.width > 0
        ? item.width
        : defaultSlot;
}

function _dividerBefore(items) {
    let hasPinned = false;
    for (const it of items) {
        if (it.isPinned) {
            hasPinned = true;
        } else if (it.isRunning && hasPinned) {
            return it.id;
        }
    }
    return null;
}

function _priorityCompare(a, b, origIndexMap) {
    const aFoc = a.isFocused ? 1 : 0;
    const bFoc = b.isFocused ? 1 : 0;
    if (aFoc !== bFoc) return bFoc - aFoc;

    const aRun = a.isRunning ? 1 : 0;
    const bRun = b.isRunning ? 1 : 0;
    if (aRun !== bRun) return bRun - aRun;

    if (aRun && bRun) {
        const aSeq = Number.isFinite(a.lastActiveSeq) ? a.lastActiveSeq : 0;
        const bSeq = Number.isFinite(b.lastActiveSeq) ? b.lastActiveSeq : 0;
        if (aSeq !== bSeq) return bSeq - aSeq;
    }

    return (origIndexMap.get(a) ?? 0) - (origIndexMap.get(b) ?? 0);
}

// A pin with nothing open behind it: a launcher, or a favorite that is not
// running. These are what the left fan holds.
export function isIdlePin(item) {
    return Boolean(item?.isPinned && (item.isLauncher || !item.isRunning));
}

/**
 * Partition taskbar items into visible bar items vs Stacked Fan overflow items,
 * accounting for divider width and optional MRU prioritization.
 *
 * `layout` says which fan takes what does not fit:
 * - SINGLE: one fan after the icons, holding the right-most ones;
 * - PINNED: once something does not fit, every idle pin moves to the fan before
 *   the icons; open apps that still do not fit go to the fan after them;
 * - SPLIT: apps leave one at a time, idle pins first, each into the fan of its
 *   kind.
 *
 * `hiddenStart` and `hiddenEnd` are what each fan holds. `stable` is the range
 * of availableSize, [from, below), over which the same split comes out, so a
 * caller can skip partitioning again inside it.
 *
 * @param {object} params
 */
export function partitionStackedFanItems({
    items = [],
    availableSize = 0,
    slotSize = 48,
    triggerSize = 40,
    startTriggerSize = triggerSize,
    dividerSize = 0,
    preferMru = true,
    layout = 'SINGLE',
    maxVisible = Infinity,
}) {
    const list = Array.isArray(items) ? items : [];
    const divSize = Math.max(0, dividerSize || 0);
    const fullDividerId = _dividerBefore(list);
    const totalFullSize = list.reduce((acc, it) => acc + _itemWidth(it, slotSize), 0) +
        (fullDividerId !== null ? divSize : 0);

    if (list.length === 0 ||
        (totalFullSize <= availableSize && list.length <= maxVisible)) {
        return _partitionResult([...list], [], [], fullDividerId,
            {from: totalFullSize, below: Infinity});
    }

    const endTrigger = Math.max(0, triggerSize || 0);
    const startTrigger = Math.max(0, startTriggerSize || 0);
    const split = layout === 'PINNED' || layout === 'SPLIT';
    const toStart = split ? isIdlePin : () => false;
    const origIndex = new Map(list.map((it, idx) => [it, idx]));
    const byPriority = (a, b) => _priorityCompare(a, b, origIndex);
    const forced = new Set(layout === 'PINNED' ? list.filter(isIdlePin) : []);
    const pool = list.filter((it) => !forced.has(it));

    // Who is picked first. Layouts with a left fan give up idle pins before any
    // open app, whatever decides among the open ones.
    const ordered = (some) => preferMru ? [...some].sort(byPriority) : some;
    const ranked = split
        ? [...ordered(pool.filter((it) => !isIdlePin(it))), ...ordered(pool.filter(isIdlePin))]
        : ordered(pool);

    let holdsFrom = 0; // what the visible items and triggers take
    let holdsBelow = totalFullSize; // the least room a different split needs

    // A trigger takes room only once its fan has something in it, which is only
    // known after picking: pick again with the triggers that turned out needed.
    let needStart = forced.size > 0;
    let needEnd = !split;
    let picked;
    for (;;) {
        const reserved = (needStart ? startTrigger : 0) + (needEnd ? endTrigger : 0);
        picked = _pickFitting(list, ranked, {
            budget: Math.max(0, availableSize - reserved),
            slotSize,
            divSize,
            // without priorities the bar keeps an unbroken run from its start
            stopAtFirstMisfit: !preferMru,
            maxVisible,
        });
        // The answer holds while every pass comes out the same.
        if (picked.from > 0) holdsFrom = Math.max(holdsFrom, picked.from + reserved);
        holdsBelow = Math.min(holdsBelow, picked.below + reserved);
        const left = pool.filter((it) => !picked.set.has(it));
        const moreStart = !needStart && left.some(toStart);
        const moreEnd = !needEnd && left.some((it) => !toStart(it));
        if (!moreStart && !moreEnd) break;
        needStart ||= moreStart;
        needEnd ||= moreEnd;
    }

    const visibleItems = list.filter((it) => picked.set.has(it));
    const hidden = list.filter((it) => !picked.set.has(it));
    // the left fan keeps the bar's order, the right one puts the likeliest first
    const hiddenStart = hidden.filter(toStart);
    const hiddenEnd = hidden.filter((it) => !toStart(it));
    if (preferMru) hiddenEnd.sort(byPriority);

    return _partitionResult(visibleItems, hiddenStart, hiddenEnd,
        _dividerBefore(visibleItems),
        {from: holdsFrom, below: Math.min(holdsBelow, totalFullSize)});
}

// Takes items in ranked order while they fit, at least one of them when nothing
// else is on the bar. `from` is the room they take, `below` the least room one
// that was left out would have needed.
function _pickFitting(items, ranked,
    {budget, slotSize, divSize, stopAtFirstMisfit, maxVisible}) {
    const set = new Set();
    let used = 0;
    let from = 0;
    let below = Infinity;
    for (const it of ranked) {
        // left out by count: no amount of room would bring it back
        if (set.size >= maxVisible) break;
        const w = _itemWidth(it, slotSize);
        const candidates = items.filter((x) => set.has(x) || x === it);
        const need = used + w + (_dividerBefore(candidates) !== null ? divSize : 0);
        if (need <= budget) {
            set.add(it);
            used += w;
            from = Math.max(from, need);
        } else {
            below = Math.min(below, need);
            if (stopAtFirstMisfit) break;
        }
    }
    if (set.size === 0 && ranked.length > 0) set.add(ranked[0]);
    return {set, from, below};
}

// Which "+N" pills a limit of `count` icons is going to show, so that the
// length the limit allows can include them before anything is laid out.
export function stackPillsForCount({total = 0, idle = 0, count = Infinity, layout = 'SINGLE'}) {
    const over = total > count;
    const split = layout === 'PINNED' || layout === 'SPLIT';
    return {
        start: over && split && idle > 0,
        end: over && (!split || total - idle > count),
    };
}

function _partitionResult(visibleItems, hiddenStart, hiddenEnd, dividerId, stable) {
    const hiddenItems = [...hiddenStart, ...hiddenEnd];
    return {
        visibleItems,
        hiddenItems,
        hiddenStart,
        hiddenEnd,
        visibleIds: visibleItems.map((it) => it.id),
        hiddenIds: hiddenItems.map((it) => it.id),
        showTrigger: hiddenItems.length > 0,
        showStartTrigger: hiddenStart.length > 0,
        showEndTrigger: hiddenEnd.length > 0,
        showDivider: dividerId !== null,
        dividerBeforeId: dividerId,
        stable,
    };
}

/**
 * Compute Page Snap scroll state, hidden item indices on both sides, and 2px rail thumb metrics.
 *
 * @param {object} params
 * @returns {object}
 */
export function computePageSnapState({
    scrollValue = 0,
    upper = 0,
    pageSize = 0,
    itemOffsets = [],
    itemSizes = [],
    epsilon = 1,
    isRtl = false,
}) {
    const safeUpper = Math.max(0, Number.isFinite(upper) ? upper : 0);
    const safePageSize = Math.max(0, Number.isFinite(pageSize) ? pageSize : 0);
    const maxScroll = Math.max(0, safeUpper - safePageSize);
    const rawScroll = Math.max(0, Math.min(maxScroll, Number.isFinite(scrollValue) ? scrollValue : 0));
    const isOverflowing = safePageSize > 0 && safeUpper > safePageSize + epsilon;
    const clampedScroll = isRtl
        ? Math.max(0, Math.min(maxScroll, safeUpper - (rawScroll + safePageSize)))
        : rawScroll;

    const hiddenPrevIndices = [];
    const hiddenNextIndices = [];

    if (isOverflowing && Array.isArray(itemOffsets)) {
        for (let i = 0; i < itemOffsets.length; i++) {
            const rawStart = itemOffsets[i];
            const size = (Array.isArray(itemSizes) ? itemSizes[i] : 0) ?? 0;
            const start = isRtl ? safeUpper - (rawStart + size) : rawStart;
            const end = start + size;
            if (start < clampedScroll - epsilon) {
                hiddenPrevIndices.push(i);
            } else if (end > clampedScroll + safePageSize + epsilon) {
                hiddenNextIndices.push(i);
            }
        }
    }

    const totalPages = safePageSize > 0 && safeUpper > 0
        ? Math.max(1, Math.ceil(safeUpper / safePageSize))
        : 1;
    const currentPage = isOverflowing && maxScroll > 0
        ? Math.min(totalPages - 1, Math.max(0, Math.round((clampedScroll / maxScroll) * (totalPages - 1))))
        : 0;

    const railThumbSize = isOverflowing && safeUpper > 0
        ? Math.max(0.08, Math.min(1, safePageSize / safeUpper))
        : 1;
    const railThumbStart = isOverflowing && maxScroll > 0
        ? Math.max(0, Math.min(1 - railThumbSize, (clampedScroll / maxScroll) * (1 - railThumbSize)))
        : 0;

    return {
        isOverflowing,
        canScrollPrev: isOverflowing && clampedScroll > epsilon,
        canScrollNext: isOverflowing && clampedScroll < maxScroll - epsilon,
        hiddenPrevIndices,
        hiddenNextIndices,
        hiddenPrevCount: hiddenPrevIndices.length,
        hiddenNextCount: hiddenNextIndices.length,
        totalPages,
        currentPage,
        railThumbStart,
        railThumbSize,
        maxScroll,
    };
}

/**
 * Compute target scroll value for Page Snap (+1 forward, -1 backward),
 * aligning cleanly to item boundaries without clipping or stalling.
 *
 * @param {object} params
 * @returns {number}
 */
export function computePageSnapTarget({
    scrollValue = 0,
    upper = 0,
    pageSize = 0,
    itemOffsets = [],
    itemSizes = [],
    direction = 1,
    epsilon = 1,
    isRtl = false,
}) {
    const safeUpper = Math.max(0, Number.isFinite(upper) ? upper : 0);
    const safePageSize = Math.max(0, Number.isFinite(pageSize) ? pageSize : 0);
    const maxScroll = Math.max(0, safeUpper - safePageSize);
    if (maxScroll <= epsilon || !Array.isArray(itemOffsets) || itemOffsets.length === 0) {
        return 0;
    }

    const rawScroll = Math.max(0, Math.min(maxScroll, Number.isFinite(scrollValue) ? scrollValue : 0));
    const current = isRtl
        ? Math.max(0, Math.min(maxScroll, safeUpper - (rawScroll + safePageSize)))
        : rawScroll;
    const normOffsets = isRtl
        ? itemOffsets.map((off, i) => safeUpper - (off + ((Array.isArray(itemSizes) ? itemSizes[i] : 0) ?? 0)))
        : itemOffsets;

    let visualTarget;
    if (direction >= 0) {
        if (current >= maxScroll - epsilon) {
            visualTarget = maxScroll;
        } else {
            const viewEnd = current + safePageSize;
            let target = null;

            for (let i = 0; i < normOffsets.length; i++) {
                const start = normOffsets[i];
                const size = (Array.isArray(itemSizes) ? itemSizes[i] : 0) ?? 0;
                if (start + size > viewEnd + epsilon) {
                    target = start;
                    break;
                }
            }

            if (target === null || target <= current + epsilon) {
                const nextStart = normOffsets.find((off) => off > current + epsilon);
                target = nextStart !== undefined ? nextStart : maxScroll;
            }

            visualTarget = Math.min(maxScroll, Math.max(0, target));
        }
    } else if (current <= epsilon) {
        visualTarget = 0;
    } else {
        const ideal = Math.max(0, current - safePageSize);
        let target = null;

        for (let i = 0; i < normOffsets.length; i++) {
            const start = normOffsets[i];
            if (start >= ideal - epsilon && start < current - epsilon) {
                target = start;
                break;
            }
        }

        if (target === null) {
            for (let i = normOffsets.length - 1; i >= 0; i--) {
                if (normOffsets[i] < current - epsilon) {
                    target = normOffsets[i];
                    break;
                }
            }
        }

        if (target === null) target = 0;
        visualTarget = Math.max(0, Math.min(maxScroll, target));
    }

    return isRtl ? Math.max(0, Math.min(maxScroll, maxScroll - visualTarget)) : visualTarget;
}

/**
 * Compute macOS-style Curved Fan Tree item positions, rotation angles,
 * monitor-clamped bounds, scroll windowing, and optional `More…` apex pill.
 *
 * @param {object} params
 * @returns {object}
 */
export function computeCurvedFanLayout({
    totalCount = 0,
    scrollOffset = 0,
    maxVisible = 10,
    anchorX = 0,
    anchorY = 0,
    monitorRect = { x: 0, y: 0, width: 1920, height: 1080 },
    panelPosition = 'BOTTOM',
    triggerSide = 'END',
    itemHeight = 44,
    itemWidth = 220,
    maxCurvePx: customMaxCurvePx = null,
}) {
    const monX = monitorRect?.x ?? 0;
    const monY = monitorRect?.y ?? 0;
    const monW = Math.max(1, monitorRect?.width ?? 1920);
    const monH = Math.max(1, monitorRect?.height ?? 1080);
    const pos = String(panelPosition || 'BOTTOM').toUpperCase();
    const side = String(triggerSide || 'END').toUpperCase();

    let labelSide;
    if (pos === 'LEFT') {
        labelSide = 'RIGHT';
    } else if (pos === 'RIGHT') {
        labelSide = 'LEFT';
    } else if (side === 'START') {
        labelSide = 'RIGHT';
    } else if (side === 'END') {
        labelSide = 'LEFT';
    } else {
        labelSide = (anchorX - monX) < monW * 0.5 ? 'RIGHT' : 'LEFT';
    }

    // Match macOS Fan Stack curve: labels on LEFT lean right (+1); labels on RIGHT lean left (-1)
    const curveSign = labelSide === 'LEFT' ? 1 : -1;

    if (!totalCount || totalCount <= 0) {
        return {
            items: [],
            visibleIndices: [],
            clampedOffset: 0,
            hasMoreTop: false,
            moreCount: 0,
            morePill: null,
            canScrollUp: false,
            canScrollDown: false,
            labelSide,
            curveSign,
            dirY: pos === 'TOP' ? 1 : -1,
        };
    }

    const pad = 8;
    const stepH = Math.max(24, itemHeight || 44);
    const safeMaxVisible = Math.max(1, maxVisible || 10);

    let dirY;
    let availHeight;
    if (pos === 'TOP') {
        dirY = 1;
        availHeight = Math.min(monH * 0.72, Math.max(stepH, monY + monH - anchorY - pad));
    } else if (pos === 'BOTTOM') {
        dirY = -1;
        availHeight = Math.min(monH * 0.72, Math.max(stepH, anchorY - monY - pad));
    } else {
        dirY = anchorY > monY + monH * 0.5 ? -1 : 1;
        availHeight = Math.min(
            monH * 0.72,
            dirY < 0
                ? Math.max(stepH, anchorY - monY - pad)
                : Math.max(stepH, monY + monH - anchorY - pad),
        );
    }

    const maxByHeight = Math.max(1, Math.floor((availHeight - 0.15 * stepH) / stepH));
    let windowSize = Math.min(totalCount, safeMaxVisible, maxByHeight);
    if (totalCount > windowSize && windowSize > 1 && (windowSize + 1.15) * stepH > availHeight) {
        windowSize = Math.max(1, windowSize - 1);
    }

    const maxOffset = Math.max(0, totalCount - windowSize);
    const clampedOffset = Math.max(0, Math.min(maxOffset, Math.trunc(scrollOffset || 0)));
    const visibleIndices = Array.from({ length: windowSize }, (_, k) => clampedOffset + k);

    const clampX = (x) => {
        const minX = labelSide === 'LEFT'
            ? monX + Math.min(monW - pad, Math.max(pad, Math.min(itemWidth * 0.25, monW * 0.25)))
            : monX + pad;
        const maxX = labelSide === 'RIGHT'
            ? monX + monW - Math.min(monW - pad, Math.max(pad, Math.min(itemWidth * 0.25, monW * 0.25)))
            : monX + monW - pad;
        return Math.max(Math.min(minX, maxX), Math.min(Math.max(minX, maxX), x));
    };

    const clampY = (y) => {
        const lo = pos === 'TOP' ? Math.max(monY + pad, anchorY) : monY + pad;
        const hi = pos === 'BOTTOM' ? Math.min(monY + monH - pad, anchorY) : monY + monH - pad;
        return Math.max(Math.min(lo, hi), Math.min(Math.max(lo, hi), y));
    };

    const iconHalf = 24;
    const availableCurveRoom = curveSign > 0
        ? Math.max(0, (monX + monW - pad - iconHalf) - anchorX)
        : Math.max(0, anchorX - (monX + pad + iconHalf));
    const hasCustomCurve =
        customMaxCurvePx !== null &&
        customMaxCurvePx !== undefined &&
        Number.isFinite(customMaxCurvePx) &&
        customMaxCurvePx > 0;
    const sweepBase = Math.min(hasCustomCurve ? customMaxCurvePx : 115, monW * 0.18);
    const desiredMaxCurvePx = Math.min(
        sweepBase,
        16 + windowSize * 10 * (sweepBase / 115),
    );
    const maxCurvePx = Math.min(desiredMaxCurvePx, Math.max(24, availableCurveRoom));
    // rows stay level: text drawn through a rotation or a scale comes out jagged
    const items = visibleIndices.map((index, slot) => {
        const t = (slot + 0.5) / Math.max(1, windowSize);
        const curveOffset = curveSign * Math.pow(t, 1.55) * maxCurvePx;
        const x = clampX(anchorX + curveOffset);
        const y = clampY(anchorY + dirY * (slot + 1.15) * stepH);

        return {
            index,
            slot,
            x,
            y,
            opacity: 255,
            staggerMs: slot * 22,
        };
    });

    const hasMoreTop = totalCount > windowSize;
    const moreCount = Math.max(0, totalCount - windowSize);
    const remainingAfter = Math.max(0, totalCount - (clampedOffset + windowSize));
    let morePill = null;

    if (hasMoreTop) {
        const tApex = 1.12;
        const apexOffset = curveSign * Math.pow(tApex, 1.55) * maxCurvePx;
        const isWrap = remainingAfter === 0;
        let moreY = clampY(anchorY + dirY * (windowSize + 1.1) * stepH);
        const lastItemY = items[items.length - 1]?.y;
        if (lastItemY !== undefined && Math.abs(moreY - lastItemY) < stepH * 0.85) {
            const nudgedY = clampY(lastItemY + dirY * stepH);
            moreY = Math.abs(nudgedY - lastItemY) >= stepH * 0.5
                ? nudgedY
                : lastItemY + dirY * Math.round(stepH * 0.9);
        }
        const wrapLabel = dirY > 0 ? 'More… (Start)' : 'More... (Top)';
        morePill = {
            x: clampX(anchorX + apexOffset),
            y: moreY,
            remainingCount: remainingAfter,
            isWrap,
            label: isWrap ? wrapLabel : `More (+${remainingAfter})...`,
        };
    }

    return {
        items,
        visibleIndices,
        clampedOffset,
        hasMoreTop,
        moreCount,
        morePill,
        canScrollUp: clampedOffset < maxOffset,
        canScrollDown: clampedOffset > 0,
        labelSide,
        curveSign,
        dirY,
    };
}

/**
 * Aggregate notification counts and urgent flags across hidden taskbar apps.
 *
 * @param {Array<object>|null|undefined} states
 * @returns {{totalCount: number, hasUrgent: boolean, badgeText: string, active: boolean}}
 */
export function aggregateHiddenNotifications(states) {
    if (!Array.isArray(states) || states.length === 0) {
        return {
            totalCount: 0,
            hasUrgent: false,
            badgeText: '',
            active: false,
        };
    }

    let totalCount = 0;
    let hasUrgent = false;

    for (const st of states) {
        if (!st || typeof st !== 'object') continue;

        const c = Number.isFinite(st.total) && st.total > 0
            ? st.total
            : Number.isFinite(st.count) && st.count > 0
                ? st.count
                : 0;
        totalCount += Math.trunc(c);

        if (st.urgent || st.trayUrgent || st.unityUrgent) {
            hasUrgent = true;
        }
    }

    const badgeText = totalCount <= 0
        ? ''
        : totalCount > 9
            ? '9+'
            : String(totalCount);

    return {
        totalCount,
        hasUrgent,
        badgeText,
        active: totalCount > 0 || hasUrgent,
    };
}

/**
 * Classify a stage pointer/touch press for Curved Fan dismissal.
 * Clutter-18 returns null for event.get_source(), so callers resolve
 * global.stage.get_event_actor(event) and treat null ('unknown') safely
 * without closing interactive fan menus.
 *
 * @param {object} params
 * @returns {'unknown'|'inside'|'outside'}
 */
export function classifyFanPress({
    target = null,
    rows = [],
    moreButton = null,
    triggerActor = null,
    menuActor = null,
    modalGroup = null,
    isDescendantOf = null,
} = {}) {
    if (!target) return 'unknown';

    const check = typeof isDescendantOf === 'function'
        ? isDescendantOf
        : (child, ancestor) => child === ancestor;

    if (Array.isArray(rows) && rows.some((r) => r && check(target, r))) {
        return 'inside';
    }
    if (moreButton && check(target, moreButton)) return 'inside';
    if (triggerActor && check(target, triggerActor)) return 'inside';
    if (menuActor && check(target, menuActor)) return 'inside';
    if (modalGroup && check(target, modalGroup)) return 'inside';

    return 'outside';
}

/**
 * The size of the fan's icons: the one chosen for it, or else (0) that of the
 * icons on the taskbar it opens from.
 *
 * @param {number} chosen
 * @param {number} [taskbarSize]
 * @returns {number}
 */
export function fanIconSizeFor(chosen, taskbarSize) {
    if (chosen > 0)
        return chosen;
    return taskbarSize > 0 ? taskbarSize : 32;
}

/**
 * Compute Curved Fan Tree layout & CSS dimensions from an icon size in
 * [20, 96] px. Icons, rows and curve follow it; the text does not grow with it.
 *
 * @param {number} [iconSize=32]
 * @returns {object}
 */
export function computeFanSizeMetrics(iconSize = 32) {
    const raw = Number.isFinite(iconSize) ? Math.round(iconSize) : 32;
    const clampedIcon = Math.max(20, Math.min(96, raw));
    const scale = clampedIcon / 32;
    const textScale = Math.min(1, scale);
    const iconBoxSize = clampedIcon + Math.max(8, Math.round(8 * scale));
    const rowHeight = iconBoxSize + Math.max(4, Math.round(6 * scale));
    const fontSize = Math.max(10, Math.round(12 * (0.65 + 0.35 * textScale)));
    const labelMaxWidth = Math.round(210 * (0.75 + 0.25 * textScale));
    const labelPadV = Math.max(3, Math.round(5 * textScale));
    const labelPadH = Math.max(8, Math.round(12 * textScale));
    const labelRadius = Math.max(10, Math.round(14 * textScale));
    const rowSpacing = Math.max(6, Math.round(8 * textScale));
    const moreIconSize = Math.max(14, Math.round(clampedIcon * 0.625));
    const curveSweepPx = Math.round(115 * (0.75 + 0.25 * scale));

    return {
        iconSize: clampedIcon,
        scale,
        iconBoxSize,
        rowHeight,
        fontSize,
        labelMaxWidth,
        labelPadV,
        labelPadH,
        labelRadius,
        rowSpacing,
        moreIconSize,
        curveSweepPx,
    };
}
