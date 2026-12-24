import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const root = path.resolve(import.meta.dir, "..");
const read = (name: string) => fs.readFileSync(path.join(root, name), "utf8");

describe("Hyprlock and hypridle", () => {
  test("locks before sleep and preserves idle timings without automatic suspend or unlock", () => {
    const idle = read("dotfiles/hypr/hypridle.conf");
    expect(idle).toContain("lock_cmd = bash ~/.config/hypr/hyprlock.sh");
    expect(idle).toContain("before_sleep_cmd = loginctl lock-session");
    expect(idle).toContain("inhibit_sleep = 3");
    expect(idle).toContain("timeout = 180");
    expect(idle).toContain('on-timeout = bash ~/.config/hypr/hypridle-battery.sh low-power-off');
    expect(idle).toContain('on-resume = bash ~/.config/hypr/hypridle-battery.sh low-power-resume');
    expect(idle).toContain("timeout = 300");
    expect(idle).toContain("timeout = 500");
    expect(idle).toContain('after_sleep_cmd = bash ~/.config/hypr/monitor-power.sh resume');
    expect(idle).toContain('on-resume = bash ~/.config/hypr/monitor-power.sh resume');
    expect(idle).toContain('on-timeout = bash ~/.config/hypr/hypridle-battery.sh lock');
    expect(idle).toContain('on-timeout = bash ~/.config/hypr/hypridle-battery.sh screens-off');
    expect(read("dotfiles/hypr/hypridle-battery.sh")).toContain('hl.dsp.dpms({ action = "disable" })');
    expect(idle).not.toContain("swaylock");
    expect(idle).not.toMatch(/(?:on-timeout|unlock_cmd)\s*=.*(?:suspend|unlock-session)/);
  });
  test("monitor power shortcut remains available while locked", () => {
    expect(read("dotfiles/hypr/hyprland.lua")).toContain('hl.bind("SUPER + ALT + G", toggle_monitor_power, { locked = true })');
  });
  test("automatic idle actions only execute on a discharging system battery (mock commands)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sysdef-idle-battery-"));
    const power = path.join(dir, "power"), calls = path.join(dir, "calls");
    fs.mkdirSync(power);
    for (const name of ["loginctl", "hyprctl"]) {
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nprintf '%s\\n' '${name}' \"$@\" >> \"$TEST_CALLS\"\n`, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(dir, "hostname"), '#!/bin/sh\nprintf "%s\\n" "$TEST_HOST"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "ags"), '#!/bin/sh\nprintf \'{"ok":true,"value":%s}\\n\' "$TEST_LOW_POWER"\n', { mode: 0o755 });
    function supply(name: string, values: Record<string, string>) {
      const folder = path.join(power, name);
      fs.mkdirSync(folder, { recursive: true });
      for (const [key, value] of Object.entries(values)) fs.writeFileSync(path.join(folder, key), value + "\n");
    }
    async function run(action = "lock", host = "deisslaptop", lowPower = false) {
      fs.rmSync(calls, { force: true });
      const child = Bun.spawn(["bash", path.join(root, "dotfiles/hypr/hypridle-battery.sh"), action], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SYSDEF_POWER_SUPPLY_DIR: power, TEST_CALLS: calls,
          XDG_RUNTIME_DIR: dir, HYPRLAND_INSTANCE_SIGNATURE: "test", TEST_HOST: host, TEST_LOW_POWER: String(lowPower) },
        stdout: "pipe", stderr: "pipe",
      });
      expect(await child.exited).toBe(0);
      return fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "";
    }
    try {
      expect(await run()).toBe(""); // desktop with no battery
      supply("mouse", { type: "Battery", scope: "Device", status: "Discharging" });
      expect(await run()).toBe("");
      supply("BAT0", { type: "Battery", scope: "System", status: "Charging", present: "1" });
      expect(await run()).toBe("");
      supply("BAT0", { status: "Full" });
      expect(await run()).toBe("");
      supply("BAT0", { status: "Unknown" });
      expect(await run()).toBe("");
      supply("BAT0", { status: "Discharging" });
      expect(await run()).toBe("loginctl\nlock-session\n");
      expect(await run("screens-off")).toBe('hyprctl\ndispatch\nhl.dsp.dpms({ action = "disable" })\n');
      expect(await run("low-power-off")).toBe("");
      expect(await run("low-power-off", "kotoko", true)).toBe("");
      expect(await run("low-power-resume")).toBe("");
      expect(await run("low-power-off", "deisslaptop", true)).toContain('action = "disable"');
      supply("AC", { type: "Mains", online: "1" });
      expect(await run("low-power-resume")).toContain('action = "enable"'); // plugging in must not strand a blank screen
      expect(await run("low-power-off", "deisslaptop", true)).toBe("");
      expect(await run()).toBe(""); // external power overrides stale battery status
      supply("AC", { online: "0" });
      expect(await run()).toBe("loginctl\nlock-session\n");
      supply("BAT0", { present: "0" });
      expect(await run()).toBe("");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("uses opaque Tokyo Night styling and PAM, with no manual lock shortcut", () => {
    const lock = read("dotfiles/hypr/hyprlock.conf");
    expect(lock).toContain("color = rgb(1a1b26)");
    expect(lock).toContain("outer_color = rgb(bb9af7)");
    expect(lock).toContain("module = hyprlock");
    expect(lock).not.toContain("screenshot");
    expect(read("dotfiles/hypr/hyprland.lua")).not.toContain('hl.bind("SUPER + CTRL + L"');
    expect(read("dotfiles/hypr/hyprland.conf")).not.toContain("bind = $mainMod CONTROL, L,");
  });
  test("loads one static scene image over an opaque base without periodic reloads", () => {
    const config = read("dotfiles/hypr/hyprlock.conf");
    expect(config).toContain("zindex = -2");
    expect(config).toContain("zindex = -1");
    expect(config).toMatch(/^\s*reload_time = -1\s*$/m);
    expect(config).not.toMatch(/^\s*reload_time = (?:0|[1-9]\d*)\s*$/m);
    // An empty image path lets Hyprlock run the selector once on startup.
    const imageLayer = config.split("background {")[2]!;
    expect(imageLayer).toMatch(/^\s*path =\s*$/m);
    expect(config).toContain("hyprlock-background.sh");
    expect(config).toContain("enabled = false");
    expect(config).not.toContain("SIGUSR");
    const png = fs.readFileSync(path.join(root, "dotfiles/hypr/lock-background.png"));
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png[25]).toBe(2); // PNG RGB color type: no alpha channel.
  });
  test("lock image selection honors enabled mode, freshness, fallback and safe instance names", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sysdef-lock-image-"));
    const runtime = path.join(dir, "run with spaces"), state = path.join(dir, "state"), home = path.join(dir, "home");
    fs.mkdirSync(path.join(runtime, "sysdef-wallpaper-sysdef-test"), { recursive: true });
    fs.mkdirSync(path.join(state, "sysdef"), { recursive: true });
    const config = path.join(home, ".config");
    fs.mkdirSync(path.join(config, "hypr"), { recursive: true });
    const image = path.join(runtime, "sysdef-wallpaper-sysdef-test/frame.png"), fallback = path.join(config, "hypr/lock-background.png");
    fs.writeFileSync(fallback, "static fixture");
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: state, SYSDEF_AGS_INSTANCE: "sysdef-test" };
    const select = async (overrides = {}) => {
      const child = Bun.spawn(["bash", path.join(root, "dotfiles/hypr/hyprlock-background.sh")], { env: { ...env, ...overrides }, stdout: "pipe", stderr: "pipe" });
      const result = (await new Response(child.stdout).text()).trim();
      expect(await child.exited).toBe(0); return result;
    };
    try {
      expect(await select()).toBe(fallback);
      fs.writeFileSync(image, "frame fixture");
      expect(await select()).toBe(image);
      fs.writeFileSync(path.join(state, "sysdef/wallpaper"), "hyprpaper\n");
      expect(await select()).toBe(fallback);
      fs.writeFileSync(path.join(state, "sysdef/wallpaper"), "animated\n");
      fs.utimesSync(image, new Date(0), new Date(0));
      expect(await select()).toBe(fallback);
      fs.utimesSync(image, new Date(), new Date());
      expect(await select({ SYSDEF_AGS_INSTANCE: "../unsafe" })).toBe(fallback);
      expect(await select({ XDG_RUNTIME_DIR: "" })).toBe(fallback);
      fs.unlinkSync(image); fs.unlinkSync(fallback);
      expect(await select()).toBe("");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("serializes lock requests and requires authentication immediately (mock locker only)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sysdef-hyprlock-test-"));
    const calls = path.join(dir, "calls");
    const release = path.join(dir, "release");
    fs.writeFileSync(path.join(dir, "hyprlock"), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$TEST_CALLS"\nfor ((i=0; i<100; i++)); do test -e "$TEST_RELEASE" && break; sleep 0.02; done\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, XDG_RUNTIME_DIR: dir, TEST_CALLS: calls, TEST_RELEASE: release };
    const first = Bun.spawn(["bash", path.join(root, "dotfiles/hypr/hyprlock.sh")], { env, stdout: "pipe", stderr: "pipe" });
    try {
      for (let i = 0; i < 100 && !fs.existsSync(calls); i++) await Bun.sleep(10);
      expect(fs.existsSync(calls)).toBe(true);
      const second = Bun.spawn(["bash", path.join(root, "dotfiles/hypr/hyprlock.sh")], { env, stdout: "pipe", stderr: "pipe" });
      expect(await second.exited).toBe(0);
      expect(fs.readFileSync(calls, "utf8")).toBe("--grace 0 --no-fade-in\n");
      expect(fs.statSync(path.join(dir, "sysdef-hyprlock.lock")).mode & 0o777).toBe(0o600);
    } finally {
      fs.writeFileSync(release, "");
      await first.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
