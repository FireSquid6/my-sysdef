import { runCLI } from "./cli";
import { createRuntime } from "./host-ui/runtime";
import { packaged } from "./packaged";

try {
  process.exitCode = await runCLI(process.argv.slice(2), createRuntime(packaged));
} catch (error) {
  process.stderr.write(`agent-safe: ${JSON.stringify(error instanceof Error ? error.message : String(error))}\n`);
  process.exitCode = 1;
}
