import Gio from 'gi://Gio';
import { DEFAULT_THEME } from "../utils/constants.js";
import { normalizeAction, normalizePosition, normalizeTheme, } from "../utils/normalize.js";
import { NOTIFICATIONS_PER_SOURCE_DEFAULT, SettingsManager, } from "../utils/settings.js";
const OLD_KEYS = [
    "notification-threshold",
    "app-themes",
    "enable-rate-limiting",
    "enable-custom-colors",
    "enable-filtering",
    "enable-fullscreen",
    "notification-position",
    "block-list",
    "notification-timeout",
    "ignore-idle",
    "always-normal-urgency",
];
export function migrateRegexSchema(currentSettings, newSettings = Gio.Settings.new_full) {
    if (!shouldMigrate(currentSettings)) {
        return;
    }
    const values = [
        ["global", JSON.stringify(createGlobalConfiguration(currentSettings))],
        ["patterns", JSON.stringify(createPatternConfigurations(currentSettings))],
    ];
    // Delay is permanent on a settings instance. Use a separate instance so
    // subsequent edits by the callers still write immediately.
    const batch = newSettings(currentSettings.settings_schema, currentSettings.backend, currentSettings.path);
    batch.delay();
    try {
        for (const [key, value] of values) {
            if (!batch.set_string(key, value))
                throw new Error(`Could not migrate notification configuration: ${key} is not writable`);
        }
        batch.apply();
    } catch (error) {
        batch.revert();
        throw error;
    }
}
function shouldMigrate(currentSettings) {
    // Effective values include non-empty V2 schema defaults. Any explicit V2
    // value, even an empty list or one equal to the default, belongs to the user.
    if (currentSettings.get_user_value("global") !== null ||
        currentSettings.get_user_value("patterns") !== null) {
        return false;
    }
    for (const key of OLD_KEYS) {
        if (currentSettings.get_user_value(key) !== null) {
            return true;
        }
    }
    return false;
}
function createGlobalConfiguration(oldSettings) {
    return {
        enabled: true,
        notificationCenter: {
            disableGrouping: false,
            maximumPerSource: NOTIFICATIONS_PER_SOURCE_DEFAULT,
        },
        rateLimiting: {
            enabled: oldSettings.get_boolean("enable-rate-limiting"),
            notificationThreshold: oldSettings.get_int("notification-threshold"),
            action: "close",
        },
        timeout: {
            enabled: true,
            notificationTimeout: oldSettings.get_int("notification-timeout"),
            ignoreIdle: oldSettings.get_boolean("ignore-idle"),
        },
        urgency: {
            alwaysNormalUrgency: oldSettings.get_boolean("always-normal-urgency"),
        },
        display: {
            enableFullscreen: oldSettings.get_boolean("enable-fullscreen"),
            notificationPosition: normalizePosition(oldSettings.get_string("notification-position")),
            verticalPosition: "top",
            hideAppTitleRow: false,
        },
        colors: {
            enabled: oldSettings.get_boolean("enable-custom-colors"),
            theme: {
                ...DEFAULT_THEME,
            },
        },
        margins: {
            enabled: false,
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
        },
        windowAttention: {
            activateInstead: false,
        },
    };
}
function createPatternConfigurations(oldSettings) {
    const patternsByMatcher = new Map();
    const filteringEnabled = oldSettings.get_boolean("enable-filtering");
    const appThemes = safeParseObject(oldSettings.get_string("app-themes"));
    if (appThemes) {
        for (const [appName, legacyTheme] of Object.entries(appThemes)) {
            if (!appName.trim() || !isRecord(legacyTheme))
                continue;
            const matcher = { title: "", body: "", appName };
            const pattern = getOrCreatePattern(patternsByMatcher, matcher);
            pattern.overrides.colors = true;
            pattern.colors.enabled = true;
            pattern.colors.theme = normalizeTheme(legacyTheme);
            if (!pattern.shortName.trim()) {
                pattern.shortName = matcher.appName.trim();
            }
        }
    }
    const blockList = safeParseArray(oldSettings.get_string("block-list"));
    for (const candidate of blockList) {
        if (!isRecord(candidate))
            continue;
        const matcher = {
            title: asString(candidate.title),
            body: asString(candidate.body),
            appName: asString(candidate.appName),
        };
        // An empty matcher would turn malformed legacy data into a global filter.
        if (!matcher.title.trim() && !matcher.body.trim() && !matcher.appName.trim())
            continue;
        const pattern = getOrCreatePattern(patternsByMatcher, matcher);
        pattern.filtering.enabled = filteringEnabled;
        pattern.filtering.action = normalizeAction(candidate.action);
        if (!pattern.shortName.trim()) {
            pattern.shortName = createShortName(matcher);
        }
    }
    const patterns = [...patternsByMatcher.values()];
    for (const [index, pattern] of patterns.entries()) {
        if (!pattern.shortName.trim()) {
            pattern.shortName = `Pattern ${index + 1}`;
        }
    }
    return patterns;
}
function getOrCreatePattern(patternsByMatcher, matcher) {
    const matcherKey = buildMatcherKey(matcher);
    const existing = patternsByMatcher.get(matcherKey);
    if (existing) {
        return existing;
    }
    const created = SettingsManager.defaultPatternConfiguration(matcher);
    patternsByMatcher.set(matcherKey, created);
    return created;
}
function createShortName(matcher) {
    const candidates = [matcher.appName, matcher.title, matcher.body];
    for (const value of candidates) {
        const trimmed = value.trim();
        if (trimmed) {
            return trimmed;
        }
    }
    return "";
}
function buildMatcherKey(matcher) {
    return `${matcher.title}\u0000${matcher.body}\u0000${matcher.appName}`;
}
function asString(value) {
    return typeof value === "string" ? value : "";
}
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function safeParseObject(value) {
    try {
        const parsed = JSON.parse(value);
        if (isRecord(parsed)) {
            return parsed;
        }
        return null;
    }
    catch {
        return null;
    }
}
function safeParseArray(value) {
    try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) {
            return parsed;
        }
        return [];
    }
    catch {
        return [];
    }
}
