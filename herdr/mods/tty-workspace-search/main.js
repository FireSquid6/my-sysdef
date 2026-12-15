import { View, div } from "gpui-kit";
import { v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, terminals, hc, run, theme, props, closeOverlay } from "herdr";
import { searchRows } from "./model.js";

export default class WorkspaceSearch extends View {
  init(_props, cx) {
    this.query = "";
    this.at = 0;
    this.localName = "local";
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Workspace, agent, or machine/workspace/tab" });
    this.input.on("change", (_event, cx) => {
      this.query = this.input.value();
      this.at = 0;
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.input.on("submit", () => this.choose(this.rows()[this.at]));
    this.input.focus();

    cx.spawn(async cx => {
      const result = await hc(["server", "status", "--json"]);
      if (result.code !== 0) return;
      this.localName = JSON.parse(result.stdout).core?.name ?? this.localName;
      cx.notify();
    });
  }

  rows() {
    const all = spaces();
    // Use the desktop's familiar name unless a remote already has it.
    const desktop = this.localName === "kotoko" && !all.some(space => space.machine === "desktop");
    return searchRows(all, desktop ? "desktop" : this.localName, this.query, terminals(), panes());
  }

  close() { closeOverlay(props()?.overlay); }

  choose(row) {
    if (!row) return;
    this.close();
    run(row.command, row.command === "terminal.peek" ? { terminal: row.id } : { id: row.id });
  }

  navigate(event, cx) {
    if (event.key === "escape") {
      this.close();
      cx.stop_propagation();
      return;
    }
    if (event.key !== "up" && event.key !== "down") return;
    const count = this.rows().length;
    const step = event.key === "down" ? 1 : -1;
    this.at = count ? (this.at + step + count) % count : 0;
    this.scroll.scroll_to_item(this.at);
    cx.stop_propagation();
    cx.notify();
  }

  render() {
    const colors = theme();
    const rows = this.rows();
    this.at = Math.min(this.at, Math.max(0, rows.length - 1));
    const results = v_flex().id("workspace-results").flex_1().min_h(0)
      .overflow_y_scroll().track_scroll(this.scroll)
      .children(rows.map((row, index) => div().id(`result-${row.command}-${row.id}`)
        .h(36).flex_none().px(10).flex().items_center()
        .when(index === this.at, el => el.bg(colors.selected))
        .hover(el => el.bg(colors.hover)).cursor_pointer()
        .tooltip(row.label).on_click(() => this.choose(row))
        .child(div().min_w(0).truncate().child(row.label))))
      .when(!rows.length, el => el.child(div().p(10).text_color(colors.dim).child("No matches")));
    return v_flex().id("workspace-search").size_full().min_h(0).p(16).gap(10)
      .bg(colors.popover).text_color(colors.foreground).text_size(13)
      .border_1().border_color(colors.border)
      .track_focus(this.handle).on_key_down((event, cx) => this.navigate(event, cx))
      .child(div().font_semibold().text_size(15).child("Workspace and agent search"))
      .child(Input.new(this.input).h(36).flex_none().text_size(13))
      .child(results);
  }
}
