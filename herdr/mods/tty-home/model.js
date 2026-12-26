const basename = path => path.replace(/\/+$/, "").split("/").at(-1);
export const workspacePath = space => JSON.stringify([space.machine ?? null, space.folder]);

function originKey(url) {
  const match = url.includes("://")
    ? /^(?:https?|ssh|git):\/\/(?:[^/]*@)?([^/]+)\/(.+)$/.exec(url)
    : /^(?:[^/@:]+@)?([^/:]+):(.+)$/.exec(url);
  if (!match) return null;
  const path = match[2].replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  const host = match[1].replace(/:\d+$/, "").toLowerCase();
  return path ? `git:${host}/${path}` : null;
}

export async function gitProject(exec, space) {
  if (!space.folder) return null;
  const options = { cwd: space.folder, on: space.machine, timeout: 5000 };
  const git = args => exec("git", args, options);
  const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code !== 0) return null;
  const dir = common.stdout.replace(/\r?\n$/, "");
  const origin = await git(["config", "--local", "--get", "remote.origin.url"]);
  const id = origin.code === 0 && originKey(origin.stdout.trim());
  return {
    id: id || JSON.stringify([space.machine ?? null, dir]),
    label: basename(dir.replace(/\/\.git$/, "")).replace(/\.git$/, ""),
  };
}

export function homeGrid(spaces, machines, projects) {
  const columns = [...new Set([null, ...machines.map(machine => machine.name), ...spaces.map(space => space.machine ?? null)])];
  const projectsById = new Map();
  for (const space of spaces) {
    const key = workspacePath(space);
    const project = projects.get(key) ?? {
      id: space.folder ? key : space.id,
      label: (space.folder && basename(space.folder)) || space.name,
    };
    if (!projectsById.has(project.id)) projectsById.set(project.id, { ...project, cells: columns.map(() => []) });
    projectsById.get(project.id).cells[columns.indexOf(space.machine ?? null)].push(space);
  }
  const rows = [...projectsById.values()].sort((a, b) => a.label.localeCompare(b.label));
  return { columns, rows };
}

// Vertical movement visits the workspaces in a cell, then the next project.
// Prefer the same machine on that row, but keep sparse grids fully navigable.
export function moveSelection(rows, selected, direction) {
  const row = rows.findIndex(row => row.cells.some(cell => cell.some(space => space.id === selected)));
  if (row < 0) return rows[0]?.cells.find(cell => cell.length)?.[0].id;
  const cells = rows[row].cells;
  const col = cells.findIndex(cell => cell.some(space => space.id === selected));
  const index = cells[col].findIndex(space => space.id === selected);
  const step = direction === "left" || direction === "up" ? -1 : 1;
  if (direction === "left" || direction === "right") {
    for (let c = col + step; c >= 0 && c < cells.length; c += step) {
      if (cells[c].length) return cells[c][Math.min(index, cells[c].length - 1)].id;
    }
  } else {
    if (cells[col][index + step]) return cells[col][index + step].id;
    const next = rows[row + step]?.cells;
    if (next) {
      const nearest = next.map((cell, i) => ({ cell, distance: Math.abs(i - col) }))
        .filter(({ cell }) => cell.length).sort((a, b) => a.distance - b.distance)[0].cell;
      return nearest[step === 1 ? 0 : nearest.length - 1].id;
    }
  }
  return selected;
}
