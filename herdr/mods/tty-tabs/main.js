import { View, div, svg } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { agents, machines, spaces, panes, focused, run, openOverlay, closeOverlay, theme, window, shared, setShared, layout, settings, nextCommand } from "herdr";
import { QuickTerminal } from "./quick-terminal.js";
import { ToolPopup } from "./terminal-popup.js";
import { BrowserWindows } from "./browser.js";
import { WorktreePopup } from "./worktree-popup.js";
import { openHelp } from "./help-context.js";
import { nextTerminalName, tabTitles } from "./titles.js";

// Machine colors stay the same under every theme, so their text color must too.
const INK = "#16161e";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.terminals = new Map();
    this.quick = new QuickTerminal();
    this.tools = new ToolPopup();
    this.worktree = new WorktreePopup();
    this.browser = new BrowserWindows();
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "help") openHelp();
        else if (command === "quick") this.quick.toggle(cx);
        else if (command === "quick-cycle") this.quick.cycle(cx);
        else if (command === "worktree") this.worktree.open(cx);
        else if (command === "open-shell-project") openOverlay({ mod: "tty-home", kind: "dialog", frame: "none",
          width: 420, height: 270 + 34 * Math.max(0, (shared("sidebar.projects")?.machines?.length ?? 0) - 4), props: { machinePicker: true } });
        else if (command === "new-space") run("space.new", { tab: "term1" });
        else if (command === "new-terminal" || command.startsWith("new-terminal:")) this.newTerminal(command.slice("new-terminal:".length));
        else if (command === "browser-tab") this.browser.open(cx);
        else if (command === "browser-right") this.browser.open(cx, { split: true });
        else if (command === "browser-window") this.browser.open(cx, { window: true });
        else if (command === "browser-take-over") this.browser.takeOver(cx);
        else if (command === "screen-tab") this.openScreen();
        else if (command.startsWith("peek:")) this.peekChild(command.slice("peek:".length));
        else if (command === "close-peek") this.closeChildPeek();
        else if (command === "children") {
          const workspace = spaces().find(space => space.active);
          if (workspace) openOverlay({ kind: "dialog", mod: "tty-workspace-search",
            width: 640, height: 420, props: { childSpace: workspace.id } });
        }
        else if (["yazi", "lazygit", "gh-dash"].includes(command)) this.tools.open(command, cx);
        else if (command === "terminal") {
          this.quick.hide();
          const f = focused();
          const all = panes().filter(p => p.terminal);
          const candidates = all.filter(p => p.tab === f?.tab);
          const saved = this.terminals.get(f?.tab);
          const pane = candidates.find(p => p.terminal === saved) ?? candidates[0]
            ?? all.find(p => p.terminal === this.lastTerminal) ?? all[0];
          if (pane) {
            if (pane.tab !== f?.tab) run("tab.select", { id: pane.tab });
            run("pane.focus", { terminal: pane.terminal });
          }
        }
        cx.notify();
      }
    });
  }

  openScreen() {
    const machine = spaces().find(space => space.active)?.machine;
    run("tab.new", { mod: "screen-pane", ...(machine ? { props: { machine } } : {}) });
  }

  closeChildPeek() {
    if (this.childPeek) closeOverlay(this.childPeek);
    this.childPeek = null;
    run("overlay.close", { id: "terminal-peek" });
  }

  peekChild(terminal) {
    this.closeChildPeek();
    this.childPeek = openOverlay({ kind: "dialog", width: 0.8, height: 0.8,
      layout: { type: "column", children: [
        { type: "block", size: { px: 34 }, content: { mod: "tty-peek", props: { terminal } } },
        { type: "block", content: { terminal } },
      ] } });
  }

  newTerminal(id) {
    const space = spaces().find(s => id ? s.id === id : s.active);
    if (!space) {
      if (!id) run("space.new", { tab: "term1" });
      return;
    }
    const labels = shared("tty-tabs.titles")?.[space.id];
    const name = nextTerminalName(space.tabs.map(tab => tab.named ? tab.name : labels?.[tab.id]?.shell));
    run("tab.new", { name, space: space.id });
  }

  location(space, projects) {
    if (!space) return "";
    const project = projects?.index?.[space.id];
    const branch = project?.branch === "(detached)" ? "detached" : project?.branch;
    return `${space.machine ?? projects?.localName ?? "local"}/${project?.name ?? space.name}${branch ? `:${branch}` : ""}`;
  }

  render() {
    const f = focused();
    if (f?.terminal && f.terminal !== shared("quick.window")?.terminal) {
      this.terminals.set(f.tab, f.terminal);
      this.lastTerminal = f.terminal;
    }
    const t = theme();
    const allSpaces = spaces();
    const space = allSpaces.find(p => p.active);
    const projects = shared("sidebar.projects");
    const location = this.location(space, projects);
    const color = space ? projects?.machineColors?.[space.machine ?? ""] ?? null : null;
    const slash = location.indexOf("/");
    const activeLook = color
      ? { bg: color, text: INK, number: INK + "b3", close: INK + "b3" }
      : { bg: t.selected, text: t.foreground, number: t.accent, close: t.dim };
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(0).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const paneTabs = new Set(panes().filter(pane => pane.terminal).map(pane => pane.tab));
    const saved = shared("tty-tabs.titles") ?? {};
    const { titles, state } = tabTitles(shown, paneTabs, space ? agents() : [], saved[space?.id]);
    const known = new Set(allSpaces.map(s => s.id));
    const ready = new Set(machines().filter(m => m.layout === "ready").map(m => m.name));
    const kept = Object.fromEntries(Object.entries(saved).filter(([id]) => known.has(id) || !ready.has(id.includes("/") ? id.split("/", 1)[0] : null)));
    if (space) kept[space.id] = state;
    if (JSON.stringify(saved) !== JSON.stringify(kept)) setShared("tty-tabs.titles", kept);
    const item = (c, i) => {
      const name = titles.get(c.id) ?? c.name;
      const look = c.active ? activeLook : { bg: t.chrome, text: t.muted, number: t.dim };
      const inked = Boolean(color) && c.active;
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(0).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .bg(look.bg).text_color(look.text)
        .when(!c.active, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ frame: "none", mod: "tty-menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .child(div().text_color(look.number).child(`${i + 1}:`))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(inked ? INK : t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().flex_none().p(inked ? 3 : 0).when(inked, d => d.bg(INK)).child(div().size(6).rounded(0).bg(t[c.status]))))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(look.close).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(color ? 2 : 1).border_color(color ?? t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
      .child(button("tab-new", "+", () => openOverlay({ frame: "none", mod: "tty-new-menu", kind: "popup", width: 250, height: 512 })))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_end().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .when(Boolean(location), el => el.child(div().id("tab-location").min_w(0).max_w(245).truncate()
        .text_size(11).text_color(t.muted).tooltip(location)
        .child(h_flex().min_w(0)
          .child(div().flex_none().text_color(color ?? t.muted).child(location.slice(0, slash)))
          .child(div().min_w(0).truncate().child(location.slice(slash))))))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tty-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tty-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tty-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
