/** Private immutable test preload only; production entrypoints never import this module. */
import fs from "node:fs";
import path from "node:path";

export function nativeFixtureDirectory(): string {
  return `/run/user/${process.getuid!()}/agent-safe-root-native-fixture`;
}
function privateFile(file: string): string {
  const descriptor = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const info = fs.fstatSync(descriptor);
    if (
      !info.isFile() ||
      info.uid !== process.getuid!() ||
      info.nlink !== 1 ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 65536
    )
      throw Error("Private native fixture control file required");
    return fs.readFileSync(descriptor, "utf8");
  } finally {
    fs.closeSync(descriptor);
  }
}
export function nativeFixtureNetwork() {
  const directory = nativeFixtureDirectory();
  for (const folder of [path.dirname(directory), directory]) {
    const info = fs.lstatSync(folder);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o777) !== 0o700 ||
      fs.realpathSync(folder) !== folder
    )
      throw Error("Canonical private native fixture runtime required");
  }
  const record = JSON.parse(privateFile(path.join(directory, "control.json")));
  if (
    !record ||
    Object.keys(record).sort().join() !== "proxyPort,repository,schema" ||
    record.schema !== 1 ||
    !Number.isSafeInteger(record.proxyPort) ||
    record.proxyPort < 1 ||
    record.proxyPort > 65535 ||
    typeof record.repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(record.repository)
  )
    throw Error("Invalid fixed native fixture control");
  const caFile = path.join(directory, "ca.pem");
  const ca = privateFile(caFile);
  if (!ca.includes("-----BEGIN CERTIFICATE-----") || ca.includes("PRIVATE KEY"))
    throw Error("Native fixture certificate-only CA required");
  return {
    proxy: `http://127.0.0.1:${record.proxyPort}`,
    ca,
    caFile,
    repository: record.repository as string,
  };
}
export function validateNativeFixtureUrl(
  input: string,
  repository: string,
): void {
  const url = new URL(input);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash
  )
    throw Error("Fixture cannot open arbitrary upstream URLs");
  const providerPaths: Record<string, readonly string[]> = {
    "api.anthropic.com": ["/v1/messages"],
    "platform.claude.com": ["/v1/oauth/token"],
    "api.openai.com": ["/v1/responses"],
    "chatgpt.com": ["/backend-api/codex/responses"],
    "auth.openai.com": ["/oauth/token"],
  };
  if (url.hostname === "api.github.com") {
    if (
      ![
        "/user",
        "/graphql",
        `/repos/${repository}`,
        `/repos/${repository}/branches`,
        `/repos/${repository}/issues`,
      ].includes(url.pathname) ||
      url.search
    )
      throw Error(
        "Fixture GitHub operation outside fixed repository/request set",
      );
  } else if (
    !providerPaths[url.hostname]?.includes(url.pathname) ||
    (url.search &&
      !(url.hostname === "api.anthropic.com" && url.search === "?beta=true"))
  )
    throw Error(
      "Fixture provider operation outside fixed inference/refresh set",
    );
}
export function fixtureGithubEnvironment(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const network = nativeFixtureNetwork();
  return {
    ...env,
    HTTPS_PROXY: network.proxy,
    HTTP_PROXY: network.proxy,
    ALL_PROXY: "",
    https_proxy: network.proxy,
    http_proxy: network.proxy,
    all_proxy: "",
    NO_PROXY: "",
    no_proxy: "",
    SSL_CERT_FILE: network.caFile,
    SSL_CERT_DIR: nativeFixtureDirectory(),
  };
}
export function installNativeFixtureFetch(): void {
  const network = nativeFixtureNetwork();
  const actual = globalThis.fetch;
  const trace = (event: string) =>
    fs.appendFileSync(
      path.join(nativeFixtureDirectory(), "trace.jsonl"),
      JSON.stringify({ pid: process.pid, event }) + "\n",
      { mode: 0o600 },
    );
  trace("installed");
  const fixture = ((
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    validateNativeFixtureUrl(url, network.repository);
    trace("fetch");
    return actual(input, {
      ...init,
      proxy: network.proxy,
      redirect: "manual",
      tls: { rejectUnauthorized: true, ca: network.ca },
    });
  }) as typeof fetch;
  fixture.preconnect = () => {
    throw Error("Native fixture forbids unmediated preconnect");
  };
  globalThis.fetch = fixture;
}
