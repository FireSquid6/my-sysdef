// Match transport variants of the same origin, without conflating forks or local clones.
export function originKey(url) {
  const match = /^(?:https?|ssh|git):\/\/(?:[^/@]+@)?([^/]+)\/(.+)$/i.exec(url)
    ?? /^(?:[^@/:]+@)?([^/:]+):([^/].*)$/.exec(url);
  if (!match) return null;
  const host = match[1].toLowerCase();
  const path = match[2].replace(/\/+$/, "").replace(/\.git$/, "");
  if (!path) return null;
  return `${host}/${host === "github.com" ? path.toLowerCase() : path}`;
}

export function groupProjects(rows) {
  const projects = new Map();
  for (const row of rows) {
    const { w, g } = row;
    const key = g?.origin ? `origin:${g.origin}` : g ? `repo:${g.repo}` : `space:${w.id}`;
    if (!projects.has(key)) projects.set(key, { key, name: g?.name ?? w.name, rows: [], branches: new Map() });
    const project = projects.get(key);
    if (!g?.linked && !project.rows.length) project.name = w.name;
    if (g?.linked) {
      const branch = g.branch === "(detached)" ? `detached:${w.id}` : g.branch;
      if (!project.branches.has(branch)) project.branches.set(branch, { key: `${key}:${JSON.stringify(branch)}`, name: g.branch === "(detached)" ? w.name : g.branch, rows: [] });
      project.branches.get(branch).rows.push(row);
    } else project.rows.push(row);
  }
  return [...projects.values()].map(project => {
    const children = [...project.branches.values()];
    return { ...project, children, all: [...project.rows, ...children.flatMap(child => child.rows)] };
  });
}

export function machineOrder(names, localName, catalogue) {
  const fixed = catalogue.map(m => m.name);
  const name = machine => machine ?? localName;
  const order = machine => { const i = fixed.indexOf(name(machine)); return i < 0 ? fixed.length : i; };
  return [...new Set(names)].sort((a, b) => order(a) - order(b) || name(a).localeCompare(name(b)));
}

export function spaceOn(group, machine, recent) {
  const rows = group.rows.filter(({ w }) => (w.machine ?? null) === machine);
  return rows.find(({ w }) => w.id === recent[JSON.stringify([group.key, machine])]) ?? rows[0];
}

export function projectDestination(project, preferred, recent, machines) {
  const available = [preferred, recent[project.key], ...machines];
  for (const machine of available) {
    if (machines.includes(machine)) {
      const row = spaceOn(project, machine, recent);
      if (row) return row;
    }
  }
}

// A fallback project switch must not overwrite the machine the user chose.
export function rememberSelection(nav, project, row) {
  const { w } = row;
  const group = project.children.find(child => child.rows.includes(row)) ?? project;
  if (nav.active === w.id && nav.group === group.key) return;
  const machine = w.machine ?? null;
  if (nav.active !== w.id) {
    if (nav.fallback !== w.id) nav.preferred = machine;
    nav.fallback = null;
    nav.active = w.id;
  }
  nav.group = group.key;
  nav.recent[group.key] = machine;
  nav.recent[JSON.stringify([group.key, machine])] = w.id;
}

export function statusTone(status, t) {
  return { working: t.ansi3, done: t.ansi2, idle: t.ansi4, blocked: t.ansi1, error: t.ansi1 }[status] ?? t.muted;
}

export function agentTone(sessions, t, empty = t.muted) {
  const foreground = sessions.filter(agent => !agent.subagent);
  if (foreground.some(agent => agent.status === "blocked" || agent.status === "error")) return statusTone("blocked", t);
  if (foreground.length > 1) return t.ansi5;
  return foreground.length ? statusTone(foreground[0].status ?? "idle", t) : empty;
}

export function agentCount(sessions) {
  const nonIdle = sessions.filter(({ status }) => ["working", "done", "blocked", "error"].includes(status)).length;
  return `${nonIdle}/${sessions.length}`;
}

const known = (name, catalogue) => catalogue.find(m => m.name === name);
export const machineIcon = (name, catalogue) => [known(name, catalogue)?.label ?? (name === "local" ? "This computer" : name),
  known(name, catalogue)?.icon ?? "mods/workspace-chrome/server.svg"];
export const machineColor = (name, catalogue) => known(name, catalogue)?.color ?? null;

export function canonicalName(hostname, catalogue) {
  const host = hostname.trim().toLowerCase().split(".", 1)[0];
  return (catalogue.find(m => m.name === host || m.aliases?.includes(host))?.name ?? host) || "local";
}

// The app's agents() omits pane-less children. Attach them to their nearest ancestor's space.
export function liveSessions(agents, terminals, spaces, panes) {
  const spaceByTab = new Map(spaces.flatMap(s => s.tabs.map(tab => [tab.id, s.id])));
  const spaceByTerminal = new Map(panes.filter(p => p.terminal).map(p => [p.terminal, spaceByTab.get(p.tab)]));
  for (const agent of agents) spaceByTerminal.set(agent.address, agent.space);
  const byAddress = new Map(terminals.map(t => [t.address, t]));
  const listed = new Set(agents.map(a => a.address));
  const children = [];
  for (const t of terminals) {
    if (t.state !== "live" || !t.parent || listed.has(t.address) || (!t.status && !t.program?.agent)) continue;
    let addr = t.address;
    const seen = new Set();
    while (addr && !seen.has(addr)) {
      const space = spaceByTerminal.get(addr);
      if (space) { children.push({ address: t.address, space, status: t.status, subagent: true }); break; }
      seen.add(addr);
      addr = byAddress.get(addr)?.parent;
    }
  }
  return [...agents.map(a => byAddress.get(a.address)?.parent ? { ...a, subagent: true } : a), ...children];
}
