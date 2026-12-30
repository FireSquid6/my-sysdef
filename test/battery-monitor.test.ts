import { expect, test } from "bun:test";
import { compare, processCounter, report } from "../scripts/battery-monitor.ts";

test("parses Linux comm with parentheses and keys CPU usage by PID and start time", () => {
  const fields = ["S", ...Array(19).fill("0")];
  fields[11] = "300"; fields[12] = "20"; fields[19] = "1234";
  expect(processCounter("42", `42 (name (x)) ${fields.join(" ")}`, 100)).toEqual(["42:1234", ["name (x)", 3.2]]);
});

test("attributes battery-only CPU, ignores reused processes and estimates energy from charge lost", () => {
  const start = { at: 0, monotonic: 0, power: { status: "Discharging", charge: 2000000, voltage: 12000000 }, brightness: 50,
    programs: { "1:11": ["old", 1], "2:11": ["browser", 11] }, units: { n: ["nanosync.service", 45] } } satisfies Parameters<typeof compare>[0];
  const end = { ...start, at: 30000, monotonic: 30000, power: { ...start.power, charge: 1990000 },
    programs: { "1:99": ["reused", 10], "2:11": ["browser", 14] }, units: { n: ["nanosync.service", 47] } } satisfies Parameters<typeof compare>[1];
  const row = compare(start, end)!;
  expect(row.wh).toBeCloseTo(0.12);
  expect(row.programs).toEqual({ browser: 3 });
  expect(row.units).toEqual({ "nanosync.service": 2 });
  expect(compare(start, { ...end, at: 120000, monotonic: 120000 })).toBeUndefined();
  expect(compare(start, { ...end, monotonic: 5000 })).toBeUndefined();
  expect(compare(start, { ...end, power: { status: "Charging" } })).toBeUndefined();
  const rows = Array.from({ length: 5 }, (_, i) => ({ ...row, at: i * 30000 }));
  const ac = { ...row, at: 180000, onBattery: false, wh: undefined, programs: { "AC-only-program": 100 } };
  const result = report({ start: 0, minutes: 10 }, [...rows, ac], 240000);
  expect(result).toContain("On battery: 2.5 min | Not discharging: 0.5 min | Unobserved: 1.0 min");
  expect(result).toContain("0.60 Wh / 2.5 min = 14.40 W average");
  expect(result).toContain("backlight 50%");
  expect(result).not.toContain("AC-only-program");
});

test("prefers hardware energy and ignores counter resets", () => {
  const start = { at: 0, monotonic: 0, power: { status: "Discharging", energy: 500000 }, programs: {}, units: { a: ["test.service", 20] } } satisfies Parameters<typeof compare>[0];
  const row = compare(start, { ...start, at: 30000, monotonic: 30000, power: { status: "Discharging", energy: 400000 }, units: { a: ["test.service", 1] } })!;
  expect(row.wh).toBeCloseTo(0.1);
  expect(row.units).toEqual({});
});
