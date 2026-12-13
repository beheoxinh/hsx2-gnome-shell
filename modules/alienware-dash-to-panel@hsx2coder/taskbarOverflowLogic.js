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
    prevIconSize = null,
    hysteresisPx = 4,
}) {
    const baseSlot = baseIconSize + 2 * basePadding + 2 * baseMargin;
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
    const baseTotal = itemCount * baseSlot + div;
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

    const effMinMargin = Math.min(baseMargin, Math.max(0, minMargin));
    const effMinPadding = Math.min(basePadding, Math.max(0, minPadding));
    const effMinIcon = Math.min(baseIconSize, Math.max(1, minIconSize));
    const budgetPerItem = (availableSize - div) / itemCount;

    // Stage 1a: Compress margin first
    const slotAtMinMargin = baseIconSize + 2 * basePadding + 2 * effMinMargin;
    if (itemCount * slotAtMinMargin + div <= availableSize) {
        const maxMargin = Math.floor((budgetPerItem - baseIconSize - 2 * basePadding) / 2);
        const margin = Math.max(effMinMargin, Math.min(baseMargin, maxMargin));
        const slotSize = baseIconSize + 2 * basePadding + 2 * margin;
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
    const slotAtMinPad = baseIconSize + 2 * effMinPadding + 2 * effMinMargin;
    if (itemCount * slotAtMinPad + div <= availableSize) {
        const maxPad = Math.floor((budgetPerItem - baseIconSize - 2 * effMinMargin) / 2);
        const padding = Math.max(effMinPadding, Math.min(basePadding, maxPad));
        const slotSize = baseIconSize + 2 * padding + 2 * effMinMargin;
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
    const overhead = 2 * effMinPadding + 2 * effMinMargin;
    const minSlot = effMinIcon + overhead;
    const minTotal = itemCount * minSlot + div;
    if (minTotal <= availableSize) {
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
                (iconSize - prevIconSize) < hysteresisPx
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

/**
 * Partition taskbar items into visible bar items vs Stacked Fan overflow items,
 * accounting for divider width and optional MRU prioritization.
 *
 * @param {object} params
 * @returns {{visibleItems: Array, hiddenItems: Array, visibleIds: Array, hiddenIds: Array, showTrigger: boolean, showDivider: boolean, dividerBeforeId: *}}
 */
export function partitionStackedFanItems({
    items = [],
    availableSize = 0,
    slotSize = 48,
    triggerSize = 40,
    dividerSize = 0,
    preferMru = true,
}) {
    if (!Array.isArray(items) || items.length === 0) {
        return {
            visibleItems: [],
            hiddenItems: [],
            visibleIds: [],
            hiddenIds: [],
            showTrigger: false,
            showDivider: false,
            dividerBeforeId: null,
        };
    }

    const divSize = Math.max(0, dividerSize || 0);
    const fullDividerId = _dividerBefore(items);
    const totalFullSize = items.reduce((acc, it) => acc + _itemWidth(it, slotSize), 0) +
        (fullDividerId !== null ? divSize : 0);

    if (totalFullSize <= availableSize) {
        return {
            visibleItems: [...items],
            hiddenItems: [],
            visibleIds: items.map((it) => it.id),
            hiddenIds: [],
            showTrigger: false,
            showDivider: fullDividerId !== null,
            dividerBeforeId: fullDividerId,
        };
    }

    const budget = Math.max(0, availableSize - Math.max(0, triggerSize || 0));
    const origIndex = new Map(items.map((it, idx) => [it, idx]));
    const picked = new Set();

    if (!preferMru) {
        let used = 0;
        for (const it of items) {
            const w = _itemWidth(it, slotSize);
            const candidateList = items.filter((x) => picked.has(x) || x === it);
            const needDiv = _dividerBefore(candidateList) !== null ? divSize : 0;
            if (used + w + needDiv <= budget) {
                picked.add(it);
                used += w;
            } else {
                break;
            }
        }
        if (picked.size === 0) picked.add(items[0]);
    } else {
        const ranked = [...items].sort((a, b) => _priorityCompare(a, b, origIndex));
        let used = 0;
        for (const it of ranked) {
            const w = _itemWidth(it, slotSize);
            const candidateList = items.filter((x) => picked.has(x) || x === it);
            const needDiv = _dividerBefore(candidateList) !== null ? divSize : 0;
            if (used + w + needDiv <= budget) {
                picked.add(it);
                used += w;
            }
        }
        if (picked.size === 0) picked.add(ranked[0]);
    }

    const visibleItems = items.filter((it) => picked.has(it));
    let hiddenItems = items.filter((it) => !picked.has(it));
    if (preferMru && hiddenItems.length > 1) {
        hiddenItems = [...hiddenItems].sort((a, b) => _priorityCompare(a, b, origIndex));
    }

    const divId = _dividerBefore(visibleItems);
    return {
        visibleItems,
        hiddenItems,
        visibleIds: visibleItems.map((it) => it.id),
        hiddenIds: hiddenItems.map((it) => it.id),
        showTrigger: hiddenItems.length > 0,
        showDivider: divId !== null,
        dividerBeforeId: divId,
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
}) {
    const safeUpper = Math.max(0, Number.isFinite(upper) ? upper : 0);
    const safePageSize = Math.max(0, Number.isFinite(pageSize) ? pageSize : 0);
    const maxScroll = Math.max(0, safeUpper - safePageSize);
    const clampedScroll = Math.max(0, Math.min(maxScroll, Number.isFinite(scrollValue) ? scrollValue : 0));
    const isOverflowing = safePageSize > 0 && safeUpper > safePageSize + epsilon;

    const hiddenPrevIndices = [];
    const hiddenNextIndices = [];

    if (isOverflowing && Array.isArray(itemOffsets)) {
        for (let i = 0; i < itemOffsets.length; i++) {
            const start = itemOffsets[i];
            const size = (Array.isArray(itemSizes) ? itemSizes[i] : 0) ?? 0;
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
}) {
    const safeUpper = Math.max(0, Number.isFinite(upper) ? upper : 0);
    const safePageSize = Math.max(0, Number.isFinite(pageSize) ? pageSize : 0);
    const maxScroll = Math.max(0, safeUpper - safePageSize);
    if (maxScroll <= epsilon || !Array.isArray(itemOffsets) || itemOffsets.length === 0) {
        return 0;
    }

    const current = Math.max(0, Math.min(maxScroll, Number.isFinite(scrollValue) ? scrollValue : 0));

    if (direction >= 0) {
        if (current >= maxScroll - epsilon) return maxScroll;

        const viewEnd = current + safePageSize;
        let target = null;

        for (let i = 0; i < itemOffsets.length; i++) {
            const start = itemOffsets[i];
            const size = (Array.isArray(itemSizes) ? itemSizes[i] : 0) ?? 0;
            if (start + size > viewEnd + epsilon) {
                target = start;
                break;
            }
        }

        if (target === null || target <= current + epsilon) {
            const nextStart = itemOffsets.find((off) => off > current + epsilon);
            target = nextStart !== undefined ? nextStart : maxScroll;
        }

        return Math.min(maxScroll, Math.max(0, target));
    }

    if (current <= epsilon) return 0;

    const ideal = Math.max(0, current - safePageSize);
    let target = null;

    for (let i = 0; i < itemOffsets.length; i++) {
        const start = itemOffsets[i];
        if (start >= ideal - epsilon && start < current - epsilon) {
            target = start;
            break;
        }
    }

    if (target === null) {
        for (let i = itemOffsets.length - 1; i >= 0; i--) {
            if (itemOffsets[i] < current - epsilon) {
                target = itemOffsets[i];
                break;
            }
        }
    }

    if (target === null) target = 0;
    return Math.max(0, Math.min(maxScroll, target));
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
    const desiredMaxCurvePx = Math.min(130, 16 + windowSize * 10);
    const maxCurvePx = Math.min(desiredMaxCurvePx, Math.max(24, availableCurveRoom));
    const maxAngleDeg = 25;
    const items = visibleIndices.map((index, slot) => {
        const t = (slot + 0.5) / Math.max(1, windowSize);
        const curveOffset = curveSign * Math.pow(t, 1.55) * maxCurvePx;
        const x = clampX(anchorX + curveOffset);
        const y = clampY(anchorY + dirY * (slot + 1.15) * stepH);
        const angleDeg = curveSign * dirY * -1 * maxAngleDeg * Math.pow(t, 1.15);

        return {
            index,
            slot,
            x,
            y,
            angleDeg,
            scale: 1 - t * 0.02,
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
        morePill = {
            x: clampX(anchorX + apexOffset),
            y: clampY(anchorY + dirY * (windowSize + 1.1) * stepH),
            angleDeg: curveSign * dirY * -1 * Math.min(27, maxAngleDeg * 1.08),
            remainingCount: remainingAfter,
            isWrap,
            label: isWrap ? 'More... (Top)' : `More (+${remainingAfter})...`,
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
