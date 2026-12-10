// Gnome Optimize: the catalog is data; these checks keep it honest against the
// real schemas (memory backend: nothing is written to dconf) and the spec's
// rule for "recommended".
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {CATALOG, GROUPS}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/optimize/catalog.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

const HERE = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const MODULES = GLib.canonicalize_filename(`${HERE}/../modules`, null);
const DIRS = {
    gcm: `${MODULES}/alienware-gnome-customizer-manager@hsx2coder/schemas`,
    topbar: `${MODULES}/alienware-topbar@hsx2coder/schemas`,
};

/** the schema of an action, or null when a system schema is not installed here */
function schemaOf(action) {
    const system = Gio.SettingsSchemaSource.get_default();
    if (action.dir === null)
        return system.lookup(action.schema, true);
    const found = Gio.SettingsSchemaSource.new_from_directory(DIRS[action.dir], system, false).lookup(action.schema, false);
    assert(found, `${action.schema} is missing from the ${action.dir} schemas`);
    return found;
}

const gsettings = () => CATALOG.flatMap(item => item.actions.filter(a => a.kind === 'gsetting').map(a => [item, a]));

export default [
    ['every gsetting action names a key that exists, with the declared type', () => {
        const absent = [];
        for (const [item, a] of gsettings()) {
            const schema = schemaOf(a);
            if (!schema) {
                absent.push(a.schema);
                continue;
            }
            assert(schema.has_key(a.key), `${item.id}: ${a.schema} has no key ${a.key}`);
            const type = schema.get_key(a.key).get_value_type().dup_string();
            assert(type === a.type, `${item.id}: ${a.key} is ${type}, the catalog says ${a.type}`);
        }
        if (absent.length)
            print(`  (not installed here, not checked: ${[...new Set(absent)].join(', ')})`);
    }],
    ['no catalog key is deprecated (a deprecated key is read by nothing: a placebo)', () => {
        for (const [item, a] of gsettings()) {
            const key = schemaOf(a)?.get_key(a.key);
            const text = `${key?.get_summary() ?? ''} ${key?.get_description() ?? ''}`;
            assert(!/deprecated/i.test(text), `${item.id}: ${a.schema} ${a.key} is deprecated`);
        }
    }],
    ['targets are inside the schema range', () => {
        for (const [item, a] of gsettings()) {
            const schema = schemaOf(a);
            if (schema)
                assert(schema.get_key(a.key).range_check(new GLib.Variant(a.type, a.target)), `${item.id}: ${a.key} target out of range`);
        }
    }],
    ['ids are unique and every item has title, tradeoff, loss, evidence', () => {
        const ids = CATALOG.map(i => i.id);
        assert(new Set(ids).size === ids.length, `duplicate ids: ${ids}`);
        const groups = GROUPS.map(g => g.id);
        assert(groups.join() === 'effects,topbar,pointer,services', `groups ${groups}`);
        for (const item of CATALOG) {
            for (const field of ['title', 'subtitle', 'tradeoff'])
                assert(typeof item[field] === 'string' && item[field].length > 0, `${item.id}: no ${field}`);
            assert(groups.includes(item.group), `${item.id}: unknown group ${item.group}`);
            assert(['none', 'look', 'function'].includes(item.loss), `${item.id}: loss ${item.loss}`);
            assert(['here', 'testbed', 'none'].includes(item.evidence?.kind) && item.evidence.text, `${item.id}: evidence`);
            assert(typeof item.recommended === 'boolean', `${item.id}: recommended`);
            assert(item.actions.length > 0, `${item.id}: no actions`);
            for (const a of item.actions) {
                if (a.kind === 'gsetting')
                    assert([null, 'gcm', 'topbar'].includes(a.dir) && a.schema && a.key && a.type && a.target !== undefined, `${item.id}: gsetting action`);
                else if (a.kind === 'unit')
                    assert(/\.service$/.test(a.unit) && ['disable', 'mask'].includes(a.mode), `${item.id}: unit action`);
                else
                    assert(a.kind === 'cursor', `${item.id}: kind ${a.kind}`);
            }
            if (item.stats)
                assert(item.actions.some(a => a.unit === item.stats), `${item.id}: stats names a unit the item does not change`);
        }
    }],
    ['recommended follows the spec rule', () => {
        for (const item of CATALOG.filter(i => i.recommended))
            assert(item.loss !== 'function' && (item.evidence.kind !== 'none' || item.loss === 'none'), `${item.id} cannot be recommended`);
        assert(CATALOG.find(i => i.id === 'still-busy-pointer')?.recommended, 'the still pointer is recommended');
    }],
    ['the testbed A/B decides the three "by testbed" items (spec §5.3, Task 7)', () => {
        const by = id => CATALOG.find(i => i.id === id);
        for (const id of ['animation-faster', 'no-app-grid-workspaces', 'sysmon-slower'])
            assert(by(id).evidence.kind === 'testbed' && /^Measured on the testbed/.test(by(id).evidence.text), `${id}: testbed evidence`);
        assert(by('sysmon-slower').recommended, 'sysmon-slower passed: idle frames/s 6 -> 3.75, ranges apart');
        assert(!by('animation-faster').recommended, 'animation-faster failed: late frames 23 -> 21, ranges overlap');
        const anim = by('animation-faster').evidence.text;
        assert(anim.includes('2179 → 1382 frames (37% fewer)'), `animation-faster frames are the medians of the 3 runs: ${anim}`);
        assert(anim.includes('the app grid shows no clear difference (ranges overlap)'), `animation-faster app grid: ${anim}`);
        assert(!by('no-app-grid-workspaces').recommended && /no difference/.test(by('no-app-grid-workspaces').evidence.text),
            'no-app-grid-workspaces failed and says so');
    }],
    ['the evidence label never claims a measurement without numbers', () => {
        for (const item of CATALOG.filter(i => i.evidence.kind !== 'none'))
            assert(/\d/.test(item.evidence.text) && /^Measured/.test(item.evidence.text), `${item.id}: "${item.evidence.text}"`);
        for (const item of CATALOG.filter(i => i.evidence.kind === 'none'))
            assert(/^Not measured/.test(item.evidence.text), `${item.id}: "${item.evidence.text}"`);
    }],
];
