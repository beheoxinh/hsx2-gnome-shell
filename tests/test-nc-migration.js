// Headless unit tests with an in-process Gio.Settings double; no settings backend.
import GLib from 'gi://GLib';
import {migrateRegexSchema} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/notification-configurator/migrations/regex.js';

const DEFAULTS = {
    // Like the current schema, both V2 defaults are already non-empty.
    global: '{"timeout":{"enabled":true,"notificationTimeout":3000}}',
    patterns: '[{"matcher":{"appName":""},"overrides":{}}]',
    'notification-threshold': 5000,
    'app-themes': '{}',
    'enable-rate-limiting': true,
    'enable-custom-colors': true,
    'enable-filtering': true,
    'enable-fullscreen': false,
    'notification-position': 'center',
    'block-list': '[]',
    'notification-timeout': 4000,
    'ignore-idle': true,
    'always-normal-urgency': false,
};

function settingsDouble(values = {}, defaults = DEFAULTS) {
    const users = new Map(Object.entries(values));
    const writes = [];
    const settings = {
        settings_schema: {},
        backend: {},
        path: '/org/gnome/shell/extensions/notification-configurator/',
        get_default_value: key => variant(defaults[key]),
        get_user_value: key => users.has(key) ? variant(users.get(key)) : null,
        get_string: read,
        get_boolean: read,
        get_int: read,
        set_string: (key, value) => write(users, key, value),
        delay() { throw new Error('must not delay the caller’s settings'); },
    };
    let rejected = null;
    let applyCount = 0;
    function variant(value) {
        return new GLib.Variant({string: 's', number: 'i', boolean: 'b'}[typeof value], value);
    }
    function read(key) {
        return settings.get_user_value(key)?.deep_unpack() ?? settings.get_default_value(key).deep_unpack();
    }
    function write(target, key, value) {
        writes.push(key);
        if (key === rejected)
            return false;
        target.set(key, value);
        return true;
    }
    const newSettings = (schema, backend, path) => {
        if (schema !== settings.settings_schema || backend !== settings.backend || path !== settings.path)
            throw new Error('migration must use the same schema, backend and path');
        let delayed = false;
        const pending = new Map();
        return {
            delay() { delayed = true; },
            set_string: (key, value) => write(delayed ? pending : users, key, value),
            revert: () => pending.clear(),
            apply() {
                for (const [key, value] of pending)
                    users.set(key, value);
                pending.clear();
                applyCount++;
            },
        };
    };
    return {
        settings, writes,
        migrate: () => migrateRegexSchema(settings, newSettings),
        reject: key => { rejected = key; },
        get applyCount() { return applyCount; },
    };
}

export function run({assert, assertEqual}) {
    return [
        ['unit: migrate explicit legacy values despite non-empty V2 defaults', () => {
            const h = settingsDouble({
                'notification-timeout': 0,
                'ignore-idle': false,
                'notification-position': 'left',
                'block-list': '[{"appName":"Mail","action":"close"}]',
            });
            assertEqual(h.settings.get_user_value('global'), null);
            assertEqual(h.settings.get_default_value('global').deep_unpack(), DEFAULTS.global);
            h.migrate();
            const config = JSON.parse(h.settings.get_string('global'));
            const [pattern] = JSON.parse(h.settings.get_string('patterns'));
            assertEqual(config.timeout.notificationTimeout, 0, 'preserve no auto-dismiss');
            assertEqual(config.timeout.ignoreIdle, false);
            assertEqual(config.display.notificationPosition, 'left');
            assertEqual(pattern.matcher.appName, 'Mail');
            assertEqual(pattern.filtering.action, 'close');
            assertEqual(h.settings.get_user_value('notification-timeout').deep_unpack(), 0);
        }],
        ['unit: malformed entries do not prevent migrating valid filters and timeout zero', () => {
            const h = settingsDouble({
                'notification-timeout': 0,
                'block-list': JSON.stringify([
                    null, 7, [], {appName: 'Mail', action: 'close'},
                    {body: 'release notes', action: 'hide'},
                ]),
            });
            h.migrate();
            const global = JSON.parse(h.settings.get_string('global'));
            const patterns = JSON.parse(h.settings.get_string('patterns'));
            assertEqual(global.timeout.notificationTimeout, 0);
            assertEqual(patterns.length, 2);
            const [mail, notes] = patterns;
            assertEqual(mail.matcher.appName, 'Mail');
            assertEqual(mail.filtering.enabled, true);
            assertEqual(mail.filtering.action, 'close');
            assertEqual(notes.matcher.body, 'release notes');
            assertEqual(notes.filtering.action, 'hide');
        }],
        ['unit: all-invalid legacy filters do not become a catch-all rule', () => {
            const blockList = [7, false, '', [], {}, {title: 42}, {appName: '   ', action: 'close'}];
            const h = settingsDouble({'block-list': JSON.stringify(blockList)});
            h.migrate();
            assertEqual(h.settings.get_string('patterns'), '[]');
            assertEqual(h.applyCount, 1);
        }],
        ['unit: skip malformed app themes without dropping or widening valid themes', () => {
            const h = settingsDouble({
                'app-themes': JSON.stringify({
                    '': {bodyFontSize: 32}, '   ': null, Music: null, Calendar: 7, Chat: [],
                    Mail: {bodyFontSize: 20},
                }),
                'block-list': '[{"appName":"Mail","action":"close"}]',
            });
            h.migrate();
            const patterns = JSON.parse(h.settings.get_string('patterns'));
            assertEqual(patterns.length, 1);
            const [mail] = patterns;
            assertEqual(mail.matcher.appName, 'Mail');
            assertEqual(mail.overrides.colors, true);
            assertEqual(mail.colors.theme.bodyFontSize, 20);
            assertEqual(mail.filtering.action, 'close');
        }],
        ['unit: fresh install with no legacy user values writes neither V2 key', () => {
            const h = settingsDouble();
            h.migrate();
            assertEqual(h.writes.length, 0);
            assertEqual(h.settings.get_user_value('global'), null);
            assertEqual(h.settings.get_user_value('patterns'), null);
        }],
        ['unit: preserve either explicit V2 key, including empty or default-equal data', () => {
            for (const [key, value] of [
                ['global', '{"enabled":false}'], ['patterns', '[{"shortName":"User"}]'],
                ['global', DEFAULTS.global], ['patterns', DEFAULTS.patterns],
                ['global', '{}'], ['patterns', '[]'],
            ]) {
                for (const defaults of [DEFAULTS, {...DEFAULTS, global: '{}', patterns: '[]'}]) {
                    const h = settingsDouble({'notification-timeout': 7000, [key]: value}, defaults);
                    h.migrate();
                    assertEqual(h.settings.get_user_value(key).deep_unpack(), value, key);
                    assertEqual(h.settings.get_user_value(key === 'global' ? 'patterns' : 'global'), null);
                    assertEqual(h.writes.length, 0);
                }
            }
        }],
        ['unit: on successful migration, the persisted V2 values prevent a second run', () => {
            const h = settingsDouble({'notification-timeout': 7000});
            h.migrate();
            assertEqual(h.writes.length, 2);
            h.migrate();
            assertEqual(h.writes.length, 2);
            assertEqual(h.applyCount, 1);
        }],
        ['unit: a failed V2 write exposes no partial config and can retry next startup', () => {
            for (const key of ['global', 'patterns']) {
                const h = settingsDouble({'notification-timeout': 7000});
                h.reject(key);
                let error = null;
                try {
                    h.migrate();
                } catch (e) {
                    error = e;
                }
                assert(error?.message.includes(key), 'failed key should be reported: ' + key);
                assertEqual(h.applyCount, 0);
                assertEqual(h.settings.get_user_value('global'), null);
                assertEqual(h.settings.get_user_value('patterns'), null);
                h.reject(null);
                h.migrate();
                assertEqual(JSON.parse(h.settings.get_string('global')).timeout.notificationTimeout, 7000);
                assertEqual(h.applyCount, 1);
            }
        }],
    ];
}
