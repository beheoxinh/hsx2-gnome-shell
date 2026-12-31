// Headless unit tests: a Gio.File names a path, but its open stream still
// refers to the original file when another process replaces the directory entry.
import GLib from 'gi://GLib';

function desktopWrite(Gio) {
    const path = 'modules/alienware-desktop-enable-gnome@hsx2coder/app/desktopIconsUtil.js';
    const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/${path}`);
    const src = new TextDecoder().decode(bytes);
    const start = src.indexOf('function writeTextFileToDesktop(');
    const end = src.indexOf('\n}\n', start);
    if (start < 0 || end < 0)
        throw new Error('Cannot locate writeTextFileToDesktop');
    const fakeGLib = {
        UserDirectory: {DIRECTORY_DESKTOP: 0},
        get_user_special_dir: () => '/fake/Desktop',
        build_filenamev: parts => parts.join('/'),
        mkdir_with_parents: () => 0,
    };
    return new Function('Gio', 'GLib', 'print', `${src.slice(start, end + 2)}\nreturn writeTextFileToDesktop;`)(
        Gio, fakeGLib, () => {});
}

export function run({assertEqual}) {
    return ['write_all', 'close'].map(failure => [
        `unit: ${failure} failure must not delete the replacement at the same desktop path`, () => {
            const original = 'l1:100';
            const replacement = 'l1:101';
            let atPath = null;
            let closes = 0;
            const info = id => ({get_attribute_string: key => key === 'id::file' ? id : null});
            function replaceAndFail() {
                atPath = replacement;
                throw new Error(`I/O error in ${failure}`);
            }
            const candidate = {
                get_path: () => '/fake/Desktop/note.txt',
                query_info: () => info(atPath),
                create() {
                    atPath = original;
                    return {
                        query_info: () => info(original),
                        write_all(bytes) {
                            if (failure === 'write_all')
                                replaceAndFail();
                            return [true, bytes.length];
                        },
                        close() {
                            closes++;
                            if (failure === 'close')
                                replaceAndFail();
                            return true;
                        },
                    };
                },
                delete() { atPath = null; return true; },
            };
            const write = desktopWrite({
                File: {new_for_path: () => candidate}, FileCreateFlags: {NONE: 0},
                FileQueryInfoFlags: {NONE: 0, NOFOLLOW_SYMLINKS: 1},
                FILE_ATTRIBUTE_ID_FILE: 'id::file', IOErrorEnum: {EXISTS: 17},
            });
            write('dragged text', 'note.txt', null);
            assertEqual(closes, 1, 'the original stream must be closed exactly once');
            assertEqual(atPath, replacement, `cleanup after ${failure} deleted the replacement`);
        },
    ]);
}
