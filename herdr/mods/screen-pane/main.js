import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, Button } from "gpui-base";
import { checking, focused, nextCommand, panes, props, run, theme } from "herdr";
import { Connection, displayScale, fit, pixel } from "./connection.js";

const KEPT = 3;
const NOTICE = 6000;
const claimed = new Set();
const screenPanes = () => panes().filter(pane => pane.mod === "screen-pane");

export default class ScreenPane extends View {
  init(_props, cx) {
    const given = props() ?? {};
    this.machine = given.machine ?? null;
    this.source = given.source ?? null;
    this.handle = cx.focus_handle();
    this.frames = [];
    this.title = "";
    this.buttons = [];
    this.scale = 1;
    this.controlled = false;
    this.state = this.source ? "starting" : "choosing";
    if (checking()) return;
    cx.spawn(async cx => {
      for (;;) if (await nextCommand() === "focus") { this.takeKeyboard(); cx.notify(); }
    });
    if (this.source) this.connect(cx);
    else this.look(cx);
    cx.timer.after(0, () => this.learnPane());
  }

  close() {
    claimed.delete(this.pane);
    this.connection?.close();
  }

  look(cx) {
    this.state = "choosing";
    this.source = null;
    this.choices = null;
    this.problem = null;
    cx.notify();
    if (this.connection) this.send({ type: "list" });
    else this.connect(cx);
  }

  choose(source, cx) {
    this.source = source;
    this.state = "starting";
    cx.notify();
    // The list's connection opens the screen too. If it was lost meanwhile, a new one does.
    if (this.connection) this.send({ type: "open", source });
    else this.connect(cx);
  }

  connect(cx) {
    if (this.connecting) return;
    this.connecting = true;
    this.state = this.source ? "starting" : "choosing";
    this.problem = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const scale = displayScale(() => window.viewport_size().width);
        this.connection = await Connection.start(this.source, this.machine, async () => {
          this.scale = await scale;
          return this.room();
        });
        this.hear(this.connection.first, cx);
        for (;;) this.hear(await this.connection.next(), cx);
      } catch (error) {
        this.problem ??= String(error?.message ?? error);
      }
      this.connection?.close();
      this.connection = null;
      this.connecting = false;
      this.controlled = false;
      this.frames = [];
      this.state = this.source ? "failed" : "choosing";
      cx.notify();
    });
  }

  hear(message, cx) {
    switch (message.type) {
      case "screens": this.choices = message.screens; break;
      case "opened":
        this.title = message.title;
        this.buttons = message.buttons;
        this.nameTab();
        break;
      case "screen": this.screen = message; break;
      case "frame":
        this.frames = [...this.frames.slice(1 - KEPT), message.path];
        this.unseen = message.frame;
        this.state = "open";
        break;
      case "control": this.controlled = message.on; break;
      case "ended": this.problem = message.reason; break;
      case "trouble":
        this.notice = message.message;
        cx.timer.after(NOTICE, cx => { if (this.notice === message.message) { this.notice = null; cx.notify(); } });
        break;
    }
    cx.notify();
  }

  send(message) {
    this.connection?.send(message);
  }

  /** The display's pixels this pane has for the picture. Larger pictures would only take longer to arrive. */
  room() {
    return this.view && { width: Math.round(this.view.width * this.scale), height: Math.round(this.view.height * this.scale) };
  }

  takeKeyboard() {
    this.handle.focus();
    this.learnPane();
  }

  learnPane() {
    if (this.pane) return;
    const mine = screenPanes().filter(({ pane }) => !claimed.has(pane));
    const at = focused()?.pane;
    this.pane = mine.find(({ pane }) => pane === at)?.pane ?? (mine.length === 1 ? mine[0].pane : undefined);
    if (!this.pane) return;
    claimed.add(this.pane);
    this.nameTab();
  }

  nameTab() {
    const pane = this.pane && panes().find(({ pane }) => pane === this.pane);
    if (!pane || !this.title || pane.name === this.title) return;
    run("pane.rename", { pane: this.pane, name: this.title });
    if (panes().filter(other => other.tab === pane.tab).length === 1) run("tab.rename", { id: pane.tab, name: this.title });
  }

  control(on) {
    this.send({ type: "control", on });
    if (on) this.takeKeyboard();
  }

  paste(cx) {
    const text = cx.read_from_clipboard();
    if (text) this.send({ type: "text", text });
    this.takeKeyboard();
  }

  point(event) {
    return pixel(event.local_position ?? { x: 0, y: 0 }, this.screen, fit(this.screen, this.view));
  }

  key(event, down, cx) {
    if (!this.controlled) {
      if (down && event.key === "enter" && this.state === "failed") this.source ? this.connect(cx) : this.look(cx);
      return;
    }
    cx.stop_propagation();
    this.send({ type: "key", down, key: event.key, text: event.key_char, modifiers: event.modifiers });
  }

  button(id, label, act) {
    const colors = theme();
    return Button.new(id).h(24).px(10).flex_none().rounded(5).bg(colors.raised).text_size(12).text_color(colors.foreground)
      .hover(style => style.bg(colors.hover)).child(label).on_click((_event, cx) => act(cx));
  }

  toolbar() {
    const colors = theme();
    const open = this.state === "open";
    const place = this.machine ? `${this.title} on ${this.machine}` : this.title;
    return h_flex().h(36).flex_none().px(10).gap(8).items_center().border_b_1().border_color(colors.border).text_size(13)
      .child(div().flex_1().min_w(0).truncate().text_color(colors.foreground).child(place || "Screen"))
      .children(open && !this.controlled ? [div().flex_none().text_size(12).text_color(colors.muted).child("View only"), this.button("take", "Take control", () => this.control(true))] : [])
      .children(open && this.controlled ? [
        ...this.buttons.map(({ id, label }) => this.button(`press-${id}`, label, () => { this.send({ type: "press", button: id }); this.takeKeyboard(); })),
        this.button("paste", "Paste", cx => this.paste(cx)), this.button("release", "Release control", () => this.control(false))] : []);
  }

  box() {
    const colors = theme();
    return v_flex().size_full().items_center().justify_center().gap(12).p(24).text_size(13).text_color(colors.muted);
  }

  chooser() {
    const colors = theme();
    if (this.problem) return this.box().child(this.problem).child(this.button("again", "Look again", cx => this.look(cx)));
    if (!this.choices) return this.box().child("Looking for screens…");
    if (!this.choices.length) {
      return this.box().child(`No desktops or emulators are running on ${this.machine ?? "this computer"}.`).child(this.button("again", "Look again", cx => this.look(cx)));
    }
    return v_flex().size_full().p(24).gap(4).text_size(13)
      .child(div().pb(8).text_color(colors.muted).child(`Screens on ${this.machine ?? "this computer"}`))
      .children(this.choices.map(({ source, title, detail }) => h_flex().id(`choose-${source}`).px(10).py(7).gap(10).rounded(6)
        .hover(style => style.bg(colors.hover)).on_click((_event, cx) => this.choose(source, cx))
        .child(div().text_color(colors.foreground).child(title)).child(div().text_color(colors.dim).child(detail))));
  }

  picture() {
    const { left, top, width, height } = fit(this.screen, this.view);
    const area = div().id("screen").absolute().left(left).top(top).w(width).h(height).overflow_hidden()
      .children(this.frames.map(path => image(path).absolute().inset_0().size_full()));
    if (!this.controlled) return area;
    area.on_mouse_move(event => this.send({ type: "move", button: event.pressed_button, ...this.point(event) }))
      .on_scroll_wheel((event, cx) => {
        cx.stop_propagation();
        this.send({ type: "wheel", dx: -event.delta.x, dy: -event.delta.y, ...this.point(event) });
      });
    for (const button of ["left", "right", "middle"]) {
      area.on_mouse_down(button, event => { this.takeKeyboard(); this.send({ type: "down", button, ...this.point(event) }); })
        .on_mouse_up(button, event => this.send({ type: "up", button, ...this.point(event) }));
    }
    return area;
  }

  content() {
    if (this.state === "choosing") return this.chooser();
    if (this.state === "failed") return this.box().child(this.problem ?? "This screen was closed.")
      .child(h_flex().gap(8).child(this.button("retry", "Try again", cx => this.connect(cx))).child(this.button("others", "Other screens", cx => this.look(cx))));
    if (this.state === "starting" || !this.screen || !this.view) return this.box().child("Connecting…");
    return this.picture();
  }

  render() {
    if (this.unseen) {
      this.send({ type: "shown", frame: this.unseen });
      this.unseen = null;
    }
    const colors = theme();
    return v_flex().size_full().bg(colors.surface)
      .child(this.toolbar())
      .children(this.notice ? [div().flex_none().px(12).py(6).text_size(12).text_color(colors.blocked).child(this.notice)] : [])
      .child(div().id("view").relative().flex_1().min_h(0).w_full().overflow_hidden().track_focus(this.handle)
        .on_key_down((event, cx) => this.key(event, true, cx))
        .on_key_up((event, cx) => this.key(event, false, cx))
        .on_size_change((size, cx) => { this.view = { width: Math.max(1, size.width), height: Math.max(1, size.height) }; this.send({ type: "view", ...this.room() }); cx.notify(); })
        .child(this.content()));
  }
}
