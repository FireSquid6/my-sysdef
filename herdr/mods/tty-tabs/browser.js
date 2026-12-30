import { run } from "herdr";

/** Opens a browser on the active workspace's machine. Its id must be unique: the pane's tab is saved under it. */
export function openBrowser({ split = false } = {}) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const pane = { mod: "browser-pane", props: { id } };
  if (split) run("pane.split", { ...pane, direction: "right" });
  else run("tab.new", { ...pane, name: "browser" });
}
