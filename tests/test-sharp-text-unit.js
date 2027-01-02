// Unit: sharpText registers one shared Shell.GLSLEffect class, so every sharp
// label reuses one shader program instead of compiling a fresh Clutter.ShaderEffect.
import GLib from 'gi://GLib';

const path = 'lib/sharpText.js';
const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
const body = source.replace(/^import .*$/gm, '').replace(/^export /gm, '');

function load(scales) {
    const snippets = [];
    let registered = null;
    class GLSLEffect {
        add_glsl_snippet(hook, declarations, code, replace) {
            snippets.push({hook, declarations, code, replace, effect: this});
        }
    }
    const GObject = {
        registerClass(meta, cls) {
            cls.GTYPE = meta.GTypeName;
            registered = cls;
            return cls;
        },
    };
    const global = {
        display: {get_monitor_scale: index => scales[index]},
    };
    const deps = {
        GObject,
        Shell: {GLSLEffect},
        Cogl: {SnippetHook: {FRAGMENT: 'fragment'}},
        global,
    };
    const exports = new Function(...Object.keys(deps), `${body}\nreturn {sharpenText};`)(
        ...Object.values(deps));
    return {sharpenText: exports.sharpenText, snippets, GLSLEffect, getRegistered: () => registered};
}

// Pango gives these no ink, so the effect's texture would be 0 wide.
const NO_INK = /^[\s\u200b]*$/;

function fakeText(initial = 'Text') {
    const effects = new Map();
    const handlers = [];
    let value = initial;
    return {
        effects,
        adds: 0,
        removes: 0,
        reads: 0,
        asked: 0,
        handlers,
        get text() { this.reads++; return value; },
        set text(next) {
            value = next;
            this.emit('text-changed');
            this.emit('notify::text');
        },
        emit(name) {
            for (const [signal, handler] of handlers) {
                if (signal === name)
                    handler(this);
            }
        },
        // mutter drops the buffer in dispose: 'text' is notified, 'text-changed'
        // is not, and a read would make a new buffer just to throw it away
        destroy() {
            value = '';
            this.emit('notify::text');
        },
        connect(signal, handler) { handlers.push([signal, handler]); },
        create_pango_layout(string) {
            const ink = NO_INK.test(string) ? {width: 0, height: 0} : {width: 40, height: 12};
            return {get_pixel_extents: () => [ink, ink]};
        },
        get_effect(name) { this.asked++; return effects.get(name) ?? null; },
        add_effect_with_name(name, effect) { this.adds++; effects.set(name, effect); },
        remove_effect_by_name(name) { this.removes++; effects.delete(name); },
    };
}

export function run({assert, assertEqual: eq}) {
    return [
        ['unit: sharp label uses one shared GLSLEffect subclass with a fragment snippet', () => {
            assert(!/new\s+Clutter\.ShaderEffect|\.set_shader_source\s*\(/.test(source),
                'no per-label Clutter.ShaderEffect shader program');
            const h = load([1.3333333730697632]);
            const label = {clutter_text: fakeText()};
            h.sharpenText(label, {index: 0});
            const effect = label.clutter_text.get_effect('hsx-sharp-text');
            assert(effect, 'effect added for a fractional monitor scale');
            const cls = h.getRegistered();
            assert(effect instanceof cls, 'effect is the registered shared class');
            assert(Object.getPrototypeOf(cls) === h.GLSLEffect, 'subclass of Shell.GLSLEffect');
            eq(cls.GTYPE, 'HsxSharpTextEffect', 'stable GTypeName for the shared pipeline');
            effect.vfunc_build_pipeline();
            eq(h.snippets.length, 1, 'one fragment snippet');
            eq(h.snippets[0].hook, 'fragment', 'fragment hook');
            eq(h.snippets[0].replace, true, 'replaces the default fragment output');
            assert(h.snippets[0].declarations.includes('uniform sampler2D sharp_texture;'),
                'declares the actor texture sampler');
            for (const token of ['fwidth(uv)', 'texture2D(sharp_texture', 'cogl_tex_coord_in[0]',
                'cogl_color_out', 'cogl_color_in'])
                assert(h.snippets[0].code.includes(token), `shader keeps ${token}`);
        }],
        ['unit: repeated calls Do not add duplicate effects and labels share the class', () => {
            const h = load([1.3333, 2]);
            const first = {clutter_text: fakeText()};
            const second = {clutter_text: fakeText()};
            h.sharpenText(first, {index: 0});
            h.sharpenText(first, {index: 0});
            h.sharpenText(second, {index: 0});
            eq(first.clutter_text.adds, 1, 'idempotent on the same label');
            const a = first.clutter_text.get_effect('hsx-sharp-text');
            const b = second.clutter_text.get_effect('hsx-sharp-text');
            assert(a !== b, 'each label has its own effect instance');
            assert(Object.getPrototypeOf(a) === Object.getPrototypeOf(b), 'same shared GObject class');
        }],
        ['unit: whole scale removes the effect and restores it when returning to fractional', () => {
            const h = load([1.3333, 2]);
            const text = fakeText();
            const label = {clutter_text: text};
            h.sharpenText(label, {index: 1});
            eq(text.adds + text.removes, 0, 'whole scale leaves an untouched label alone');
            h.sharpenText(label, {index: 0});
            assert(text.get_effect('hsx-sharp-text'), 'fractional scale adds the effect');
            h.sharpenText(label, {index: 1});
            assert(!text.get_effect('hsx-sharp-text'), 'whole scale removes the effect');
            eq(text.removes, 1, 'removed once');
            h.sharpenText(label, {index: 0});
            assert(text.get_effect('hsx-sharp-text'), 'fractional scale adds it back');
            eq(text.adds, 2, 'added for each fractional stretch');
        }],
        ['unit: a text with nothing to draw gets no effect', () => {
            const h = load([1.3333]);
            for (const blank of ['', '   ', '\u200b']) {
                const text = fakeText(blank);
                h.sharpenText({clutter_text: text}, {index: 0});
                eq(text.adds, 0, `no effect on ${JSON.stringify(blank)}`);
            }
        }],
        ['unit: the effect follows a label filled, emptied and filled again', () => {
            const h = load([1.3333]);
            const text = fakeText('');
            h.sharpenText({clutter_text: text}, {index: 0});
            text.text = 'Firefox';
            assert(text.get_effect('hsx-sharp-text'), 'added once there is something to draw');
            text.text = '  ';
            assert(!text.get_effect('hsx-sharp-text'), 'removed when emptied');
            text.text = 'Firefox';
            assert(text.get_effect('hsx-sharp-text'), 'added back');
        }],
        ['unit: destroying a label does not read its text or touch its effect', () => {
            const h = load([1.3333]);
            const text = fakeText('Firefox');
            h.sharpenText({clutter_text: text}, {index: 0});
            const before = [text.reads, text.asked, text.adds, text.removes];
            text.destroy();
            eq([text.reads, text.asked, text.adds, text.removes].join(), before.join(),
                'reads, effect lookups, adds, removes');
        }],
        ['unit: one text handler per label, which keeps to the last monitor', () => {
            const h = load([1.3333, 2]);
            const text = fakeText('');
            const label = {clutter_text: text};
            h.sharpenText(label, {index: 0});
            h.sharpenText(label, {index: 0});
            h.sharpenText(label, {index: 1});
            eq(text.handlers.length, 1, 'connected once');
            text.text = 'Firefox';
            eq(text.adds, 0, 'a whole scale stays plain when the text arrives');
        }],
    ];
}
