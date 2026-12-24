import { expect, test } from "bun:test"
import { createLowPowerModel, EMPTY_LOW_POWER, lowPowerHost } from "../ags/low-power-model"
import { createWallpaperModel } from "../ags/wallpaper-model"

const setup = (...acquire: Parameters<typeof createLowPowerModel>[0]) => {
  let state = EMPTY_LOW_POWER
  return { ...createLowPowerModel(acquire, next => { state = next }), state: () => state }
}

test("low power mode belongs to deisslaptop only", () => {
  expect(lowPowerHost("deisslaptop")).toBe(true)
  expect(lowPowerHost("deisslaptop.example")).toBe(true)
  expect(lowPowerHost("kotoko")).toBe(false)
})

test("armed on AC, applies on battery and restores on AC or toggle off", async () => {
  const calls: string[] = []
  const effect = (name: string) => async () => { calls.push(name); return async () => { calls.push(`undo ${name}`) } }
  const mode = setup(effect("profile"), effect("wallpaper"), effect("brightness"))
  await mode.setBattery(false)
  await mode.toggle()
  expect(mode.state()).toMatchObject({ enabled: true, active: false })
  expect(calls).toEqual([])
  await mode.setBattery(true)
  expect(mode.state().active).toBe(true)
  await mode.setBattery(false)
  expect(mode.state()).toMatchObject({ enabled: true, active: false })
  const cycle = ["profile", "wallpaper", "brightness", "undo brightness", "undo wallpaper", "undo profile"]
  expect(calls).toEqual(cycle)
  await mode.setBattery(true)
  await mode.toggle()
  expect(mode.state()).toMatchObject({ enabled: false, active: false })
  expect(calls).toEqual([...cycle, ...cycle])
})

test("plugging in during activation restores any settings already applied", async () => {
  const pending = Promise.withResolvers<() => Promise<void>>()
  let restored = false
  const mode = setup(() => pending.promise, async () => { throw Error("must not apply on AC") })
  await mode.setBattery(true)
  const activating = mode.toggle()
  await mode.setBattery(false)
  pending.resolve(async () => { restored = true })
  await activating
  expect(restored).toBe(true)
  expect(mode.state()).toMatchObject({ enabled: true, active: false, busy: false, error: "" })
})

test("an activation failure rolls back applied settings and reports the error", async () => {
  let restored = false
  const mode = setup(async () => async () => { restored = true }, async () => { throw Error("No static wallpaper") })
  await mode.setBattery(true)
  await mode.toggle()
  expect(restored).toBe(true)
  expect(mode.state()).toMatchObject({ enabled: false, active: false, error: "Error: No static wallpaper" })
})

test("temporary static wallpaper does not save over the user's preference", async () => {
  const applied: string[] = [], saved: string[] = []
  const wallpaper = createWallpaperModel("animated", async mode => { applied.push(mode) }, mode => { saved.push(mode) }, () => {})
  await wallpaper.select("hyprpaper", false)
  await wallpaper.select("animated", false)
  expect(applied).toEqual(["hyprpaper", "animated"])
  expect(saved).toEqual([])
})
