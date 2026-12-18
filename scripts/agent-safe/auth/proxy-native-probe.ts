import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

// Run only in the disconnected fixture namespace with this readonly hosts mapping.
const hosts = await readFile("/etc/hosts", "utf8");
assert.ok(hosts.includes("127.0.0.1 api.anthropic.com"), "Private fixture hosts mapping required");
assert.equal(Bun.version, "1.4.4", "Proxy bypass proof is pinned to Bun 1.4.4");
const root = await mkdtemp(join(tmpdir(), "agent-safe-direct-proxy-"));
let upstream: ReturnType<typeof Bun.serve> | undefined;
const proxy = createServer((_request, response) => { response.writeHead(502); response.end(); });
let proxyHits = 0;
let upstreamHits = 0;
proxy.on("connect", (_request, socket) => {
  proxyHits++;
  socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
});
try {
  const certPath = join(root, "ca.crt");
  const keyPath = join(root, "ca.key");
  const certificate = Bun.spawn([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", keyPath, "-out", certPath, "-subj", "/CN=agent-safe-fixture",
    "-addext", "subjectAltName=DNS:api.anthropic.com",
  ], { env: { PATH: "/usr/bin:/bin", OPENSSL_CONF: "/dev/null" }, stdout: "ignore", stderr: "ignore" });
  assert.equal(await certificate.exited, 0, "Fixture certificate generation failed");
  upstream = Bun.serve({ hostname: "127.0.0.1", port: 0,
    tls: { key: await readFile(keyPath), cert: await readFile(certPath) },
    async fetch(request) {
      assert.equal(request.method, "POST");
      assert.equal(new URL(request.url).pathname, "/v1/messages");
      assert.equal((await request.json()).model, "fixture-model");
      upstreamHits++;
      return new Response("data: fixture-direct\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const fixtureUrl = `https://api.anthropic.com:${upstream.port}/v1/messages`;
  const fixtureCa = await readFile(certPath, "utf8");
  const transport = new URL("./transport.ts", import.meta.url).pathname;
  const program = `
    import { createModelForwarder } from ${JSON.stringify(transport)};
    const realFetch=fetch;
    let refused=false;
    try { await realFetch(${JSON.stringify(fixtureUrl)},{method:"POST",body:'{"model":"fixture-model"}'}); }
    catch { refused=true; }
    if(!refused) throw Error("Startup proxy positive control did not intercept");
    let explicitlyTrustFixture=false;
    globalThis.fetch=(url,init)=>{
      if(url!=="https://api.anthropic.com/v1/messages" || init.proxy!==false) throw Error("Fixed direct route not preserved");
      if(init.tls?.rejectUnauthorized!==true || !Array.isArray(init.tls.ca)
        || init.tls.ca.includes(${JSON.stringify(fixtureCa)})) throw Error("Bundled TLS trust not enforced");
      return realFetch(${JSON.stringify(fixtureUrl)}, explicitlyTrustFixture
        ? {...init,tls:{...init.tls,ca:${JSON.stringify(fixtureCa)}}} : init);
    };
    const forward=createModelForwarder({operations:["anthropic.messages"],models:["fixture-model"],maxConcurrent:1});
    const request={operation:"anthropic.messages",headers:{"content-type":"application/json"},
      body:new TextEncoder().encode('{"model":"fixture-model"}'),signal:new AbortController().signal};
    let rejectedUntrusted=false;
    try { await forward(request); } catch { rejectedUntrusted=true; }
    if(!rejectedUntrusted) throw Error("Ambient disabled verification or extra CA was accepted");
    explicitlyTrustFixture=true;
    const response=await forward(request);
    if(await response.text()!=="data: fixture-direct\\n\\n") throw Error("Direct fixed upstream failed");
  `;
  const child = Bun.spawn([process.execPath, "--eval", program], { cwd: root, env: {
    HOME: root, TMPDIR: root, NODE_EXTRA_CA_CERTS: certPath, SSL_CERT_FILE: certPath,
    SSL_CERT_DIR: root, NODE_TLS_REJECT_UNAUTHORIZED: "0",
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl, NO_PROXY: "", no_proxy: "",
  }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  assert.equal(code, 0,
    `Direct fixture child failed; stdout bytes ${stdout.length}, stderr bytes ${stderr.length}, proxy hits ${proxyHits}, upstream hits ${upstreamHits}`);
  assert.equal(proxyHits, 1, "Only the unprotected positive control may use the startup proxy");
  assert.equal(upstreamHits, 1, "Protected request must reach the exact local TLS upstream directly");
  console.log("PASS: fixed upstream ignores startup proxies/TLS bypasses/extra CA; explicit fixture CA verifies local TLS");
} finally {
  await upstream?.stop(true);
  proxy.closeAllConnections();
  if (proxy.listening) {
    await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()));
  }
  await rm(root, { recursive: true, force: true });
}
