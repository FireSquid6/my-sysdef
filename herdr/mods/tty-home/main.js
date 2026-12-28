import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { closeOverlay, openOverlay, hc, layout, machines, props, run, settings, shared, spaces, theme } from "herdr";
import { ROOTS, cellStatus, homeGrid, machineChoices, moveSelection, online, openInCell, selectionFor } from "./model.js";

const directions = { h: "left", j: "down", k: "up", l: "right", left: "left", down: "down", up: "up", right: "right" };
const hasProjectSidebar = node => node?.content?.mod === "tty-spaces" || node?.children?.some(hasProjectSidebar);

export default class Home extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.active = spaces().find(space => space.active)?.id;
    this.machinePicker = Boolean(props()?.machinePicker);
    this.root = "source";
    this.local = "This computer";
    this.width = 0;
    this.left = 0;
    cx.timer.after(0, () => this.handle.focus());
    cx.spawn(async cx => {
      try {
        const result = await hc(["server", "status", "--json"]);
        if (result.code === 0) this.local = JSON.parse(result.stdout).core?.name ?? this.local;
        cx.notify();
      } catch { /* The local column still has a label. */ }
    });
  }

  grid(snapshot) {
    const all = spaces();
    // Wait for one coherent index, not one guessed row per checkout while Git resolves.
    const loading = all.length && hasProjectSidebar(layout()) && (snapshot.loading || all.some(s => !snapshot.index?.[s.id]));
    if (!loading) this.lastGrid = homeGrid(all, machines(), snapshot);
    return this.lastGrid ?? null;
  }

  dismiss() { closeOverlay(props().overlay); }

  browse(options) {
    this.dismiss();
    openOverlay({ mod: "source-picker", kind: "dialog", frame: "none", width: 560, height: 540, props: options });
  }

  choose(grid, selected) {
    if (!grid || !selected || !online(selected.machine, machines())) return;
    const line = grid.lines.find(l => l.row.id === selected.row && l.i === selected.i);
    if (!line) return;
    const space = line.spaces[grid.columns.indexOf(selected.machine)];
    if (space) {
      this.dismiss();
      run("space.select", { id: space.id });
    } else this.browse(openInCell(line.row, selected.machine));
  }

  press(event, cx) {
    const { key, modifiers } = event;
    if (modifiers?.control || modifiers?.platform || modifiers?.alt || modifiers?.shift) return;
    const snapshot = shared("sidebar.projects") ?? {};
    if (key === "escape") this.dismiss();
    else if (this.machinePicker) {
      const root = ROOTS.find(([shortcut]) => shortcut === key);
      if (root) this.root = root[1];
      else if (/^[1-4]$/.test(key)) {
        const choice = this.choices(snapshot)[Number(key) - 1];
        if (!event.is_held && choice.ready) this.pickMachine(choice);
      } else return;
    } else {
      const grid = this.grid(snapshot);
      if (key === "enter") { if (!event.is_held) this.choose(grid, this.selected); }
      else if (grid && directions[key]) {
        this.selected = moveSelection(grid, selectionFor(grid, this.selected, this.active), directions[key]);
      } else return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  choices(snapshot) { return machineChoices(snapshot.localName && snapshot.localName !== "local" ? snapshot.localName : this.local, machines()); }

  pickMachine(choice) {
    if (choice.ready) this.browse({ browseMachine: choice.machine ?? "", root: this.root, shellOnly: true });
  }

  renderMachinePicker(t, snapshot) {
    return v_flex().id("open-machine-picker").size_full().p(12).gap(5).bg(t.popover).text_color(t.foreground)
      .border_1().border_color(t.border).track_focus(this.handle).on_key_down((event, cx) => this.press(event, cx))
      .child(div().text_size(15).font_semibold().child("Open on machine"))
      .child(h_flex().gap(5).items_center().children(ROOTS.map(([key, root, label]) => div().px(7).py(4).text_size(12)
        .text_color(this.root === root ? t.foreground : t.muted)
        .when(this.root === root, el => el.bg(t.selected)).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { this.root = root; cx.notify(); }).child(`${key.toUpperCase()}  ${label}`))))
      .children(this.choices(snapshot).map((choice, i) => h_flex().id(`open-machine-${i + 1}`).h(29).px(7).gap(10).items_center()
        .text_color(choice.ready ? t.foreground : t.dim)
        .when(choice.ready, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
        .on_click(() => this.pickMachine(choice))
        .child(div().w(15).text_color(choice.ready ? t.accent : t.dim).child(String(i + 1)))
        .child(div().flex_1().child(choice.label))
        .when(!choice.ready, el => el.child(div().text_size(11).child("Offline")))));
  }

  render() {
    const t = theme(), snapshot = shared("sidebar.projects") ?? {};
    if (this.machinePicker) return this.renderMachinePicker(t, snapshot);
    const grid = this.grid(snapshot);
    const { columns, lines } = grid ?? { columns: [null], lines: [] };
    const selected = grid && selectionFor(grid, this.selected, this.active);
    this.selected = selected;
    const at = lines.findIndex(line => selected?.row === line.row.id && selected.i === line.i);
    const column = Math.max(0, columns.indexOf(selected?.machine));
    const projectWidth = Math.min(180, Math.floor(this.width / 3));
    const count = Math.min(columns.length, Math.max(1, Math.floor((this.width - projectWidth) / 150)));
    this.left = Math.min(columns.length - count, column, Math.max(this.left, column - count + 1));
    const end = this.left + count, width = Math.floor((this.width - projectWidth) / count);
    if (this.width && at >= 0 && (at !== this.lastLine || column !== this.lastColumn || !this.measured)) this.scroll.scroll_to_item(at);
    this.lastLine = at;
    this.lastColumn = column;
    this.measured = Boolean(this.width);

    const liveBySpace = new Map();
    for (const session of snapshot.sessions ?? []) {
      if (!liveBySpace.has(session.space)) liveBySpace.set(session.space, []);
      liveBySpace.get(session.space).push(session);
    }
    const layouts = machines();
    const cell = w => h_flex().w(w).h_full().flex_none().px(10).gap(5).items_center().border_r_1().border_color(t.border);
    const label = (name, color) => div().min_w(0).flex_1().truncate().text_color(color).child(name);
    const gridView = v_flex().id("home-grid").flex_1().min_h(0)
      .on_size_change(({ width }, cx) => {
        const logical = Math.floor(width / (settings().zoom || 1));
        if (logical > 0 && logical !== this.width) { this.width = logical; cx.notify(); }
      })
      .when(Boolean(this.width && grid), el => el
        .child(h_flex().h(34).flex_none().bg(t.raised).font_semibold()
          .child(cell(projectWidth).child(label("Project", t.foreground)))
          .children(columns.slice(this.left, end).map(machine =>
            cell(width).child(label(snapshot.machineIcons?.[machine ?? ""]?.[0] ?? machine ?? this.local, t.foreground)))))
        .child(v_flex().id("home-projects").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll)
          .children(lines.map(({ row, i, spaces: cells }) => h_flex().id(`project-${row.id}-${i}`).h(32).flex_none()
            .bg(i % 2 ? t.popover : t.chrome)
            .when(i === 0 && !row.worktree, line => line.border_t_1().border_color(t.border))
            .child(cell(projectWidth).when(row.worktree, box => box.pl(24))
              .when(i === 0 && row.worktree, box => box.child(svg("mods/workspace-chrome/branch.svg").size(15).text_color(t.muted)))
              .child(label(i === 0 ? row.label : "", t.muted)))
            .children(columns.slice(this.left, end).map((machine, x) => {
              const space = cells[this.left + x];
              const ready = online(machine, layouts);
              const focus = selected?.row === row.id && selected.i === i && selected.machine === machine;
              const status = cellStatus(ready ? liveBySpace.get(space?.id) ?? [] : []);
              const color = space && ready ? (status.tone ? t[status.tone] : "#ffffff") : t.dim;
              const title = ready ? space?.name ?? "+ Open" : `╱ ${space?.name ?? "Offline"}`;
              return cell(width).id(`home-cell-${JSON.stringify([row.id, i, machine])}`)
                .bg(focus ? t.selected : space ? t.surface : t.chrome)
                .when(focus, box => box.border_1().border_color(t.accent))
                .when(ready, box => box.hover(s => s.bg(t.hover)).cursor_pointer())
                .tooltip(space && ready ? `${title} · ${status.mark}` : title)
                .on_click(() => this.choose(grid, { row: row.id, i, machine }))
                .child(label(title, color))
                .when(Boolean(space && status.mark === "working"), box => box.child(svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().text_color(color).spin(900)))
                .when(Boolean(space && status.mark === "blocked"), box => box.child(div().flex_none().font_bold().text_color(color).child("!")));
            }))))
          .when(!lines.length, box => box.child(div().p(12).text_color(t.muted).child("No workspaces")))))
      .when(!grid || !this.width, el => el.child(div().p(12).text_color(t.muted).child("Loading workspaces…")));
    return v_flex().id("herdr-home").size_full().min_h(0).p(16).gap(10)
      .bg(t.popover).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((event, cx) => this.press(event, cx))
      .child(h_flex().flex_none().items_center().justify_between()
        .child(div().text_size(21).font_semibold().child("Home"))
        .child(div().id("home-close").px(8).py(4).cursor_pointer().hover(el => el.bg(t.hover))
          .on_click(() => this.dismiss()).child("Close")))
      .child(gridView)
      .child(div().flex_none().text_color(t.muted).child(`h/j/k/l or arrows: move · Enter: open or browse · Esc: close${count < columns.length ? ` · Machines ${this.left + 1}–${end} of ${columns.length}` : ""}`));
  }
}
