import * as motions from "./motions.js";

const ARROWS = { left: "h", down: "j", up: "k", right: "l" };
const MAX_COUNT = 99999;

export class VimEngine {
  constructor(cursor) {
    this.cursor = cursor;
    this.wantedCol = cursor.col;
    this.anchor = null;
    this.mode = null;
    this.count = "";
    this.pending = "";
    this.prompt = null;
    this.lastSearch = null;
  }

  shift(rows) {
    this.cursor = { ...this.cursor, row: Math.max(0, this.cursor.row + rows) };
    if (this.anchor) this.anchor = { ...this.anchor, row: Math.max(0, this.anchor.row + rows) };
  }

  selection(lines) {
    this.cursor = motions.snap(lines, this.cursor);
    if (this.anchor) this.anchor = motions.snap(lines, this.anchor);
    if (this.mode !== "line") return { at: this.anchor ?? this.cursor, to: this.cursor, mode: "cell" };
    const from = lines.line(this.anchor.row), to = lines.line(this.cursor.row);
    const down = this.cursor.row >= this.anchor.row;
    return {
      at: { row: down ? from.start : from.end, col: 0 },
      to: { row: down ? to.end : to.start, col: 0 },
      mode: "line",
    };
  }

  land(position) {
    this.cursor = position;
    this.wantedCol = position.col;
  }

  press(key, lines, screenRows) {
    if (this.prompt) return this.editPrompt(key);
    if (key === "escape") return "exit";
    if (this.pending) return this.finishPending(key, lines);
    key = ARROWS[key] ?? key;
    if (/^[1-9]$/.test(key) || (key === "0" && this.count)) {
      this.count = String(Math.min(MAX_COUNT, Number(this.count + key)));
      return;
    }
    if (key === "g" || key === "f" || key === "t") {
      this.pending = key;
      return;
    }
    const hasCount = Boolean(this.count);
    const count = Number(this.count) || 1;
    this.count = "";
    const repeat = motion => {
      let position = this.cursor;
      for (let i = 0; i < count; i++) {
        const next = motion(lines, position);
        if (next.row === position.row && next.col === position.col) break;
        position = next;
      }
      this.land(position);
    };
    const vertical = rows => { this.cursor = motions.vertical(lines, this.cursor, rows, this.wantedCol); };
    const halfPage = Math.max(1, Math.floor(screenRows / 2));
    switch (key) {
      case "h": return this.land(motions.horizontal(lines, this.cursor, -count));
      case "l": return this.land(motions.horizontal(lines, this.cursor, count));
      case "j": return vertical(count);
      case "k": return vertical(-count);
      case "ctrl-d": return vertical(count * halfPage);
      case "ctrl-u": return vertical(-count * halfPage);
      case "w": return repeat(motions.nextWord);
      case "b": return repeat(motions.previousWord);
      case "e": return repeat(motions.wordEnd);
      case "0": return this.land(motions.lineStart(lines, this.cursor));
      case "^": return this.land(motions.lineText(lines, this.cursor));
      case "$":
        if (count > 1) vertical(count - 1);
        this.land(motions.lineEnd(lines, this.cursor));
        this.wantedCol = Infinity;
        return;
      case "G": return this.goToRow(lines, hasCount ? count - 1 : lines.lastTextRow());
      case "v": return this.toggle("cell");
      case "V": return this.toggle("line");
      case "/": this.prompt = { direction: 1, text: "", count }; return;
      case "?": this.prompt = { direction: -1, text: "", count }; return;
      case "n":
      case "N":
        if (!this.lastSearch) return;
        return { search: { query: this.lastSearch.query, count,
          direction: key === "n" ? this.lastSearch.direction : -this.lastSearch.direction } };
      case "y":
      case "enter": return this.mode ? "copy" : "exit";
      case "q": return "exit";
    }
  }

  toggle(mode) {
    if (this.mode === mode) {
      this.mode = this.anchor = null;
      return;
    }
    this.anchor ??= this.cursor;
    this.mode = mode;
  }

  goToRow(lines, row) {
    this.land(motions.lineText(lines, { row: Math.max(0, Math.min(row, lines.total - 1)), col: 0 }));
  }

  finishPending(key, lines) {
    const command = this.pending, count = Number(this.count) || 1;
    this.pending = this.count = "";
    if (command === "g") {
      if (key === "g") this.goToRow(lines, count - 1);
    } else if ([...key].length === 1) {
      this.land(motions.findCharacter(lines, this.cursor, key, count, command === "t"));
    }
  }

  editPrompt(key) {
    const { prompt } = this;
    if (key === "escape" || (key === "backspace" && !prompt.text)) this.prompt = null;
    else if (key === "backspace") prompt.text = [...prompt.text].slice(0, -1).join("");
    else if (key === "enter") {
      this.prompt = null;
      const query = prompt.text || this.lastSearch?.query;
      if (!query) return;
      this.lastSearch = { query, direction: prompt.direction };
      return { search: { query, direction: prompt.direction, count: prompt.count } };
    } else if ([...key].length === 1) prompt.text += key;
  }
}
