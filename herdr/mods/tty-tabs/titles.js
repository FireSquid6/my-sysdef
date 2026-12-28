const TERM = /^term[1-9]\d*$/;

export function nextTerminalName(names) {
  const used = new Set(names);
  let n = 1;
  while (used.has(`term${n}`)) n++;
  return `term${n}`;
}

function programOf(agent) {
  const key = (agent.program?.agent ? agent.program.key : agent.app) || agent.program?.key || "agent";
  return key.toLowerCase().replace(/^claude-code$/, "claude").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
}

// Keep aliases in Herdr's view state; the actual tab names never change.
export function tabTitles(tabs, paneTabs, agents, previous = {}) {
  const names = new Set(tabs.filter(tab => tab.named).map(tab => tab.name));
  const state = {};
  const live = new Map();
  for (const agent of agents) {
    if (!live.has(agent.tab)) live.set(agent.tab, []);
    live.get(agent.tab).push(agent);
  }
  for (const tab of tabs) {
    const old = previous[tab.id];
    if (!paneTabs.has(tab.id) && !old) continue;
    const base = tab.named ? tab.name : null;
    // An existing termN is a default. A later manual name change, even to another termN, is not.
    const manual = tab.named && (!TERM.test(base) || (old && (old.manual || old.base !== base)));
    const shell = !tab.named && old?.shell && !names.has(old.shell) ? old.shell : null;
    if (shell) names.add(shell);
    state[tab.id] = { base, manual: Boolean(manual), shell, primary: old?.primary ?? null, slots: { ...old?.slots } };
  }
  const titles = new Map();
  for (const tab of tabs) {
    const entry = state[tab.id];
    if (!entry || entry.manual || !paneTabs.has(tab.id)) continue;
    if (!tab.named && !entry.shell) {
      entry.shell = nextTerminalName(names);
      names.add(entry.shell);
    }
    const list = live.get(tab.id) ?? [];
    const lead = list.find(agent => agent.address === entry.primary) ?? list[0];
    if (!lead) {
      titles.set(tab.id, tab.named ? tab.name : entry.shell);
      continue;
    }
    entry.primary = lead.address;
    const program = programOf(lead);
    if (!Object.hasOwn(entry.slots, program)) {
      const used = new Set(Object.values(state).map(record => Object.hasOwn(record.slots, program) ? record.slots[program] : null));
      let n = 1;
      while (used.has(n) || names.has(`${program}-${n}`)) n++;
      entry.slots = { ...entry.slots, [program]: n };
    }
    titles.set(tab.id, `${program}-${entry.slots[program]}${list.length > 1 ? ` +${list.length - 1}` : ""}`);
  }
  return { titles, state };
}
