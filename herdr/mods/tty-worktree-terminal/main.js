import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, run, terminals, theme } from "herdr";

export default class WorktreeTerminal extends View {
  close() {
    const terminal = props()?.terminal;
    if (terminal && terminals().some(item => item.address === terminal)) run("terminal.kill", { terminal });
  }

  render() {
    const colors = theme();
    return h_flex().size_full().px(12).items_center().gap(12).bg(colors.chrome)
      .text_color(colors.foreground).text_size(12)
      .child(div().flex_1().truncate().child(`Worktree · ${props()?.folder ?? ""}`))
      .child(div().text_color(colors.dim).child("Esc to cancel"));
  }
}
