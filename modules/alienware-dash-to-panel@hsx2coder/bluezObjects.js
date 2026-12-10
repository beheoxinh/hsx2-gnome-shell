// Reading bluez D-Bus replies for the Bluetooth indicator.
//
// GetManagedObjects returns every object bluez knows: adapters, paired and
// cached devices, with all their properties. deep_unpack() turned the whole
// reply into JS objects and a wrapper per property on every poll (about 3 ms
// standalone, 13–28 ms inside the shell with the garbage collection it
// caused). The indicator needs a handful of keys, so they are read straight
// from the GVariant with lookup_value().
//
// No shell imports here, so tests can feed it real GVariants.

export const DEVICE_IFACE = 'org.bluez.Device1'
export const BATTERY_IFACE = 'org.bluez.Battery1'
export const ADAPTER_IFACE = 'org.bluez.Adapter1'

const REPLY_TYPE = '(a{oa{sa{sv}}})'
const PROPS_CHANGED_TYPE = '(sa{sv}as)'
const DEVICE_KEYS = ['Connected', 'Name', 'Alias', 'Icon', 'Class']

// One property of an a{sv} dictionary as a JS value; undefined when absent.
function prop(dict, key) {
  const v = dict.lookup_value(key, null)
  return v === null ? undefined : v.unpack()
}

export function deviceIconName(icon, cls) {
  icon = typeof icon === 'string' ? icon : ''
  cls = typeof cls === 'number' ? cls : 0
  const major = (cls >> 8) & 0x1f
  if (icon.includes('headset') || icon.includes('headphone')) return 'audio-headphones-symbolic'
  if (icon.includes('audio') || icon.includes('speaker') || major === 4) return 'audio-speakers-symbolic'
  if (icon.includes('keyboard')) return 'input-keyboard-symbolic'
  if (icon.includes('mouse')) return 'input-mouse-symbolic'
  if (icon.includes('phone') || major === 2) return 'phone-symbolic'
  if (major === 5) {
    const minor = (cls >> 2) & 0x3f
    return minor === 1 || minor === 2 ? 'input-gaming-symbolic' : 'input-keyboard-symbolic'
  }
  return 'bluetooth-symbolic'
}

// GetManagedObjects reply -> { powered, devices } with the connected devices
// in reply order, or null when the reply is not an ObjectManager answer.
// An object that cannot be read is skipped.
export function parseManagedObjects(reply) {
  if (!reply || reply.get_type_string() !== REPLY_TYPE) return null
  const objects = reply.get_child_value(0)
  const devices = []
  let powered = false
  const n = objects.n_children()
  for (let i = 0; i < n; i++) {
    let objPath = '?'
    try {
      const entry = objects.get_child_value(i)
      objPath = entry.get_child_value(0).unpack()
      const interfaces = entry.get_child_value(1)
      const adapter = interfaces.lookup_value(ADAPTER_IFACE, null)
      if (adapter && prop(adapter, 'Powered') === true) powered = true
      const dev = interfaces.lookup_value(DEVICE_IFACE, null)
      if (!dev || prop(dev, 'Connected') !== true) continue
      const battery = interfaces.lookup_value(BATTERY_IFACE, null)
      devices.push({
        name: prop(dev, 'Name') || prop(dev, 'Alias') || 'Unknown',
        battery: battery ? (prop(battery, 'Percentage') ?? null) : null,
        iconName: deviceIconName(prop(dev, 'Icon'), prop(dev, 'Class')),
        objPath,
      })
    } catch (e) {
      logError(e, `[BT] parse ${objPath}`)
    }
  }
  return { powered, devices }
}

// Discovery floods PropertiesChanged (RSSI, ManufacturerData...); only the
// properties the indicator shows are worth a GetManagedObjects round trip.
// When in doubt (a reply it cannot read), it says yes.
export function isRelevantSignal(signal, params) {
  try {
    if (signal === 'InterfacesAdded' || signal === 'InterfacesRemoved')
      return true
    if (signal !== 'PropertiesChanged') return false
    if (params?.get_type_string() !== PROPS_CHANGED_TYPE) return true
    const iface = params.get_child_value(0).unpack()
    if (iface === BATTERY_IFACE) return true
    if (iface !== DEVICE_IFACE && iface !== ADAPTER_IFACE) return false
    const changed = params.get_child_value(1)
    const invalidated = params.get_child_value(2).get_strv()
    const keys = iface === ADAPTER_IFACE ? ['Powered'] : DEVICE_KEYS
    return keys.some(k => changed.lookup_value(k, null) !== null || invalidated.includes(k))
  } catch (_e) {
    return true
  }
}
