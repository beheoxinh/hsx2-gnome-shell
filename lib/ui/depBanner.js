// Shared GTK4/Adwaita dependency warning row builder for preferences pages.
// Renders error/warning/info issues from lib/liveWallpaper/deps.js with a
// one-click Copy Install Command button.
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

const esc = s => GLib.markup_escape_text(String(s ?? ''), -1);

const ICONS = Object.freeze({
    error: 'dialog-error-symbolic',
    warning: 'dialog-warning-symbolic',
    info: 'dialog-information-symbolic',
});

/** Build a single Adw.ActionRow representing one dependency issue. */
export function createDepIssueRow(issue) {
    const subtitle = issue.command
        ? `${issue.message}\n${issue.command}`
        : issue.message;
    const row = new Adw.ActionRow({
        title: esc(issue.title),
        subtitle: esc(subtitle),
        subtitle_selectable: true,
        subtitle_lines: 4,
    });
    if (issue.severity === 'error')
        row.add_css_class('error');
    else if (issue.severity === 'warning')
        row.add_css_class('warning');
    row.add_prefix(new Gtk.Image({
        icon_name: ICONS[issue.severity] ?? ICONS.info,
        valign: Gtk.Align.CENTER,
    }));
    if (issue.command) {
        const copyBtn = new Gtk.Button({
            icon_name: 'edit-copy-symbolic',
            tooltip_text: 'Copy install command',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        copyBtn.connect('clicked', () => {
            try {
                copyBtn.get_clipboard().set(issue.command);
            } catch {}
        });
        row.add_suffix(copyBtn);
    }
    return row;
}

/** Replace previously rendered dependency rows inside an Adw.PreferencesGroup. */
export function syncDepIssueRows(group, existingRows, issues) {
    for (const row of existingRows.splice(0)) {
        try {
            group.remove(row);
        } catch {}
    }
    for (const issue of issues ?? []) {
        const row = createDepIssueRow(issue);
        group.add(row);
        existingRows.push(row);
    }
}
