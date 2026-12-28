// Herdr loads each mod in its own directory. Keep these colors in sync with Spaces.
export function statusTone(status, t) {
  return { working: t.ansi3, done: t.ansi2, idle: t.ansi4, blocked: t.ansi1, error: t.ansi1 }[status] ?? t.muted;
}

export function agentTone(sessions, t) {
  const foreground = sessions.filter(agent => !agent.subagent);
  if (foreground.some(agent => agent.status === "blocked" || agent.status === "error")) return statusTone("blocked", t);
  if (foreground.length > 1) return t.ansi5;
  return foreground.length ? statusTone(foreground[0].status ?? "idle", t) : t.muted;
}

export function agentCount(sessions) {
  const nonIdle = sessions.filter(({ status }) => ["working", "done", "blocked", "error"].includes(status)).length;
  return `${nonIdle}/${sessions.length}`;
}

export function nextSeenTurn(agent, terminal, toggle = false) {
  if (terminal?.state !== "live" || !Number.isSafeInteger(terminal.turn) || terminal.turn < 0) return;
  if (agent?.status === "idle" && terminal.turn > 0) return terminal.turn - 1;
  if (toggle && agent?.status === "done") return terminal.turn;
}

export function agentMachine(agent, index) {
  return index[agent.space]?.machine ?? (agent.address.includes("/") ? agent.address.split("/", 1)[0] : null);
}

export function groupAgentRows(agents, index, order) {
  const projects = new Map();
  for (const agent of agents) {
    const meta = index[agent.space];
    const id = meta?.key ?? `space:${agent.space}`;
    if (!projects.has(id)) projects.set(id, { id, label: meta?.name ?? agent.space_name, byMachine: new Map(), children: new Map() });
    const project = projects.get(id);
    const child = meta?.worktreeKey;
    if (child && !project.children.has(child)) {
      project.children.set(child, { id: child, label: meta.worktreeName, byMachine: new Map() });
    }
    const { byMachine } = child ? project.children.get(child) : project;
    const machine = agentMachine(agent, index);
    if (!byMachine.has(machine)) byMachine.set(machine, []);
    byMachine.get(machine).push(agent);
  }
  const group = ({ id, label, byMachine }) => ({ id, label,
    machines: [...new Set([...order, ...byMachine.keys()])].filter(machine => byMachine.has(machine))
      .map(machine => ({ machine, members: byMachine.get(machine) })),
  });
  return [...projects.values()].map(p => ({ ...group(p), children: [...p.children.values()].map(group) }));
}
