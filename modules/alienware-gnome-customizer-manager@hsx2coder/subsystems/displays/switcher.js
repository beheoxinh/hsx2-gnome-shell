import {captureExtend, planLayout} from './layout.js';

const PROFILE_KEY = 'quick-settings-displays-extend-profile';

// Own only the request, not the confirmation dialog: PERSISTENT (2) delegates
// Keep/Revert and timeout rollback to GNOME Shell/Mutter even across disable.
export class DisplaySwitcher {
    #settings;
    #transport;
    #request = null;
    #observation = null;

    constructor(settings, transport) {
        this.#settings = settings;
        this.#transport = transport;
    }

    #cancelObservation() {
        this.#observation?.cancel();
        this.#observation = null;
    }

    cancel() {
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

    async select(id) {
        if (this.#request)
            return;
        this.#cancelObservation();
        const request = this.#transport.createCancellable();
        this.#request = request;
        const active = () => this.#request === request;
        try {
            const state = await this.#transport.read(request);
            if (!active())
                return;
            let saved = null;
            try {
                saved = JSON.parse(this.#settings.get_string(PROFILE_KEY));
            } catch (_e) {
                // Missing/corrupt/old profiles are optional, never a reason to
                // replace the real topology or blindly reuse stale mode IDs.
            }
            const snapshot = captureExtend(state);
            const plan = planLayout(id, state, snapshot ?? saved);
            await this.#transport.apply(state[0], 0, plan, request);
            if (!active())
                return;
            // Save before the destructive change, but only after VERIFY passes.
            // Never replace Extend with the reduced resolution/scale of Mirror.
            if (snapshot && !this.#settings.set_string(PROFILE_KEY, JSON.stringify(snapshot)))
                throw new Error('Cannot save the current Extend layout; display mode was not changed.');
            await this.#transport.apply(state[0], 2, plan, request);
        } catch (e) {
            if (active())
                throw e;
        } finally {
            if (active())
                this.#request = null;
        }
    }
}
