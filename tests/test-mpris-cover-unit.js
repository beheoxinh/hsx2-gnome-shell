// Unit tests: MprisPlayer local cover lookup with a fake Gio.File, no files, bus or Shell.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const NAME = 'org.mpris.MediaPlayer2.example';
const tick = () => new Promise(resolve => GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

function fixture(present = []) {
    const queries = [], changed = [];
    const file = path => ({
        get_path: () => path,
        get_uri: () => `file://${path}`,
        get_child: name => file(`${path}/${name}`),
        query_exists() { throw new Error('synchronous stat on the main loop'); },
        query_info_async(_attrs, _flags, _priority, cancellable, cb) {
            queries.push({path, cancellable, answer: () => cb(this, path)});
        },
        query_info_finish(result) {
            if (!present.includes(result)) throw new Error('not found');
            return {};
        },
    });
    const fakeGio = {
        Cancellable: Gio.Cancellable,
        FileQueryInfoFlags: Gio.FileQueryInfoFlags,
        File: {new_for_uri: uri => file(uri.slice('file://'.length)), new_for_path: file},
    };

    const directory = 'modules/alienware-dash-to-panel@hsx2coder/media/utils/mpris';
    const source = (name) => new TextDecoder()
        .decode(GLib.file_get_contents(`${directory}/${name}.js`)[1])
        .replace(/^import .*$/gm, '').replace(`export class ${name}`, `class ${name}`);
    const Manager = new Function('GLib', 'Gio', 'MprisConstants', 'MprisUtils', 'console',
        `${source('MprisPlayer')}\n${source('MprisManager')}\nreturn MprisManager;`)(GLib, fakeGio, {},
        {getString: v => v?.unpack() ?? null, getInt64: () => null, getInt32: () => null},
        {warn: () => {}});

    const m = new Manager();
    let meta = {};
    const proxy = {
        get_cached_property: name => ({
            PlaybackStatus: new GLib.Variant('s', 'Paused'),
            Metadata: new GLib.Variant('a{sv}', meta),
        })[name] ?? null,
    };
    m._proxies.set(NAME, proxy);
    m._onPlayerChanged = name => changed.push([name, m.getPlayerInfo(name).artUrl]);

    const play = (path, art) => {
        meta = {'xesam:url': new GLib.Variant('s', `file://${path}`)};
        if (art) meta['mpris:artUrl'] = new GLib.Variant('s', art);
        return m.getPlayerInfo(NAME).artUrl;
    };
    // Answer queries one by one, including those each answer leads to.
    const settle = async () => {
        await tick();
        while (queries.some(q => !q.done)) {
            const q = queries.find(item => !item.done);
            q.done = true;
            q.answer();
            await tick();
        }
    };
    return {m, queries, changed, play, settle};
}

export function run({assertEqual: eq}) {
    return [
        ['unit: cover lookup is asynchronous, keeps the preference order and notifies once', async () => {
            const h = fixture(['/music/a/folder.jpg', '/music/a/cover.png']);
            eq(h.play('/music/a/1.flac'), null, 'first read does not wait for the disk');
            eq(h.play('/music/a/2.flac'), null, 'same folder while pending');
            eq(h.queries.length, 1, 'one lookup per folder');
            await h.settle();
            eq(h.queries.map(q => q.path.split('/').pop()).join(), 'cover.jpg,cover.png',
                'stops at the first preferred name');
            eq(h.changed.join(), `${NAME},file:///music/a/cover.png`);
            eq(h.play('/music/a/3.flac'), 'file:///music/a/cover.png');
            eq(h.m._instanceMetadata.get(NAME).artUrl, 'file:///music/a/cover.png');
            eq(h.queries.length, 2, 'cached per folder');
        }],
        ['unit: a folder without a cover is probed once and stays silent', async () => {
            const h = fixture();
            h.play('/music/none/1.flac');
            await h.settle();
            eq(h.queries.length, 8);
            eq(h.play('/music/none/2.flac'), null);
            eq(h.queries.length, 8);
            eq(h.changed.length, 0);
        }],
        ['unit: a late cover is not given to a track that is no longer current', async () => {
            for (const [next, art] of [['/music/b/1.flac'], ['/music/a/2.flac', 'https://example/art']]) {
                const h = fixture(['/music/a/cover.jpg']);
                h.play('/music/a/1.flac');
                await tick();
                h.play(next, art);
                await h.settle();
                eq(h.changed.length, 0);
                eq(h.play(next, art), art ?? null);
                eq(h.play('/music/a/1.flac'), 'file:///music/a/cover.jpg', 'folder answer is still cached');
            }
        }],
        ['unit: a late cover after removal or pause does not notify', async () => {
            for (const stop of [m => m._player.removePlayerSafe(NAME), m => m.pauseOperations()]) {
                const h = fixture(['/music/a/cover.jpg']);
                h.play('/music/a/1.flac');
                await tick();
                stop(h.m);
                await h.settle();
                eq(h.changed.length, 0);
            }
        }],
        ['unit: destroy cancels the lookup; the late answer touches nothing', async () => {
            const h = fixture(['/music/a/cover.png']);
            h.play('/music/a/1.flac');
            await tick();
            const player = h.m._player;
            h.m.destroy();
            eq(h.queries[0].cancellable.is_cancelled(), true);
            await h.settle();
            eq(h.queries.length, 1, 'no further names probed');
            eq(h.m._localArtCache.size + h.changed.length, 0);
            eq(player._coverScans.size, 0);
        }],
    ];
}
