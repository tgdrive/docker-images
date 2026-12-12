# MCP Camoufox on Bun

Builds the maintained [tgdrive/mcp-camoufox](https://github.com/tgdrive/mcp-camoufox)
fork at a pinned revision. There are no Docker-only source patches.
The image name remains `ghcr.io/tgdrive/camofox-browser`.

The publishing workflow takes no inputs. Each run resolves the newest Camoufox
release with both Linux downloads (including prereleases), the current GeoIP
release, and the published `main` commit of the MCP fork. Scheduled runs skip
building when both published architectures already match. Each architecture
must pass its smoke tests before the multi-architecture tags are published.

For a local build from the repository root, resolve the same versions:

```bash
versions=$(bash camofox/resolve-versions.sh) || exit 1
set -a
source /dev/stdin <<< "$versions"
set +a
docker buildx build --platform linux/arm64 --load \
  --build-arg CAMOFOX_REVISION --build-arg CAMOUFOX_VERSION \
  --build-arg CAMOUFOX_RELEASE --build-arg GEOIP_RELEASE \
  -f camofox/Dockerfile -t mcp-camoufox:test .
```

The browser and GeoIP database are downloaded at image build time. Bundled
mode rejects a missing browser rather than downloading it at runtime.

The runtime uses Bun, Xvfb and Openbox. The X11 socket directory is pre-created
as root with mode 1777; desktop caches use the writable home cache, not the
browser installation directory.

The fork exposes authenticated REST `/v1` and HTTP MCP `/mcp`, with private
Bun IPC between isolated browser workers. See the fork's
[production API documentation](https://github.com/tgdrive/mcp-camoufox/blob/main/docs/PRODUCTION.md)
for session handling and cookie results. This is not the jo-inc REST API.

## Persistent desktop

Set `MCP_CAMOUFOX_DESKTOP_HOME=/state/desktop` on a private volume writable
by container UID 1000. This starts a headed browser with a persistent profile
at service startup; there is no need to call `browser_launch`. Human viewers
and authenticated MCP clients share the same live page, tabs, and logins.
Disconnecting an MCP client does not close the browser. The browser's profile
persists cookies (subject to normal browser/site expiration) and localStorage
across a clean restart without exporting or loading a state file. The volume
contains credentials: restrict access to it.

Set `CAMOFOX_NOVNC_PORT=6080` to enable the browser viewer. Leave it unset to
disable both noVNC and VNC. Proxy the entire noVNC HTTP listener (including
the `/websockify` WebSocket upgrade) through Caddy, then open
`/vnc.html?autoconnect=1&resize=scale` on the protected HTTPS origin. On Netcup,
that is `https://browse.bhunter.tech/vnc.html?autoconnect=1&resize=scale`,
accessible only through the tailnet.

The noVNC listener does not use the MCP API key or provide its own
authentication. Limit both access to the proxy and direct access to its HTTP
upstream to trusted users and infrastructure; anyone who reaches the listener
can view and control the shared desktop. Raw VNC listens only on
`127.0.0.1:5900` inside the container. Do not publish port 5900.

## Local integration smoke

Build with a fork revision that supports `MCP_CAMOUFOX_DESKTOP_HOME`. With the
image tagged `mcp-camoufox:test`, run the same integration smoke as publishing:

```sh
docker run --rm --shm-size=1g \
  -e EXPECTED_VERSION="$CAMOUFOX_VERSION" -e EXPECTED_RELEASE="$CAMOUFOX_RELEASE" \
  --entrypoint bun mcp-camoufox:test /app/smoke.ts
```

The smoke checks HTTP authentication, native HTTP, real browser navigation,
noVNC assets and WebSocket/RFB negotiation, reuse of the live browser across
MCP sessions, and cookie and localStorage persistence after a clean service
restart. The publishing workflow also checks native input geometry before
pushing the image.
