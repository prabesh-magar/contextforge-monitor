# ContextForge Control Plane

**See and trust what your agents do locally.** A zero-account, loopback-only dashboard that observes the ContextForge runtime already in use — metadata by default, fail-open proxy, byte-exact rollback. The source-available drop-in rewrite is the later payoff, gated on parity evidence from this control plane.

The whole repo is TypeScript; `npm run build` compiles it to `dist/` (Node) and `web-build/` (browser). Phase 0 (proxy, event store, collector, installer) and Phase 1 (the Cloudflare-style control plane) are implemented and tested. The current ContextForge 2.0.5 runtime stays installed and untouched until cutover, so agents keep working throughout.

## Why observe first, rewrite later

| | |
| --- | --- |
| Existing ContextForge | Functional and in real use (8 repos, 15k files, 208 runs), but the runtime is a 10.9 MB obfuscated `dist/index.js`, its licence terms are unclear, and there is no source to extend. |
| This project | Clean-room, source-available replacement that keeps the exact CLI, MCP and data contracts, with monitoring built in from day one. |

## Quick start (Phase 0 monitor)

One command wraps the client and starts the dashboard (the script builds on demand):

```bash
./cf-monitor.sh start cursor     # install proxy + serve → http://127.0.0.1:7643
```

Or step by step:

```bash
./cf-monitor.sh install cursor   # build if needed, back up, wrap in proxy mode, doctor
./cf-monitor.sh serve            # dashboard (blocking)
./cf-monitor.sh status           # wrap status + dashboard health
./cf-monitor.sh uninstall cursor # byte-exact restore
./cf-monitor.sh help             # all commands
```

Under the hood these call `node dist/bin/cf-monitor.js …`; the script only adds on-demand `npm install`/`npm run build`, validation and friendly output. It checks `node >= 22.5`, refuses unknown clients, and only `install`/`uninstall` ever touch a real config (always after a byte-exact backup). Optional: `./cf-monitor.sh link` to expose it as `cf-monitor` on your `PATH`.

The dashboard detects wrap state, whether the MCP server has restarted since install, and event freshness — then shows **one** next action (copyable command where relevant) and celebrates the first live event. Savings figures are labelled as a **historical benchmark baseline**: they come from recorded `benchmark_runs`, not from live proxy calls.

Equivalent raw commands:

```bash
npm install
npm run build
npm test                         # relay, installer, collector + real-runtime check
node dist/bin/cf-monitor.js install --client cursor --mode proxy
node dist/bin/cf-monitor.js doctor
node dist/bin/cf-monitor.js serve  # http://127.0.0.1:7643
```

**No real client config is modified by the tests** — installer tests use an isolated `HOME`. Reload the MCP server in your client after installing. Revert at any time with `./cf-monitor.sh uninstall cursor`.

## Decisions made

- **Control plane first** — observe the existing runtime through a fail-open proxy; no account, no external service, no agent stdio dependency. The UI is a separate local process.
- **Rewrite behind a contract** — when parity is proven, the source-available replacement keeps the same CLI commands, 26 MCP tools, `~/.contextforge/index.sqlite` schema and config paths. Agent configs and instruction files do not change.
- **Next milestone** — read path + native monitor, reusing the existing index DB. Own indexer/parsers follow after that.
- **Dependencies** — MIT-licensed parsing libraries (tree-sitter / web-tree-sitter) allowed where hand-written parsing would be worse. Build-time dev deps are `typescript` and `@types/node` only.
- **Language** — all source, tests and the browser script are TypeScript; no runtime transpiler or framework dependency.

## Documents

| Document | Purpose |
| --- | --- |
| [`PLAN.md`](PLAN.md) | Master plan: objective, principles, scope, architecture, phases, risks, definition of done. |
| [`docs/PRODUCT-RETHINK.md`](docs/PRODUCT-RETHINK.md) | Current direction: local-first Control Plane, Cloudflare-style UI, reordered phases. |
| [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) | The exact drop-in contract: CLI, 26 MCP tools, DB schema, config, client entries. |
| [`docs/REWRITE-SCOPE.md`](docs/REWRITE-SCOPE.md) | Feature inventory, what is replaced when, and parity matrix. |
| [`docs/MILESTONES.md`](docs/MILESTONES.md) | Phased execution plan with tasks, estimates and exit gates. |
| [`docs/HOW-IT-WORKS.md`](docs/HOW-IT-WORKS.md) | Technical walkthrough of Phase 0 flow and Phase 1+ target. |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Low-level design of the new core, MCP server and monitor. |
| [`docs/DOC-REVIEW.md`](docs/DOC-REVIEW.md) | Review of the original monitor brief (kept as the baseline for Phase 0). |
| [`docs/DAY-1-SPIKE.md`](docs/DAY-1-SPIKE.md) | Phase 0 verification checklist for the four original unknowns. |
| [`docs/RUNBOOK.md`](docs/RUNBOOK.md) | Install, verify, cutover, rollback and debug. |

## Captured reference material

- `docs/reference/index-schema.sql` — full 20-table schema of the live index DB.
- `docs/reference/tools.json` — all 26 MCP tools with their input schemas.
- `docs/reference/cli-help.txt` — top-level CLI help output.

These are the source of truth for compatibility tests.

## Source brief

[`../ContextForge Monitor — MVP Plan (FDE view).md`](../ContextForge%20Monitor%20—%20MVP%20Plan%20%28FDE%20view%29.md)
