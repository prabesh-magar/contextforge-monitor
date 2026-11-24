# ContextForge Control Plane

**See and trust what your agents do locally.** A zero-account, loopback-only dashboard that observes the ContextForge runtime already in use — metadata by default, fail-open proxy, byte-exact rollback. The source-available drop-in rewrite is the later payoff, gated on parity evidence from this control plane.

## What it is

ContextForge is an MCP server that gives your coding agent fast, token-efficient repository context (search, symbols, `prepare_context`, and so on). This project adds a **live monitor** in front of it:

- **A fail-open proxy** sits between your client (Cursor, Claude Code, or Claude Desktop) and the ContextForge MCP server. It relays every message byte-for-byte, so responses are identical to an unwrapped run.
- **One metadata event per tool call** is written to a local SQLite file: tool name, repo, latency, response size, errors, and token counts. Tool arguments are redacted and reduced to an allow-listed summary.
- **A local dashboard** at `http://127.0.0.1:7643` shows the live feed, per-repo index status, and token savings.

```
Cursor / Claude Code / Claude Desktop
        │  stdio (MCP JSON-RPC)
        ▼
cf-proxy  ───────────►  ContextForge 2.0.5 MCP server  ──►  ~/.contextforge/index.sqlite
   │
   │  one metadata row per tool call (fail-open)
   ▼
~/.contextforge/monitor/events.sqlite  ──►  dashboard  http://127.0.0.1:7643
```

What it is **not** (yet):

- It does not replace ContextForge. The 2.0.5 runtime still does the work; this layer only observes it.
- It makes no account or network calls. The dashboard binds to loopback only.
- Savings figures are a **historical benchmark baseline** from recorded `benchmark_runs`, not live proxy traffic.

If event logging or the dashboard fails, tool calls keep working.

## Requirements

- **Node.js 22.5 or newer** (uses the built-in `node:sqlite`).
- **ContextForge already configured in your client** as an MCP server named `contextforge`. The installer skips any client without that entry.
- npm, for the first build (the launcher runs `npm install` and `npm run build` for you if needed).

## How to use locally

Run everything from the repo root.

### 1. Wrap your client and start the dashboard

One command installs the proxy and starts the dashboard:

```bash
./cf-monitor.sh start cursor
```

Or step by step:

```bash
./cf-monitor.sh install cursor   # build if needed, back up config, wrap in proxy mode, run doctor
./cf-monitor.sh serve            # dashboard (blocking), http://127.0.0.1:7643
```

`install` writes a byte-exact backup of your client config before changing it.

### 2. Reload the ContextForge MCP server in your client

Existing sessions keep the old entry until the MCP server restarts. Restart the client, or reload the `contextforge` server from its MCP settings.

### 3. Make one ContextForge call and watch the feed

Ask your agent for code context (any ContextForge tool call works). Then:

```bash
./cf-monitor.sh health   # expect {"ok":true,...}
./cf-monitor.sh open     # opens the dashboard in your browser
```

The new call should appear in the live feed within about a second.

To wrap another client, use the same flow with its name:

```bash
./cf-monitor.sh install claude-code
./cf-monitor.sh install claude-desktop
```

### Commands

| Command | What it does |
| --- | --- |
| `install [client]` | Wrap the client's `contextforge` MCP entry in proxy mode (backup first). Default: `cursor`. |
| `start [client] [port]` | `install`, then run the dashboard. |
| `serve [port]` | Run the dashboard in the foreground. Default port `7643`. |
| `status` | Check every client's wrap state and the dashboard health. |
| `doctor [--fix] [client]` | Show wrap state. `--fix` re-wraps unwrapped clients and rebuilds missing launchers. |
| `uninstall [client] [--purge-events]` | Restore the latest backup byte-for-byte. `--purge-events` also deletes the monitor's event database. |
| `logs [client] [lines]` | Tail the proxy log (default: `cursor`, 50 lines). |
| `open [port]` | Open the dashboard in your browser. |
| `health` | Query the dashboard health endpoint. |
| `build` | Force a TypeScript rebuild. |
| `test` | Run the test suite and the contract check. |
| `link` | Optional: symlink the script to `~/.local/bin/cf-monitor`. |

Clients: `cursor`, `claude-code`, `claude-desktop`.

Environment overrides: `CF_MONITOR_PORT` (dashboard port), `CF_MONITOR_HOME` (monitor data directory).

### Revert

```bash
./cf-monitor.sh uninstall cursor     # restores your original config byte-for-byte
```

Then reload the client. Add `--purge-events` to also delete the monitor's own event data. Your ContextForge index is never touched.

### Where things live

| Thing | Path |
| --- | --- |
| Event store | `~/.contextforge/monitor/events.sqlite` |
| Config backups | `~/.contextforge/monitor/backups/<client>/` |
| Proxy logs | `~/.contextforge/monitor/logs/proxy-<client>.log` |
| Index (read-only to the monitor) | `~/.contextforge/index.sqlite` |

### Troubleshooting

| Symptom | Fix |
| --- | --- |
| `doctor` shows `unwrapped` after install | `./cf-monitor.sh doctor --fix`, then reload the client. |
| Feed is empty but tools work | Restart the MCP server so it picks up the wrapper, then make a tool call. Check `./cf-monitor.sh logs cursor`. |
| "node ... is too old" | Install Node.js 22.5 or newer. |
| Port 7643 already in use | `CF_MONITOR_PORT=7644 ./cf-monitor.sh serve`. |
| Dashboard 404s after pulling new code | Stop `serve` (Ctrl-C) and start it again. |

## Development

```bash
npm install
npm run build       # compiles to dist/ (Node) and web-build/ (browser)
npm test            # relay, installer, collector, and real-runtime checks
```

Current status: Phase 0 (proxy, event store, collector, installer) and Phase 1 (the Cloudflare-style control plane) are implemented and tested. The current ContextForge 2.0.5 runtime stays installed and untouched until cutover, so agents keep working throughout.
