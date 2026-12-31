// Headless unit tests: drive the real click handlers and Gtk.FileDialog finish
// callback, including teardown between resolve() and the await continuation.
import Gio from 'gi://Gio';

function tools() {
    const read = name => new TextDecoder().decode(
        Gio.File.new_for_path(`lib/ui/${name}.js`).load_contents(null)[1]);
    class Widget {
        constructor(props) { Object.assign(this, props); }
        handlers = new Map();
        connect(signal, fn) { this.handlers.set(fn, signal); return fn; }
        disconnect(id) {
            if (!this.handlers.delete(id)) throw new Error('stale signal');
        }
        emit(name) {
            for (const [fn, signal] of this.handlers)
                if (signal === name) fn(this);
        }
        destroy() { this.emit('destroy'); this.handlers.clear(); }
        add_css_class() {}
        remove_css_class() {}
    }
    class Row extends Widget {
        root = new Widget();
        text = 'old %U';
        get_root() { return this.root; }
        get_display() {}
        add_prefix() {}
        add_controller() {}
        add_suffix(button) {
            if (button.icon_name === 'document-open-symbolic') this.browse = button;
        }
    }
    let finish;
    class Dialog {
        open(parent, _cancel, done) {
            finish = path => done(this, path);
        }
        open_finish(path) {
            if (!path) throw new Error('dismissed');
            return {get_path: () => path};
        }
    }
    const gtk = {Window: Widget, FileDialog: Dialog, Button: Widget, Image: Widget, Align: {},
        DropTarget: {new: () => new Widget()}};
    const path = read('pathPicker');
    const app = read('appPicker');
    const attach = new Function('Gtk', 'Gio', 'Gdk', 'AppPicker', `
        const MODE_FILTERS = {};
        const makeFilters = () => null, startFolder = () => ({}), expandPath = s => s;
        const describePath = () => ({state: 'empty'}), installPickerCss = () => {};
        const resolveCommand = () => ({}), replaceProgram = (text, p) => p + text.slice(3);
        ${path.slice(path.indexOf('export function chooseFile('), path.indexOf('export function describePath('))}
        ${path.slice(path.indexOf('export function attachPathTools('), path.indexOf('export function createPathRow('))}
        ${app.slice(app.indexOf('export function attachCommandTools('), app.indexOf('export function createCommandRow('))}
        return [attachPathTools, attachCommandTools];
    `.replace(/export (async )?function /g, '$1function '))(gtk, Gio, {DragAction: {}}, class {button = new Widget();});
    return {Row, attach, reply: value => finish(value)};
}

export function run({assertEqual}) {
    const cases = [];
    for (const [i, kind] of ['path', 'program'].entries()) {
        for (const state of ['destroy parent', 'destroy row', 'detach', 'reparent', 'dismiss', 'live']) {
            cases.push([`unit: ${kind} picker after ${state}`, async () => {
                const {Row, attach, reply} = tools();
                const row = new Row();
                const parent = row.root;
                const commits = [];
                const commit = (r, value) => commits.push([r === row, value]);
                attach[i](row, {places: false, status: false, onPicked: commit, onPickFile: commit});
                const signalCount = row.handlers.size;
                row.browse.emit('clicked');
                reply(state === 'dismiss' ? null : '/new');
                if (state === 'destroy parent') parent.destroy();
                if (state === 'destroy row') row.destroy();
                if (state === 'detach') row.root = null;
                if (state === 'reparent') row.root = new Row();
                await Promise.resolve();
                assertEqual(JSON.stringify(commits), state === 'live' ? '[[true,"/new"]]' : '[]');
                assertEqual(parent.handlers.size, 0, 'no retained window signals');
                assertEqual(row.handlers.size, state === 'destroy row' ? 0 : signalCount, 'no retained row signals');
            }]);
        }
        cases.push([`unit: ${kind} picker also accepts a still-unparented row`, async () => {
            const {Row, attach, reply} = tools();
            const row = new Row();
            row.root = null;
            attach[i](row, {places: false, status: false});
            row.browse.emit('clicked');
            reply('/new');
            await Promise.resolve();
            assertEqual(row.text, i ? '/new %U' : '/new');
        }]);
        cases.push([`unit: ${kind} picker edits only a live row by default`, async () => {
            const {Row, attach, reply} = tools();
            const row = new Row();
            attach[i](row, {places: false, status: false});
            row.browse.emit('clicked');
            reply('/new');
            await Promise.resolve();
            assertEqual(row.text, i ? '/new %U' : '/new');
            row.browse.emit('clicked');
            row.root = null;
            reply('/stale');
            await Promise.resolve();
            assertEqual(row.text, i ? '/new %U' : '/new');
        }]);
    }
    return cases;
}
