// Headless unit tests: NC settings defaults, themes and event emitter.
import { NOTIFICATIONS_PER_SOURCE_DEFAULT, SettingsManager } from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/notification-configurator/utils/settings.js';
import { DEFAULT_THEME } from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/notification-configurator/utils/constants.js';
import { TypedEventEmitter } from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/notification-configurator/utils/event-emitter.js';

export const tests = [
    ['defaults: enabled true', () => {
        const c = SettingsManager.defaultGlobalConfiguration();
        if (c.enabled !== true) throw new Error('enabled');
    }],
    ['defaults: notificationCenter shape', () => {
        const c = SettingsManager.defaultGlobalConfiguration();
        if (c.notificationCenter.disableGrouping !== false) throw new Error('grouping');
        // NC v2 global defaults differ from the per-pattern and disabled-source fallback.
        if (c.notificationCenter.maximumPerSource !== 5) throw new Error('global perSource');
        const pattern = SettingsManager.defaultPatternConfiguration();
        if (pattern.notificationCenter.maximumPerSource !== NOTIFICATIONS_PER_SOURCE_DEFAULT ||
            NOTIFICATIONS_PER_SOURCE_DEFAULT !== 10) throw new Error('pattern perSource');
        if (pattern.overrides.notificationCenter !== false) throw new Error('grouping override');
    }],
    ['defaults: rateLimiting shape', () => {
        const c = SettingsManager.defaultGlobalConfiguration();
        if (c.rateLimiting.enabled !== true) throw new Error('rl-enabled');
        if (c.rateLimiting.notificationThreshold !== 5000) throw new Error('rl-threshold');
        if (c.rateLimiting.action !== 'close') throw new Error('rl-action');
    }],
    ['defaults: timeout shape', () => {
        const c = SettingsManager.defaultGlobalConfiguration();
        if (c.timeout.enabled !== true) throw new Error('to-enabled');
        if (c.timeout.notificationTimeout !== 3000) throw new Error('global timeout');
        if (c.timeout.ignoreIdle !== true) throw new Error('to-idle');
        const pattern = SettingsManager.defaultPatternConfiguration();
        if (pattern.timeout.enabled !== false || pattern.timeout.notificationTimeout !== 4000)
            throw new Error('pattern timeout');
        if (pattern.overrides.timeout !== false) throw new Error('timeout override');

        // A matching pattern inherits both global values until explicitly overridden.
        const values = {global: '{}', patterns: '[{}]'};
        const manager = new SettingsManager({
            connect: () => 1,
            disconnect() {},
            get_string: key => values[key],
        });
        try {
            const config = () => manager.getConfigurationFor('App', 'Title', 'Body');
            const merged = config();
            if (merged.notificationCenter.maximumPerSource !== 5 || manager.notificationTimeout !== 3000 ||
                merged.timeout.notificationTimeout !== 3000 || !merged.timeout.enabled)
                throw new Error('global defaults not inherited');
            values.patterns = '[{"overrides":{"notificationCenter":true,"timeout":true}}]';
            manager.load();
            const overridden = config();
            if (overridden.notificationCenter.maximumPerSource !== 10 ||
                overridden.timeout.notificationTimeout !== 4000 || overridden.timeout.enabled)
                throw new Error('pattern defaults not applied');
        } finally {
            manager.dispose();
        }
    }],
    ['defaults: urgency/display/colors/margins keys', () => {
        const c = SettingsManager.defaultGlobalConfiguration();
        if (typeof c.urgency.alwaysNormalUrgency !== 'boolean') throw new Error('urgency');
        if (typeof c.display.enableFullscreen !== 'boolean') throw new Error('display');
        if (!c.colors || !c.margins || !c.windowAttention) throw new Error('keys');
    }],
    ['DEFAULT_THEME: rgba arrays', () => {
        for (const k of ['appNameColor', 'timeColor', 'backgroundColor']) {
            const v = DEFAULT_THEME[k];
            if (!Array.isArray(v) || v.length !== 4) throw new Error(k);
        }
    }],
    ['emitter: on + emit delivers', () => {
        const ee = new TypedEventEmitter();
        let got = 0;
        ee.on('x', () => { got++; });
        ee.emit('x');
        if (got !== 1) throw new Error('got=' + got);
    }],
    ['emitter: off stops delivery', () => {
        const ee = new TypedEventEmitter();
        let got = 0;
        const id = ee.on('x', () => { got++; });
        let other = 0;
        ee.on('x', () => { other++; });
        ee.emit('x');
        ee.off(id);
        ee.emit('x');
        if (got !== 1) throw new Error('got=' + got);
        if (other !== 2) throw new Error('other=' + other);
    }],
];
