import { View, div } from "gpui-kit";
import { shared, spaces, theme } from "herdr";

// Layout border colors are fixed tokens, so thin blocks around the tab stand in for a border that follows the machine.
export default class MachineEdge extends View {
  render() {
    const space = spaces().find(s => s.active);
    const color = space && shared("sidebar.projects")?.machineColors?.[space.machine ?? ""];
    return div().size_full().bg(color || theme().border);
  }
}
