import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, exec, focused, notify, openOverlay, panes, props, run, shared, spaces, theme } from "herdr";

const actions = new Map([
  ["r", ["Split right", "right"]],
  ["l", ["Split left", "left"]],
  ["u", ["Split up", "up"]],
  ["d", ["Split down", "down"]],
  ["t", ["New tab", "tab"]],
  ["[", ["Vim"]],
  ["x", ["Close pane"]],
  ["w", ["Close tab"]],
  ["q", ["Close workspace"]],
]);
const paneTypes = new Map([
  ["b", ["Browser", "tty-tabs.browser-tab"]],
  ["t", ["Terminal", "tty-tabs.new-terminal"]],
  ["s", ["Screen", "tty-tabs.screen-tab"]],
  ["backspace", ["Back"]],
]);

export default class PaneCommands extends View {
  init(_props, cx) {
    this.pane = props()?.pane;
    this.destination = this.pane ? props().direction : null;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  choose(key, cx) {
    if (this.splitting) return;
    if (key === "escape") { closeOverlay(props().overlay); return; }
    if (this.destination) {
      if (key === "backspace") {
        if (!this.pane) { this.destination = null; cx.notify(); }
      } else if (this.destination === "tab") {
        closeOverlay(props().overlay);
        run(paneTypes.get(key)[1]);
      } else this.split(key, cx);
      return;
    }
    const destination = actions.get(key)?.[1];
    if (destination) {
      this.destination = destination;
      cx.notify();
      return;
    }
    if (!actions.has(key)) return;
    const target = focused();
    closeOverlay(props().overlay);
    if (key === "[") this.openVim();
    else if (key === "x" && target?.pane) run("pane.close", { pane: target.pane });
    else if (key === "w" && target?.tab) run("tab.close", { id: target.tab });
    else if (key === "q") run("space.close", target?.space ? { id: target.space } : {});
  }

  split(key, cx) {
    const target = this.pane ? panes().find(pane => pane.pane === this.pane) : focused();
    const overlay = props().overlay;
    if (!target?.pane) { closeOverlay(overlay); return; }
    const direction = this.destination;
    const reverse = direction === "left" || direction === "up";
    const args = { pane: target.pane, direction: { left: "right", up: "down" }[direction] ?? direction };
    if (key === "b") {
      args.mod = "browser-pane";
      args.props = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` };
    } else if (key === "s") {
      args.mod = "screen-pane";
      const machine = spaces().find(space => target.space ? space.id === target.space : space.tabs.some(tab => tab.id === target.tab))?.machine;
      if (machine) args.props = { machine };
    }
    if (!reverse) {
      closeOverlay(overlay);
      run("pane.split", args);
      return;
    }
    // shortcut: Herdr only splits right/down; swap the exact new pane until the API supports left/up.
    this.splitting = true;
    cx.spawn(async () => {
      let created;
      try {
        const split = await exec("herdr-app", ["do", "pane.split", JSON.stringify(args)]);
        if (split.code !== 0) throw new Error(split.stderr.trim() || split.stdout.trim());
        created = JSON.parse(split.stdout)?.pane;
        if (typeof created !== "string" || !created || created === target.pane) throw new Error("Herdr did not return a new pane ID");
        const swap = await exec("herdr-app", ["do", "pane.swap", JSON.stringify({ pane: created, target: target.pane })]);
        if (swap.code !== 0) throw new Error(swap.stderr.trim() || swap.stdout.trim());
      } catch (error) {
        notify({ title: created ? "Could not move split pane" : "Could not split pane", body: String(error), level: "error" });
      } finally {
        closeOverlay(overlay);
      }
    });
  }

  openVim() {
    if (shared("quick.window")) {
      notify({ title: "Vim mode works in panes, not in the quick terminal", level: "warning" });
      return;
    }
    const current = focused();
    const terminal = current?.shown ?? current?.terminal;
    if (!terminal) return;
    openOverlay({ mod: "tty-vim", props: { terminal }, kind: "popup", frame: "none",
      width: 380, height: 40, at: { x: 100000, y: 100000 } });
  }

  keyDown(event, cx) {
    const { control, platform, alt, shift } = event.modifiers;
    if (control || platform || alt || shift) return;
    if (event.key !== "escape" && !(this.destination ? paneTypes : actions).has(event.key)) return;
    cx.stop_propagation();
    this.choose(event.key, cx);
  }

  render() {
    const colors = theme();
    const splitTitle = this.destination ? `Split ${this.destination}` : "Panes & tabs";
    const title = this.destination === "tab" ? "New tab" : splitTitle;
    const choices = [...(this.destination ? paneTypes : actions)]
      .filter(([key]) => !this.pane || key !== "backspace");
    return v_flex().id("pane-commands").track_focus(this.handle).size_full().p(12)
      .bg(colors.popover).border_1().border_color(colors.border).text_color(colors.foreground)
      .on_key_down((event, cx) => this.keyDown(event, cx))
      .child(div().px(8).pb(6).text_size(15).font_semibold().child(title))
      .children(choices.map(([key, action]) =>
        h_flex().id(`command-${key}`).h(31).px(8).gap(12).items_center()
          .hover(style => style.bg(colors.selected)).on_click((_event, cx) => this.choose(key, cx))
          .child(div().w(44).text_color(colors.dim).child(key === "backspace" ? "⌫" : key))
          .child(div().text_size(13).child(action[0])),
      ));
  }
}
