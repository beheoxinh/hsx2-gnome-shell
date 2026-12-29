// The git emblems of the desktop and of Nautilus: both read the same
// repositories here and must come to the same states. And a repository must not
// get its own programs run by being shown.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MOD = 'modules/alienware-desktop-enable-gnome@hsx2coder';
imports.searchPath.unshift(`${GLib.get_current_dir()}/${MOD}/app`);
const {GitStatus, State, StatusMap, readStatus, safeConfig} = imports.gitStatus;
const {findGitPlace} = imports.gitPaths;
const Sync = await import(`file://${GLib.get_current_dir()}/${MOD}/nautilusSync.js`);

const {IGNORED, CLEAN, UNTRACKED, STAGED, MODIFIED, CONFLICT} = State;
const decode = bytes => new TextDecoder().decode(bytes);

function equal(actual, expected, what) {
    const [a, b] = [actual, expected].map(value => JSON.stringify(value));
    if (a !== b)
        throw new Error(`${what}: expected ${b}, got ${a}`);
}

const sleep = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

async function until(condition, what) {
    for (let i = 0; i < 800; i++) {
        if (condition())
            return;
        // eslint-disable-next-line no-await-in-loop
        await sleep(10);
    }
    throw new Error(`timed out: ${what}`);
}

// Runs a script in a new folder, with a git that knows no user settings
function folder(script) {
    const dir = GLib.dir_make_tmp('git-status-XXXXXX');
    sh(dir, script);
    return dir;
}

function sh(dir, script) {
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    });
    launcher.set_cwd(dir);
    const variables = {
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    };
    for (const [name, value] of Object.entries(variables))
        launcher.setenv(name, value, true);
    const process = launcher.spawnv(['sh', '-ec', script]);
    const [, output, errors] = process.communicate(null, null);
    if (!process.get_successful())
        throw new Error(`script failed: ${decode(errors.get_data())}`);
    return decode(output.get_data() ?? new Uint8Array());
}

const remove = dir => sh('/', `rm -rf '${dir}'`);

// Both sides use the settings of the user, so these are kept out of the test
async function withoutUserConfig(callback) {
    const names = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'];
    const old = names.map(name => GLib.getenv(name));
    names.forEach(name => GLib.getenv(name) ?? GLib.setenv(name, '/dev/null', true));
    try {
        return await callback();
    } finally {
        names.forEach((name, i) => old[i] === null ? GLib.unsetenv(name) : GLib.setenv(name, old[i], true));
    }
}

async function desktopStates(paths) {
    const states = [];
    for (const path of paths) {
        const place = findGitPlace(path);
        // eslint-disable-next-line no-await-in-loop
        const status = place && await readStatus(place.root, [place.path], null, null).catch(() => null);
        states.push(status?.get(place.path, place.isFolder) ?? null);
    }
    return states;
}

// The plugin as it gets installed, with tests/git-status.py asking it
function nautilus(args) {
    const plugin = Sync.PLUGINS.find(({id}) => id === 'git-emblems');
    const [file] = Gio.File.new_tmp('git-status-XXXXXX.py');
    file.replace_contents(new TextEncoder().encode(Sync.renderPlugin(Gio.File.new_for_path(MOD), plugin)),
        null, false, Gio.FileCreateFlags.NONE, null);
    try {
        const [, output, errors] = GLib.spawn_sync(null,
            ['python3', '-I', `${GLib.get_current_dir()}/tests/git-status.py`, file.get_path(), ...args],
            null, GLib.SpawnFlags.SEARCH_PATH, null);
        return JSON.parse(decode(output) || `"${decode(errors).slice(-400)}"`);
    } finally {
        file.delete(null);
    }
}

async function check(dir, expected) {
    const paths = Object.keys(expected).map(path => GLib.canonicalize_filename(path, dir));
    const named = states => Object.fromEntries(Object.keys(expected).map((path, i) => [path, states[i]]));
    await withoutUserConfig(async () => {
        equal(named(await desktopStates(paths)), expected, 'desktop');
        equal(named(nautilus(paths)), expected, 'Nautilus');
    });
}

const COMMIT = 'git init -q -b main . && git add -A && git commit -qm 1';

export default [
    ['the states of files and folders, the same on the desktop and in Nautilus', async () => {
        const dir = folder(`
            mkdir -p repo plain && cd repo
            mkdir -p clean/deep mod/deep staged del 'a -> b' build onlyign ren
            for f in clean/deep/f mod/deep/f staged/f del/f 'a -> b/x -> y' ren/old chmod top 'sp ace' '"q"' tab staged-then-changed; do echo "$f" > "$f"; done
            printf '*.log\nbuild/\n' > .gitignore
            ln -s clean link; ln -s nowhere broken
            ${COMMIT}
            echo x >> mod/deep/f; echo x > staged/new; git add staged/new; rm del/f; echo x >> 'a -> b/x -> y'
            git mv ren/old ren/new; chmod +x chmod; echo x >> '"q"'
            echo 1 >> staged-then-changed; git add staged-then-changed; echo 2 >> staged-then-changed
            mkdir -p un/deep un/build empty; echo > un/deep/f; echo > un/build/o; echo > un/x.log
            echo > build/o; echo > onlyign/x.log; echo > top.log; echo > new; ln -s clean newlink; echo > 'nëw ü'
            cd ..; ln -s repo to-repo; ln -s repo/mod to-mod; ln -s repo/top to-top; ln -s plain to-plain; ln -s nowhere to-nowhere; echo > plain/f`);
        try {
            await check(dir, {
                'repo': MODIFIED, 'repo/clean': CLEAN, 'repo/clean/deep': CLEAN, 'repo/clean/deep/f': CLEAN,
                'repo/mod': MODIFIED, 'repo/mod/deep': MODIFIED, 'repo/mod/deep/f': MODIFIED,
                'repo/staged': STAGED, 'repo/staged/new': STAGED, 'repo/staged/f': CLEAN, 'repo/del': MODIFIED,
                'repo/a -> b': MODIFIED, 'repo/a -> b/x -> y': MODIFIED,
                'repo/ren': STAGED, 'repo/ren/new': STAGED, 'repo/chmod': MODIFIED,
                'repo/top': CLEAN, 'repo/sp ace': CLEAN, 'repo/"q"': MODIFIED, 'repo/staged-then-changed': MODIFIED,
                'repo/un': UNTRACKED, 'repo/un/deep': UNTRACKED, 'repo/un/deep/f': UNTRACKED,
                'repo/un/build': null, 'repo/un/build/o': null, 'repo/un/x.log': null,
                'repo/build': null, 'repo/build/o': null, 'repo/onlyign': null, 'repo/onlyign/x.log': null,
                'repo/top.log': null, 'repo/empty': null, 'repo/new': UNTRACKED, 'repo/nëw ü': UNTRACKED,
                'repo/link': CLEAN, 'repo/broken': CLEAN, 'repo/newlink': UNTRACKED,
                'repo/.git': null, 'repo/.git/HEAD': null, 'repo/.gitignore': CLEAN,
                'to-repo': MODIFIED, 'to-mod': MODIFIED, 'to-top': CLEAN,
                'to-plain': null, 'to-nowhere': null, 'plain': null, 'plain/f': null, 'missing/f': null,
            });
        } finally {
            remove(dir);
        }
    }],
    ['conflicts, new repositories, worktrees, submodules and broken repositories', async () => {
        const dir = folder(`
            mkdir c && cd c && echo 1 > f && echo 1 > g && ${COMMIT}
            git checkout -qb other; echo 2 > f; git commit -qam 2; git checkout -q main; echo 3 > f; git commit -qam 3
            git merge other > /dev/null 2>&1 || true
            cd ..; mkdir fresh && git init -q fresh; mkdir files && git init -q files && echo > files/f
            mkdir part && git init -q part && echo > part/f && git -C part add f
            mkdir main && cd main && mkdir s && echo 1 > s/f && ${COMMIT} && git worktree add -q ../wt && cd .. && echo 2 > wt/s/f
            mkdir super && cd super && echo > f && mkdir sub && echo > sub/f && (cd sub && ${COMMIT}) && git init -q . && git add f 2> /dev/null
            printf '[submodule "sub"]\n\tpath = sub\n\turl = ../main\n' > .gitmodules
            git update-index --add --cacheinfo "160000,$(git -C sub rev-parse HEAD),sub"; git add .gitmodules; git commit -qm 1; echo 2 > sub/f
            mkdir -p broken/.git && echo > broken/f; mkdir nested && git init -q nested && echo > nested/f`);
        try {
            await check(dir, {
                'c': CONFLICT, 'c/f': CONFLICT, 'c/g': CLEAN,
                'fresh': CLEAN, 'files': UNTRACKED, 'files/f': UNTRACKED, 'part': STAGED, 'part/f': STAGED,
                'main': CLEAN, 'main/s': CLEAN, 'wt': MODIFIED, 'wt/s': MODIFIED, 'wt/s/f': MODIFIED, 'wt/.git': null,
                'super/f': CLEAN, 'super/sub': MODIFIED, 'super/sub/f': MODIFIED,
                'super/broken': null, 'super/broken/f': null, 'super/nested': UNTRACKED, 'super/nested/f': UNTRACKED,
            });
        } finally {
            remove(dir);
        }
    }],
    ['showing a repository runs none of its programs', async () => {
        const dir = folder(`
            mkdir evil odd partial; T="$PWD"
            cd evil; echo 1 > a.txt; echo 1 > b.bin; printf '*.txt filter=a=b\n*.bin filter=proc\n' > .gitattributes; ${COMMIT}
            git config core.fsmonitor "touch '$T/RAN-fsmonitor'; false"
            git config 'filter.a=b.clean' "touch '$T/RAN-clean'; cat"; git config 'filter.a=b.required' true
            printf '[filter "proc"]\n\tprocess = touch "%s/RAN-process"\n\trequired\n' "$T" > .git/more; git config include.path more
            git config pager.status "touch '$T/RAN-pager'; cat"; git config core.sshCommand "touch '$T/RAN-ssh'"
            mkdir -p .git/hooks; printf '#!/bin/sh\ntouch "%s/RAN-hook"\n' "$T" > .git/hooks/post-index-change; chmod +x .git/hooks/post-index-change
            cd ../odd; echo 1 > a.txt; printf '* filter=\\377\n' > .gitattributes; ${COMMIT}
            printf '[filter "\\377"]\n\tclean = touch "%s/RAN-odd"; cat\n' "$T" >> .git/config
            cd ../partial; mkdir s; echo 1 > s/f; ${COMMIT}
            git config core.repositoryFormatVersion 1; git config extensions.partialClone origin
            git config remote.origin.promisor true; git config remote.origin.url "ext::sh -c touch% $T/RAN-remote"; git config protocol.ext.allow always
            rm -f .git/objects/$(git rev-parse HEAD:s | sed 's#^..#&/#')
            cd ..; touch -d '1 minute ago' */a.txt evil/b.bin partial/s/f; rm -f RAN-*`);
        const ran = () => sh(dir, 'ls RAN-* 2> /dev/null || true');
        try {
            await check(dir, {'evil': CLEAN, 'evil/a.txt': CLEAN, 'evil/b.bin': CLEAN, 'odd': null, 'odd/a.txt': null});
            await withoutUserConfig(() => [desktopStates([`${dir}/partial/s`]), nautilus([`${dir}/partial/s`])][0]);
            equal(ran(), '', 'programs run');
            // the same repository does run them for a plain git status
            sh(dir, 'touch -d "2 minutes ago" evil/a.txt odd/a.txt; for repo in evil odd; do git -C $repo status > /dev/null 2>&1 || true; done');
            // the required process filter fails, so git stops before it writes the index
            sh(dir, 'git -C evil config --unset include.path; touch -d "3 minutes ago" evil/a.txt; git -C evil status > /dev/null 2>&1 || true');
            sh(dir, 'git -C partial ls-tree -r HEAD > /dev/null 2>&1 || true');
            equal(['fsmonitor', 'clean', 'process', 'hook', 'odd', 'remote'].map(name => ran().includes(`RAN-${name}`)),
                [true, true, true, true, true, true], 'the trap works');
        } finally {
            remove(dir);
        }
    }],
    ['the filters of the user stay in use', () => {
        const settings = [
            ['global', 'filter.lfs.clean\ngit-lfs clean -- %f'], ['global', 'filter.lfs.required\ntrue'], ['global', 'filter.own.required'],
            ['local', 'filter.lfs.clean\nevil'], ['worktree', 'filter.a.b.process\nevil\nevil'], ['local', 'filter.own.required\nfalse'],
        ];
        equal(safeConfig(settings.map(entry => `${entry.join('\0')}\0`).join('')), [
            ['core.fsmonitor', 'false'],
            ['filter.lfs.clean', 'git-lfs clean -- %f'], ['filter.lfs.smudge', ''], ['filter.lfs.process', ''], ['filter.lfs.required', 'true'],
            ['filter.a.b.clean', ''], ['filter.a.b.smudge', ''], ['filter.a.b.process', ''], ['filter.a.b.required', 'false'],
            ['filter.own.clean', ''], ['filter.own.smudge', ''], ['filter.own.process', ''], ['filter.own.required', 'true'],
        ], 'settings');
        equal(safeConfig(''), [['core.fsmonitor', 'false']], 'no filters');
    }],
    ['a renamed file and its old name are one entry', () => {
        const status = new StatusMap(['# branch.oid abc', '2 R. N... 100644 100644 100644 1 1 R100 d/new name', 'old/1 M. name', '! ign/', ''].join('\0'));
        equal([status.commit, status.get('d/new name', false), status.get('d', true), status.get('old', true), status.isIgnored('ign/x'), status.isIgnored('d')],
            ['abc', STAGED, STAGED, null, true, false], 'states');
        equal(status.folders, [], 'no folder to follow');
        equal(IGNORED < CLEAN, true, 'order');
    }],
    ['in a repository around the desktop, only what can change an icon is read', () => {
        const repo = {items: new Set([{place: {path: 'Desktop/a'}}, {place: {path: 'Desktop/dir'}}])};
        const cases = {
            'Desktop': true, 'Desktop/a': true, 'Desktop/dir/x': true, 'Desktop/b': false, 'other/x': false,
            '.gitignore': true, 'other/.gitignore': true, '.gitattributes': true, 'x.gitignore': false,
        };
        equal(Object.keys(cases).map(path => GitStatus._matters(repo, path)), Object.values(cases), 'desktop');
        equal(nautilus(['--matters', JSON.stringify([...repo.items].map(item => item.place.path)), ...Object.keys(cases)]),
            Object.values(cases), 'Nautilus');
    }],
    ['the desktop follows changes', () => withoutUserConfig(async () => {
        const dir = folder(`
            mkdir -p repo/a/b plain && cd repo && echo 1 > a/b/f && printf '*.log\n' > .gitignore && ${COMMIT} && cd .. && ln -s repo/a link && echo > file`);
        const items = ['repo', 'plain', 'link', 'file'].map(name => {
            const file = Gio.File.new_for_path(`${dir}/${name}`);
            return {uri: file.get_uri(), file};
        });
        const events = [];
        const git = new GitStatus(() => events.push(1));
        const states = () => items.map(({uri}) => git.getState(uri));
        const becomes = (expected, what) => until(() => JSON.stringify(states()) === JSON.stringify(expected), `${what}, is ${JSON.stringify(states())}`);
        try {
            git.sync(items);
            equal(states(), [null, null, null, null], 'unknown at first');
            await becomes([CLEAN, null, CLEAN, null], 'first look');
            equal(events.length, 1, 'one call for one reading');
            sh(dir, 'echo 2 >> repo/a/b/f');
            await becomes([MODIFIED, null, MODIFIED, null], 'a change deep inside');
            sh(dir, 'git -C repo add -A');
            await becomes([STAGED, null, STAGED, null], 'git add');
            sh(dir, 'git -C repo commit -qm 2');
            await becomes([CLEAN, null, CLEAN, null], 'git commit');
            sh(dir, 'mkdir repo/n');
            await sleep(1500);
            equal(states(), [CLEAN, null, CLEAN, null], 'an empty folder is nothing');
            sh(dir, 'echo > repo/n/f');
            await becomes([UNTRACKED, null, CLEAN, null], 'a file in a new folder');
            sh(dir, 'rm -r repo/n');
            await becomes([CLEAN, null, CLEAN, null], 'and it is gone');
            sh(dir, 'cd plain && echo > f && git init -q .');
            await becomes([CLEAN, UNTRACKED, CLEAN, null], 'git init');
            sh(dir, 'rm -rf plain/.git');
            await becomes([CLEAN, null, CLEAN, null], 'no repository any more');
            sh(dir, 'rm link && ln -s plain link');
            git.sync(items);
            equal(states(), [CLEAN, null, null, null], 'a link that points elsewhere');
            await sleep(1500);
            const [repo] = git._repos.values();
            sh(dir, 'echo > repo/x.log');
            await sleep(500);
            const readings = repo.restUntil;
            sh(dir, 'echo >> repo/x.log; echo >> repo/x.log');
            await sleep(1800);
            equal(repo.restUntil === readings || repo.status.isIgnored('x.log'), true, 'ignored files are known');
            const settled = repo.restUntil;
            sh(dir, 'echo >> repo/x.log');
            await sleep(1500);
            equal(repo.restUntil === settled, true, 'a change of an ignored file asks nothing');
            git.sync([]);
            equal([git._repos.size, repo.monitors.size, repo.timer, git.getState(items[0].uri)], [0, 0, 0, null], 'nothing is left');
        } finally {
            git.destroy();
            remove(dir);
        }
    })],
];
