import { createState } from "ags"
import { readFile } from "ags/file"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { createLowPowerModel, EMPTY_LOW_POWER, lowPowerHost } from "../low-power-model"
import type { WallpaperService } from "./wallpaper"

const UPOWER = "org.freedesktop.UPower"
const PROFILES = `${UPOWER}.PowerProfiles`

export function createLowPowerService(wallpaper: WallpaperService, run: (argv: string[]) => Promise<string>) {
  if (!lowPowerHost(GLib.get_host_name())) return
  const [state, setState] = createState(EMPTY_LOW_POWER)
  const cancellation = new Gio.Cancellable()
  let upower: Gio.DBusProxy | undefined
  let signals: number[] = []

  async function holdProfile() {
    // A dedicated bus connection owns the hold: closing it (or exiting) restores
    // the previous profile without writing a new default or touching other holds.
    const address = Gio.dbus_address_get_for_bus_sync(Gio.BusType.SYSTEM, null)
    const connection = await new Promise<Gio.DBusConnection>((resolve, reject) => {
      Gio.DBusConnection.new_for_address(address, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, null, null,
        (_source, result) => { try { resolve(Gio.DBusConnection.new_for_address_finish(result)) } catch (error) { reject(error) } })
    })
    const close = () => new Promise<void>((resolve, reject) => {
      if (connection.is_closed()) { resolve(); return }
      connection.close(null, (_source, result) => { try { connection.close_finish(result); resolve() } catch (error) { reject(error) } })
    })
    try {
      await new Promise<void>((resolve, reject) => connection.call(PROFILES, "/org/freedesktop/UPower/PowerProfiles", PROFILES, "HoldProfile",
        new GLib.Variant("(sss)", ["power-saver", "Low Power Mode on battery", "io.Astal.sysdef"]), null, Gio.DBusCallFlags.NONE, 5000, null,
        (_source, result) => { try { connection.call_finish(result); resolve() } catch (error) { reject(error) } }))
      return close
    } catch (error) { await close(); throw error }
  }

  async function dimDisplay() {
    const [device, , raw, , rawMax] = (await run(["brightnessctl", "-c", "backlight", "-m"])).trim().split(",")
    const before = Number(raw), max = Number(rawMax)
    if (!device || !/^[\w.-]+$/.test(device) || !raw || !Number.isInteger(before) || !Number.isInteger(max) || max < 2 || before < 0 || before > max)
      throw Error("Could not read display brightness")
    const cap = Math.floor(max / 2)
    const set = (value: number) => run(["brightnessctl", "-d", device, "set", String(value)])
    if (before <= cap) return async () => {}
    await set(cap)
    return async () => {
      // Do not undo a manual adjustment made while low power mode was active.
      if (Number(readFile(`/sys/class/backlight/${device}/brightness`).trim()) === cap) await set(before)
    }
  }

  const model = createLowPowerModel([holdProfile, wallpaper.useStaticTemporarily, dimDisplay], setState)
  const refresh = () => {
    const value = upower?.get_cached_property("OnBattery")?.deep_unpack()
    void model.setBattery(upower?.get_name_owner() && typeof value === "boolean" ? value : null)
  }
  Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.GET_INVALIDATED_PROPERTIES, null, UPOWER, "/org/freedesktop/UPower", UPOWER, cancellation,
    (_source, result) => {
      try {
        upower = Gio.DBusProxy.new_for_bus_finish(result)
        if (cancellation.is_cancelled()) return
        signals = [upower.connect("g-properties-changed", refresh), upower.connect("notify::g-name-owner", refresh)]
        refresh()
      } catch (error) {
        if (!cancellation.is_cancelled()) setState(s => ({ ...s, error: `Cannot monitor battery state: ${String(error)}` }))
      }
    })
  return {
    state, toggle: model.toggle,
    stop() {
      cancellation.cancel()
      signals.forEach(id => upower?.disconnect(id))
      void model.stop()
    },
  }
}
export type LowPowerService = NonNullable<ReturnType<typeof createLowPowerService>>
