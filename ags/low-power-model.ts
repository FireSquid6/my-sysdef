export const lowPowerHost = (hostname: string) => hostname.split(".")[0] === "deisslaptop"
export const EMPTY_LOW_POWER = { enabled: false, active: false, ready: false, busy: false, error: "" }
export type LowPowerState = typeof EMPTY_LOW_POWER

type Restore = () => Promise<unknown>
export function createLowPowerModel(acquire: (() => Promise<Restore>)[], publish: (state: LowPowerState) => void) {
  let enabled = false, battery: boolean | null = null, active = false, busy = false, stopped = false
  const restore: Restore[] = []
  const wanted = () => !stopped && enabled && battery === true
  const update = (error = "") => publish({ enabled, active, ready: battery !== null, busy, error })
  async function release() {
    active = false
    const errors: string[] = []
    // Attempt every restore even if one component fails. Keep failures for retry.
    for (const undo of restore.splice(0)) {
      try { await undo() } catch (error) { restore.push(undo); errors.push(String(error)) }
    }
    return errors
  }
  async function reconcile() {
    if (busy) return
    if (wanted() === active && !(!wanted() && restore.length)) { update(); return }
    busy = true; update()
    let errors: string[] = []
    try {
      while (true) {
        if (!wanted() || (!active && restore.length)) {
          errors = await release()
          if (errors.length || !wanted()) break
        }
        if (active) break
        for (const apply of acquire) {
          if (!wanted()) break
          restore.unshift(await apply())
        }
        if (wanted()) { active = true; break }
      }
    } catch (error) {
      enabled = false
      errors = [String(error), ...await release()]
    } finally {
      busy = false
      update(errors.join("; "))
    }
  }
  return {
    setBattery(value: boolean | null) { if (!stopped && value !== battery) { battery = value; return reconcile() } },
    toggle() {
      if (stopped || battery === null || busy) return
      if (!restore.length || active || enabled) enabled = !enabled
      return reconcile()
    },
    stop() { stopped = true; return reconcile() },
  }
}
