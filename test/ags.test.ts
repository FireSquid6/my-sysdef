import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { trayPixels } from "../ags/tray-model";
import { batteryClass, batteryLabel, networkLabel, nmFields } from "../ags/system-model";
const root = path.resolve(import.meta.dir, "..");

describe("AGS sidebar styling", () => {
  test("matches the configured Hyprland outer gap, border and corner radius", () => {
    const hypr = fs.readFileSync(path.join(root, "dotfiles/hypr/hyprland.lua"), "utf8");
    const sidebar = fs.readFileSync(path.join(root, "ags/sidebar.tsx"), "utf8");
    const css = fs.readFileSync(path.join(root, "ags/style.css"), "utf8");
    const gap = Number(hypr.match(/gaps_out = (\d+)/)![1]);
    const border = Number(hypr.match(/border_size = (\d+)/)![1]);
    const rounding = Number(hypr.match(/rounding = (\d+)/)![1]);
    for (const edge of ["Top", "Bottom", "Left"]) expect(sidebar).toContain(`margin${edge}={${gap}}`);
    const panel = css.match(/\.sidebar-panel\s*\{([^}]+)\}/)![1]!;
    expect(panel).toContain(`border: ${border}px solid`);
    expect(panel).toContain(`border-radius: ${rounding}px`);
  });
});

describe("AGS system status", () => {
  test("tray pixmaps convert ARGB safely and reject oversized or malformed data", () => {
    expect(trayPixels([[1, 1, [128, 255, 64, 32]]])?.rgba).toEqual(new Uint8Array([255, 64, 32, 128]));
    expect(trayPixels([[10000, 10000, []]] )).toBeNull();
    expect(trayPixels([[2, 2, [255]]])).toBeNull();
    expect(trayPixels(null)).toBeNull();
  });
  test("NetworkManager escaping and connected-device preference", () => {
    expect(nmFields("wifi:connected:Office\\: north\\\\west")).toEqual(["wifi", "connected", "Office: north\\west"]);
    expect(networkLabel("ethernet:connected:Wired\nwifi:connected:Home")).toBe(" Home");
    expect(networkLabel("wifi:disconnected:\nloopback:connected:lo")).toBe("󱚼 Offline");
    expect(networkLabel("ethernet:connected:Wired")).toBe("󰈀 Wired");
  });
  test("battery thresholds and charging match the previous Tokyo Night bar", () => {
    expect(batteryLabel(99, "Charging")).toBe("󰂄 99%");
    expect(batteryLabel(140, "Full")).toBe(" 100%");
    expect(batteryClass(15, "Discharging")).toBe("critical");
    expect(batteryClass(30, "Discharging")).toBe("warning");
    expect(batteryClass(10, "Charging")).toBe("charging");
  });
});
