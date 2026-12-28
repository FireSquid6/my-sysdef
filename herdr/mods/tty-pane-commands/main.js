import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, focused, notify, openOverlay, panes, props, run, shared, theme } from "herdr";

const actions = new Map([
  ["escape", ["Cancel"]],
  ["v", ["Split terminal right", "pane.split", { direction: "right" }]],
  ["s", ["Split terminal down", "pane.split", { direction: "down" }]],
  ["t", ["New terminal tab", "tty-tabs.new-terminal"]],
  ["b", ["New browser tab", "tty-tabs.browser-tab"]],
  ["r", ["Split browser right", "tty-tabs.browser-right"]],
  ["w", ["New browser window", "tty-tabs.browser-window"]],
  ["d", ["Show a desktop or phone", "tty-tabs.screen-tab"]],
  ["[", ["Vim mode: move, search, copy", "vim"]],
  ["x", ["Close pane or tab", "pane.close"]],
  ["q", ["Close workspace…", "space.close"]],
]);

export default class PaneCommands extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  choose(action) {
    const [, command, args = {}] = action;
    const target = command === "pane.close" ? focused() : null;
    const siblings = target?.pane ? panes().filter(pane => pane.tab === target.tab && pane.pane !== target.pane) : [];
    closeOverlay(props().overlay);
    if (command === "vim") {
      this.openVim();
    } else if (command === "pane.close") {
      if (!target?.pane) return;
      if (siblings.length) {
        run("pane.close", { pane: target.pane });
      } else {
        run("tab.close", { id: target.tab, confirmed: true });
      }
    } else if (command) {
      run(command, args);
    }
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
    const action = actions.get(event.key);
    if (!action) return;
    cx.stop_propagation();
    this.choose(action);
  }

  render() {
    const colors = theme();
    return v_flex().id("pane-commands").track_focus(this.handle).size_full().p(12)
      .bg(colors.popover).border_1().border_color(colors.border).text_color(colors.foreground)
      .on_key_down((event, cx) => this.keyDown(event, cx))
      .child(div().px(8).pb(6).text_size(15).font_semibold().child("Panes & tabs"))
      .children([...actions].map(([key, action]) =>
        h_flex().id(`command-${key}`).h(31).px(8).gap(12).items_center()
          .hover(style => style.bg(colors.selected)).on_click(() => this.choose(action))
          .child(div().w(44).text_color(colors.dim).child(key === "escape" ? "Esc" : key))
          .child(div().text_size(13).child(action[0])),
      ));
  }
}
