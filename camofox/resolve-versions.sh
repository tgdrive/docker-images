#!/usr/bin/env bash
set -euo pipefail

api=(curl -fsSL --retry 3)
if [[ -n ${GH_TOKEN:-} ]]; then
  api+=(-H "Authorization: Bearer $GH_TOKEN")
fi
api_url=https://api.github.com/repos

# Camoufox also publishes fonts and prereleases. Use the newest published
# browser release that provides the matching Linux assets for both builders.
browser=$("${api[@]}" "$api_url/daijro/camoufox/releases?per_page=30" | jq -er '
  map(select(.draft == false and .published_at != null)
    | select(.tag_name | test("^v[0-9]+(\\.[0-9]+)+-[A-Za-z0-9][A-Za-z0-9.-]*$"))
    | (.tag_name | ltrimstr("v")) as $version
    | [.assets[].name] as $assets
    | select(($assets | index("camoufox-\($version)-lin.x86_64.zip")) != null
         and ($assets | index("camoufox-\($version)-lin.arm64.zip")) != null))
  | max_by(.published_at) | .tag_name // error("No Camoufox release with both Linux assets")
  | ltrimstr("v")')
geoip=$("${api[@]}" "$api_url/P3TERX/GeoLite.mmdb/releases/latest" | jq -er '
  select(any(.assets[]; .name == "GeoLite2-City.mmdb")) | .tag_name
  | select(test("^[0-9]{4}\\.[0-9]{2}\\.[0-9]{2}$"))')
fork=$("${api[@]}" "$api_url/tgdrive/mcp-camoufox/commits/main" | jq -er '
  .sha | select(test("^[0-9a-f]{40}$"))')

printf 'CAMOUFOX_VERSION=%s\nCAMOUFOX_RELEASE=%s\nGEOIP_RELEASE=%s\nCAMOFOX_REVISION=%s\n' \
  "${browser%%-*}" "${browser#*-}" "$geoip" "$fork"
