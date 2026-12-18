import { Credential } from "@opencode/core/credential";
import { Integration } from "@opencode/core/integration";
import { Database } from "@opencode/core/database/database";
import { Bus } from "@opencode/core/bus";
import { OpenAIPlugin } from "@opencode/core/plugin/provider/openai";
import { ChatGPTPlugin } from "@opencode/core/plugin/provider/chatgpt";
import { Global } from "@opencode/util/global";
import { AppProcess } from "@opencode/util/process";
import { LayerNode } from "@opencode/util/effect/layer-node";
import { Effect, Layer, Stream, type Scope } from "effect";

import {
  supportedMethods,
  type SupportedMethod,
  type SupportedProvider,
} from "./protocol.ts";
export { type SupportedMethod } from "./protocol.ts";

// Trusted host wiring only. Never construct these paths from a guest request.
export function coreLayer(
  root: Global.Interface,
  database: string,
  replacements: LayerNode.Replacements = [],
) {
  return LayerNode.compile(
    LayerNode.group([Integration.node, Credential.node, Bus.node]),
    {
      replacements: [
        ...replacements,
        Global.node.replace(Global.layerWith(root)),
        Database.node.replace(Database.configured({ path: database })),
        AppProcess.node.replace(
          Layer.succeed(
            AppProcess.Service,
            AppProcess.Service.of({
              spawn: () => Effect.die("Host process execution denied"),
              exitCode: () => Effect.die("Host process execution denied"),
              lines: () => Effect.die("Host process execution denied"),
              string: () => Effect.die("Host process execution denied"),
              streamString: () => Stream.die("Host process execution denied"),
              streamLines: () => Stream.die("Host process execution denied"),
              run: () => Effect.die("Host process execution denied"),
              runStream: () => Stream.die("Host process execution denied"),
            }),
          ),
        ),
      ],
    },
  );
}

// shortcut: OAuth factories are private; replace this pinned prefix when upstream exports registrations.
// Stop after registration, before discovery or session hooks.
export const registerNativeOAuth = Effect.gen(function* () {
  const integration = yield* Integration.Service;
  const registered = Symbol("registrations complete");
  const context = {
    app: { name: "cli", version: "2.2.5", channel: "latest" },
    integration: {
      transform: (update: Parameters<typeof integration.transform>[0]) =>
        integration
          .transform(update)
          .pipe(Effect.andThen(Effect.fail(registered))),
    },
  };
  for (const plugin of [OpenAIPlugin, ChatGPTPlugin]) {
    // Only app and integration.transform are reached in this pinned plugin prefix.
    const prefix = plugin.effect(
      context as unknown as Parameters<typeof plugin.effect>[0],
    ) as Effect.Effect<
      void,
      never,
      Bus.Service | Credential.Service | Scope.Scope
    >;
    const result = yield* prefix.pipe(Effect.exit);
    if (
      result._tag !== "Failure" ||
      result.cause.reasons.length !== 1 ||
      result.cause.reasons[0]?._tag !== "Fail" ||
      result.cause.reasons[0].error !== registered
    ) {
      return yield* Effect.die("Native OAuth registration prefix changed");
    }
  }
});

export function resolveSelected(
  credentialID: string,
  method: SupportedMethod,
  provider: SupportedProvider,
) {
  return Effect.gen(function* () {
    const credentials = yield* Credential.Service;
    const integration = yield* Integration.Service;
    const credential = yield* credentials.get(Credential.ID.make(credentialID));
    if (
      !credential ||
      credential.integrationID !== provider ||
      (method === "key"
        ? credential.value.type !== "key"
        : credential.value.type !== "oauth" ||
          credential.value.methodID !== method) ||
      !supportedMethods.includes(method) ||
      (provider === "anthropic" && method !== "key")
    ) {
      return yield* Effect.die("Unsupported selected credential");
    }
    if (
      credential.value.type === "key" &&
      credential.value.metadata &&
      Object.keys(credential.value.metadata).length
    ) {
      return yield* Effect.die("Custom native key metadata unsupported");
    }
    const active = yield* integration.connection.active(
      Integration.ID.make(provider),
    );
    if (
      !active ||
      active.type !== "credential" ||
      active.id !== credential.id
    ) {
      return yield* Effect.die("Selected credential is no longer active");
    }
    const value = yield* integration.connection.resolve(active);
    if (
      value?.type === "key" &&
      method === "key" &&
      (!value.metadata || Object.keys(value.metadata).length === 0)
    )
      return value;
    if (value?.type === "oauth" && value.methodID === method) return value;
    return yield* Effect.die("Selected credential unavailable");
  });
}
