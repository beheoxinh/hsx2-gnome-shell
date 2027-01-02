// Unit test: one compiled shader per visualizer style for as long as the shell
// runs. Cogl tells shaders apart by snippet object, not by source, so a new
// snippet at every unlock means a new program at every unlock. Runs the real
// code of view.js and the real disable() on fakes (no shell, no GPU).
import GLib from 'gi://GLib';

const DIR = 'modules/alienware-dash-to-panel@hsx2coder/visualizer';
const read = name => new TextDecoder().decode(GLib.file_get_contents(`${DIR}/${name}`)[1]);

/** the pipeline code of view.js: its functions, and the styles it made a snippet for */
function pipelines() {
    const src = read('view.js');
    const code = src.slice(src.indexOf('const templates'), src.indexOf('export const VisualizerView'));
    const functions = [...code.matchAll(/^(?:export )?(?:function|const) (\w+)(?=\(| = \()/gm)].map(m => m[1]);
    const compiled = [];
    const Cogl = {
        SnippetHook: {FRAGMENT: 1},
        Color: class {},
        Snippet: {new: (_hook, style) => {
            compiled.push(style);
            return {set_replace() {}};
        }},
        Pipeline: {new: () => ({
            set_layer_null_texture() {},
            set_color() {},
            add_snippet() {},
            copy: () => ({}),
        })},
    };
    const stage = {get_context: () => ({get_backend: () => ({get_cogl_context: () => null})})};
    const made = new Function('Cogl', 'global', 'fragmentFor',
        `${code.replaceAll('export ', '')}\nreturn {${functions.join(', ')}};`)(
        Cogl, {stage}, style => ({declarations: style, code: ''}));
    return {made, compiled};
}

/** AudioVisualizer.disable() as a lock calls it, with what view.js exports within its reach */
function disable(made) {
    const src = read('controller.js');
    const at = src.indexOf('  disable() {');
    const body = src.slice(at, src.indexOf('\n  }\n', at) + 4);
    const signals = {disconnectObject() {}};
    const names = {
        ...made,
        GLib: {source_remove() {}},
        Main: {layoutManager: signals, overview: signals},
        global: {display: signals, workspace_manager: signals, window_manager: signals},
    };
    const Class = new Function(...Object.keys(names), `return class {${body}};`)(...Object.values(names));
    Object.assign(new Class(), {_settings: signals, _stopClock() {}, _clearViews() {}}).disable();
}

export function run({assertEqual}) {
    return [
        ['views of one style share one shader, another style gets its own', () => {
            const {made, compiled} = pipelines();
            for (const style of ['bars', 'bars', 'wave', 'bars'])
                made.pipelineFor(style);
            assertEqual(compiled.join(), 'bars,wave');
        }],
        ['a lock and unlock does not compile the shader again', () => {
            const {made, compiled} = pipelines();
            made.pipelineFor('bars');
            for (let i = 0; i < 3; i++) {
                disable(made);
                made.pipelineFor('bars');
            }
            assertEqual(compiled.join(), 'bars');
        }],
    ];
}
