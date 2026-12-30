import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, Button, Input, InputState } from "gpui-base";
import { readFile, unlink } from "fs/promises";
import * as herdr from "herdr";
import { appHome, checking, exec, focused, nextCommand, panes, props, run, spaces, theme, window as appWindow } from "herdr";
import { Connection, HeldElsewhere, SURFACES } from "./connection.js";
import { machineOf, spaceOn } from "./place.js";

const KEPT = 3;
const claimed = new Map();
/** How often each machine's browser was moved here. Its other panes follow. */
const arrivals = new Map();
const CURSORS = {
  pointer: "pointer", text: "text", "vertical-text": "vertical_text", grab: "grab", grabbing: "grabbing", move: "move",
  crosshair: "crosshair", copy: "copy", alias: "alias", "context-menu": "context_menu", "not-allowed": "not_allowed", "no-drop": "no_drop",
  "col-resize": "col_resize", "row-resize": "row_resize", "ew-resize": "ew_resize", "ns-resize": "ns_resize",
  "nesw-resize": "nesw_resize", "nwse-resize": "nwse_resize", "n-resize": "n_resize", "s-resize": "s_resize", "e-resize": "e_resize", "w-resize": "w_resize",
};

const browserPanes = () => panes().filter(pane => pane.mod === "browser-pane");

export default class BrowserPane extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.id = this.given.id ?? "check";
    this.handle = cx.focus_handle();
    this.address = InputState.new({ placeholder: "Search or enter address" });
    this.address.on("focus", (_event, cx) => { this.editing = true; cx.notify(); });
    this.address.on("blur", (_event, cx) => { this.editing = false; this.showAddress(); cx.notify(); });
    this.address.on("submit", (_event, cx) => {
      this.send({ type: "navigate", url: this.address.value() });
      this.editing = false;
      this.takeKeyboard();
      cx.notify();
    });
    this.reply = InputState.new({ placeholder: "" });
    this.reply.on("submit", () => this.answer(true));
    this.page = { url: "", title: "", loading: false, back: false, forward: false };
    this.frames = [];
    this.start = null;
    this.scale = 1;
    this.cursor = "default";
    this.state = "starting";
    if (checking()) return;
    this.machine = machineOf(spaces(), panes(), window.localStorage);
    cx.timer.every(500, cx => {
      if (this.state === "held" && arrivals.get(this.machine) !== this.missed) this.connect(cx);
    });
    cx.spawn(async cx => {
      for (;;) if (await nextCommand() === "focus") { this.takeKeyboard(); cx.notify(); }
    });
    this.connect(cx);
    cx.timer.after(0, () => {
      const mine = browserPanes().filter(pane => !claimed.has(pane.pane));
      if (mine.length === 1 && mine[0].pane === focused()?.pane) this.takeKeyboard();
    });
  }

  async close() {
    claimed.delete(this.pane);
    await this.connection?.close();
  }

  connect(cx, takeOver = false) {
    if (this.connecting) return;
    this.connecting = true;
    this.connection = null;
    this.state = "starting";
    this.problem = null;
    cx.notify();
    cx.spawn(async cx => {
      let connection;
      try {
        connection = await Connection.start(this.machine, takeOver);
        if (takeOver) arrivals.set(this.machine, (arrivals.get(this.machine) ?? 0) + 1);
        this.scale = connection.surfaces ? 1 : await this.measureScale(cx);
        this.connection = connection;
        this.greet();
        this.connecting = false;
        for (;;) this.hear(await connection.next(), cx);
      } catch (error) {
        if (connection) connection.open = false;
        // The browser was already moved back here when this connection to the old one ended.
        if (connection && this.connection !== connection) return;
        this.connection = null;
        if (this.surface && this.here()) this.handle.focus();
        this.surface = null;
        this.connecting = false;
        this.start = null;
        if (this.state !== "gone" && this.state !== "held") {
          this.state = error instanceof HeldElsewhere ? "held" : "failed";
          this.problem = String(error?.message ?? error);
          this.missed = arrivals.get(this.machine);
        }
        cx.notify();
      }
    });
  }

  async measureScale() {
    const path = `${appHome()}/.herdr-browser-scale-${this.id}.png`;
    try {
      if ((await exec("herdr-app", ["shot", path])).code !== 0) return 1;
      const png = await readFile(path);
      await unlink(path);
      const width = png[16] * 2 ** 24 + png[17] * 2 ** 16 + png[18] * 2 ** 8 + png[19];
      const scale = width / window.viewport_size().width;
      return scale > 0.5 && scale < 5 ? Math.round(scale * 100) / 100 : 1;
    } catch {
      return 1;
    }
  }

  greet() {
    if (!this.connection || !this.size) return;
    if (this.greeted === this.connection) return this.send({ type: "size", ...this.size, scale: this.scale });
    this.greeted = this.connection;
    this.send({
      type: "hello", token: this.connection.token, id: this.id, home: appHome(), ...this.size, scale: this.scale,
      url: this.given.url, target: this.given.target,
      ...(this.connection.surfaces ? { surfaces: SURFACES } : {}),
    });
  }

  send(message) {
    this.connection?.send(message);
  }

  hear(message, cx) {
    switch (message.type) {
      case "frame":
        this.frames = [...this.frames.slice(1 - KEPT), message.path];
        this.unseen = message.frame;
        this.state = "open";
        break;
      case "surface":
        if (message.version !== SURFACES || message.pane !== this.id) throw new Error("The browser speaks a different version of Herdr's pane protocol.");
        this.surface = { handle: message.handle, pane: message.pane, generation: message.generation };
        this.state = "open";
        break;
      case "page":
        this.page = message;
        if (message.url) this.start = null;
        this.showAddress();
        this.nameTab();
        break;
      case "start":
        if (!this.start && !this.page.url && this.here()) this.address.focus();
        this.start = message;
        break;
      case "moved":
        this.state = "held";
        this.problem = `The browser moved to ${message.to}.`;
        this.missed = arrivals.get(this.machine);
        break;
      case "cursor": this.cursor = message.cursor; break;
      case "clipboard": cx.write_to_clipboard(message.text); return;
      case "dialog":
        if (this.dialog && !message.dialog) this.takeKeyboard();
        this.dialog = message.dialog;
        this.reply.set_value(message.dialog?.value ?? "");
        if (message.dialog && this.here()) message.dialog.kind === "prompt" ? this.reply.focus() : this.handle.focus();
        break;
      case "opened":
        this.openPane(message.target
          ? { id: `${this.id.slice(0, 20)}-${message.target.slice(0, 32)}`, target: message.target }
          : { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`, url: message.url });
        return;
      case "gone":
        this.state = "gone";
        if (this.pane) run("pane.close", { pane: this.pane });
        break;
    }
    cx.notify();
  }

  openPane(props) {
    const space = spaceOn(this.machine, spaces(), panes().find(pane => pane.pane === this.pane)?.tab);
    run("tab.new", { mod: "browser-pane", props, ...(space ? { space } : {}) });
  }

  showAddress() {
    if (!this.editing) this.address.set_value(this.page.url);
  }

  nameTab() {
    const name = this.page.title || this.page.url.replace(/^https?:\/\//, "");
    const pane = this.pane && panes().find(pane => pane.pane === this.pane);
    if (!pane || !name || pane.name === name) return;
    run("pane.rename", { pane: this.pane, name });
    if (panes().filter(other => other.tab === pane.tab).length === 1) run("tab.rename", { id: pane.tab, name });
  }

  takeKeyboard() {
    if (this.surface) this.keyboard = Date.now();
    else this.handle.focus();
    this.learnPane();
  }

  here() {
    return this.pane !== undefined && focused()?.pane === this.pane;
  }

  answer(accept) {
    if (!this.dialog) return;
    this.send({ type: "answer", accept, ...(this.dialog.kind === "prompt" ? { text: this.reply.value() } : {}) });
  }

  learnPane() {
    const at = focused()?.pane;
    if (this.pane || !browserPanes().some(pane => pane.pane === at)) return;
    this.pane = at;
    claimed.set(at, this.id);
    this.nameTab();
  }

  point(event) {
    const { x, y } = event.local_position ?? { x: 0, y: 0 };
    return { x: Math.round(x), y: Math.round(y), modifiers: event.modifiers };
  }

  press(event, type) {
    if (type === "down") this.takeKeyboard();
    this.send({ type, button: event.button, clicks: event.click_count, ...this.point(event) });
  }

  keyDown(event, cx) {
    const { control, platform, alt, shift } = event.modifiers;
    const mac = appWindow()?.platform === "macos";
    const command = mac ? platform : control || platform;
    cx.stop_propagation();
    if (this.dialog) {
      if (event.key === "enter") this.answer(true);
      if (event.key === "escape") this.answer(false);
      return;
    }
    if (event.key === "enter" && ["failed", "held"].includes(this.state)) return this.connect(cx, this.state === "held");
    if (event.key === "enter" && this.page.crashed) return this.send({ type: "reload" });
    if (command && !alt && !shift && event.key === "l") return this.address.focus();
    if (command && !alt && event.key === "r" || event.key === "f5") return this.send({ type: "reload" });
    if (mac ? command && !alt && event.key === "[" : alt && event.key === "left") return this.send({ type: "back" });
    if (mac ? command && !alt && event.key === "]" : alt && event.key === "right") return this.send({ type: "forward" });
    if (command && !alt && event.key === "v") {
      const text = cx.read_from_clipboard();
      if (text) this.send({ type: "text", text });
      return;
    }
    if (command && !alt && (event.key === "c" || event.key === "x")) return this.send({ type: "copy", cut: event.key === "x" });
    if (this.surface) return;
    this.send({ type: "key", down: true, key: event.key, text: event.key_char, held: event.is_held, modifiers: event.modifiers });
  }

  toolButton(id, label, title, enabled, action) {
    const colors = theme();
    return Button.new(id).size(26).flex_none().rounded(5).text_color(colors.muted).accessibility_label(title).tooltip(title)
      .disabled(!enabled).opacity(enabled ? 1 : 0.35).hover(style => style.bg(colors.hover))
      .child(label).on_click(() => { if (enabled) action(); });
  }

  toolbar() {
    const colors = theme();
    const open = this.state === "open";
    return h_flex().h(36).flex_none().px(6).gap(4).items_center().border_b_1().border_color(colors.border)
      .child(this.toolButton("back", "←", "Back", open && this.page.back, () => this.send({ type: "back" })))
      .child(this.toolButton("forward", "→", "Forward", open && this.page.forward, () => this.send({ type: "forward" })))
      .child(this.page.loading
        ? this.toolButton("stop", "×", "Stop", open, () => this.send({ type: "stop" }))
        : this.toolButton("reload", "↻", "Reload", open, () => this.send({ type: "reload" })))
      .child(div().flex_1().min_w(0).h(26).px(8).rounded(5).bg(colors.raised).child(Input.new(this.address).size_full().text_size(13)));
  }

  message() {
    const colors = theme();
    const box = v_flex().absolute().inset_0().bg(colors.surface).items_center().justify_center().gap(12).p(24).text_size(13).text_color(colors.muted);
    if (this.state === "starting") return box.child("Starting the browser…");
    if (this.state === "gone") return box.child("This tab was closed.");
    if (this.state === "held") return box.child(this.problem).child(this.action("take-over", "Move every pane here", cx => this.connect(cx, true)));
    return box.child(this.problem ?? "The browser stopped.").child(this.action("again", "Open again", cx => this.connect(cx)));
  }

  crash() {
    const colors = theme();
    return v_flex().absolute().inset_0().bg(colors.surface).items_center().justify_center().gap(12).p(24).text_size(13).text_color(colors.muted)
      .child(this.page.error).child(this.action("reload-page", "Reload", () => { this.send({ type: "reload" }); this.takeKeyboard(); }));
  }

  action(id, label, act) {
    const colors = theme();
    return Button.new(id).px(14).py(6).rounded(6).bg(colors.selected).text_color(colors.foreground).child(label).on_click((_event, cx) => act(cx));
  }

  go(url) {
    this.send({ type: "navigate", url });
    this.takeKeyboard();
  }

  link(id, url, label, detail) {
    const colors = theme();
    return Button.new(id).w_full().px(10).py(7).rounded(6).accessibility_label(`${label} ${detail}`).hover(style => style.bg(colors.hover))
      .on_click(() => this.go(url))
      .child(h_flex().w_full().gap(10).items_center()
        .child(div().flex_none().max_w("60%").text_color(colors.foreground).truncate().child(label))
        .child(div().flex_1().min_w(0).truncate().text_color(colors.dim).child(detail)));
  }

  startPage() {
    const colors = theme();
    const { servers, history } = this.start;
    const section = (title, links, none) => v_flex().w_full().gap(2)
      .child(div().px(10).pb(6).text_size(12).text_color(colors.muted).child(title))
      .children(links.length ? links : [div().px(10).py(7).text_color(colors.dim).child(none)]);
    const where = this.machine ?? "this computer";
    return div().id("start").absolute().inset_0().bg(colors.surface).overflow_y_scroll().text_size(13)
      .child(v_flex().w_full().max_w(640).mx_auto().px(24).py(32).gap(24)
        .child(section(`Running on ${where}`, (servers ?? []).map(({ url, program }) => this.link(`server-${url}`, url, url.replace(/^http:\/\/|\/$/g, ""), program ?? "")),
          servers ? "No web servers. They appear here when they start." : "Looking for web servers…"))
        .child(section("Recent pages", history.map(({ url, title }, index) => this.link(`recent-${index}`, url, title || url, url)), "Pages you open appear here.")));
  }

  question() {
    const colors = theme();
    const { kind, message } = this.dialog;
    return div().absolute().inset_0().bg("#00000066").flex().justify_center().items_start().pt(40)
      .child(v_flex().w(380).p(16).gap(12).rounded(8).bg(colors.popover).border_1().border_color(colors.border).text_size(13)
        .child(div().text_color(colors.foreground).child(kind === "beforeunload" ? "Leave this page? Changes may not be saved." : message))
        .children(kind === "prompt" ? [div().h(28).px(8).rounded(5).bg(colors.raised).child(Input.new(this.reply).size_full())] : [])
        .child(h_flex().gap(8).justify_end()
          .children(kind === "alert" ? [] : [this.action("no", "Cancel", () => this.answer(false))])
          .child(this.action("yes", kind === "beforeunload" ? "Leave" : "OK", () => this.answer(true)))));
  }

  native(covered) {
    return div().id("page").relative().size_full().overflow_hidden().track_focus(this.handle)
      .on_key_down((event, cx) => this.keyDown(event, cx))
      .child(herdr.BrowserSurface.new("page-surface", { ...this.surface, keyboard: this.keyboard ?? 0, covered }));
  }

  picture() {
    const shape = CURSORS[this.cursor] ?? "default";
    const area = div().id("page").relative().size_full().overflow_hidden().bg("#ffffff")
      .track_focus(this.handle)
      .on_key_down((event, cx) => this.keyDown(event, cx))
      .on_key_up(event => this.send({ type: "key", down: false, key: event.key, modifiers: event.modifiers }))
      .on_mouse_move(event => this.send({ type: "move", button: event.pressed_button, ...this.point(event) }))
      .on_scroll_wheel((event, cx) => {
        cx.stop_propagation();
        this.send({ type: "wheel", dx: -event.delta.x, dy: -event.delta.y, ...this.point(event) });
      });
    for (const button of ["left", "right", "middle"]) {
      area.on_mouse_down(button, event => this.press(event, "down")).on_mouse_up(button, event => this.press(event, "up"));
    }
    return area[`cursor_${shape}`]().children(this.frames.map(path => image(path).absolute().inset_0().size_full()));
  }

  render(cx) {
    if (this.unseen) {
      const frame = this.unseen;
      this.unseen = null;
      this.send({ type: "shown", frame });
    }
    const crashed = this.state === "open" && this.page.crashed;
    const covered = this.state !== "open" ? this.message() : crashed ? this.crash() : this.dialog ? this.question() : this.start && !this.page.url && !this.page.loading ? this.startPage() : null;
    return v_flex().size_full().bg(theme().surface)
      .child(this.toolbar())
      .children(this.page.error && !crashed ? [div().flex_none().px(12).py(6).text_size(12).text_color(theme().blocked).child(this.page.error)] : [])
      .child(div().id("view").relative().flex_1().min_h(0).w_full()
        .on_size_change((size, cx) => {
          this.size = { width: Math.max(1, Math.round(size.width)), height: Math.max(1, Math.round(size.height)) };
          this.greet();
          cx.notify();
        })
        .child(this.surface ? this.native(covered !== null) : this.picture())
        .children(covered ? [covered] : []));
  }
}
