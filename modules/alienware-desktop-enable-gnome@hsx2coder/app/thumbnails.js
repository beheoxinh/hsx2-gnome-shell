/* DING: Desktop Icons New Generation for GNOME Shell
 *
 * Copyright (C) 2021 Sergio Costas (rastersoft@gmail.com)
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
'use strict';
var GnomeDesktop = null;
const ShowErrorPopup = imports.showErrorPopup;
for (const ver of ['3.0', '4.0']) {
    try {
        imports.gi.versions.GnomeDesktop = ver;
        GnomeDesktop = imports.gi.GnomeDesktop;
        break;
    } catch (e) {}
}
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const Gettext = imports.gettext.domain('ding');

const _ = Gettext.gettext;

var ThumbnailLoader = class {
    constructor(desktopManager, codePath) {
        this._timeoutValue = 5000;
        this._codePath = codePath;
        // Keyed by URI: asking again for a file that is already queued or in flight
        // joins that job instead of generating the same thumbnail twice.
        this._queue = new Map();
        this._currentJob = null;
        this._thumbnailScriptWatch = null;
        if (!GnomeDesktop) {
                desktopManager.dbusManager.doNotify(_('GnomeDesktop-3.0 GIR file not found'),
                                                    _('GnomeDesktop-3.0.gir file is missing. Please, install the required package in your system.'));
        } else {
            this._thumbnailFactoryNormal = GnomeDesktop.DesktopThumbnailFactory.new(GnomeDesktop.DesktopThumbnailSize.NORMAL);
            this._thumbnailFactoryLarge = GnomeDesktop.DesktopThumbnailFactory.new(GnomeDesktop.DesktopThumbnailSize.LARGE);
            if (this._thumbnailFactoryLarge.generate_thumbnail_async) {
                this._useAsyncAPI = true;
                print('Detected async api for thumbnails');
            } else {
                this._useAsyncAPI = false;
                print('Failed to detected async api for thumbnails');
            }
        }
    }

    _generateThumbnail(file, callback) {
        if (this._currentJob && (this._currentJob.file.uri === file.uri)) {
            if (callback) {
                this._currentJob.callbacks.push(callback);
            }
            return;
        }
        let job = this._queue.get(file.uri);
        if (job) {
            if (callback) {
                job.callbacks.push(callback);
            }
            return;
        }
        this._queue.set(file.uri, {
            file,
            callbacks: callback ? [callback] : [],
            settled: false,
            timeoutID: 0,
            cancellable: null,
            proc: null,
        });
        this._launchNewBuild();
    }

    _launchNewBuild() {
        while (!this._currentJob && (this._queue.size > 0)) {
            const [uri, job] = this._queue.entries().next().value;
            this._queue.delete(uri);
            const file = job.file;
            // if the file disappeared while waiting in the queue, don't refresh the thumbnail
            if (!file.file.query_exists(null)) {
                continue;
            }
            try {
                if (this._thumbnailFactoryLarge.has_valid_failed_thumbnail(file.uri, file.modifiedTime) ||
                    (this._thumbnailFactoryLarge.lookup(file.uri, file.modifiedTime) != null) ||
                    (this._thumbnailFactoryNormal.lookup(file.uri, file.modifiedTime) != null)) {
                    // The loop picks the next job itself; letting _settleJob relaunch would
                    // recurse once per already-thumbnailed file.
                    this._settleJob(job, true, false);
                    continue;
                }
            } catch (e) {
                print(`Error checking existing thumbnail for ${file.displayName}: ${e.message}\n${e.stack}`);
            }
            this._currentJob = job;
            try {
                if (this._useAsyncAPI) {
                    this._createThumbnailAsync(job);
                } else {
                    this._createThumbnailSubprocess(job);
                }
            } catch (e) {
                print(`Error starting thumbnail for ${file.displayName}: ${e.message}\n${e.stack}`);
                this._settleJob(job, false, false);
            }
        }
    }

    /*
     * Every path that finishes a job goes through here exactly once. The queue must keep moving even
     * when a callback throws or a GIO call fails, otherwise _currentJob stays set and every later
     * thumbnail waits forever.
     */
    _settleJob(job, notify, relaunch = true) {
        if (job.settled) {
            return;
        }
        job.settled = true;
        this._removeTimeout(job);
        if (this._currentJob === job) {
            this._currentJob = null;
        }
        if (notify) {
            for (let callback of job.callbacks) {
                try {
                    callback();
                } catch (e) {
                    print(`Error in thumbnail callback: ${e.message}\n${e.stack}`);
                }
            }
        }
        if (relaunch) {
            this._launchNewBuild();
        }
    }

    _createThumbnailAsync(job) {
        const file = job.file;
        let fileInfo = file.file.query_info('standard::content-type,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        let modifiedTime = fileInfo.get_attribute_uint64('time::modified');
        job.cancellable = new Gio.Cancellable();
        // This timeout only covers generation; it is removed before saving starts, so it never
        // cuts a save short. Saving has its own deadline (_settleOnTimeout).
        job.timeoutID = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._timeoutValue, () => {
            print(`Timeout while generating thumbnail for ${file.displayName}`);
            job.timeoutID = 0;
            job.cancellable.cancel();
            // A thumbnailer that ignores the cancel never calls back; settle after a
            // grace period so the queue moves on. The callback removes this timer.
            this._settleOnTimeout(job, 'cancelling');
            return GLib.SOURCE_REMOVE;
        });
        this._thumbnailFactoryLarge.generate_thumbnail_async(file.uri, fileInfo.get_content_type(), job.cancellable, (factory, res) => {
            if (job.settled) {
                return;
            }
            this._removeTimeout(job);
            let thumbnailPixbuf = null;
            try {
                thumbnailPixbuf = factory.generate_thumbnail_finish(res);
            } catch (e) {
                print(`Error while creating thumbnail: ${e.message}\n${e.stack}`);
            }
            if (!thumbnailPixbuf) {
                this._createFailedThumbnailAsync(job, modifiedTime);
                return;
            }
            job.cancellable = new Gio.Cancellable();
            this._settleOnTimeout(job, 'saving');
            try {
                factory.save_thumbnail_async(thumbnailPixbuf, file.uri, modifiedTime, job.cancellable, (factory2, res2) => {
                    if (job.settled) {
                        return;
                    }
                    // Notify only when the thumbnail is on disk. The callbacks ask for it
                    // again, so notifying after a failed save (cache not writable) requeued
                    // the same file in a tight loop.
                    let saved = false;
                    try {
                        factory2.save_thumbnail_finish(res2);
                        saved = true;
                    } catch (e) {
                        print(`Error while saving thumbnail: ${e.message}\n${e.stack}`);
                    }
                    this._settleJob(job, saved);
                });
            } catch (e) {
                print(`Error while saving thumbnail: ${e.message}\n${e.stack}`);
                this._settleJob(job, false);
            }
        });
    }

    _createFailedThumbnailAsync(job, modifiedTime) {
        // A new cancellable: the one used for generation may already be cancelled by the timeout.
        job.cancellable = new Gio.Cancellable();
        this._settleOnTimeout(job, 'recording failed');
        try {
            this._thumbnailFactoryLarge.create_failed_thumbnail_async(job.file.uri, modifiedTime, job.cancellable, (factory, res) => {
                if (job.settled) {
                    return;
                }
                // Same rule as saving: without the failed-thumbnail marker on disk a
                // callback would retry the file at once.
                let recorded = false;
                try {
                    factory.create_failed_thumbnail_finish(res);
                    recorded = true;
                } catch (e) {
                    print(`Error while creating failed thumbnail: ${e.message}\n${e.stack}`);
                }
                this._settleJob(job, recorded);
            });
        } catch (e) {
            print(`Error while creating failed thumbnail: ${e.message}\n${e.stack}`);
            this._settleJob(job, false);
        }
    }

    _createThumbnailSubprocess(job) {
        const file = job.file;
        let args = [];
        args.push(GLib.build_filenamev([this._codePath, 'createThumbnail.js']));
        args.push(file.path);
        job.proc = new Gio.Subprocess({argv: args});
        job.proc.init(null);
        job.proc.wait_check_async(null, (source, result) => {
            let succeeded = false;
            try {
                let result2 = source.wait_check_finish(result);
                if (result2) {
                    succeeded = (source.get_status() == 0);
                } else {
                    print(`Failed to generate thumbnail for ${file.displayName}`);
                }
            } catch (error) {
                print(`Exception when generating thumbnail for ${file.displayName}: ${error}`);
            }
            this._settleJob(job, succeeded);
        });
        job.timeoutID = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._timeoutValue, () => {
            print(`Timeout while generating thumbnail for ${file.displayName}`);
            job.timeoutID = 0;
            job.proc.force_exit();
            this._thumbnailFactoryLarge.create_failed_thumbnail(file.uri, file.modifiedTime);
            return false;
        });
    }

    /*
     * A write step whose callback never comes would keep _currentJob set and stall the whole queue,
     * so the job is settled here without waiting for it. No notify: the thumbnail may not exist, and
     * a callback asking for it again would requeue the same file every timeout.
     */
    _settleOnTimeout(job, step) {
        this._removeTimeout(job);
        job.timeoutID = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._timeoutValue, () => {
            print(`Timeout while ${step} thumbnail for ${job.file.displayName}`);
            job.timeoutID = 0;
            job.cancellable.cancel();
            this._settleJob(job, false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _removeTimeout(job) {
        if (job.timeoutID != 0) {
            GLib.source_remove(job.timeoutID);
            job.timeoutID = 0;
        }
    }

    getThumbnail(file, callback) {
        if (!this._thumbnailFactoryLarge && !this._thumbnailFactoryNormal) {
            return null;
        }
        try {
            let thumbnail = this._thumbnailFactoryLarge.lookup(file.uri, file.modifiedTime);
            if (thumbnail == null) {
                thumbnail = this._thumbnailFactoryNormal.lookup(file.uri, file.modifiedTime);
                if ((thumbnail == null) &&
                    !this._thumbnailFactoryLarge.has_valid_failed_thumbnail(file.uri, file.modifiedTime) &&
                     this._thumbnailFactoryLarge.can_thumbnail(file.uri, file.attributeContentType, file.modifiedTime)) {
                    this._generateThumbnail(file, callback);
                }
            }
            return thumbnail;
        } catch (error) {
            print(`Error when asking for a thumbnail for ${file.displayName}: ${error.message}\n${error.stack}`);
        }
        return null;
    }
};
