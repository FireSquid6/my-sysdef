import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { closeOverlay, focused, nextCommand, panes, props, run, shared, terminalRows, terminals, theme } from "herdr";
import { reportContext } from "./help-context.js";
import { VimEngine } from "./engine.js";
import { Lines } from "./lines.js";
import { search } from "./motions.js";

const NAMED_KEYS = new Set(["escape", "enter", "backspace", "left", "right", "up", "down"]);
const SEARCH_LINES_PER_SLICE = 250;

export function keyName({ key, key_char: character, modifiers }) {
  const { control, alt, platform, shift } = modifiers;
  if (platform) return null;
  if (NAMED_KEYS.has(key)) return control || alt ? null : key;
  if (control && !alt) return `ctrl-${key}`;
  if (character && [...character].length === 1 && character >= " ") return character;
  if (alt || control || [...key].length !== 1) return null;
  return shift ? key.toUpperCase() : key;
}

export default class VimMode extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.waiting = [];
    this.sent = [];
    this.terminal = props()?.terminal;
    if (!this.terminal) return;
    this.handle.focus();
    reportContext(this, "tty-vim", cx);
    this.place = this.focusedPlace();
    const scroll = this.scroll();
    this.wasAtBottom = Boolean(scroll) && !scroll.from_bottom;
    const at = scroll?.from_bottom ? { row: scroll.offset + scroll.len - 1, col: 0 } : "cursor";
    run("terminal.select", { terminal: this.terminal, at });
    cx.timer.after(16, cx => this.begin(cx));
    cx.spawn(async cx => { for (;;) {
      const command = await nextCommand();
      if (command === "escape") this.press("escape", cx);
      else if (command === "exit") this.leave();
    } });
  }

  close() {
    if (!this.live()) return;
    run("terminal.clear_selection", { terminal: this.terminal });
    if (this.wasAtBottom) run("terminal.scroll", { terminal: this.terminal, to: "bottom" });
  }

  focusedPlace() {
    const place = focused();
    return `${place?.tab}/${place?.pane}`;
  }

  live() { return terminals().find(item => item.address === this.terminal); }
  scroll() { return panes().find(pane => pane.terminal === this.terminal)?.scroll; }
  lines() { return new Lines((from, count) => terminalRows(this.terminal, from, count)); }

  begin(cx) {
    const cursor = this.live()?.selection?.end;
    if (!cursor) return this.leave();
    this.sent = [cursor.row];
    this.engine = new VimEngine(cursor);
    this.replay(cx);
    cx.notify();
  }

  replay(cx) {
    while (this.waiting.length && !this.searching && !this.left) this.press(this.waiting.shift(), cx);
  }

  followText() {
    const row = this.live()?.selection?.end.row;
    if (row === undefined) return;
    const seen = this.sent.lastIndexOf(row);
    if (seen < 0) this.engine.shift(row - this.sent.at(-1));
    this.sent = seen < 0 ? [row] : this.sent.slice(seen);
  }

  press(key, cx) {
    if (this.left) return;
    if (!this.engine || this.searching) {
      if (key !== "escape") this.waiting.push(key);
      else if (this.searching) {
        this.searching = null;
        this.waiting = [];
        cx.notify();
      } else this.leave();
      return;
    }
    this.message = "";
    this.followText();
    const lines = this.lines();
    if (!lines.total) return this.leave();
    const result = this.engine.press(key, lines, this.scroll()?.len ?? Math.min(lines.total, 24));
    if (result === "exit") return this.leave();
    this.select(lines);
    if (result === "copy") return this.leave(true);
    if (result?.search) this.startSearch(result.search, lines, cx);
    cx.notify();
  }

  select(lines) {
    const selection = this.engine.selection(lines);
    run("terminal.select", { terminal: this.terminal, ...selection });
    this.sent.push(selection.to.row);
  }

  startSearch(request, lines, cx, retries = 3) {
    const { query, direction, count } = request;
    const job = this.searching = { count, position: this.engine.cursor };
    const startRow = this.engine.cursor.row;
    job.steps = search(lines, job.position, query, direction);
    const slice = cx => {
      if (this.searching !== job || this.left) return;
      for (let i = 0; i < SEARCH_LINES_PER_SLICE; i++) {
        const { done, value } = job.steps.next();
        if (!done) continue;
        if (value && --job.count > 0) {
          job.position = value;
          job.steps = search(lines, value, query, direction);
          continue;
        }
        this.searching = null;
        this.followText();
        if (this.engine.cursor.row !== startRow && retries > 0) {
          this.startSearch(request, this.lines(), cx, retries - 1);
          return;
        }
        if (value) this.engine.land(value);
        else this.message = `Not found: ${query}`;
        this.select(this.lines());
        this.replay(cx);
        cx.notify();
        return;
      }
      cx.timer.after(0, slice);
    };
    slice(cx);
  }

  leave(copy = false) {
    if (this.left) return;
    this.left = true;
    closeOverlay(props().overlay);
    if (copy) run("terminal.copy");
  }

  keyDown(event, cx) {
    const key = keyName(event);
    if (!key) return;
    cx.stop_propagation();
    this.press(key, cx);
  }

  status() {
    const { engine } = this;
    if (!engine) return "";
    if (engine.prompt) return `${engine.prompt.direction > 0 ? "/" : "?"}${engine.prompt.text}▏`;
    if (this.searching) return "Searching… (Esc cancels)";
    return this.message || `${engine.count}${engine.pending}`;
  }

  render(cx) {
    const colors = theme();
    if (this.terminal && !this.left) {
      if (!this.live() || this.focusedPlace() !== this.place) cx.timer.after(0, () => this.leave());
      else if (!shared("help.overlay") && !this.handle.is_focused()) cx.timer.after(0, () => this.handle.focus());
    }
    const mode = { cell: "VISUAL", line: "VISUAL LINE" }[this.engine?.mode] ?? "VIM";
    return h_flex().id("vim-mode").track_focus(this.handle).w_full().h(18).gap(8).items_center()
      .bg(colors.popover).text_color(colors.foreground).text_size(11.8)
      .on_key_down((event, cx) => this.keyDown(event, cx))
      .child(div().flex_none().h_full().px(8).bg(colors.accent).text_color(colors.accent_foreground).font_semibold().child(mode))
      .child(div().flex_1().min_w(0).truncate().child(this.status()));
  }
}
