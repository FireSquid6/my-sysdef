#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const sampleMs = 30_000;
const windowMs = 300_000;
type Counters = Record<string, [name: string, seconds: number]>;
type Usage = Record<string, number>;
type Power = { status: string; energy?: number; charge?: number; voltage?: number };
type Sample = { at: number; monotonic: number; power: Power; brightness?: number; profile?: string; programs: Counters; units: Counters };
type Interval = { at: number; ms: number; onBattery: boolean; wh?: number; brightness?: number; profile?: string; programs: Usage; units: Usage };
type Header = { start: number; minutes: number };

function text(path: string) {
  try { return readFileSync(path, "utf8").trim(); }
  catch (error) {
    if (["ENOENT", "ESRCH", "EACCES", "EPERM", "ENODEV", "ENODATA"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}
function number(path: string) {
  const value = text(path);
  return value && Number.isFinite(Number(value)) ? Number(value) : undefined;
}
function dirs(path: string) {
  try { return readdirSync(path, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

export function processCounter(pid: string, stat: string, ticks: number): [string, Counters[string]] | undefined {
  const start = stat.indexOf("("), end = stat.lastIndexOf(")");
  if (start < 0 || end <= start) return;
  const fields = stat.slice(end + 2).split(/\s+/);
  const cpu = (Number(fields[11]) + Number(fields[12])) / ticks;
  if (!fields[19] || !Number.isFinite(cpu)) return;
  return [`${pid}:${fields[19]}`, [stat.slice(start + 1, end).replace(/[\x00-\x1f\x7f-\x9f]/g, "?"), cpu]];
}

function unitCounters(root = "/sys/fs/cgroup", result: Counters = {}): Counters {
  for (const name of dirs(root)) {
    const path = join(root, name);
    if (name.endsWith(".service") && !/^user@\d+\.service$/.test(name)) {
      const usec = text(join(path, "cpu.stat"))?.match(/^usage_usec (\d+)$/m)?.[1];
      if (usec) {
        const inode = statSync(path, { throwIfNoEntry: false })?.ino;
        if (inode !== undefined) result[`${path}:${inode}`] = [name, Number(usec) / 1e6];
      }
    } else if (name.endsWith(".slice") || /^user@\d+\.service$/.test(name)) unitCounters(path, result);
  }
  return result;
}

function sample(battery: string, backlight: string | undefined, ticks: number): Sample {
  const programs: Counters = {};
  for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
    const stat = text(`/proc/${pid}/stat`);
    const parsed = stat && processCounter(pid, stat, ticks);
    if (parsed) programs[parsed[0]] = parsed[1];
  }
  const max = backlight && number(join(backlight, "max_brightness"));
  const current = backlight ? number(join(backlight, "actual_brightness")) : undefined;
  return {
    at: Date.now(), monotonic: performance.now(), programs, units: unitCounters(),
    power: { status: text(join(battery, "status")) ?? "Unknown", energy: number(join(battery, "energy_now")),
      charge: number(join(battery, "charge_now")), voltage: number(join(battery, "voltage_now")) },
    brightness: max && current !== undefined ? 100 * current / max : undefined,
    profile: text("/sys/firmware/acpi/platform_profile"),
  };
}

function add(target: Usage, name: string, seconds: number) {
  target[name] = (target[name] ?? 0) + seconds;
}
function delta(before: Counters, after: Counters) {
  const usage: Usage = Object.create(null);
  for (const [key, [name, seconds]] of Object.entries(after)) {
    const prior = before[key]?.[1];
    if (prior !== undefined && seconds > prior) add(usage, name, seconds - prior);
  }
  return usage;
}

export function compare(before: Sample, after: Sample): Interval | undefined {
  const ms = after.at - before.at;
  if (ms <= 0 || ms > sampleMs * 2.5 || Math.abs(ms - (after.monotonic - before.monotonic)) > 2_000 ||
    [before.power.status, after.power.status].includes("Unknown")) return;
  const onBattery = before.power.status === "Discharging";
  if (onBattery !== (after.power.status === "Discharging")) return;
  const { power: a } = before, { power: b } = after;
  let wh: number | undefined;
  if (onBattery) {
    if (a.energy !== undefined && b.energy !== undefined) wh = (a.energy - b.energy) / 1e6;
    else if (a.charge !== undefined && b.charge !== undefined && a.voltage && b.voltage)
      wh = (a.charge - b.charge) * (a.voltage + b.voltage) / 2e12;
  }
  return { at: before.at, ms, onBattery, wh, brightness: before.brightness, profile: before.profile,
    programs: delta(before.programs, after.programs), units: delta(before.units, after.units) };
}

const ranked = (usage: Usage) => Object.entries(usage).sort((a, b) => b[1] - a[1]);
const mins = (ms: number) => (ms / 60_000).toFixed(1);
const watts = (wh: number, ms: number) => wh * 3_600_000 / ms;
const blank = (): Usage => Object.create(null);

export function report(header: Header, intervals: Interval[], now: number) {
  const battery = intervals.filter(i => i.onBattery);
  const duration = (rows: Interval[]) => rows.reduce((sum, i) => sum + i.ms, 0);
  const sumWh = (rows: Interval[]) => rows.reduce((sum, i) => sum + (i.wh ?? 0), 0);
  const energy = (rows: Interval[]) => rows.filter(i => i.wh !== undefined);
  const coverage = duration(intervals), batteryMs = duration(battery), measured = duration(energy(battery)), wh = sumWh(battery);
  const elapsed = Math.max(0, Math.min(now - header.start, header.minutes * 60_000));
  const lines = [`Battery monitor — ${new Date(header.start).toISOString()} (${mins(elapsed)} / ${header.minutes} min)`,
    `On battery: ${mins(batteryMs)} min | Not discharging: ${mins(coverage - batteryMs)} min | Unobserved: ${mins(Math.max(0, elapsed - coverage))} min`,
    measured && wh >= 0 ? `Battery drain: ${wh.toFixed(2)} Wh / ${mins(measured)} min = ${watts(wh, measured).toFixed(2)} W average` : "Not enough valid battery energy data for an average."];
  for (const [key, label] of [["programs", "process names"], ["units", "systemd services"]] as const) {
    const usage = blank();
    for (const row of battery) for (const [name, sec] of Object.entries(row[key])) add(usage, name, sec);
    lines.push(`\nTop ${label} on battery (CPU time; not watts):`);
    for (const [name, sec] of ranked(usage).slice(0, 10))
      lines.push(`  ${name.padEnd(34)} ${sec.toFixed(1).padStart(8)} CPU-s   ${(100_000 * sec / batteryMs).toFixed(1)}% of one core`);
    if (!Object.keys(usage).length) lines.push("  No measured on-battery activity.");
  }
  const windows = new Map<number, Interval[]>();
  for (const row of energy(battery)) {
    const key = Math.floor(row.at / windowMs) * windowMs;
    const rows = windows.get(key) ?? [];
    rows.push(row); windows.set(key, rows);
  }
  const peaks = [...windows].map(([at, rows]) => ({ at, rows, ms: duration(rows), w: watts(sumWh(rows), duration(rows)) }))
    .filter(w => w.ms >= windowMs / 2 && w.w >= 0).sort((a, b) => b.w - a.w).slice(0, 5);
  lines.push("\nHighest-draw five-minute windows (at least half observed):");
  for (const { at, rows, w, ms } of peaks) {
    const usage = blank();
    for (const row of rows) for (const [name, seconds] of Object.entries(row.programs)) add(usage, name, seconds);
    const brightness = rows.filter(r => r.brightness !== undefined);
    const average = brightness.reduce((sum, r) => sum + r.brightness! * r.ms, 0) / duration(brightness);
    const profiles = [...new Set(rows.map(r => r.profile).filter(Boolean))].join(", ") || "unknown";
    lines.push(`  ${new Date(at).toLocaleString()}  ${w.toFixed(2)} W (${mins(ms)} min) | backlight ${Number.isFinite(average) ? `${average.toFixed(0)}%` : "unknown"} | profile ${profiles} | CPU: ${ranked(usage).slice(0, 3).map(([name]) => name).join(", ") || "none"}`);
  }
  if (!peaks.length) lines.push("  Not enough on-battery data yet.");
  lines.push("\nCompare the highest-CPU candidate enabled → disabled → enabled at the same brightness and workload. Compare watts, not CPU percentages. If high draw persists with low CPU, test backlight, GPU/video, and radios separately.",
    "Service and process rankings overlap; do not add them. Process polling can miss short-lived tasks. Sleep, power transitions and long gaps are excluded.");
  return lines.join("\n") + "\n";
}

function load(file: string): [Header, Interval[]] {
  const [first, ...rows] = readFileSync(file, "utf8").trimEnd().split("\n");
  const header = JSON.parse(first ?? "null") as Header | null;
  if (!header || !Number.isSafeInteger(header.start) || !Number.isSafeInteger(header.minutes) || header.minutes <= 0)
    throw new Error("Invalid capture header");
  return [header, rows.filter(Boolean).map(line => JSON.parse(line) as Interval)];
}

async function record(file: string, minutes: number) {
  if (!Number.isSafeInteger(minutes) || minutes <= 0) throw new Error("Minutes must be a positive integer");
  const root = "/sys/class/power_supply";
  const battery = readdirSync(root).map(name => join(root, name)).find(path => text(join(path, "type")) === "Battery" && text(join(path, "scope")) !== "Device");
  if (!battery) throw new Error("No system battery found");
  const brightnessDevice = readdirSync("/sys/class/backlight")[0];
  const backlight = brightnessDevice && join("/sys/class/backlight", brightnessDevice);
  const clock = Bun.spawnSync(["getconf", "CLK_TCK"]);
  const ticks = Number(clock.stdout.toString().trim());
  if (!clock.success || !Number.isInteger(ticks) || ticks <= 0) throw new Error("Cannot read CPU clock ticks");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ start: Date.now(), minutes }) + "\n", { flag: "wx", mode: 0o600 });
  const [header] = load(file);
  if (header.minutes !== minutes) throw new Error("Use the original duration when resuming a capture");
  const end = header.start + minutes * 60_000;
  if (Date.now() < end) {
    let before = sample(battery, backlight || undefined, ticks);
    while (before.at < end) {
      await Bun.sleep(Math.max(0, Math.min(sampleMs, end - Date.now())));
      const after = sample(battery, backlight || undefined, ticks);
      const row = compare(before, after);
      if (row) appendFileSync(file, JSON.stringify(row) + "\n");
      before = after;
    }
  }
  const output = file.replace(/\.jsonl$/, "") + ".report.txt";
  if (!existsSync(output)) writeFileSync(output, report(...load(file), Date.now()), { flag: "wx", mode: 0o600 });
  console.log(output);
}

if (import.meta.main) {
  const [, , command, file, minutes = "10"] = Bun.argv;
  try {
    if (!file?.endsWith(".jsonl")) throw new Error("Usage: battery-monitor.ts record FILE.jsonl [MINUTES] | report FILE.jsonl");
    if (command === "record") await record(file, Number(minutes));
    else if (command === "report") console.log(report(...load(file), Date.now()).trimEnd());
    else throw new Error("Expected record or report");
  } catch (error) { console.error(`battery-monitor: ${(error as Error).message}`); process.exitCode = 1; }
}
