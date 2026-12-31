// Central error boundary for the whole extension suite.
//
// Why this exists: an exception that escapes into the shell main loop aborts
// the emission it was raised from and leaves actors half torn down, which is
// what produced the "has been already disposed" storms after lock/logout. Every
// entry point is therefore wrapped so a failure is logged with a traceable
// "<tag>.<method>" label and the shell keeps running.
//
// Logging policy: warnings and errors only. No info or debug output.
//
// Two layers:
//   1. installRegisterClassGuard() patches GObject.registerClass, so every
//      GObject class registered after this module is imported gets its
//      prototype and static methods wrapped automatically.
//   2. guardClass(Klass, tag) does the same for plain classes and for
//      Extension subclasses, which do not go through GObject.registerClass.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

const TAG = '[alienware-guard]';
const GUARDED = Symbol.for('alienware.guard.wrapped');

// Rate limiter: a broken callback can fire on every frame, and thousands of
// identical lines in the journal hide the first (useful) one.
const WINDOW_MS = 5000;
const MAX_PER_WINDOW = 20;
let windowStart = 0;
let windowCount = 0;
let suppressed = 0;
let totalErrors = 0;
// Same context + same message is only reported once per window; the counter
// keeps repeating errors visible without flooding.
const seen = new Map();

/**
 * Snapshot of guard error counters for telemetry (lib/metrics.js).
 * @returns {{totalErrors: number, windowCount: number, suppressed: number}}
 */
export function getGuardStats() {
    return {totalErrors, windowCount, suppressed};
}

function describe(error) {
    try {
        if (error instanceof Error || typeof error?.message === 'string')
            return String(error.message || error.name || 'Error');
        return String(error);
    } catch (_e) {
        return 'unreadable error';
    }
}

/**
 * Log one caught error. Never throws, never recurses into the guard.
 * @param {unknown} error the caught value
 * @param {string} context where it happened, e.g. "MediaIndicator._performUpdate"
 */
export function logWarn(error, context = 'unknown') {
    try {
        totalErrors++;
        const now = Date.now();
        if (now - windowStart > WINDOW_MS) {
            if (suppressed > 0)
                console.warn(`${TAG} suppressed ${suppressed} further error(s) in the previous window`);
            windowStart = now;
            windowCount = 0;
            suppressed = 0;
            seen.clear();
        }

        const message = describe(error);
        const key = `${context}\u0000${message}`;
        const hits = (seen.get(key) ?? 0) + 1;
        seen.set(key, hits);

        if (hits > 1) {
            if (hits % 50 === 0)
                console.warn(`${TAG} ${context}: ${message} (repeated ${hits} times)`);
            return;
        }

        if (windowCount >= MAX_PER_WINDOW) {
            suppressed++;
            return;
        }
        windowCount++;

        console.warn(`${TAG} ${context}: ${message}`);
        const stack = error?.stack;
        if (typeof stack === 'string' && stack.length > 0) {
            // First few lines are enough to locate the throw site; the full
            // stack is available by re-running with the context label.
            const head = stack.split('\n').slice(0, 5).join('\n');
            console.warn(`${TAG} ${context} stack:\n${head}`);
        }
    } catch (_e) {
        // Logging must never be the reason something breaks.
    }
}

// Symbol.for, not Symbol: a reloaded copy of this module must recognise errors
// marked by the old one.
const PASS_THROUGH = Symbol.for('alienware.guard.passThrough');

/**
 * Mark an error as part of a method's contract, so every guarded method it
 * crosses rethrows it to the caller instead of logging and swallowing it.
 * Use it when a caller catches the error to choose what to do next.
 * @param {Error} error the error to throw
 * @returns {Error} the same error, for `throw passThrough(...)`
 */
export function passThrough(error) {
    try {
        error[PASS_THROUGH] = true;
    } catch (_e) {
        // a frozen or primitive value cannot be marked; it gets logged
    }
    return error;
}

// Errors that are control flow, not failures: cancellation and the
// "already running" signals callers check for, plus explicitly marked ones.
function isPassThrough(e) {
    try {
        if (e?.[PASS_THROUGH] === true)
            return true;
        return !!e?.matches && (
            e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
            e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS) ||
            e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.PENDING));
    } catch (_e) {
        return false;
    }
}

function wrapFunction(original, label) {
    const isAsync = original.constructor?.name === 'AsyncFunction';
    if (isAsync) {
        const wrapped = async function (...args) {
            try {
                return await original.apply(this, args);
            } catch (e) {
                if (isPassThrough(e))
                    throw e;
                logWarn(e, label);
                return undefined;
            }
        };
        try { Object.defineProperty(wrapped, 'name', {value: original.name || label}); } catch (_e) {}
        return wrapped;
    }

    const wrapped = function (...args) {
        try {
            return original.apply(this, args);
        } catch (e) {
            if (isPassThrough(e))
                throw e;
            logWarn(e, label);
            return undefined;
        }
    };
    try { Object.defineProperty(wrapped, 'name', {value: original.name || label}); } catch (_e) {}
    return wrapped;
}

function wrapMethodTable(target, tag, skip = null) {
    if (!target || (typeof target !== 'object' && typeof target !== 'function'))
        return;

    const names = Object.getOwnPropertyNames(target);
    for (const key of names) {
        // 'constructor' must stay untouched; GObject vfuncs are resolved by
        // GJS from the class metadata and must not be replaced with wrappers.
        if (key === 'constructor' || key === 'prototype' || key === 'length' ||
            key === 'name' || key === 'caller' || key === 'arguments')
            continue;
        if (key.startsWith('vfunc_'))
            continue;
        // A swallowed _init hands the caller a half-built object instead of
        // an exception, and the failure then resurfaces somewhere unrelated.
        // Let construction errors propagate to the (guarded) caller.
        if (key === '_init')
            continue;
        if (skip?.includes(key))
            continue;

        let desc;
        try {
            desc = Object.getOwnPropertyDescriptor(target, key);
        } catch (_e) {
            continue;
        }
        if (!desc || typeof desc.value !== 'function')
            continue;  // getters and setters stay as they are

        try {
            desc.value = wrapFunction(desc.value, `${tag}.${key}`);
            Object.defineProperty(target, key, desc);
        } catch (_e) {
            // Non-writable method: leave it alone rather than break the class.
        }
    }
}

/**
 * Wrap every method of a class (prototype + static methods).
 * @param {Function} Klass class constructor
 * @param {string} tag label used in log messages
 * @param {object} [options]
 * @param {string[]} [options.skip] prototype methods to leave unwrapped
 * @returns {Function} the same class, for chaining
 */
export function guardClass(Klass, tag, {skip = null} = {}) {
    if (typeof Klass !== 'function' || !Klass.prototype)
        return Klass;

    try {
        if (Object.hasOwn(Klass.prototype, GUARDED))
            return Klass;
    } catch (_e) {
        return Klass;
    }

    const label = tag || Klass.name || 'AnonymousClass';

    wrapMethodTable(Klass.prototype, label, skip);

    // Static helpers (getInstance, load, etc.) can throw just as well.
    for (const key of Object.getOwnPropertyNames(Klass)) {
        if (key === 'prototype' || key === 'length' || key === 'name')
            continue;
        let desc;
        try {
            desc = Object.getOwnPropertyDescriptor(Klass, key);
        } catch (_e) {
            continue;
        }
        if (!desc || typeof desc.value !== 'function')
            continue;
        try {
            desc.value = wrapFunction(desc.value, `${label}.${key}`);
            Object.defineProperty(Klass, key, desc);
        } catch (_e) {}
    }

    try {
        Object.defineProperty(Klass.prototype, GUARDED, {value: true});
    } catch (_e) {}

    return Klass;
}

/**
 * Wrap a single function or callback with the same logging policy.
 * Use it for signal handlers, GLib timeouts and D-Bus callbacks that are
 * defined inline instead of on a class.
 */
export function safeFn(tag, fn) {
    if (typeof fn !== 'function')
        return fn;
    return wrapFunction(fn, tag);
}

let installed = false;

const CALLER_LINE_RE = /@(.+:\/\/)?(.*\/)?(.+)\.js:\d+(:[\d]+)?$/;

function deriveCallerGTypeName(klass, stack) {
    let callerBasename = null;
    for (const line of stack.trim().split('\n')) {
        const match = line.match(CALLER_LINE_RE);
        if (!match)
            continue;
        let scriptDir = match[2];
        const scriptBasename = match[3];
        if (scriptDir && scriptDir.startsWith('/org/gnome/gjs/'))
            continue;
        if (scriptBasename === 'guard' && scriptDir && scriptDir.endsWith('lib/'))
            continue;
        callerBasename = scriptBasename;
        if (scriptDir) {
            scriptDir = scriptDir.replace(/^\/|\/$/g, '');
            callerBasename = `${scriptDir.split('/').reverse()[0]}_${scriptBasename}`;
        }
        break;
    }

    let gtypeClassName = klass.name || '';
    if (GObject.gtypeNameBasedOnJSPath !== false && callerBasename)
        gtypeClassName = `${callerBasename}_${gtypeClassName}`;
    if (!gtypeClassName)
        gtypeClassName = `anonymous_${GLib.uuid_string_random()}`;

    const base = `Gjs_${gtypeClassName}`.replace(/[^a-z0-9+_-]/gi, '_');
    let candidate = base;
    let suffix = 2;
    while (GObject.type_from_name(candidate)) {
        candidate = `${base}_${suffix}`;
        suffix++;
    }
    return candidate;
}

/**
 * Patch GObject.registerClass so every class registered afterwards is guarded.
 * Must run before module files are evaluated; lib/guard.js does it on import and
 * extension.js imports it first.
 */
export function installRegisterClassGuard() {
    // GObject is process-wide but this module is not: an extension update
    // reloads it under a new URL with `installed` reset, and a second wrapper
    // would run the stack capture and the guard twice per class.
    if (installed || GObject.__alienwareGuarded)
        return;
    installed = true;

    try {
        const originalRegisterClass = GObject.registerClass;
        if (typeof originalRegisterClass !== 'function')
            return;

        GObject.registerClass = function (...args) {
            const stack = new Error().stack || '';
            const isOurs = stack.includes('alienware-hsx2coder-gnome@hsx2coder.github.com');
            let callArgs = args;
            if (isOurs) {
                try {
                    let metaInfo = null;
                    let klass = null;
                    if (args.length === 1 && typeof args[0] === 'function') {
                        klass = args[0];
                    } else if (args.length === 2 && args[0] && typeof args[0] === 'object' && typeof args[1] === 'function') {
                        metaInfo = args[0];
                        klass = args[1];
                    }
                    const hasExplicitName = (metaInfo && 'GTypeName' in metaInfo) ||
                        (klass && GObject.GTypeName && Object.hasOwn(klass, GObject.GTypeName));
                    if (klass && !hasExplicitName) {
                        const gtypeName = deriveCallerGTypeName(klass, stack);
                        callArgs = metaInfo
                            ? [{...metaInfo, GTypeName: gtypeName}, klass]
                            : [{GTypeName: gtypeName}, klass];
                    }
                } catch (e) {
                    logWarn(e, 'installRegisterClassGuard.gtypeName');
                }
            }

            const Klass = originalRegisterClass.apply(this, callArgs);
            if (isOurs) {
                try {
                    guardClass(Klass, Klass?.name || 'GObjectClass');
                } catch (e) {
                    logWarn(e, 'installRegisterClassGuard');
                }
            }
            return Klass;
        };
        GObject.__alienwareGuarded = true;
    } catch (e) {
        logWarn(e, 'installRegisterClassGuard');
    }
}

// Side effect on import: modules are evaluated after their importer's import
// list is resolved, so being the first import of the suite entry point is
// enough to cover every GObject class in the tree.
installRegisterClassGuard();
