import {captureExtend} from './layout.js';
import {planDisplays, recoveryPlan, matchesPlan} from './controls.js';

const PROFILE_KEY = 'quick-settings-displays-extend-profile';

// Own only the request, not the confirmation dialog: PERSISTENT (2) delegates
// Keep/Revert and timeout rollback to GNOME Shell/Mutter even across disable.
export class DisplaySwitcher {
    #settings;
    #transport;
    #request = null;
    #observation = null;
    #recovery = null;
    #recoveryAttempt = null;

    constructor(settings, transport) {
        this.#settings = settings;
        this.#transport = transport;
    }

    #cancelObservation() {
        this.#observation?.cancel();
        this.#observation = null;
    }

    #cancelRecovery() {
        this.#recovery?.cancel();
        this.#recovery = null;
    }

    cancel() {
        this.#cancelRecovery();
        this.#cancelObservation();
        this.#request?.cancel();
        this.#request = null;
    }

    // Read-only observation of GNOME Settings/hotplug changes. Keep the latest
    // complete Extend arrangement even if the next switch happens outside us.
    async rememberLayout() {
        if (this.#request)
            return;
        this.#cancelObservation();
        const request = this.#transport.createCancellable();
        this.#observation = request;
        try {
            const state = await this.#transport.read(request);
            if (this.#observation !== request)
                return;
            const snapshot = captureExtend(state);
            if (snapshot) {
                const value = JSON.stringify(snapshot);
                if (this.#settings.get_string(PROFILE_KEY) !== value &&
                    !this.#settings.set_string(PROFILE_KEY, value))
                    throw new Error('Cannot save the current Extend arrangement.');
            }
        } catch (e) {
            if (this.#observation === request)
                throw e;
        } finally {
            if (this.#observation === request)
                this.#observation = null;
        }
    }

    async reconcile() {
        if (this.#request)
            return;
        this.#cancelRecovery();
        const request = this.#transport.createCancellable();
        this.#recovery = request;
        const active = () => this.#recovery === request;
        try {
            // Let Mutter finish its own hotplug policy before repairing a dark
            // builtin. One cancellable delay per event, never an idle poll.
            await this.#transport.settle(request);
            if (!active())
                return;
            const state = await this.#transport.read(request);
            if (!active())
                return;
            const plan = recoveryPlan(state);
            if (!plan) {
                this.#recoveryAttempt = null;
                return;
            }
            const key = JSON.stringify([state[0], state[1].map(m => m[0])]);
            if (key === this.#recoveryAttempt)
                return;
            if (!await this.#transport.canRecover(request) || !active())
                return;
            this.#recoveryAttempt = key;
            await this.#transport.apply(state[0], 0, plan, request);
            if (!active())
                return;
            // Emergency recovery must not depend on clicking a dialog on a
            // screen that was just unplugged, and must not persist dock policy.
            await this.#transport.apply(state[0], 1, plan, request);
            if (!active())
                return;
            const applied = await this.#transport.read(request);
            if (active() && !matchesPlan(applied, plan))
                throw new Error('The built-in display could not be reactivated.');
        } catch (e) {
            if (active())
                throw e;
        } finally {
            if (active())
                this.#recovery = null;
        }
    }

    select(action) {
        return this.change(action);
    }

    async change(action) {
        if (this.#request)
            return;
        this.#cancelRecovery();
        this.#cancelObservation();
        const request = this.#transport.createCancellable();
        this.#request = request;
        const active = () => this.#request === request;
        let confirmation = null;
        let submitted = false;
        try {
            const state = await this.#transport.read(request);
            if (!active())
                return;
            let saved = null;
            try {
                saved = JSON.parse(this.#settings.get_string(PROFILE_KEY));
            } catch (_e) {
                // Profiles are optional; only fresh connector data may be sent.
            }
            const snapshot = captureExtend(state);
            const plan = planDisplays(action, state, snapshot ?? saved);
            if (!plan)
                return;
            await this.#transport.apply(state[0], 0, plan, request);
            if (!active())
                return;
            if (snapshot && !this.#settings.set_string(PROFILE_KEY, JSON.stringify(snapshot)))
                throw new Error('Cannot save the current Extend layout; display mode was not changed.');
            confirmation = this.#transport.watchConfirmation();
            submitted = true;
            await this.#transport.apply(state[0], 2, plan, request);
            if (!active()) {
                confirmation.reject();
                return;
            }
            const applied = await this.#transport.read(request);
            if (!active()) {
                confirmation.reject();
                return;
            }
            if (!matchesPlan(applied, plan))
                throw new Error('Not all requested displays were activated correctly. Reverting the change; do not keep this configuration.');
        } catch (e) {
            if (submitted)
                confirmation?.reject();
            if (active())
                throw e;
        } finally {
            confirmation?.stop();
            if (active())
                this.#request = null;
        }
    }
}
