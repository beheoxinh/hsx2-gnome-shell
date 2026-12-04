/**
 * Preferences for the system proxy: the "System Proxy" group on the Quick
 * Settings page (install check, the feature switch, the gear) and the
 * configuration dialog the gear opens (servers, routing, DNS, advanced).
 *
 * The dialog only writes GSettings and the keyring. The shell's toggle sees
 * the change and re-applies a running proxy, so there is a single place that
 * re-applies settings. The Connection row starts and stops the service like
 * the tile does; the tile follows through systemd.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    DEFAULT_PORTS, DNS_PRESETS, LOG_LEVELS, MIN_SING_BOX, PROFILE_TYPES, UDP_MODES,
    activeProfile, buildPayload, describeProfile, installState, isUsable, isValidHost, newProfileId,
    parseBypass, parseProfiles, profileLabel, proxyIcon, singBoxVersion, validateDohUrl,
    validateProfile, versionAtLeast,
} from './common.js';
import {clearPassword, lookupPassword, storePassword} from './secrets.js';
import {checkServer, runHelper, runInstaller, runUninstaller, testProfile} from './helperClient.js';

const INSTALL_TEXT = {
    'no-singbox': {
        title: 'sing-box is not installed',
        subtitle: 'The proxy needs sing-box. Install gets it from your distribution or the official sing-box repository and sets up the proxy service.',
        button: 'Install',
    },
    'too-old': {
        title: 'sing-box is too old',
        subtitle: `sing-box %s is installed; the proxy needs ${MIN_SING_BOX} or newer. Update installs a current one.`,
        button: 'Update',
    },
    'no-helper': {
        title: 'Proxy service is not set up',
        subtitle: 'sing-box %s is installed. Set Up adds the proxy service and lets you turn it on without a password.',
        button: 'Set Up',
    },
    'outdated': {
        title: 'Proxy service is out of date',
        subtitle: 'Update installs the version shipped with this extension.',
        button: 'Update',
    },
};

function toast(widget, title) {
    const root = widget.get_root?.();
    const t = new Adw.Toast({title, timeout: 4});
    if (widget instanceof Adw.PreferencesDialog)
        widget.add_toast(t);
    else
        root?.add_toast?.(t);
}

function stringList(items) {
    return Gtk.StringList.new(items);
}

/** Two-way bind a string key holding one of `ids` to a ComboRow. */
function bindChoice(settings, key, row, ids, onChange = () => {}) {
    const load = () => {
        const i = ids.indexOf(settings.get_string(key));
        row.selected = i < 0 ? 0 : i;
        onChange(ids[row.selected]);
    };
    load();
    const id = settings.connect(`changed::${key}`, load);
    row.connect('notify::selected', () => {
        const value = ids[row.selected];
        if (value && settings.get_string(key) !== value)
            settings.set_string(key, value);
    });
    row.connect('destroy', () => settings.disconnect(id));
}

async function isServiceActive() {
    try {
        const proc = Gio.Subprocess.new(['systemctl', 'is-active', 'alienware-proxy.service'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        const [out] = await proc.communicate_utf8_async(null, null);
        return (out ?? '').trim();
    } catch (_) {
        return 'unknown';
    }
}

function saveProfiles(settings, profiles) {
    settings.set_string('proxy-profiles', JSON.stringify(profiles));
}

// ── Quick Settings page group ────────────────────────────────────────────

/**
 * @param {Gio.Settings} settings gnome-customizer-manager settings
 * @param {{openDialog?: boolean}} [opts] open the gear dialog once shown
 *   (deep link from the toggle's "Proxy Settings" item)
 */
export function buildProxyGroup(settings, {openDialog = false} = {}) {
    const group = new Adw.PreferencesGroup({
        title: 'System Proxy',
        description: 'Send all traffic of this computer through an HTTP, HTTPS or SOCKS5 proxy, ' +
            'using sing-box in TUN mode. Tailscale and the local network keep working.',
    });

    // install state banner: hidden once everything is in place
    const installRow = new Adw.ActionRow({use_markup: false});
    const installIcon = new Gtk.Image({icon_name: 'dialog-warning-symbolic', css_classes: ['warning']});
    installRow.add_prefix(installIcon);
    const installButton = new Gtk.Button({valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
    installRow.add_suffix(installButton);
    group.add(installRow);

    // this switch only adds the tile; connecting is the row below or the tile
    const mainRow = new Adw.ActionRow({
        title: 'Show in Quick Settings',
        subtitle: 'Adds a Proxy tile to turn the proxy on and off from the top bar',
    });
    mainRow.add_prefix(new Gtk.Image({gicon: proxyIcon()}));
    const toggle = new Gtk.Switch({valign: Gtk.Align.CENTER});
    const gear = new Gtk.Button({
        icon_name: 'emblem-system-symbolic',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
        tooltip_text: 'Configure sing-box proxy…',
    });
    mainRow.add_suffix(gear);
    mainRow.add_suffix(toggle);
    mainRow.activatable_widget = toggle;
    group.add(mainRow);
    settings.bind('quick-settings-proxy', toggle, 'active', Gio.SettingsBindFlags.DEFAULT);

    const connRow = new Adw.ActionRow({title: 'Connection'});
    connRow.add_prefix(new Gtk.Image({icon_name: 'network-transmit-receive-symbolic'}));
    const connButton = new Gtk.Button({valign: Gtk.Align.CENTER});
    connRow.add_suffix(connButton);
    group.add(connRow);

    let state = null;
    let version = null;
    let busy = false;
    let connBusy = null;    // 'start' | 'stop' while pkexec runs
    let service = 'unknown';
    let refreshSerial = 0;

    const showConnection = () => {
        const {active} = activeProfile(settings);
        const on = service === 'active' || service === 'activating' || service === 'reloading';
        let subtitle;
        if (connBusy === 'check')
            subtitle = 'Checking server…';
        else if (connBusy === 'start' || (!connBusy && service === 'activating'))
            subtitle = 'Connecting…';
        else if (connBusy === 'stop')
            subtitle = 'Disconnecting…';
        else if (on)
            subtitle = `Connected · ${active ? `${profileLabel(active)} (${describeProfile(active)})` : ''}`;
        else if (service === 'failed')
            subtitle = 'Failed · journalctl -u alienware-proxy';
        else
            subtitle = active ? `Not connected · ${profileLabel(active)}` : 'Not connected · add a server with the gear';
        connRow.subtitle = `${subtitle} · sing-box ${version || ''}`.trim();

        connButton.label = on ? 'Disconnect' : 'Connect';
        // add/remove: assigning css_classes would drop GTK's own text-button
        connButton.remove_css_class(on ? 'suggested-action' : 'destructive-action');
        connButton.add_css_class(on ? 'destructive-action' : 'suggested-action');
        connButton.sensitive = !connBusy;
    };

    const refresh = async () => {
        const serial = ++refreshSerial;
        state = installState();
        if (state !== 'no-singbox' && version === null)
            version = singBoxVersion();
        if (state !== 'no-singbox' && !versionAtLeast(version))
            state = 'too-old';
        // an outdated helper still works: the proxy keeps its on/off switch
        // and the banner offers the update
        const usable = isUsable(state);
        // the feature cannot be on without sing-box and the service behind it
        if (!usable && settings.get_boolean('quick-settings-proxy'))
            settings.set_boolean('quick-settings-proxy', false);
        toggle.sensitive = usable;
        gear.sensitive = usable;
        connRow.visible = usable;

        installRow.visible = state !== 'ready';
        if (state !== 'ready') {
            const text = INSTALL_TEXT[state];
            installRow.title = text.title;
            installRow.subtitle = text.subtitle.replace('%s', version ?? '');
            installButton.label = busy ? 'Working…' : text.button;
            installButton.sensitive = !busy;
            if (!usable)
                return;
        }

        showConnection();
        const now = await isServiceActive();
        if (serial !== refreshSerial)
            return;  // a newer refresh already ran
        service = now;
        showConnection();
    };

    connButton.connect('clicked', async () => {
        // a second click while the keyring lookup is pending would start a
        // second helper run
        if (connBusy)
            return;
        const on = service === 'active' || service === 'activating' || service === 'reloading';
        const command = on ? 'stop' : 'start';
        let payload = null;
        if (command === 'start') {
            const {active} = activeProfile(settings);
            if (!active) {
                toast(group, 'Add a proxy server first');
                openProxyDialog(group, settings, refresh);
                return;
            }
            connBusy = 'check';
            const password = active.username ? await lookupPassword(active.id) : '';
            if (password === null) {
                connBusy = null;
                toast(group, 'Cannot read the proxy password from the keyring');
                return;
            }
            payload = buildPayload(settings, active, password);
        }
        connBusy = command === 'start' ? 'check' : command;
        showConnection();
        try {
            if (command === 'start') {
                // a dead server or a wrong password would cut the network
                const problem = await checkServer(activeProfile(settings).active, payload.server.password);
                if (problem) {
                    toast(group, `Not connected: the server does not answer (${problem})`);
                    return;
                }
                connBusy = command;
                showConnection();
            }
            await runHelper(command, payload);
            toast(group, command === 'start' ? 'Proxy connected' : 'Proxy disconnected');
        } catch (e) {
            if (!e.cancelled) {
                const what = command === 'start' ? 'Cannot connect' : 'Cannot disconnect';
                toast(group, `${what}: ${e.detail?.split('\n').pop() || e.message}`);
            }
        } finally {
            connBusy = null;
            refresh();
        }
    });

    installButton.connect('clicked', async () => {
        busy = true;
        refresh();
        try {
            await runInstaller();
            version = null;
            toast(group, 'Proxy service installed');
            // the user clicked Install to use the feature: turn the toggle on
            if (installState() === 'ready')
                settings.set_boolean('quick-settings-proxy', true);
        } catch (e) {
            if (!e.cancelled)
                toast(group, `Install failed: ${e.detail?.split('\n').pop() || e.message}`);
        } finally {
            busy = false;
            refresh();
        }
    });

    gear.connect('clicked', () => openProxyDialog(group, settings, refresh));

    const ids = [
        settings.connect('changed::quick-settings-proxy', () => refresh()),
        settings.connect('changed::proxy-active-profile', () => refresh()),
        settings.connect('changed::proxy-profiles', () => showConnection()),
    ];
    group.connect('destroy', () => ids.forEach(id => settings.disconnect(id)));

    // re-check when the window comes back: sing-box may have been installed
    // or removed from a terminal meanwhile; a few stat()s, no process
    let rootId = 0;
    let root = null;
    group.connect('map', () => {
        refresh();
        root = group.get_root();
        if (root && !rootId)
            rootId = root.connect('notify::is-active', () => root.is_active && refresh());
        if (openDialog) {
            openDialog = false;
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                if (isUsable(state))
                    openProxyDialog(group, settings, refresh);
                return GLib.SOURCE_REMOVE;
            });
        }
    });
    group.connect('unrealize', () => {
        if (rootId)
            root?.disconnect(rootId);
        rootId = 0;
        root = null;
    });

    refresh();
    return group;
}

// ── configuration dialog ─────────────────────────────────────────────────

export function openProxyDialog(parent, settings, onClosed) {
    const dialog = new Adw.PreferencesDialog({
        title: 'Proxy (sing-box)',
        search_enabled: false,
        content_width: 640,
        content_height: 680,
    });
    dialog.add(buildServersPage(dialog, settings));
    dialog.add(buildRoutingPage(settings));
    dialog.add(buildAdvancedPage(dialog, settings));
    dialog.connect('closed', () => onClosed?.());
    dialog.present(parent);
}

function buildServersPage(dialog, settings) {
    const page = new Adw.PreferencesPage({title: 'Servers', icon_name: 'network-server-symbolic'});

    const list = new Adw.PreferencesGroup({
        title: 'Proxy servers',
        description: 'The checked server is used when the proxy is on. Switching servers while it runs takes effect at once.',
    });
    page.add(list);

    const addGroup = new Adw.PreferencesGroup();
    const addRow = new Adw.ButtonRow({title: 'Add Server', start_icon_name: 'list-add-symbolic'});
    addRow.connect('activated', () => openProfileEditor(dialog, settings, null));
    addGroup.add(addRow);
    page.add(addGroup);

    const testGroup = new Adw.PreferencesGroup({title: 'Check'});
    const testRow = new Adw.ActionRow({
        title: 'Test the checked server',
        subtitle: 'Connects through it directly, without turning the proxy on',
    });
    const testButton = new Gtk.Button({label: 'Test', valign: Gtk.Align.CENTER});
    testRow.add_suffix(testButton);
    testGroup.add(testRow);
    page.add(testGroup);

    testButton.connect('clicked', async () => {
        const {active} = activeProfile(settings);
        if (!active) {
            testRow.subtitle = 'Add a server first';
            return;
        }
        testButton.sensitive = false;
        testRow.subtitle = `Testing ${describeProfile(active)}…`;
        try {
            const password = active.username ? await lookupPassword(active.id) : '';
            if (password === null)
                throw new Error('cannot read the password from the keyring');
            const {ip, ms} = await testProfile(active, password);
            testRow.subtitle = `Works · ${ms} ms · exit IP ${ip}`;
        } catch (e) {
            testRow.subtitle = `Failed: ${e.message}`;
        } finally {
            testButton.sensitive = true;
        }
    });

    let rows = [];
    const rebuild = () => {
        rows.forEach(r => list.remove(r));
        rows = [];
        const {profiles, active} = activeProfile(settings);
        if (profiles.length === 0) {
            const empty = new Adw.ActionRow({
                title: 'No server yet',
                subtitle: 'Add the HTTP or SOCKS5 proxy you were given',
            });
            empty.add_css_class('dim-label');
            list.add(empty);
            rows.push(empty);
            return;
        }
        let radioGroup = null;
        for (const p of profiles) {
            const row = new Adw.ActionRow({
                title: GLib.markup_escape_text(profileLabel(p), -1),
                subtitle: GLib.markup_escape_text(
                    `${describeProfile(p)}${p.username ? ` · ${p.username}` : ''}`, -1),
                activatable: true,
            });
            const radio = new Gtk.CheckButton({valign: Gtk.Align.CENTER, active: p.id === active?.id});
            if (radioGroup)
                radio.set_group(radioGroup);
            else
                radioGroup = radio;
            radio.connect('toggled', () => {
                if (radio.active && settings.get_string('proxy-active-profile') !== p.id)
                    settings.set_string('proxy-active-profile', p.id);
            });
            row.add_prefix(radio);

            const edit = new Gtk.Button({icon_name: 'document-edit-symbolic', valign: Gtk.Align.CENTER,
                css_classes: ['flat'], tooltip_text: 'Edit'});
            edit.connect('clicked', () => openProfileEditor(dialog, settings, p));
            const del = new Gtk.Button({icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER,
                css_classes: ['flat'], tooltip_text: 'Remove'});
            del.connect('clicked', () => confirmDelete(dialog, settings, p));
            row.add_suffix(edit);
            row.add_suffix(del);
            row.connect('activated', () => openProfileEditor(dialog, settings, p));
            list.add(row);
            rows.push(row);
        }
    };

    const ids = [
        settings.connect('changed::proxy-profiles', rebuild),
        settings.connect('changed::proxy-active-profile', rebuild),
    ];
    page.connect('destroy', () => ids.forEach(id => settings.disconnect(id)));
    rebuild();
    return page;
}

function confirmDelete(dialog, settings, profile) {
    const alert = new Adw.AlertDialog({
        heading: 'Remove this server?',
        body: `${profileLabel(profile)} and its saved password will be removed.`,
    });
    alert.add_response('cancel', 'Cancel');
    alert.add_response('remove', 'Remove');
    alert.set_response_appearance('remove', Adw.ResponseAppearance.DESTRUCTIVE);
    alert.connect('response', (_a, response) => {
        if (response !== 'remove')
            return;
        const profiles = parseProfiles(settings.get_string('proxy-profiles'))
            .filter(p => p.id !== profile.id);
        if (settings.get_string('proxy-active-profile') === profile.id)
            settings.set_string('proxy-active-profile', profiles[0]?.id ?? '');
        saveProfiles(settings, profiles);
        clearPassword(profile.id);
    });
    alert.present(dialog);
}

/** Add (profile null) or edit a server, as a subpage of the dialog. */
function openProfileEditor(dialog, settings, profile) {
    const editing = !!profile;
    const draft = profile ? {...profile} : {
        id: newProfileId(), name: '', type: 'socks5', host: '', port: DEFAULT_PORTS.socks5,
        username: '', insecure: false, updated: 0,
    };

    const prefsPage = new Adw.PreferencesPage();
    const group = new Adw.PreferencesGroup();
    prefsPage.add(group);

    const name = new Adw.EntryRow({title: 'Name (optional)', text: draft.name});
    const type = new Adw.ComboRow({title: 'Type', model: stringList(PROFILE_TYPES.map(t => t.label))});
    type.selected = Math.max(0, PROFILE_TYPES.findIndex(t => t.id === draft.type));
    const host = new Adw.EntryRow({title: 'Server (host name or IP)', text: draft.host});
    const port = Adw.SpinRow.new_with_range(1, 65535, 1);
    port.title = 'Port';
    port.value = draft.port;
    group.add(name);
    group.add(type);
    group.add(host);
    group.add(port);

    const auth = new Adw.PreferencesGroup({
        title: 'Sign-in',
        description: 'Leave empty when the proxy needs no user name. The password is kept in the login keyring.',
    });
    prefsPage.add(auth);
    const user = new Adw.EntryRow({title: 'User name', text: draft.username});
    const pass = new Adw.PasswordEntryRow({title: 'Password'});
    auth.add(user);
    auth.add(pass);

    const tlsGroup = new Adw.PreferencesGroup({title: 'TLS'});
    const insecure = new Adw.SwitchRow({
        title: 'Skip certificate check',
        subtitle: 'Only for a proxy with a self-signed certificate',
        active: draft.insecure,
    });
    tlsGroup.add(insecure);
    prefsPage.add(tlsGroup);

    const actions = new Adw.PreferencesGroup();
    const status = new Adw.ActionRow({title: '', subtitle: ''});
    status.visible = false;
    const testButton = new Gtk.Button({label: 'Test', valign: Gtk.Align.CENTER});
    const saveButton = new Gtk.Button({label: editing ? 'Save' : 'Add', valign: Gtk.Align.CENTER,
        css_classes: ['suggested-action']});
    const buttons = new Gtk.Box({spacing: 12, halign: Gtk.Align.END, margin_top: 6});
    buttons.append(testButton);
    buttons.append(saveButton);
    actions.add(status);
    prefsPage.add(actions);
    actions.add(buttons);

    let passwordTouched = false;
    let loadedPassword = '';
    if (editing && draft.username) {
        lookupPassword(draft.id).then(pw => {
            // null: keyring unreadable; leave the field (and the stored
            // password) alone rather than show it as empty
            if (pw !== null && !passwordTouched) {
                loadedPassword = pw;
                pass.text = pw;
                passwordTouched = false;
            }
        });
    }
    pass.connect('changed', () => {
        passwordTouched = true;
    });

    const typeId = () => PROFILE_TYPES[type.selected]?.id ?? 'socks5';
    let lastType = typeId();
    type.connect('notify::selected', () => {
        // follow the type's usual port unless the user typed their own
        if (port.value === DEFAULT_PORTS[lastType])
            port.value = DEFAULT_PORTS[typeId()];
        lastType = typeId();
        tlsGroup.visible = typeId() === 'https';
    });
    tlsGroup.visible = typeId() === 'https';

    const showStatus = (text, error) => {
        status.visible = true;
        status.title = GLib.markup_escape_text(text, -1);
        status.title_lines = 3;
        if (error)
            status.add_css_class('error');
        else
            status.remove_css_class('error');
    };

    const collect = () => {
        const p = {
            ...draft,
            name: name.text.trim(),
            type: typeId(),
            host: host.text.trim().replace(/^\[(.*)\]$/, '$1'),
            port: Math.round(port.value),
            username: user.text.trim(),
            insecure: typeId() === 'https' && insecure.active,
        };
        // a pasted "socks5://user@host:port" fills the fields it names
        const pasted = /^(https?|socks5h?):\/\/(?:([^@/]*)@)?([^/:]+|\[[^\]]+\])(?::(\d+))?\/?$/i.exec(p.host);
        if (pasted) {
            const [, scheme, cred, h, prt] = pasted;
            p.type = scheme.toLowerCase().startsWith('socks') ? 'socks5' : scheme.toLowerCase();
            p.host = h.replace(/^\[(.*)\]$/, '$1');
            if (prt)
                p.port = Number(prt);
            if (cred && !p.username)
                p.username = decodeURIComponent(cred.split(':')[0]);
        }
        host.remove_css_class('error');
        const error = validateProfile(p);
        if (error && !isValidHost(p.host))
            host.add_css_class('error');
        return {p, error};
    };

    testButton.connect('clicked', async () => {
        const {p, error} = collect();
        if (error) {
            showStatus(error, true);
            return;
        }
        testButton.sensitive = false;
        showStatus(`Testing ${describeProfile(p)}…`, false);
        try {
            const {ip, ms} = await testProfile(p, pass.text);
            showStatus(`Works · ${ms} ms · exit IP ${ip}`, false);
        } catch (e) {
            showStatus(`Failed: ${e.message}`, true);
        } finally {
            testButton.sensitive = true;
        }
    });

    saveButton.connect('clicked', async () => {
        const {p, error} = collect();
        if (error) {
            showStatus(error, true);
            return;
        }
        saveButton.sensitive = false;
        try {
            const password = p.username ? pass.text : '';
            if (!p.username || passwordTouched || password !== loadedPassword)
                await storePassword(p.id, profileLabel(p), password);
        } catch (e) {
            showStatus(`Cannot save the password in the keyring: ${e.message}`, true);
            saveButton.sensitive = true;
            return;
        }
        // bumped on every save so a running proxy picks up a new password,
        // which GSettings never sees
        p.updated = Date.now();
        const profiles = parseProfiles(settings.get_string('proxy-profiles'));
        const i = profiles.findIndex(x => x.id === p.id);
        if (i < 0)
            profiles.push(p);
        else
            profiles[i] = p;
        saveProfiles(settings, profiles);
        if (!settings.get_string('proxy-active-profile') || profiles.length === 1)
            settings.set_string('proxy-active-profile', p.id);
        dialog.pop_subpage();
        dialog.add_toast(new Adw.Toast({title: editing ? 'Server saved' : 'Server added', timeout: 3}));
    });

    const view = new Adw.ToolbarView();
    view.add_top_bar(new Adw.HeaderBar());
    view.set_content(prefsPage);
    dialog.push_subpage(new Adw.NavigationPage({
        title: editing ? profileLabel(profile) : 'Add Server',
        child: view,
    }));
}

function buildRoutingPage(settings) {
    const page = new Adw.PreferencesPage({title: 'Routing', icon_name: 'network-workgroup-symbolic'});

    // direct list
    const direct = new Adw.PreferencesGroup({
        title: 'Go direct',
        description: 'These skip the proxy. A domain also covers its subdomains (example.com matches www.example.com).',
    });
    page.add(direct);
    const lan = new Adw.SwitchRow({
        title: 'Local network',
        subtitle: 'Printers, NAS, router: 10.x, 172.16-31.x, 192.168.x and other private addresses',
    });
    settings.bind('proxy-bypass-lan', lan, 'active', Gio.SettingsBindFlags.DEFAULT);
    direct.add(lan);

    const add = new Adw.EntryRow({
        title: 'Add domain or IP range (e.g. vn, bank.com, 203.0.113.0/24)',
        show_apply_button: true,
    });
    direct.add(add);
    let entryRows = [];
    const rebuild = () => {
        entryRows.forEach(r => direct.remove(r));
        entryRows = [];
        for (const entry of settings.get_strv('proxy-bypass')) {
            const row = new Adw.ActionRow({title: GLib.markup_escape_text(entry, -1)});
            const remove = new Gtk.Button({icon_name: 'edit-delete-symbolic', valign: Gtk.Align.CENTER,
                css_classes: ['flat'], tooltip_text: 'Remove'});
            remove.connect('clicked', () => settings.set_strv('proxy-bypass',
                settings.get_strv('proxy-bypass').filter(e => e !== entry)));
            row.add_suffix(remove);
            direct.add(row);
            entryRows.push(row);
        }
    };
    add.connect('apply', () => {
        const {entries, invalid} = parseBypass(add.text.split(/[\s,;]+/));
        add.remove_css_class('error');
        if (invalid.length) {
            add.add_css_class('error');
            add.title = `Not a domain or IP range: ${invalid.join(', ')}`;
            return;
        }
        add.title = 'Add domain or IP range (e.g. vn, bank.com, 203.0.113.0/24)';
        const merged = parseBypass([...settings.get_strv('proxy-bypass'), ...entries]).entries;
        settings.set_strv('proxy-bypass', merged);
        add.text = '';
    });
    const bypassId = settings.connect('changed::proxy-bypass', rebuild);
    page.connect('destroy', () => settings.disconnect(bypassId));
    rebuild();

    // traffic
    const traffic = new Adw.PreferencesGroup({title: 'Traffic'});
    page.add(traffic);
    const udp = new Adw.ComboRow({title: 'UDP', model: stringList(UDP_MODES.map(m => m.label))});
    bindChoice(settings, 'proxy-udp', udp, UDP_MODES.map(m => m.id),
        id => (udp.subtitle = UDP_MODES.find(m => m.id === id)?.hint ?? ''));
    traffic.add(udp);
    const ipv6 = new Adw.SwitchRow({
        title: 'IPv6 through the proxy',
        subtitle: 'Off: IPv6 is refused so apps use IPv4 and nothing leaks around the proxy. Turn on only if the proxy server has IPv6.',
    });
    settings.bind('proxy-ipv6', ipv6, 'active', Gio.SettingsBindFlags.DEFAULT);
    traffic.add(ipv6);

    // DNS
    const dns = new Adw.PreferencesGroup({
        title: 'DNS',
        description: 'While the proxy is on, DNS goes encrypted (DNS over HTTPS) through the proxy, ' +
            'so neither your network nor your ISP sees the names you look up. Your own resolver (AdGuard Home, dnsmasq…) stays the system resolver. ' +
            '"Go direct" domains are looked up by the network\'s own DNS server.',
    });
    page.add(dns);
    const preset = new Adw.ComboRow({title: 'DNS server', model: stringList(DNS_PRESETS.map(d => d.label))});
    const custom = new Adw.EntryRow({
        title: 'DoH URL (https://…/dns-query)',
        text: settings.get_string('proxy-dns-custom'),
        show_apply_button: true,
    });
    bindChoice(settings, 'proxy-dns', preset, DNS_PRESETS.map(d => d.id),
        id => (custom.visible = id === 'custom'));
    custom.connect('apply', () => {
        const error = validateDohUrl(custom.text);
        custom.remove_css_class('error');
        if (error) {
            custom.add_css_class('error');
            custom.title = error;
            return;
        }
        custom.title = 'DoH URL (https://…/dns-query)';
        settings.set_string('proxy-dns-custom', custom.text.trim());
    });
    dns.add(preset);
    dns.add(custom);
    return page;
}

function buildAdvancedPage(dialog, settings) {
    const page = new Adw.PreferencesPage({title: 'Advanced', icon_name: 'preferences-other-symbolic'});

    const ui = new Adw.PreferencesGroup({title: 'Top bar'});
    page.add(ui);
    const icon = new Adw.SwitchRow({title: 'Show an icon while the proxy is on'});
    settings.bind('proxy-show-indicator', icon, 'active', Gio.SettingsBindFlags.DEFAULT);
    ui.add(icon);

    const logs = new Adw.PreferencesGroup({title: 'Logs'});
    page.add(logs);
    const level = new Adw.ComboRow({
        title: 'Log level',
        subtitle: 'Read with: journalctl -u alienware-proxy -f',
        model: stringList(LOG_LEVELS.map(l => l[0].toUpperCase() + l.slice(1))),
    });
    bindChoice(settings, 'proxy-log-level', level, LOG_LEVELS);
    logs.add(level);

    const service = new Adw.PreferencesGroup({
        title: 'Service',
        description: 'The proxy runs as alienware-proxy.service under the sing-box user. ' +
            'It stays on across lock, logout and reboot until you turn it off.',
    });
    page.add(service);
    const reinstall = new Adw.ActionRow({
        title: 'Reinstall service',
        subtitle: 'Puts the helper, service and permission files back',
    });
    const reinstallButton = new Gtk.Button({label: 'Reinstall', valign: Gtk.Align.CENTER});
    reinstall.add_suffix(reinstallButton);
    service.add(reinstall);
    reinstallButton.connect('clicked', async () => {
        reinstallButton.sensitive = false;
        try {
            await runInstaller();
            dialog.add_toast(new Adw.Toast({title: 'Proxy service reinstalled', timeout: 3}));
        } catch (e) {
            if (!e.cancelled)
                dialog.add_toast(new Adw.Toast({title: `Failed: ${e.message}`, timeout: 5}));
        } finally {
            reinstallButton.sensitive = true;
        }
    });

    const remove = new Adw.ActionRow({
        title: 'Remove proxy service',
        subtitle: 'Turns the proxy off and removes everything Set Up added. sing-box stays installed.',
    });
    const removeButton = new Gtk.Button({label: 'Remove', valign: Gtk.Align.CENTER,
        css_classes: ['destructive-action']});
    remove.add_suffix(removeButton);
    service.add(remove);
    removeButton.connect('clicked', () => {
        const alert = new Adw.AlertDialog({
            heading: 'Remove the proxy service?',
            body: 'The proxy is turned off. Your servers and settings are kept.',
        });
        alert.add_response('cancel', 'Cancel');
        alert.add_response('remove', 'Remove');
        alert.set_response_appearance('remove', Adw.ResponseAppearance.DESTRUCTIVE);
        alert.connect('response', async (_a, response) => {
            if (response !== 'remove')
                return;
            removeButton.sensitive = false;
            try {
                await runUninstaller();
                settings.set_boolean('quick-settings-proxy', false);
                dialog.close();
            } catch (e) {
                if (!e.cancelled)
                    dialog.add_toast(new Adw.Toast({title: `Failed: ${e.message}`, timeout: 5}));
                removeButton.sensitive = true;
            }
        });
        alert.present(dialog);
    });

    return page;
}
