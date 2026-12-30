/**
 * The machine a pane's space is on, null for this computer. A pane only starts when its space is shown.
 * Its props can't say: every computer sees the same props, and each has its own name for a machine.
 * What was found is kept, because a pane also restarts, hidden, when its mod's files change.
 */
export function machineOf(spaces, panes, storage) {
  const tabs = new Set(panes.filter(pane => pane.mod === "browser-pane").map(pane => pane.tab));
  const machines = spaces.filter(space => space.tabs.some(tab => tabs.has(tab.id))).map(space => space.machine ?? null);
  // Herdr answers undefined, not null, for what was never stored.
  const kept = storage.getItem("machine") ?? null;
  if (kept !== null && machines.includes(JSON.parse(kept))) return JSON.parse(kept);
  const shown = spaces.find(space => space.active)?.machine ?? null;
  storage.setItem("machine", JSON.stringify(shown));
  return shown;
}

/** Where a page opened from a pane belongs: beside that pane, or at least on the same machine. */
export function spaceOn(machine, spaces, tab) {
  const here = spaces.filter(space => (space.machine ?? null) === machine);
  return (here.find(space => space.tabs.some(at => at.id === tab)) ?? here.find(space => space.active) ?? here[0])?.id;
}
