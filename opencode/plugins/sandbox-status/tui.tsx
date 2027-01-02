import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "sandbox-status",
  setup(ctx) {
    const sandboxed = process.env.HERDR_SANDBOX === "1"
    return ctx.ui.slot({
      append: "prompt.footer.status",
      render: () => <text fg={sandboxed ? ctx.theme.success : ctx.theme.warning}>
        {sandboxed ? "[Sandboxed]" : "[Unsandboxed]"}
      </text>,
    })
  },
})
