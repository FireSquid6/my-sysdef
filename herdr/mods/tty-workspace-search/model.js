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

export function searchRows(spaces, localName, query) {
  const [first, second, ...rest] = query.toLowerCase().split("/").map(part => part.trim());
  const machineQuery = second === undefined ? "" : first;
  const spaceQuery = second ?? first;
  const tabQuery = rest.join("/");
  const rows = [];
  for (const space of spaces) {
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
  return rows.sort((left, right) => left.score - right.score);
}
