import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const sandboxed = process.env.HERDR_SANDBOX === "1";
    ctx.ui.setStatus("sandbox", ctx.ui.theme.fg(
      sandboxed ? "success" : "warning",
      sandboxed ? "[Sandboxed]" : "[Unsandboxed]",
    ));
  });
}
