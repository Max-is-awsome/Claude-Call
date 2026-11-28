#!/bin/sh
set -eu

app=${CODEX_DESKTOP_APP:-/Applications/ChatGPT.app}
socket=${CODEX_SOCKET_PATH:-${CODEX_HOME:-"$HOME/.codex"}/app-server-control/app-server-control.sock}

if [ ! -d "$app" ] || [ ! -S "$socket" ]; then
  printf '%s\n' 'ChatGPT.app and the running Codex daemon control socket are required.' >&2
  exit 1
fi

if /usr/bin/pgrep -x ChatGPT >/dev/null; then
  printf '%s\n' 'Quit ChatGPT before starting it with the shared Codex daemon.' >&2
  exit 1
fi

/usr/bin/open -a "$app" \
  --env "CODEX_APP_SERVER_WS_URL=ws+unix://localhost$socket:/rpc" \
  --env CODEX_APP_SERVER_FORCE_CLI=0
