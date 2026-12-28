/**
 * Delayed ease() without its leak.
 *
 * GNOME Shell drops the handlers of an ease() when its transition says
 * 'stopped'. A delayed one that is removed, overwritten by another ease() or
 * destroyed before it starts says nothing, and they stay until the session
 * ends. Clutter has no signal for that, so the transitions are kept on the
 * actor and it is said for them.
 */

const WAITING = Symbol('delayed transitions');

/** actor.ease() for params that may carry a delay */
export function easeDelayed(actor, params) {
    actor.ease(params);
    // GNOME Shell's handlers are on the first property that got a transition
    const transition = Object.keys(params)
        .map(name => actor.get_transition(name.replaceAll('_', '-')))
        .find(Boolean);
    if (!transition?.delay)
        return;
    if (!actor[WAITING]) {
        actor[WAITING] = [];
        actor.connect('destroy', releaseDelayed);
    }
    actor[WAITING].push(transition);
}

/**
 * Call where delayed ease()s of an actor may have been cancelled: before
 * remove_all_transitions(), or when another animation has taken it over. Their
 * onStopped gets isFinished = false; one that is running is left alone.
 */
export function releaseDelayed(actor) {
    for (const transition of actor[WAITING]?.splice(0) ?? []) {
        if (!transition.is_playing())
            transition.emit('stopped', false);
    }
}
