const CHUNK = 128;
const MAX_WRAPPED_ROWS = 1024;

export const isBlank = cell => !cell.text.trim();

export class Lines {
  constructor(readRows) {
    this.readRows = readRows;
    this.chunks = new Map();
    this.total = readRows(0, 0)?.total ?? 0;
  }

  row(number) {
    if (number < 0 || number >= this.total) return null;
    const from = Math.floor(number / CHUNK) * CHUNK;
    if (!this.chunks.has(from)) {
      if (this.chunks.size >= 8) this.chunks.clear();
      this.chunks.set(from, this.readRows(from, CHUNK)?.rows ?? []);
    }
    return this.chunks.get(from)[number - from] ?? null;
  }

  line(number) {
    let start = number, end = number;
    while (number - start < MAX_WRAPPED_ROWS && this.row(start - 1)?.wrapped) start--;
    while (end - number < MAX_WRAPPED_ROWS && this.row(end)?.wrapped && this.row(end + 1)) end++;
    const cells = [];
    for (let row = start; row <= end; row++) {
      let col = 0;
      for (const cell of this.row(row)?.cells ?? []) {
        cells.push({ row, col, text: cell.text });
        col += cell.wide ? 2 : 1;
      }
    }
    return { start, end, cells };
  }

  lastTextRow() {
    let row = this.total - 1;
    while (row > 0 && this.row(row)?.cells.every(isBlank)) row--;
    return Math.max(0, row);
  }
}
