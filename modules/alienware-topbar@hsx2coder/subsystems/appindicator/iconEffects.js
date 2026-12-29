// The tray's look settings, applied to an icon actor: the one in the bar and
// its copy in the fan look the same.

import Clutter from 'gi://Clutter';

export const ICON_LOOK_KEYS = [
    'icon-opacity',
    'icon-saturation',
    'icon-brightness',
    'icon-contrast',
];

export function applySaturation(actor, settings) {
    const value = settings.get_double('icon-saturation');
    let effect = actor.get_effect('desaturate');
    if (value > 0) {
        if (!effect) {
            effect = new Clutter.DesaturateEffect();
            actor.add_effect_with_name('desaturate', effect);
        }
        effect.set_factor(value);
    } else if (effect) {
        actor.remove_effect(effect);
    }
}

export function applyBrightnessContrast(actor, settings) {
    const brightness = settings.get_double('icon-brightness');
    const contrast = settings.get_double('icon-contrast');
    let effect = actor.get_effect('brightness-contrast');
    if (brightness !== 0 || contrast !== 0) {
        if (!effect) {
            effect = new Clutter.BrightnessContrastEffect();
            actor.add_effect_with_name('brightness-contrast', effect);
        }
        effect.set_brightness(brightness);
        effect.set_contrast(contrast);
    } else if (effect) {
        actor.remove_effect(effect);
    }
}
