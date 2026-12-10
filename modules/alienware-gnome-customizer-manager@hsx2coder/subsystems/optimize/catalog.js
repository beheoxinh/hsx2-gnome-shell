/**
 * Gnome Optimize › the toggles. Data only: actions.js applies and restores,
 * prefs.js draws one row per item and translates the texts.
 *
 * Item: {id, group, title, subtitle, tradeoff,
 *        loss: 'none'|'look'|'function',
 *        evidence: {kind: 'here'|'testbed'|'none', text},
 *        recommended, stats?: unit whose memory/CPU the row shows, actions}
 * Action: {kind: 'gsetting', schema, dir: 'gcm'|'topbar'|null, key, type, target}
 *       | {kind: 'unit', unit, mode: 'disable'|'mask'}
 *       | {kind: 'cursor'}
 *
 * Rule for `recommended` (spec §5.3): the loss is only in the look, and the
 * effect was measured (here or on the testbed) or there is no loss at all.
 * Titles name the optimization, so a switch that is on means "optimized".
 * "Here" numbers: live audit and probe run of 2026-12-10.
 */

// marks strings for gettext extraction; prefs.js translates them when drawing
const N_ = s => s;

const GCM = 'org.gnome.shell.extensions.gnome-customizer-manager';
const TRACKER = 'org.freedesktop.Tracker3.Miner.Files';

export const GROUPS = [
    {id: 'effects', title: N_('Effects & overview')},
    {id: 'topbar', title: N_('Top bar')},
    {id: 'pointer', title: N_('Pointer')},
    {id: 'services', title: N_('Background services')},
];

export const CATALOG = [
    {
        id: 'animation-faster',
        group: 'effects',
        title: N_('Faster animations'),
        subtitle: N_('Animation speed (animation): GNOME default → Faster'),
        tradeoff: N_('shorter effects'),
        loss: 'look',
        evidence: {kind: 'none', text: N_('Not measured yet. Shorter effects leave fewer frames that can run late; the first frame of the overview (70.5 ms here) does not get lighter')},
        recommended: false,
        actions: [{kind: 'gsetting', schema: GCM, dir: 'gcm', key: 'animation', type: 'i', target: 4}],
    },
    {
        id: 'no-app-grid-workspaces',
        group: 'effects',
        title: N_('No workspaces above the app grid'),
        subtitle: N_('workspaces-in-app-grid: on → off'),
        tradeoff: N_('no workspace row above the app grid'),
        loss: 'look',
        evidence: {kind: 'none', text: N_('Not measured yet. The app grid should draw fewer workspace thumbnails')},
        recommended: false,
        actions: [{kind: 'gsetting', schema: GCM, dir: 'gcm', key: 'workspaces-in-app-grid', type: 'b', target: false}],
    },
    {
        id: 'overview-search-apps-only',
        group: 'effects',
        title: N_('Search only apps in the overview'),
        subtitle: N_('Search providers (disable-external): on → off'),
        tradeoff: N_('no results from Files and other apps'),
        loss: 'function',
        evidence: {kind: 'none', text: N_('Not measured yet. Typing in the overview should send fewer queries to other apps')},
        recommended: false,
        actions: [{kind: 'gsetting', schema: 'org.gnome.desktop.search-providers', dir: null, key: 'disable-external', type: 'b', target: true}],
    },
    {
        id: 'sysmon-slower',
        group: 'topbar',
        title: N_('Slower system monitor'),
        subtitle: N_('System monitor refresh: network 1 → 2 s, CPU 1.5 → 3 s'),
        tradeoff: N_('the numbers update half as often'),
        loss: 'look',
        evidence: {kind: 'here', text: N_('Measured here before the no-relayout fix: each update redrew the top bar of every panel, about 3 relayouts/s. After the fix the testbed shows 0 relayouts; redraws are not measured yet')},
        recommended: false,
        actions: [
            {kind: 'gsetting', schema: 'org.gnome.shell.extensions.system-monitor-next-applet', dir: 'topbar', key: 'net-refresh-time', type: 'i', target: 2000},
            {kind: 'gsetting', schema: 'org.gnome.shell.extensions.system-monitor-next-applet', dir: 'topbar', key: 'cpu-refresh-time', type: 'i', target: 3000},
        ],
    },
    {
        id: 'clone-bars-no-status',
        group: 'topbar',
        title: N_('Plain top bars on other monitors'),
        subtitle: N_('Top bar clones (clone-show-tray): tray and system monitor → hidden'),
        tradeoff: N_('other monitors lose the tray and the system monitor'),
        loss: 'function',
        evidence: {kind: 'here', text: N_('Measured here with an external monitor: top bar redraws on HDMI caused 17 of 22 laptop-screen frames that were more than 2 ms late')},
        recommended: false,
        actions: [{kind: 'gsetting', schema: 'org.gnome.shell.extensions.alienware-topbar', dir: 'topbar', key: 'clone-show-tray', type: 'b', target: false}],
    },
    {
        id: 'still-busy-pointer',
        group: 'pointer',
        title: N_('Still busy pointer'),
        subtitle: N_('Pointer theme: a copy that keeps the first frame of each animated pointer'),
        tradeoff: N_('the busy pointer does not spin'),
        loss: 'look',
        evidence: {kind: 'here', text: N_('Measured here: 42 ms/s of pointer uploads (62 per second on 3 monitors) while the pointer shows busy')},
        recommended: true,
        actions: [{kind: 'cursor'}],
    },
    {
        id: 'index-not-on-battery',
        group: 'services',
        title: N_('No file indexing on battery'),
        subtitle: N_('LocalSearch (index-on-battery): on → off'),
        tradeoff: N_('on battery, new files cannot be found until you plug in'),
        loss: 'function',
        evidence: {kind: 'none', text: N_('Not measured yet. LocalSearch used 3.6 s of CPU and 70.7 MB in the first 19 minutes after login')},
        recommended: false,
        actions: [{kind: 'gsetting', schema: TRACKER, dir: null, key: 'index-on-battery', type: 'b', target: false}],
    },
    {
        id: 'index-personal-folders',
        group: 'services',
        title: N_('Index only personal folders'),
        subtitle: N_('LocalSearch folders: your whole home → Desktop, Documents, Downloads, Music, Pictures, Videos'),
        tradeoff: N_('Files and the overview find fewer files'),
        loss: 'function',
        evidence: {kind: 'none', text: N_('Not measured yet. LocalSearch now indexes code folders and node_modules too; the CPU it used was small')},
        recommended: false,
        actions: [{
            kind: 'gsetting', schema: TRACKER, dir: null, key: 'index-recursive-directories', type: 'as',
            target: ['&DESKTOP', '&DOCUMENTS', '&DOWNLOAD', '&MUSIC', '&PICTURES', '&VIDEOS'],
        }],
    },
    {
        id: 'no-calendar-reminders',
        group: 'services',
        title: N_('Turn off calendar reminders'),
        subtitle: N_('evolution-alarm-notify.service: masked and stopped'),
        tradeoff: N_('no calendar reminder pop-ups'),
        loss: 'function',
        evidence: {kind: 'here', text: N_('Measured here: 37.4 MB and 0.7 s of CPU in the first 19 minutes after login')},
        recommended: false,
        stats: 'evolution-alarm-notify.service',
        actions: [{kind: 'unit', unit: 'evolution-alarm-notify.service', mode: 'mask'}],
    },
    {
        id: 'no-remote-desktop',
        group: 'services',
        title: N_('Turn off Remote Desktop'),
        subtitle: N_('RDP and VNC sharing off, gnome-remote-desktop.service disabled and stopped'),
        tradeoff: N_('no remote access to this computer'),
        loss: 'function',
        evidence: {kind: 'here', text: N_('Measured here: 26.0 MB and 0.14 s of CPU in the first 19 minutes after login')},
        recommended: false,
        stats: 'gnome-remote-desktop.service',
        actions: [
            {kind: 'gsetting', schema: 'org.gnome.desktop.remote-desktop.rdp', dir: null, key: 'enable', type: 'b', target: false},
            {kind: 'gsetting', schema: 'org.gnome.desktop.remote-desktop.vnc', dir: null, key: 'enable', type: 'b', target: false},
            {kind: 'unit', unit: 'gnome-remote-desktop.service', mode: 'disable'},
        ],
    },
];
