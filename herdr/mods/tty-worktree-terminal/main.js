import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { closeOverlay, props, run, terminals, theme } from "herdr";

export default class WorktreeTerminal extends View {
  close() {
    const terminal = props()?.terminal;
    if (terminal && terminals().some(item => item.address === terminal && item.state === "live")) {
      run("terminal.kill", { terminal });
    }
  }

  render() {
    const colors = theme();
    const { title = "Worktree", folder, overlay } = props() ?? {};
    return h_flex().size_full().px(12).items_center().gap(12).bg(colors.chrome)
      .text_color(colors.foreground).text_size(12)
      .child(div().flex_1().truncate().child(folder ? `${title} · ${folder}` : title))
      .child(div().id("close-popup").px(8).cursor_pointer().text_color(colors.dim)
        .hover(el => el.bg(colors.hover)).on_click(() => closeOverlay(overlay)).child("Close"));
  }
}
