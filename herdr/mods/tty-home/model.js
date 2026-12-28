const HOSTS = [["deisslaptop", "Laptop"], ["desktop", "Desktop"], ["mac-mini", "Mac mini"], ["minibox-one", "Minibox One"]];
export const ROOTS = [["s", "source", "~/source/"], ["w", "worktrees", "~/worktrees/"], ["h", "home", "~/"]];

export function online(machine, layouts) {
  return machine === null || layouts.some(m => m.name === machine && m.layout === "ready");
}

export function machineChoices(local, layouts) {
  const name = local.toLowerCase().split(".", 1)[0];
  return HOSTS.map(([host, label]) => {
    const machine = host === (name === "kotoko" ? "desktop" : name) ? null : host;
    return { machine, label, ready: online(machine, layouts) };
  });
}

export function homeGrid(spaces, layouts, snapshot = {}) {
  const { order = [], index = {} } = snapshot;
  const columns = [...new Set([...order, null, ...layouts.map(m => m.name), ...spaces.map(s => s.machine ?? null)])];
  const projects = new Map();
  const row = (id, label, directory, branch = null, worktree = false) => ({
    id, label, directory, branch, worktree, cells: columns.map(() => []),
  });
  for (const space of spaces) {
    const meta = index[space.id];
    const key = meta?.key ?? space.id;
    if (!projects.has(key)) projects.set(key, {
      main: row(key, meta?.name ?? space.name, meta?.directory), worktrees: new Map(),
    });
    const project = projects.get(key), child = meta?.worktreeKey;
    if (child && !project.worktrees.has(child)) {
      project.worktrees.set(child, row(child, meta.worktreeName, meta.directory, meta.branch, true));
    }
    const group = child ? project.worktrees.get(child) : project.main;
    group.cells[columns.indexOf(space.machine ?? null)].push(space);
  }
  const rows = [...projects.values()].flatMap(p => [p.main, ...p.worktrees.values()]);
  const lines = rows.flatMap(row => Array.from({ length: Math.max(1, ...row.cells.map(cell => cell.length)) }, (_, i) => ({
    row, i, spaces: row.cells.map(cell => cell[i]),
  })));
  return { columns, lines };
}

export function selectionFor(grid, selected, active) {
  const { columns, lines } = grid;
  if (selected && columns.includes(selected.machine) && lines.some(l => l.row.id === selected.row && l.i === selected.i)) return selected;
  const line = active && lines.find(l => l.spaces.some(s => s?.id === active));
  if (line) return { row: line.row.id, i: line.i, machine: columns[line.spaces.findIndex(s => s?.id === active)] };
  if (lines.length) return { row: lines[0].row.id, i: 0, machine: columns[0] };
}

export function moveSelection(grid, selected, direction) {
  if (!selected) return;
  const { columns, lines } = grid;
  const col = columns.indexOf(selected.machine), row = lines.findIndex(l => l.row.id === selected.row && l.i === selected.i);
  const clamp = (n, max) => Math.max(0, Math.min(n, max - 1));
  const x = clamp(col + (direction === "left" ? -1 : direction === "right" ? 1 : 0), columns.length);
  const line = lines[clamp(row + (direction === "up" ? -1 : direction === "down" ? 1 : 0), lines.length)];
  return line && { row: line.row.id, i: line.i, machine: columns[x] };
}

export function openInCell(row, machine) {
  const root = row.worktree ? "worktrees" : "source";
  const tail = row.worktree && row.branch && row.branch !== "(detached)" ? `/${row.branch}` : "";
  return { browseMachine: machine ?? "", root, shellOnly: true,
    ...(row.directory ? { prefill: `~/${root}/${row.directory}${tail}` } : {}) };
}

export function cellStatus(sessions) {
  const main = sessions.filter(a => !a.subagent);
  if (main.some(a => a.status === "blocked" || a.status === "error")) return { tone: "ansi1", mark: "blocked" };
  if (main.length > 1) return { tone: "ansi5", mark: main.some(a => a.status === "working") ? "working" : "multiple" };
  if (!main.length) return { tone: null, mark: "no agents" };
  const status = main[0].status;
  if (status === "working") return { tone: "ansi3", mark: "working" };
  if (status === "done") return { tone: "ansi2", mark: "done" };
  return { tone: "ansi4", mark: "idle" };
}
