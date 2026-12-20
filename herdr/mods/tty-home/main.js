import { View, div } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { closeOverlay, exec, hc, machines, panes, props, run, settings, spaces, theme } from "herdr";
import { gitProject, homeGrid, moveSelection, workspacePath } from "./model.js";

const directions = { h: "left", j: "down", k: "up", l: "right", left: "left", down: "down", up: "up", right: "right" };

export default class Home extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.selected = spaces().find(space => space.active)?.id;
    this.local = "This machine";
    this.width = 600;
    this.left = 0;
    this.projects = new Map();
    cx.timer.after(0, () => this.handle.focus());
    cx.spawn(async cx => {
      try {
        const result = await hc(["server", "status", "--json"]);
        if (result.code === 0) this.local = JSON.parse(result.stdout).core?.name ?? this.local;
        cx.notify();
      } catch { /* The local column still has a label. */ }
    });
    this.loadProjects(cx);
    cx.timer.every(1500, cx => this.loadProjects(cx));
  }

  workspaces() {
    const all = spaces();
    if (all.every(space => space.folder)) return all;
    const live = new Map();
    for (const pane of panes()) if (pane.cwd && !live.has(pane.tab)) live.set(pane.tab, pane.cwd);
    return all.map(space => space.folder ? space : {
      ...space, folder: space.tabs.map(tab => live.get(tab.id)).find(Boolean) ?? "",
    });
  }

  loadProjects(cx) {
    const offline = new Set(machines().filter(machine => machine.layout !== "ready").map(machine => machine.name));
    for (const space of this.workspaces()) {
      const key = workspacePath(space);
      if (!space.folder || this.projects.has(key) || (space.machine && offline.has(space.machine))) continue;
      this.projects.set(key, null);
      cx.spawn(async cx => {
        try { this.projects.set(key, await gitProject(exec, space)); } catch { /* Fall back to the folder. */ }
        cx.notify();
      });
    }
  }

  grid() { return homeGrid(this.workspaces(), machines(), this.projects); }
  dismiss() { closeOverlay(props().overlay); }
  choose(id) {
    if (!id) return;
    this.dismiss();
    run("space.select", { id });
  }

  press(event, cx) {
    const { key, modifiers } = event;
    if (modifiers?.control || modifiers?.platform || modifiers?.alt || modifiers?.shift) return;
    if (key === "escape") this.dismiss();
    else if (key === "enter") { if (!event.is_held) this.choose(this.selected); }
    else if (directions[key]) this.selected = moveSelection(this.grid().rows, this.selected, directions[key]);
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  render() {
    const t = theme();
    const { columns, rows } = this.grid();
    const lines = rows.flatMap(row => Array.from({ length: Math.max(...row.cells.map(cell => cell.length)) }, (_, i) => ({
      row, i, spaces: row.cells.map(cell => cell[i]),
    })));
    let at = lines.findIndex(line => line.spaces.some(space => space && space.id === this.selected));
    if (at < 0) {
      this.selected = lines[0]?.spaces.find(Boolean)?.id;
      if (this.selected) at = 0;
    }
    const column = Math.max(0, lines[at]?.spaces.findIndex(space => space?.id === this.selected) ?? 0);
    const projectWidth = Math.min(180, Math.floor(this.width / 3));
    const count = Math.min(columns.length, Math.max(1, Math.floor((this.width - projectWidth) / 150)));
    this.left = Math.min(columns.length - count, column, Math.max(this.left, column - count + 1));
    const end = this.left + count;
    const width = Math.floor((this.width - projectWidth) / count);
    if (at >= 0 && (at !== this.lastLine || this.selected !== this.lastSelection)) this.scroll.scroll_to_item(at);
    this.lastLine = at;
    this.lastSelection = this.selected;
    const cell = (w, label, color) => div().w(w).h_full().flex_none().px(10).flex().items_center()
      .border_r_1().border_color(t.border).text_color(color)
      .child(div().min_w(0).truncate().child(label));
    const grid = v_flex().id("home-grid").flex_1().min_h(0)
      .on_size_change(({ width }, cx) => {
        const logical = Math.floor(width / (settings().zoom || 1));
        if (logical > 0 && logical !== this.width) { this.width = logical; cx.notify(); }
      })
      .child(h_flex().h(34).flex_none().bg(t.raised).font_semibold()
        .child(cell(projectWidth, "Project", t.foreground))
        .children(columns.slice(this.left, end).map(machine =>
          cell(width, machine ?? this.local, t.foreground))))
      .child(v_flex().id("home-projects").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll)
        .children(lines.map(({ row, i, spaces }) => h_flex().id(`project-${row.id}-${i}`).h(32).flex_none()
          .bg(i % 2 ? t.popover : t.chrome)
          .when(i === 0, el => el.border_t_1().border_color(t.border))
          .child(cell(projectWidth, i === 0 ? row.label : "", t.muted))
          .children(spaces.slice(this.left, end).map(space => {
            if (!space) return cell(width, i === 0 ? "—" : "", t.dim);
            const label = space.branch && space.branch !== space.name ? `${space.name} · ${space.branch}` : space.name;
            const active = space.id === this.selected;
            return cell(width, label, active ? t.accent_foreground : t.foreground)
              .id(`home-workspace-${space.id}`).bg(active ? t.accent : t.surface)
              .hover(el => active ? el : el.bg(t.hover)).tooltip(label).cursor_pointer()
              .on_click(() => this.choose(space.id));
          }))))
        .when(!rows.length, el => el.child(div().p(12).text_color(t.muted).child("No workspaces"))));
    return v_flex().id("herdr-home").size_full().min_h(0).p(16).gap(10)
      .bg(t.popover).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((event, cx) => this.press(event, cx))
      .child(h_flex().flex_none().items_center().justify_between()
        .child(div().text_size(21).font_semibold().child("Home"))
        .child(div().id("home-close").px(8).py(4).cursor_pointer().hover(el => el.bg(t.hover))
          .on_click(() => this.dismiss()).child("Close")))
      .child(grid)
      .child(div().flex_none().text_color(t.muted).child(`h/j/k/l or arrows: move · Enter: open · Ctrl+Shift+H or Esc: close${count < columns.length ? ` · Machines ${this.left + 1}–${end} of ${columns.length}` : ""}`));
  }
}
