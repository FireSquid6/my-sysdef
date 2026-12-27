import { isBlank } from "./lines.js";

const kind = cell => isBlank(cell) ? "blank" : /[\p{L}\p{N}\p{M}_]/u.test(cell.text) ? "word" : "punctuation";
const lastText = line => Math.max(0, line.cells.findLastIndex(cell => !isBlank(cell)));
const firstText = line => Math.max(0, line.cells.findIndex(cell => !isBlank(cell)));
const isEmpty = line => line.cells.every(isBlank);
const at = (line, index) => {
  const cell = line.cells[index];
  return cell ? { row: cell.row, col: cell.col } : { row: line.start, col: 0 };
};

function locate(lines, position) {
  const line = lines.line(position.row);
  const index = line.cells.findLastIndex(cell =>
    cell.row < position.row || (cell.row === position.row && cell.col <= position.col));
  return { line, index: Math.max(0, index) };
}

const lineAfter = (lines, line) => line.end + 1 < lines.total ? lines.line(line.end + 1) : null;
const lineBefore = (lines, line) => line.start > 0 ? lines.line(line.start - 1) : null;

export const snap = (lines, position) => {
  const row = Math.max(0, Math.min(position.row, lines.total - 1));
  const { line, index } = locate(lines, { row, col: position.col });
  return at(line, index);
};

export function horizontal(lines, position, by) {
  const { line, index } = locate(lines, position);
  const last = Math.max(index, lastText(line));
  return at(line, Math.max(0, Math.min(index + by, last)));
}

export function vertical(lines, position, by, wantedCol) {
  const row = Math.max(0, Math.min(position.row + by, lines.total - 1));
  let last = 0, col = 0;
  for (const cell of lines.row(row)?.cells ?? []) {
    if (!isBlank(cell)) last = col;
    col += cell.wide ? 2 : 1;
  }
  return snap(lines, { row, col: Math.min(wantedCol, last) });
}

export const lineStart = (lines, position) => at(lines.line(position.row), 0);
export const lineText = (lines, position) => {
  const line = lines.line(position.row);
  return at(line, firstText(line));
};
export const lineEnd = (lines, position) => {
  const line = lines.line(position.row);
  return at(line, lastText(line));
};

export function nextWord(lines, position) {
  let { line, index } = locate(lines, position);
  const { cells } = line;
  const current = cells[index] && kind(cells[index]);
  if (current && current !== "blank") while (index < cells.length && kind(cells[index]) === current) index++;
  while (index < cells.length && isBlank(cells[index])) index++;
  if (index < cells.length) return at(line, index);
  const next = lineAfter(lines, line);
  return next ? at(next, firstText(next)) : lineEnd(lines, position);
}

export function previousWord(lines, position) {
  let { line, index } = locate(lines, position);
  index--;
  while (index >= 0 && isBlank(line.cells[index])) index--;
  if (index < 0) {
    const previous = lineBefore(lines, line);
    if (!previous) return at(line, 0);
    if (isEmpty(previous)) return at(previous, 0);
    line = previous;
    index = lastText(line);
  }
  const current = kind(line.cells[index]);
  while (index > 0 && kind(line.cells[index - 1]) === current) index--;
  return at(line, index);
}

export function wordEnd(lines, position) {
  let { line, index } = locate(lines, position);
  index++;
  for (;;) {
    while (index < line.cells.length && isBlank(line.cells[index])) index++;
    if (index < line.cells.length) break;
    line = lineAfter(lines, line);
    if (!line) return lineEnd(lines, position);
    index = 0;
  }
  const current = kind(line.cells[index]);
  while (index + 1 < line.cells.length && kind(line.cells[index + 1]) === current) index++;
  return at(line, index);
}

export function findCharacter(lines, position, character, count, before) {
  const { line, index } = locate(lines, position);
  let target = index;
  for (let found = 0; found < count; found++) {
    target = line.cells.findIndex((cell, i) => i > target && (cell.text || " ") === character);
    if (target < 0) return position;
  }
  return at(line, before ? target - 1 : target);
}

function matches(line, query, ignoreCase) {
  let text = "";
  const cellAt = [];
  line.cells.forEach((cell, index) => {
    const part = ignoreCase ? (cell.text || " ").toLowerCase() : cell.text || " ";
    text += part;
    for (let i = 0; i < part.length; i++) cellAt.push(index);
  });
  const found = [];
  for (let i = text.indexOf(query); i >= 0; i = text.indexOf(query, i + 1)) found.push(cellAt[i]);
  return found;
}

export function* search(lines, position, query, direction) {
  const ignoreCase = query === query.toLowerCase();
  const origin = locate(lines, position);
  const pick = (found, accept) => direction > 0 ? found.find(accept) : found.findLast(accept);
  const inOrigin = matches(origin.line, query, ignoreCase);
  const ahead = pick(inOrigin, index => direction > 0 ? index > origin.index : index < origin.index);
  if (ahead !== undefined) return at(origin.line, ahead);

  let line = origin.line;
  for (;;) {
    yield;
    line = direction > 0
      ? lineAfter(lines, line) ?? lines.line(0)
      : lineBefore(lines, line) ?? lines.line(lines.total - 1);
    if (line.start === origin.line.start) break;
    const found = pick(matches(line, query, ignoreCase), () => true);
    if (found !== undefined) return at(line, found);
  }
  const wrapped = pick(inOrigin, () => true);
  return wrapped === undefined ? null : at(origin.line, wrapped);
}
