function match(name, query) {
  if (!query) return 0;
  const label = name.toLowerCase();
  if (label === query) return 0;
  if (label.startsWith(query)) return 1;
  if (label.includes(query)) return 2;

  let end = 0;
  for (const letter of query) {
    const at = label.indexOf(letter, end);
    if (at < 0) return Infinity;
    end = at + letter.length;
  }
  return 3;
}

function parentSpace(parent, byAddress, spaceByTerminal) {
  const seen = new Set();
  while (parent && !seen.has(parent)) {
    if (spaceByTerminal.has(parent)) return spaceByTerminal.get(parent);
    seen.add(parent);
    parent = byAddress.get(parent)?.parent;
  }
}

export function searchRows(spaces, localName, query, terminals = [], panes = [], childSpace) {
  const terms = query.toLowerCase().trim();
  const [first, second, ...rest] = childSpace ? [terms] : terms.split("/").map(part => part.trim());
  const machineQuery = second === undefined ? "" : first;
  const spaceQuery = second ?? first;
  const tabQuery = rest.join("/");
  const rows = [];
  for (const space of childSpace ? [] : spaces) {
    const machine = space.machine ?? localName;
    const score = match(machine, machineQuery) + match(space.name, spaceQuery);
    if (!Number.isFinite(score)) continue;

    const label = `${machine}/${space.name}`;
    if (!rest.length) {
      rows.push({ id: space.id, command: "space.select", label, score });
      continue;
    }
    for (const tab of space.tabs) {
      const tabScore = match(tab.name, tabQuery);
      if (!Number.isFinite(tabScore)) continue;
      rows.push({
        id: tab.id, command: "tab.select", label: `${label}/${tab.name}`, score: score + tabScore,
      });
    }
  }
  if (childSpace || first || second || rest.length) {
    const spaceByTab = new Map(spaces.flatMap(space => space.tabs.map(tab => [tab.id, space])));
    const spaceByTerminal = new Map(panes.map(pane => [pane.terminal, spaceByTab.get(pane.tab)]));
    const byAddress = new Map(terminals.map(terminal => [terminal.address, terminal]));
    for (const child of terminals) {
      if (child.state !== "live" || !child.parent) continue;
      const ownSpace = spaceByTerminal.get(child.address);
      if (ownSpace && !childSpace) continue;
      const space = ownSpace ?? parentSpace(child.parent, byAddress, spaceByTerminal);
      if (childSpace && space?.id !== childSpace) continue;
      const remote = child.address.includes("/") ? child.address.split("/", 1)[0] : null;
      const machine = (space ? space.machine : remote) ?? localName;
      const name = child.name || child.template || child.program?.name || child.address;
      const childQuery = rest.length ? tabQuery : spaceQuery;
      const scope = rest.length ? match(space?.name ?? "", spaceQuery) : 0;
      const score = match(machine, machineQuery) + scope + match(name, childQuery);
      if (!Number.isFinite(score)) continue;
      const location = space ? `${machine}/${space.name}` : machine;
      const label = childSpace ? name : `${location}/${name}`;
      rows.push({ id: child.address, command: "terminal.peek", label, score });
    }
  }
  return rows.sort((left, right) => left.score - right.score);
}
