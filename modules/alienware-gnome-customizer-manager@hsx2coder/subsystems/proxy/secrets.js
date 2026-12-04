/**
 * Proxy passwords in the login keyring (libsecret), one item per profile id.
 * GSettings would leave them readable by every app through dconf.
 */

import Gio from 'gi://Gio';
import Secret from 'gi://Secret';

const SCHEMA = new Secret.Schema('org.hsx2coder.alienware.proxy', Secret.SchemaFlags.NONE, {
    profile: Secret.SchemaAttributeType.STRING,
});

// libsecret's async functions live on the namespace, which _promisify
// cannot patch; wrap each call instead
function call(fn, finish, ...args) {
    return new Promise((resolve, reject) => {
        fn(...args, (_src, res) => {
            try {
                resolve(finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

/**
 * @returns {Promise<string|null>} '' when no password is stored, null when
 *   the keyring could not be read (locked, service gone). Callers must not
 *   treat null as "no password": applying an empty password would log the
 *   proxy out and cut the network.
 */
export async function lookupPassword(profileId, cancellable = null) {
    try {
        return await call(Secret.password_lookup, Secret.password_lookup_finish,
            SCHEMA, {profile: profileId}, cancellable) ?? '';
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            logError(e, '[proxy] keyring lookup failed');
        return null;
    }
}

/** An empty password removes the item. */
export async function storePassword(profileId, label, password) {
    if (!password) {
        await clearPassword(profileId);
        return;
    }
    await call(Secret.password_store, Secret.password_store_finish, SCHEMA,
        {profile: profileId}, Secret.COLLECTION_DEFAULT, `Proxy ${label}`, password, null);
}

export async function clearPassword(profileId) {
    try {
        await call(Secret.password_clear, Secret.password_clear_finish,
            SCHEMA, {profile: profileId}, null);
    } catch (e) {
        logError(e, '[proxy] keyring clear failed');
    }
}
