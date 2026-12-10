// Keyboard Shortcut: which task manager app the key opens, and a watch of
// installed apps that asks for a pass only when the first one appears or the
// last one goes, so the status follows an install or a removal (quick keys
// spec §4.5). Pure: the app system is injected (Shell.AppSystem in the shell).

import {TASK_MANAGER_APPS} from './rules.js';

export class TaskManagerApps {
    /**
     * @param {{lookup_app(id: string): object|null, connect(signal: string, fn: Function): number,
     *   disconnect(id: number): void}} apps
     * @param {() => void} onChange asks for a pass
     */
    constructor(apps, onChange) {
        this._apps = apps;
        this._onChange = onChange;
        this._id = 0;
        this._has = false;
    }

    /** @returns {object|null} Mission Center, else System Monitor, else null */
    find() {
        for (const id of TASK_MANAGER_APPS) {
            const app = this._apps.lookup_app(id);
            if (app)
                return app;
        }
        return null;
    }

    /**
     * Watch installed apps (connects once) and read them now.
     *
     * @returns {boolean} whether a task manager app is installed
     */
    watch() {
        this._has = !!this.find();
        this._id ||= this._apps.connect('installed-changed', () => {
            const has = !!this.find();
            if (has === this._has)
                return;
            this._has = has;
            this._onChange();
        });
        return this._has;
    }

    unwatch() {
        if (!this._id)
            return;
        this._apps.disconnect(this._id);
        this._id = 0;
    }
}
