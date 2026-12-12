import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";

if (!process.versions.bun) throw new Error("Expected Bun runtime");
if (Bun.which("node") || Bun.which("npm")) throw new Error("Image must not contain Node/npm");
const version = JSON.parse(readFileSync("/opt/camoufox-cache/camoufox/version.json", "utf8"));
if (version.version !== process.env.EXPECTED_VERSION || version.release !== process.env.EXPECTED_RELEASE)
  throw new Error("Wrong bundled browser version");
const marker = randomUUID();
const fixtureCookie = `fixture=${marker}`;
const fixtureHost = Object.values(networkInterfaces()).flat().find(address => address?.family === "IPv4" && !address.internal)?.address;
if (!fixtureHost) throw new Error("The proxy smoke fixture needs a non-loopback IPv4 address");
const fixture = Bun.serve({
  hostname: fixtureHost, port: 0,
  fetch: request => {
    const path = new URL(request.url).pathname;
    if (path === "/cookie")
      return new Response(request.headers.get("cookie")?.split(/;\s*/).find(cookie => cookie.startsWith("fixture=")) ?? "", {
        headers: { "cache-control": "no-store" },
      });
    const headers = new Headers({ "content-type": "text/html" });
    if (path === "/login") headers.set("set-cookie", `${fixtureCookie}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax`);
    return new Response("<!doctype html><title>mcp-camoufox-smoke</title><body>browser fixture</body>", { headers });
  },
});
const localProxy = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
  response.end(request.url);
});
const { promise: proxyReady, resolve: onProxyReady, reject: onProxyError } = Promise.withResolvers<void>();
localProxy.once("error", onProxyError).listen(0, "127.0.0.1", onProxyReady);
await proxyReady;
const proxyAddress = localProxy.address();
if (!proxyAddress || typeof proxyAddress === "string") throw new Error("Missing test proxy address");
const stateDir = mkdtempSync(join(tmpdir(), "camofox-smoke-"));
const fixtureUrl = `http://${fixtureHost}:${fixture.port}`;
const key = randomUUID() + randomUUID();
const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
const gatewayPort = "19380";
const noVncPort = "6080";
const base = `http://127.0.0.1:${gatewayPort}`;
const noVnc = `http://127.0.0.1:${noVncPort}`;
const endpoint = new URL(base + "/mcp");

function spawnGateway() {
  return Bun.spawn([process.execPath, "/app/entrypoint.ts"], {
    env: {
      ...process.env,
      MCP_CAMOUFOX_API_KEY: key,
      MCP_CAMOUFOX_PORT: gatewayPort,
      MCP_CAMOUFOX_DESKTOP_HOME: stateDir,
      CAMOFOX_NOVNC_PORT: noVncPort,
    },
    stdin: "ignore", stdout: "ignore", stderr: "inherit",
  });
}

let gateway: Subprocess | undefined;
let mcp: { client: Client; transport: StreamableHTTPClientTransport } | undefined;

async function waitForHttp(url: string, child: Subprocess, timeout: number, requestHeaders?: HeadersInit) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const response = await fetch(url, { headers: requestHeaders, signal: AbortSignal.timeout(1000) })
      .catch(() => undefined);
    if (response?.ok) return response;
    await Bun.sleep(200);
  }
  throw new Error(`HTTP readiness failed for ${url} (gateway exit: ${child.exitCode}, signal: ${child.signalCode})`);
}

async function connectMcp() {
  const client = new Client({ name: "image-smoke", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } });
  mcp = { client, transport };
  await client.connect(transport);
  return client;
}

async function disconnectMcp() {
  if (!mcp) return;
  const { transport, client } = mcp;
  mcp = undefined;
  try {
    await transport.terminateSession();
  } finally {
    await client.close();
  }
}

async function stopGateway() {
  if (!gateway) return;
  const child = gateway;
  gateway = undefined;
  child.kill("SIGTERM");
  return await child.exited;
}

async function call(name: string, args: Record<string, unknown> = {}) {
  if (!mcp) throw new Error("No MCP connection");
  const result = await mcp.client.callTool({ name, arguments: args }, CallToolResultSchema, { timeout: 90000 });
  const text = result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
  if (result.isError) throw new Error(`${name}: ${text}`);
  return text;
}

function checkBind(service: string, portNumber: number, expectedAddress: string) {
  // Check every listening socket on this port, including IPv6 wildcard binds.
  const port = portNumber.toString(16).toUpperCase().padStart(4, "0");
  const listeners = ["/proc/net/tcp", "/proc/net/tcp6"].filter(existsSync).flatMap(path =>
    readFileSync(path, "utf8").trim().split("\n").slice(1).flatMap(line => {
      const [, local, , state] = line.trim().split(/\s+/);
      return state === "0A" && local.endsWith(`:${port}`) ? [local] : [];
    }),
  );
  // /proc formats IPv4 addresses in host byte order; both image arches are little-endian.
  if (listeners.length !== 1 || listeners[0] !== `${expectedAddress}:${port}`)
    throw new Error(`${service} has the wrong listen address: expected ${expectedAddress}:${port}, got ${listeners.join(", ") || "none"}`);
}

async function checkRfbWebSocket() {
  // Same endpoint and subprotocol as the packaged noVNC client.
  const socket = new WebSocket(`ws://127.0.0.1:${noVncPort}/websockify`, "binary");
  socket.binaryType = "arraybuffer";
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => reject(new Error("Timed out negotiating RFB over WebSocket")), 5000);
  socket.onclose = ({ code }) => reject(new Error(`WebSocket closed before RFB ServerInit (${code})`));
  socket.onerror = () => reject(new Error("noVNC WebSocket failed"));
  let stage = 0;
  let pending = Buffer.alloc(0);
  socket.onmessage = ({ data }) => {
    pending = Buffer.concat([pending, Buffer.from(data as ArrayBuffer)]);
    if (stage === 0 && pending.length >= 12) {
      if (pending.toString("ascii", 0, 12) !== "RFB 003.008\n") return reject(new Error("Invalid RFB version"));
      socket.send(pending.subarray(0, 12));
      pending = pending.subarray(12);
      stage++;
    }
    if (stage === 1 && pending.length && pending.length >= 1 + pending[0]) {
      const count = pending[0];
      if (!pending.subarray(1, count + 1).includes(1)) return reject(new Error("RFB did not offer security type None"));
      socket.send(Uint8Array.of(1));
      pending = pending.subarray(count + 1);
      stage++;
    }
    if (stage === 2 && pending.length >= 4) {
      if (pending.readUInt32BE(0) !== 0) return reject(new Error("RFB security handshake failed"));
      socket.send(Uint8Array.of(1)); // ClientInit: share the existing desktop.
      pending = pending.subarray(4);
      stage++;
    }
    if (stage === 3 && pending.length >= 24 && pending.length >= 24 + pending.readUInt32BE(20)) {
      if (!pending.readUInt16BE(0) || !pending.readUInt16BE(2)) return reject(new Error("Empty RFB framebuffer"));
      resolve();
    }
  };
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

try {
  gateway = spawnGateway();
  await waitForHttp(base + "/health", gateway, 60000, headers);
  if ((await fetch(base + "/health", { signal: AbortSignal.timeout(5000) })).status !== 401)
    throw new Error("Authentication was not enforced");
  const noVncHtml = await waitForHttp(noVnc + "/vnc.html", gateway, 10000);
  if (!/<title>noVNC<\/title>/i.test(await noVncHtml.text())) throw new Error("noVNC viewer HTML is missing");
  const rfbScript = await fetch(noVnc + "/core/rfb.js", { signal: AbortSignal.timeout(5000) });
  if (!rfbScript.ok || !/javascript/.test(rfbScript.headers.get("content-type") ?? ""))
    throw new Error("noVNC RFB JavaScript module is missing");
  await rfbScript.arrayBuffer();
  checkBind("RFB", 5900, "0100007F");
  checkBind("noVNC HTTP", Number(noVncPort), "00000000");
  await checkRfbWebSocket();

  const client = await connectMcp();
  const { tools } = await client.listTools();
  for (const name of ["solve", "browser_launch", "os_click_xy", "turnstile_coords", "http_request"]) {
    if (!tools.some(t => t.name === name)) throw new Error(`Missing tool: ${name}`);
  }
  // No browser_launch: the shared headed browser should already be running.
  await call("navigate", { url: fixtureUrl + "/login" });
  if (await call("evaluate", { expression: "document.title", world: "isolated" }) !== "mcp-camoufox-smoke")
    throw new Error("Browser evaluation failed");
  if (!(await call("http_request", { url: fixtureUrl })).includes("mcp-camoufox-smoke"))
    throw new Error("Bun/native impit HTTP path failed");

  const requestCookie = { expression: 'fetch("/cookie", {cache: "no-store"}).then(response => response.text())' };
  const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`;
  await call("browser_set_proxy", { proxy: proxyUrl });
  const routed = await call("evaluate", requestCookie);
  if (routed !== fixtureUrl + "/cookie")
    throw new Error("The running tab did not switch to the proxy");
  await call("browser_set_proxy", { proxy: null });
  if (await call("evaluate", requestCookie) !== fixtureCookie)
    throw new Error("Browser did not send the fixture's persistent cookie");
  await call("evaluate", {
    expression: `(value => { localStorage.setItem("fixture", value); document.title = value; })(${JSON.stringify(marker)})`,
  });
  await disconnectMcp();
  await connectMcp();
  if (await call("evaluate", { expression: "document.title", world: "isolated" }) !== marker)
    throw new Error("New MCP session did not attach to the same live page");
  await disconnectMcp();

  if (await stopGateway() !== 0) throw new Error("Gateway did not shut down cleanly");
  gateway = spawnGateway();
  await waitForHttp(base + "/health", gateway, 60000, headers);
  await connectMcp();
  await call("navigate", { url: fixtureUrl });
  if (await call("evaluate", { expression: 'localStorage.getItem("fixture")' }) !== marker)
    throw new Error("Persistent browser profile lost localStorage after a clean restart");
  if (await call("evaluate", requestCookie) !== fixtureCookie)
    throw new Error("Persistent browser profile lost the first-party cookie after a clean restart");
  await disconnectMcp();
  console.log(JSON.stringify({ runtime: process.versions.bun, tools: tools.length, browser: version, passed: true }));
} finally {
  try {
    await disconnectMcp();
  } finally {
    try {
      await stopGateway();
    } finally {
      localProxy.closeAllConnections();
      localProxy.close();
      fixture.stop(true);
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
}
