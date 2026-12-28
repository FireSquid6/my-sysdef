import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { launchProject } from "./project-launch.js";
const source = await readFile(new URL("./main.js", import.meta.url), "utf8");
import { parsePath, resolvePath, matchingDirectories } from "./paths.js";
const helpers = { parsePath, resolvePath, matchingDirectories };

function setup(overrides = {}) {
  const tasks = [], bindings = [], actions = new Map(), contexts = [];
  function element() {
    let proxy;
    proxy = new Proxy({}, { get: (_target, name) => (...args) => {
      if (name === "on_action") actions.set(args[0], args[1]);
      if (name === "key_context") contexts.push(args[0]);
      if (name === "when" && args[0]) args[1](proxy);
      return proxy;
    } });
    return proxy;
  }
  const cx = { bind_keys(keys) { bindings.push(...keys); }, stop_propagation() {}, notify() {}, focus_handle() { return {}; }, timer: { after() {} }, spawn(fn) { tasks.push(fn(cx)); } };
  const dependencies = {
    div: element, v_flex: element, h_flex: element, Input: { new: element }, theme: () => ({}),
    launchProject, reportContext() {}, View: class {}, ...helpers, home: () => "/home/local", spaces: () => [], machines: () => [{ name: null }, { name: "remote" }],
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    InputState: { new: options => ({ text: options.value, handlers: {}, on(event, fn) { this.handlers[event] = fn; }, focus() {}, value() { return this.text; }, set_value(value) { this.text = value; } }) },
    readdir: async () => [{ name: "local-project", isDirectory: () => true }],
    exec: async (_cmd, args) => ({ code: 0, stdout: args[1].includes("$HOME") ? "/srv/remote-home" : "remote-project\0" }),
    run() {}, props: () => ({ overlay: "source-picker" }), closeOverlay() {},
    nextCommand: () => new Promise(() => {}), shared: () => undefined, ...overrides,
  };
  const Picker = new Function(...Object.keys(dependencies), source.replace(/^import .*;$/gm, "").replace("export default class", "return class"))(...Object.values(dependencies));
  const view = new Picker();
  // Command listeners intentionally never finish; mocked IO settles by next tick.
  const settle = async () => { await new Promise(setImmediate); };
  return { view, cx, settle, tasks, bindings, actions, contexts };
}

test("the selected root survives switching machines in the directory picker", async () => {
  const { view, cx, settle } = setup({ props: () => ({ overlay: "source-picker", root: "worktrees" }) });
  view.init({}, cx);
  await settle();
  assert.equal(view.input.value(), "~/worktrees/");
  view.cycleMachine(cx);
  await settle();
  assert.equal(view.machine, "remote");
  assert.equal(view.input.value(), "~/worktrees/");
  assert.equal(view.folder, "/srv/remote-home/worktrees");
});

test("a missing Home cell prefill falls back to its root without creating a space", async () => {
  const asked = [];
  const { view, cx, settle } = setup({
    props: () => ({ root: "worktrees", browseMachine: "", prefill: "~/worktrees/project/fix" }),
    readdir: async path => {
      asked.push(path);
      if (path.endsWith("/project")) throw new Error("missing directory");
      return [];
    },
    run() { assert.fail("opening the picker must not create a space"); },
  });
  view.init({}, cx);
  await settle();
  assert.deepEqual(asked, ["/home/local/worktrees/project", "/home/local/worktrees"]);
  assert.equal(view.input.value(), "~/worktrees/");
  assert.equal(view.error, null);
});

test("Enter submits the exact typed path even with a highlighted child", async () => {
  const { view, cx, settle } = setup();
  view.init({}, cx); await settle();
  view.input.set_value("~/source/");
  view.directories = ["unwanted-child"]; view.at = 0;
  const opened = []; view.open = value => opened.push(value);
  view.input.handlers.submit({}, cx);
  assert.deepEqual(opened, ["~/source/"]);
  view.input.set_value("~/source/nonmatching");
  view.loading = true; view.pathError = true;
  view.input.handlers.submit({}, cx);
  assert.equal(opened[1], "~/source/nonmatching");
});

test("picker-scoped Tab action consumes completion instead of moving focus", async () => {
  const { view, cx, settle, bindings, actions, contexts } = setup();
  view.init({}, cx); await settle();
  view.render();
  assert.deepEqual(bindings, [{ keystroke: "tab", action: "source-picker-complete", context: "SourcePicker" }]);
  assert.ok(contexts.includes("SourcePicker"));
  let stopped = 0, focused = 0;
  cx.stop_propagation = () => stopped++;
  view.input.focus = () => focused++;
  view.directories = ["first", "second"]; view.at = 1;
  actions.get(bindings[0].action)({}, cx);
  assert.equal(view.input.value(), "~/source/first/");
  assert.equal(focused, 1);
  await settle();
  view.directories = [];
  actions.get(bindings[0].action)({}, cx);
  assert.equal(view.input.value(), "~/source/first/");
  assert.equal(stopped, 2, "Tab must not fall through even without matches");
});

test("app-level Tab completion command completes the first result", async () => {
  const keys = JSON.parse(await readFile(new URL("../../keys.json", import.meta.url), "utf8"));
  assert.equal(keys["mod:source-picker"].tab, "source-picker.complete");
  let deliver;
  const { view, cx, settle } = setup({
    nextCommand: () => new Promise(resolve => { deliver = resolve; }),
  });
  view.init({}, cx); await settle();
  view.directories = ["first-match", "second-match"]; view.at = 1;
  deliver("complete"); await settle();
  assert.equal(view.input.value(), "~/source/first-match/");
  assert.equal(view.folder, "/home/local/source/first-match");
  assert.equal(view.opening, false);
  // No matches: Tab leaves the input unchanged, without creating a workspace.
  view.directories = [];
  deliver("complete"); await settle();
  assert.equal(view.input.value(), "~/source/first-match/");
});

for (const machine of ["", "remote"]) test(`${machine || "local"} exact path reuses a workspace only on the same machine`, async () => {
  const calls = [], checked = [], closed = [];
  const { view, cx, settle } = setup({
    spaces: () => [
      { id: "outside-home", machine, folder: "/archive/unrelated" },
      { id: "wrong-machine", machine: machine ? "" : "remote", folder: "/home/user/projects/example" },
      { id: "existing", machine, folder: "/home/user/projects/example/" },
    ],
    exec: async (cmd, args, options) => {
      assert.equal(cmd, "sh"); assert.equal(options.on ?? "", machine);
      assert.equal(args[1], '[ -d "$1" ]'); checked.push(args[3]);
      return { code: 0, stdout: "" };
    },
    run: (...args) => calls.push(args), closeOverlay: id => closed.push(id),
  });
  Object.assign(view, { machine, homes: new Map([[machine, "/home/user"]]) });
  view.open("/home/user/projects/example", cx); await settle();
  assert.deepEqual(checked, ["/home/user/projects/example"]);
  assert.deepEqual(calls, [["space.select", { id: "existing" }]]);
  assert.deepEqual(closed, ["source-picker"]);
  assert.equal(view.opening, false);
});

for (const machine of ["", "remote"]) test(`${machine || "local"} nonexistent paths and files do not open suggestions`, async () => {
  for (const missing of [false, true]) {
    const calls = [];
    const { view, cx, settle } = setup({
      exec: async (cmd, args, options) => {
        calls.push(cmd); assert.equal(options.on ?? "", machine);
        assert.equal(args[3], missing ? "/home/user/projects/missing" : "/home/user/projects/file");
        return { code: 1, stdout: "" };
      },
      run: () => calls.push("run"), closeOverlay: () => calls.push("close"),
    });
    Object.assign(view, { machine, homes: new Map([[machine, "/home/user"]]), directories: ["suggestion"], input: { value: () => "" }, scroll: { scroll_to_item() {} } });
    // Avoid directory refresh IO in this focused validation test.
    view.updatePath = () => {};
    view.open(missing ? "/home/user/projects/missing" : "/home/user/projects/file", cx); await settle();
    assert.match(view.error, /Could not open project/);
    assert.equal(view.opening, false);
    assert.deepEqual(calls, ["sh"]);
  }
});

for (const machine of ["", "remote"]) test(`${machine || "local"} Enter refuses paths outside that machine's home before opening`, async () => {
  const calls = [];
  const { view, cx, settle } = setup({
    exec: async () => { calls.push("exec"); return { code: 0, stdout: "" }; },
    run: () => calls.push("run"), closeOverlay: () => calls.push("close"),
  });
  Object.assign(view, { machine, homes: new Map([[machine, "/home/user"]]) });
  view.updatePath = () => {};
  for (const value of ["/etc", "~/../other", "/home/user-other/project"]) {
    view.open(value, cx); await settle();
    assert.match(view.error, /inside your home/);
    assert.equal(view.opening, false);
  }
  assert.deepEqual(calls, []);
});

test("project picker border follows Ctrl+Tab machines, including the local one", async () => {
  const { view, cx, settle } = setup({
    machines: () => [{ name: null }, { name: "minibox-one" }, { name: "desktop" }, { name: "mac-mini" }, { name: "unknown" }],
    shared: () => ({ machineColors: { "": "#bb9af7", desktop: "#7aa2f7", "mac-mini": "#ff7ac6", "minibox-one": "#2ac3a2", unknown: null } }),
    exec: async (_cmd, args) => ({ code: 0, stdout: args[1].includes("$HOME") ? "/srv/home" : "project\0" }),
  });
  view.init({}, cx); await settle();
  assert.equal(view.machineColor("border"), "#bb9af7");
  for (const color of ["#2ac3a2", "#7aa2f7", "#ff7ac6", "border", "#bb9af7"]) {
    view.cycleMachine(cx); await settle();
    assert.equal(view.machineColor("border"), color);
  }
  assert.ok(source.includes("border_color(this.machineColor(t.border))"));
});

test("defaults to current space's machine and resolves that machine's ~/source", async () => {
  const { view, cx, settle } = setup({ spaces: () => [{ active: true, machine: "remote" }] });
  view.init({}, cx); await settle();
  assert.equal(view.machine, "remote");
  assert.equal(view.folder, "/srv/remote-home/source");
  assert.deepEqual(view.rows(), ["remote-project"]);
});

test("cycling resets path, excludes temporary machines, and wraps back to local", async () => {
  const { view, cx, settle } = setup({ machines: () => [{ name: null }, { name: "remote" }, { name: "sandbox", temporary: true }] });
  view.init({}, cx); await settle();
  view.input.set_value("~/Documents/");
  view.cycleMachine(cx); await settle();
  assert.equal(view.machine, "remote"); assert.equal(view.input.value(), "~/source/");
  assert.equal(view.folder, "/srv/remote-home/source");
  view.cycleMachine(cx); await settle();
  assert.equal(view.machine, ""); assert.equal(view.folder, "/home/local/source");
  assert.deepEqual(view.rows(), ["local-project"]);
});

for (const machine of ["", "remote"]) test(`${machine || "local"} project opens a blank agent terminal, editor, and two shell tabs`, async () => {
  const calls = [], selections = [], closed = [];
  const { view, cx, settle } = setup({
    run: (...args) => selections.push(args), closeOverlay: id => closed.push(id),
    exec: async (command, args) => {
    if (command === "sh") return { code: 0, stdout: "" };
    assert.equal(command, "herdr-app");
    calls.push([args[1], JSON.parse(args[2])]);
    return { code: 0, stdout: JSON.stringify({ space: "remote/sp1", tab: "remote/tb1" }) };
  } });
  Object.assign(view, { machine, homes: new Map([[machine, "/srv/user"]]), folder: "/srv/user/source", loading: false, pathError: false });
  view.open("/srv/user/source/project", cx); await settle();
  assert.equal(calls.length, 4);
  assert.deepEqual(selections, [["tab.select", { id: "remote/tb1" }]]);
  assert.deepEqual(closed, ["source-picker"]);
  assert.equal(calls[0][1].machine, machine);
  assert.equal(calls[0][1].tab, "agent");
  assert.deepEqual(calls.map(([, args]) => args.name), ["project", "editor", "term1", "term2"]);
  assert.deepEqual(calls.map(([, args]) => args.argv), [undefined, ["nvim"], undefined, undefined]);
  for (const [, args] of calls) assert.equal(args.folder, "/srv/user/source/project");
  for (const [, args] of calls.slice(1)) assert.equal(args.space, "remote/sp1");
});

test("picker delegates project setup to the shared launcher", async () => {
  const calls = [];
  const { view, cx, settle } = setup({ launchProject: async (...args) => calls.push(args) });
  Object.assign(view, { machine: "remote", homes: new Map([["remote", "/srv"]]), folder: "/srv/source", loading: false });
  view.open("/srv/source/project", cx); await settle();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][0], { name: "project", folder: "/srv/source/project", machine: "remote" });
  assert.equal(typeof calls[0][1].exec, "function");
  assert.equal(typeof calls[0][1].selectTab, "function");
});

test("worktree handoff opens the exact checkout on its original machine", async () => {
  const calls = [], closed = [];
  const project = { folder: "/srv/linked trees/project", machine: "remote" };
  const { view, cx, settle } = setup({
    props: () => ({ overlay: "handoff", project }),
    exec: async (command, args, options) => {
      if (args[0] === "-c" && args[1] === '[ -d "$1" ]') calls.push([command, args.at(-1), options.on]);
      return { code: 0, stdout: "" };
    },
    launchProject: async args => calls.push(args),
    closeOverlay: id => closed.push(id),
  });
  view.init({}, cx); await settle();
  assert.deepEqual(calls, [["sh", project.folder, project.machine], { ...project, name: "project" }]);
  assert.deepEqual(closed, ["handoff"]);
});

test("picker leaves overlay open and reports retained resources when shared launch fails", async () => {
  const { view, cx, settle } = setup({
    launchProject: async () => { throw new Error("Space remote/sp1 retained; term1 failed: offline"); },
    run() { assert.fail("must not select on failure"); },
    closeOverlay() { assert.fail("must not close on failure"); },
  });
  view.init({}, cx); await settle();
  view.open("local-project", cx); await settle();
  assert.equal(view.opening, false);
  assert.match(view.error, /remote\/sp1 retained; term1 failed: offline/);
});

test("a slow previous machine cannot overwrite the newly selected machine", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { view, cx, settle } = setup({ spaces: () => [{ active: true, machine: "remote" }], exec: () => pending });
  view.init({}, cx);
  view.cycleMachine(cx);
  release({ code: 0, stdout: "/remote/home" });
  await settle();
  assert.equal(view.machine, ""); assert.equal(view.folder, "/home/local/source");
  assert.deepEqual(view.rows(), ["local-project"]);
});
