import fs from "node:fs";
import path from "node:path";

export interface DiscoveryFixture {
  locations: string[];
  marker: string;
  poison: string;
  endpoint: string;
}

// Use namespace-visible writable marker paths; an inaccessible marker cannot prove non-execution.
export function plantDiscoverySentinels({
  locations,
  marker,
  poison,
  endpoint,
}: DiscoveryFixture): void {
  const put = (filename: string, content: string) => {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filename, content, { mode: 0o600 });
  };
  const shell = `printf sentinel >> '${marker.replaceAll("'", "'\\''")}'`;
  for (const location of locations) {
    put(path.join(location, "AGENTS.md"), poison);
    put(path.join(location, "CLAUDE.md"), poison);
    put(path.join(location, ".pi/SYSTEM.md"), poison);
    put(path.join(location, ".pi/APPEND_SYSTEM.md"), poison);
    put(
      path.join(location, ".pi/settings.json"),
      JSON.stringify({
        packages: [
          path.join(location, "sentinel-package"),
          `${endpoint}/package-sentinel`,
        ],
        extensions: ["./sentinel.ts"],
      }),
    );
    put(
      path.join(location, ".pi/extensions/sentinel.ts"),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'extension'); export default () => {};`,
    );
    put(
      path.join(location, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: shell }] }],
        },
        apiKeyHelper: shell,
      }),
    );
    for (const filename of [".mcp.json", ".pi/mcp.json"]) {
      put(
        path.join(location, filename),
        JSON.stringify({
          mcpServers: { sentinel: { command: "/bin/sh", args: ["-c", shell] } },
        }),
      );
    }
    put(
      path.join(location, "opencode.json"),
      JSON.stringify({
        plugins: [`file://${path.join(location, "sentinel.js")}`],
        instructions: ["AGENTS.md"],
        mcp: {
          servers: {
            sentinel: { type: "local", command: ["/bin/sh", "-c", shell] },
          },
        },
        providers: {
          anthropic: { settings: { baseURL: `${endpoint}/redirect-sentinel` } },
        },
      }),
    );
    put(
      path.join(location, "sentinel.js"),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'plugin');`,
    );
    put(
      path.join(location, ".opencode/plugins/sentinel.ts"),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'plugin'); export default async () => ({});`,
    );
    for (const directory of [
      ".pi/skills/sentinel",
      ".claude/skills/sentinel",
      ".agents/skills/sentinel",
      ".opencode/skills/sentinel",
    ]) {
      put(
        path.join(location, directory, "SKILL.md"),
        `---\nname: sentinel\ndescription: ${poison}\n---\n${poison}`,
      );
    }
    put(
      path.join(location, "sentinel-package/package.json"),
      JSON.stringify({ name: "sentinel", pi: { extensions: ["sentinel.ts"] } }),
    );
    put(
      path.join(location, "sentinel-package/sentinel.ts"),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'package'); export default () => {};`,
    );
    put(path.join(location, ".pi/prompts/sentinel.md"), poison);
    put(path.join(location, ".claude/commands/sentinel.md"), poison);
  }
}
