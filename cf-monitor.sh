#!/usr/bin/env bash
#
# cf-monitor.sh — one-command local install & use of the ContextForge live monitor.
#
# Safe by design:
#   - only install/uninstall touch real client configs (and always back up first)
#   - missing node_modules / dist are built on demand, never assumed
#   - node >= 22.5 is required (node:sqlite built-in)
#   - status / serve / logs / health never modify any client config
#
set -euo pipefail

# ---------------------------------------------------------------------------
# Paths & constants (resolve from this script so it works from any cwd)
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

CLI="dist/bin/cf-monitor.js"
DEFAULT_PORT="${CF_MONITOR_PORT:-7643}"
VALID_CLIENTS="cursor claude-code claude-desktop"
EFFECTIVE_HOME="${CF_MONITOR_HOME_ROOT:-$HOME}"
MONITOR_HOME="${CF_MONITOR_HOME:-$EFFECTIVE_HOME/.contextforge/monitor}"

# ---------------------------------------------------------------------------
# Output helpers (colour only on a terminal)
# ---------------------------------------------------------------------------
if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'
  C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'
else
  C_RESET=''; C_BOLD=''; C_DIM=''; C_GREEN=''; C_YELLOW=''; C_RED=''
fi

info() { printf '%s\n' "$*"; }
ok()   { printf '%s✓%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%s!%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }
head1(){ printf '\n%s%s%s\n' "$C_BOLD" "$*" "$C_RESET"; }

# ---------------------------------------------------------------------------
# Preflight + build
# ---------------------------------------------------------------------------
check_node() {
  command -v node >/dev/null 2>&1 || die "node not found on PATH (need >= 22.5 for node:sqlite)."
  local ver major rest minor
  ver="$(node -p 'process.versions.node')"
  major="${ver%%.*}"; rest="${ver#*.}"; minor="${rest%%.*}"
  if (( major < 22 )) || { (( major == 22 )) && (( minor < 5 )); }; then
    die "node $ver is too old; need >= 22.5 (node:sqlite). Current: $(command -v node)."
  fi
}

ensure_deps() {
  if [[ ! -d node_modules ]]; then
    warn "node_modules missing — running 'npm install' (one time)."
    npm install
  fi
}

# Rebuild if any source (TS, HTML or CSS) is newer than the oldest build output.
# Watching only *.ts used to leave a stale dashboard after CSS/HTML edits.
needs_build() {
  local outputs=("$CLI" "dist/src/cf-proxy.js" "web-build/app.js" "web-build/index.html" "web-build/styles.css")
  for out in "${outputs[@]}"; do [[ -f "$out" ]] || return 0; done

  local oldest="$CLI"
  for out in "${outputs[@]}"; do
    if [[ "$out" -ot "$oldest" ]]; then oldest="$out"; fi
  done

  if find src bin web -type f \( -name '*.ts' -o -name '*.html' -o -name '*.css' \) -newer "$oldest" -print 2>/dev/null | grep -q .; then
    return 0
  fi
  return 1
}

ensure_build() {
  ensure_deps
  if needs_build; then
    info "Building TypeScript → dist/ + web-build/ ..."
    npm run build
    ok "build up to date."
  fi
}

validate_client() {
  local client="$1"
  case " $VALID_CLIENTS " in
    *" $client "*) ;;
    *) die "unknown client '$client'. Valid: $VALID_CLIENTS" ;;
  esac
}

# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------
cmd_build() {
  ensure_deps
  npm run build
  ok "build complete."
}

cmd_install() {
  local client="${1:-cursor}"
  validate_client "$client"
  ensure_build
  head1 "Installing proxy monitor for '$client' (mode: proxy)"
  node "$CLI" install --client "$client" --mode proxy
  head1 "Status"
  node "$CLI" doctor --client "$client" || true
  ok "installed. Now reload the MCP server in $client (restart it), then:"
  info "    $0 serve"
  info "    ${C_DIM}backup: $EFFECTIVE_HOME/.contextforge/monitor/backups/$client/${C_RESET}"
}

cmd_start() {
  # Install then hand off to the (blocking) dashboard process.
  local client="${1:-cursor}"
  cmd_install "$client"
  head1 "Starting dashboard"
  cmd_serve "${2:-$DEFAULT_PORT}"
}

cmd_serve() {
  local port="${1:-$DEFAULT_PORT}"
  case "$port" in ''|*[!0-9]*) die "invalid port '$port'." ;; esac
  ensure_build
  info "Dashboard: ${C_BOLD}http://127.0.0.1:$port${C_RESET}  (Ctrl-C to stop)"
  CF_MONITOR_PORT="$port" node "$CLI" serve --port "$port"
}

cmd_doctor() {
  ensure_build
  local a
  for a in "$@"; do
    if [[ "$a" == "--fix" ]]; then
      warn "doctor --fix can modify client configs (byte-exact backups are created first)."
      break
    fi
  done
  node "$CLI" doctor "$@"
}

cmd_status() {
  ensure_build
  head1 "Client wrap status"
  node "$CLI" doctor "$@" || true
  head1 "Dashboard health (port $DEFAULT_PORT)"
  if command -v curl >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:$DEFAULT_PORT/api/health" 2>/dev/null; then
    printf '\n'
  else
    warn "dashboard not responding on port $DEFAULT_PORT — start it with: $0 serve"
  fi
}

cmd_uninstall() {
  local client="${1:-cursor}"; shift || true
  validate_client "$client"
  ensure_build
  warn "This restores the most recent '$client' config backup byte-for-byte."
  node "$CLI" uninstall --client "$client" "$@"
  ok "reverted. Reload the MCP server in $client to pick up the original entry."
}

cmd_logs() {
  local client="${1:-cursor}" lines="${2:-50}"
  validate_client "$client"
  local log="$MONITOR_HOME/logs/proxy-$client.log"
  [[ -f "$log" ]] || die "no log yet at $log (has the proxy handled a tool call?)"
  info "--- $log (last $lines) ---"
  tail -n "$lines" "$log"
}

cmd_open() {
  local port="${1:-$DEFAULT_PORT}"
  case "$port" in ''|*[!0-9]*) die "invalid port '$port'." ;; esac
  local url="http://127.0.0.1:$port"
  if ! curl -fsS "$url/api/health" >/dev/null 2>&1; then
    die "dashboard not running on $url — start it with: $0 serve"
  fi
  if command -v open >/dev/null 2>&1; then open "$url"
  elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$url"
  else info "Open $url in your browser."
  fi
  ok "opened $url"
}

cmd_test() {
  ensure_deps
  npm test
  npm run contract:check
}

cmd_link() {
  local target="$HOME/.local/bin/cf-monitor"
  mkdir -p "$(dirname "$target")"
  ln -sf "$SCRIPT_DIR/cf-monitor.sh" "$target"
  ok "linked: $target -> $SCRIPT_DIR/cf-monitor.sh"
  info "Make sure ~/.local/bin is on your PATH, then run 'cf-monitor help' from anywhere."
}

cmd_help() {
  cat <<EOF
${C_BOLD}cf-monitor.sh${C_RESET} — local install & use of the ContextForge live monitor

Usage: $0 <command> [options]

Commands:
  install [client]        Build if needed, wrap the client MCP config in proxy mode,
                          create a byte-exact backup, and run doctor. (default: cursor)
  start [client] [port]   install + immediately serve the dashboard (one command).
  serve   [port]          Run the dashboard (blocking). Default port $DEFAULT_PORT.
  status                  Doctor all clients + dashboard health check.
  doctor [--fix] [client] Wrap status only (no health check). --fix re-wraps unwrapped
                          clients and rebuilds missing launchers (backs up configs first).
  uninstall [client]      Restore the latest backup byte-for-byte. Add --purge-events
                          to also delete the monitor events DB.
  logs    [client] [n]    Tail the proxy log (default: cursor, 50 lines).
  open    [port]          Open the dashboard in your browser (checks health first).
  health                  Curl the dashboard health endpoint.
  build                   Force a TypeScript rebuild.
  test                    Run all compiled tests + contract check.
  link                    Symlink this script to ~/.local/bin/cf-monitor (optional).
  help                    Show this message.

Clients: $VALID_CLIENTS

Typical first run:
  $0 install cursor      # then restart/reload the MCP server in Cursor
  $0 serve               # open http://127.0.0.1:$DEFAULT_PORT

One-liner (install + dashboard):
  $0 start cursor

Revert:
  $0 uninstall cursor    # then reload the client

Env overrides: CF_MONITOR_PORT, CF_MONITOR_HOME, CF_MONITOR_HOME_ROOT (tests only).
Only 'install' / 'uninstall' modify client configs; everything else is read-only.
EOF
}

# ---------------------------------------------------------------------------
# Dispatch
# ---------------------------------------------------------------------------
check_node

cmd="${1:-help}"
[[ $# -gt 0 ]] && shift

case "$cmd" in
  install)          cmd_install "$@" ;;
  start|use)        cmd_start "$@" ;;
  serve|dashboard)  cmd_serve "$@" ;;
  status)           cmd_status "$@" ;;
  doctor)           cmd_doctor "$@" ;;
  uninstall|revert) cmd_uninstall "$@" ;;
  logs)             cmd_logs "$@" ;;
  open)             cmd_open "$@" ;;
  health)           curl -fsS "http://127.0.0.1:$DEFAULT_PORT/api/health" || die "dashboard not running on port $DEFAULT_PORT" ;;
  build)            cmd_build ;;
  test)             cmd_test ;;
  link)             cmd_link ;;
  help|-h|--help)   cmd_help ;;
  *)                die "unknown command '$cmd'. Run '$0 help' for usage." ;;
esac
