import { accessSync, constants, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess, Timer } from "bun";

// Browser assets are installed at image build time, never on first request.
accessSync("/opt/camoufox-cache/camoufox/camoufox-bin", constants.X_OK);
accessSync("/opt/camoufox-cache/camoufox/GeoLite2-City.mmdb", constants.R_OK);
process.env.MCP_CAMOUFOX_BUNDLED = "1";
// Desktop caches must not share the read-only browser installation directory.
process.env.XDG_CACHE_HOME = join(process.env.HOME || "/home/camofox", ".cache");
mkdirSync(process.env.XDG_CACHE_HOME, { recursive: true });
const display = process.env.DISPLAY || ":99";
if (!/^:\d+$/.test(display)) throw new Error("DISPLAY must be a local X display, e.g. :99");
process.env.DISPLAY = display;
const noVncPort = process.env.CAMOFOX_NOVNC_PORT;
if (noVncPort && (!/^[1-9]\d{0,4}$/.test(noVncPort) || Number(noVncPort) > 65535 || noVncPort === "5900")) {
  throw new Error("CAMOFOX_NOVNC_PORT must be a TCP port from 1 to 65535 other than 5900");
}
const xvfb = Bun.spawn(["Xvfb", display, "-screen", "0", "1920x1080x24", "-nolisten", "tcp"], {
  stdin: "ignore", stdout: "ignore", stderr: "inherit",
});
let wm: Subprocess | undefined;
let vnc: Subprocess | undefined;
let websockify: Subprocess | undefined;
let mcp: Subprocess | undefined;
let signal: string | undefined;
let killTimer: Timer | undefined;
function stop() {
  signal = "SIGTERM";
  mcp?.kill("SIGTERM");
  killTimer ??= setTimeout(() => mcp?.kill("SIGKILL"), 20000);
  killTimer.unref();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
try {
  for (let attempt = 0; ; attempt++) {
    if (signal) throw new Error("Startup cancelled");
    const probe = Bun.spawnSync(["xdpyinfo", "-display", display], { stdout: "ignore", stderr: "ignore" });
    if (probe.exitCode === 0) break;
    if (attempt >= 50 || xvfb.exitCode !== null) throw new Error("Xvfb failed to start");
    await Bun.sleep(100);
  }
  wm = Bun.spawn(["openbox"], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  if (noVncPort) {
    // Only the desktop's HTTP/WebSocket listener is reachable from the container network.
    // It has no built-in authentication: put it behind a trusted ingress.
    vnc = Bun.spawn([
      "X0tigervnc", "-display", display, "-rfbport", "5900", "-interface", "127.0.0.1",
      "-UseIPv6=0", "-SecurityTypes", "None", "-AlwaysShared",
    ], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    websockify = Bun.spawn([
      "websockify", "--web=/usr/share/novnc", `0.0.0.0:${noVncPort}`, "127.0.0.1:5900",
    ], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  }
  mcp = Bun.spawn([process.execPath, "/app/dist/index.js"], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  const gatewayExit = mcp.exited;
  const serviceExit = (name: string, child: Subprocess) => child.exited.then(async code => {
    if (signal) return gatewayExit;
    console.error(`${name} exited unexpectedly (${code})`);
    stop();
    await gatewayExit;
    return 1;
  });
  process.exitCode = vnc && websockify ? await Promise.race([
    gatewayExit,
    serviceExit("X0tigervnc", vnc),
    serviceExit("websockify", websockify),
  ]) : await gatewayExit;
} finally {
  clearTimeout(killTimer);
  websockify?.kill("SIGTERM");
  vnc?.kill("SIGTERM");
  wm?.kill("SIGTERM");
  await Promise.all([websockify?.exited, vnc?.exited, wm?.exited]);
  xvfb.kill("SIGTERM");
  await xvfb.exited;
}
