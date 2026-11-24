/** Cloudflare-style local control plane for the ContextForge monitor. */
interface FeedEvent {
  id: number;
  ts_ms: number;
  client?: string;
  repo?: string;
  tool?: string;
  args_summary?: string | null;
  latency_ms?: number | null;
  relay_overhead_ms?: number | null;
  resp_bytes?: number | null;
  is_error?: number;
  error_kind?: string | null;
  session_id?: string | null;
  tokens_before?: number | null;
  tokens_after?: number | null;
}

interface RepoHealth {
  root: string;
  files: number;
  symbols: number;
  dirty_files: number | null;
  last_indexed: string | null;
  branch?: string | null;
  head?: string | null;
  parse_success?: number | null;
  parse_fallback?: number | null;
  parse_failed?: number | null;
}

interface Stats {
  events: number;
  errors: number;
  latency_p50_ms: number | null;
  latency_p95_ms: number | null;
  relay_overhead_p95_ms: number | null;
  tokens_saved: number;
  tokens_before: number;
  tokens_after: number;
  savings_samples: number;
  usd_per_million: number;
  usd_saved: number;
  savings_source?: string;
  by_client?: Record<string, number>;
  by_tool?: Record<string, number>;
  index?: {
    status?: string;
    reason?: string | null;
    repos?: RepoHealth[];
  };
}

interface TimeseriesPoint {
  ts: number;
  events: number;
  errors: number;
  avg_latency_ms: number | null;
}
interface Timeseries {
  range: string;
  bucket: "hour" | "day";
  points: TimeseriesPoint[];
}
interface ClientSetup {
  id: string;
  label: string;
  status: "missing-config" | "missing-entry" | "unwrapped" | "proxy" | "native" | "unreadable";
  configPath: string;
  launcherMissing: boolean;
  wrappedAt: string | null;
  lastLaunchAt: string | null;
  restarted: boolean | null;
}
interface SetupState {
  stage: "active" | "waiting-for-event" | "stale" | "not-installed";
  headline: string;
  nextAction: string;
  command: string | null;
  client: string | null;
  clients: ClientSetup[];
}
interface Health {
  ok: boolean;
  version: string;
  eventsDb: string;
  indexDb: { status: string; reason: string | null };
  lastEventTs: number | null;
  lastEventAgeSeconds: number | null;
  eventFreshness: "never" | "fresh" | "stale";
  setup: SetupState;
}

interface Meta {
  version: string;
  monitorHome: string;
  eventsDb: { path: string; status: string };
  indexDb: { path: string; status: string; reason: string | null };
  usd_per_million: number;
  savingsBasis?: string;
  privacy: string;
  generatedAt: string;
}

type WsMessage =
  | { type: "hello"; version?: string; stats?: Stats; maxId?: number }
  | { type: "event"; event: FeedEvent }
  | { type: "stats"; stats: Stats }
  | { type: "resync"; events?: FeedEvent[]; stats?: Stats }
  | { type: "warning"; message?: string };

type View = "overview" | "traffic" | "repositories" | "savings" | "settings";
type TimeRange = "24h" | "7d" | "30d" | "all";

const VIEW_TITLES: Record<View, string> = {
  overview: "Overview",
  traffic: "Live traffic",
  repositories: "Repositories",
  savings: "Savings",
  settings: "Settings",
};

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing element #${id}`);
  return element as T;
}

const feed = byId<HTMLTableSectionElement>("feed");
const clientFilter = byId<HTMLSelectElement>("f-client");
const toolFilter = byId<HTMLSelectElement>("f-tool");
const repoFilter = byId<HTMLSelectElement>("f-repo");
const errorsFilter = byId<HTMLInputElement>("f-errors");
const searchFilter = byId<HTMLInputElement>("f-search");
const pauseButton = byId<HTMLButtonElement>("pause");
const eventModal = byId<HTMLDialogElement>("event-modal");
const tooltip = byId("tooltip");

const events: FeedEvent[] = [];
const MAX_ROWS = 500;
let stats: Stats | null = null;
let timeseries: Timeseries | null = null;
let meta: Meta | null = null;
let health: Health | null = null;
let setupDismissed = sessionStorage.getItem("cf-setup-dismissed") === "1";
let view: View = "overview";
let range: TimeRange = "24h";
let paused = false;
let socket: WebSocket | null = null;
let reconnectMs = 500;
let tsRefreshPending = false;
let toastTimer: number | null = null;

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c] ?? c);
}
function fmtNum(n: number | null | undefined): string { return Number(n || 0).toLocaleString(); }
function fmtMs(n: number | null | undefined): string {
  return typeof n === "number" && Number.isFinite(n) ? `${Math.round(n)} ms` : "—";
}
function fmtUsd(n: number | null | undefined): string {
  const value = Number(n);
  if (!Number.isFinite(value)) return "$0.00";
  const digits = Math.abs(value) > 0 && Math.abs(value) < 1 ? 4 : 2;
  return `$${value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}
function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function fmtTime(ts?: number | null): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const clock = d.toLocaleTimeString([], { hour12: false });
  if (sameLocalDay(d, new Date())) return clock;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day} ${clock}`;
}
function fmtBucket(ts: number, bucket: "hour" | "day"): string {
  const d = new Date(ts);
  return bucket === "hour"
    ? `${String(d.getHours()).padStart(2, "0")}:00`
    : `${d.getMonth() + 1}/${d.getDate()}`;
}
function fmtIndexed(value?: string | null): string {
  if (!value) return "unknown";
  const ms = new Date(value.includes("T") ? value : value.replace(" ", "T") + "Z").getTime();
  return Number.isFinite(ms) ? new Date(ms).toLocaleString([], { hour12: false }) : escapeHtml(value);
}
function basename(repo: string): string { return repo.split("/").filter(Boolean).pop() || repo; }
function prettyArgs(summary?: string | null): string {
  if (!summary) return "—";
  try { return JSON.stringify(JSON.parse(summary), null, 2); } catch { return summary; }
}
function metaRow(label: string, value: string): string {
  return `<div class="k">${escapeHtml(label)}</div><div>${value}</div>`;
}

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) return null;
    return await response.json() as T;
  } catch {
    return null;
  }
}

/** View + filters live in the URL so refresh, back and sharing all work. */
function syncUrl(push = false): void {
  const params = new URLSearchParams();
  if (view !== "overview") params.set("view", view);
  if (range !== "24h") params.set("range", range);
  if (clientFilter.value) params.set("client", clientFilter.value);
  if (toolFilter.value) params.set("tool", toolFilter.value);
  if (repoFilter.value) params.set("repo", repoFilter.value);
  if (errorsFilter.checked) params.set("errors", "1");
  if (searchFilter.value.trim()) params.set("q", searchFilter.value.trim());
  const query = params.toString();
  const url = `${location.pathname}${query ? `?${query}` : ""}`;
  const current = `${location.pathname}${location.search}`;
  if (current === url) return;
  if (push) history.pushState({}, "", url);
  else history.replaceState({}, "", url);
}

function ensureOption(select: HTMLSelectElement, value: string): void {
  if (!value || [...select.options].some((o) => o.value === value)) return;
  const option = document.createElement("option");
  option.value = value;
  option.textContent = value;
  select.appendChild(option);
}

function readUrlState(): void {
  const params = new URLSearchParams(location.search);
  const requestedView = params.get("view");
  if (requestedView && requestedView in VIEW_TITLES) view = requestedView as View;
  const requestedRange = params.get("range");
  if (requestedRange && ["24h", "7d", "30d", "all"].includes(requestedRange)) range = requestedRange as TimeRange;
  // Options may not exist yet (stats arrive over WS) — pin them before syncFilters rebuilds.
  for (const [select, key] of [[clientFilter, "client"], [toolFilter, "tool"], [repoFilter, "repo"]] as const) {
    const value = params.get(key);
    if (value) ensureOption(select, value);
    select.value = value ?? "";
  }
  errorsFilter.checked = params.get("errors") === "1";
  searchFilter.value = params.get("q") ?? "";
}

function fmtAge(seconds: number | null): string {
  if (seconds === null) return "never";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function setView(next: View, write = true): void {
  view = next;
  for (const button of document.querySelectorAll<HTMLElement>("[data-view]")) {
    button.classList.toggle("active", button.dataset.view === next);
  }
  for (const section of document.querySelectorAll<HTMLElement>(".view")) {
    section.classList.toggle("active", section.id === `view-${next}`);
  }
  byId("view-title").textContent = VIEW_TITLES[next];
  if (next === "settings" && !meta) void loadMeta();
  if (next === "settings") void loadHealth();
  if (write) syncUrl(true);
}

function setTimeRange(next: TimeRange, write = true): void {
  range = next;
  for (const button of document.querySelectorAll<HTMLElement>("[data-range]")) {
    button.classList.toggle("active", button.dataset.range === next);
  }
  void loadTimeseries();
  if (write) syncUrl();
}

async function loadTimeseries(): Promise<void> {
  const bucket = range === "24h" ? "hour" : "day";
  const data = await fetchJson<Timeseries>(`/api/timeseries?range=${range}&bucket=${bucket}`);
  if (data) timeseries = data;
  renderChart();
  renderSparklines();
}

async function loadMeta(): Promise<void> {
  meta = await fetchJson<Meta>("/api/meta");
  if (!meta) return;
  byId("meta-version").textContent = meta.version;
  byId("meta-events-db").textContent = `${meta.eventsDb.path} (${meta.eventsDb.status})`;
  byId("meta-index-db").textContent = `${meta.indexDb.path} (${meta.indexDb.status})`;
  byId("meta-generated").textContent = fmtTime(Date.parse(meta.generatedAt));
  byId("meta-savings-basis").textContent = meta.savingsBasis ?? "historical benchmark runs";
  byId("meta-privacy").textContent = meta.privacy;
  if (health) byId("meta-last-event").textContent = health.lastEventTs ? fmtTime(health.lastEventTs) : "never";
}

async function loadHealth(): Promise<void> {
  const previousStage = health?.setup.stage ?? null;
  health = await fetchJson<Health>("/api/health");
  if (!health) return;
  const stage = health.setup.stage;
  // A stage change re-arms a dismissed banner; the first fresh event gets a celebration.
  if (previousStage !== null && previousStage !== stage) setupDismissed = false;
  if (previousStage !== null && previousStage !== "active" && stage === "active") celebrateCapture();
  renderSetup();
  if (stats) renderKpis();
  if (view === "settings" && meta) byId("meta-last-event").textContent = health.lastEventTs ? fmtTime(health.lastEventTs) : "never";
}

function celebrateCapture(): void {
  const toast = byId("capture-toast");
  const age = Math.max(1, health?.lastEventAgeSeconds ?? 1);
  toast.textContent = `Capture active — first event appeared ${fmtAge(age)}. Live traffic is updating.`;
  toast.hidden = false;
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toast.hidden = true; }, 6000);
}

function renderSetup(): void {
  const setup = health?.setup;
  if (!setup) return;
  const banner = byId("setup-banner");
  banner.hidden = setup.stage === "active" || setupDismissed;
  byId<HTMLButtonElement>("setup-primary").textContent = setup.command ? "Copy command" : "Check again";
  if (!banner.hidden) {
    byId("setup-title").textContent = setup.headline;
    byId("setup-message").textContent = setup.nextAction;
  }
  const active = setup.stage === "active";
  const labels: Record<SetupState["stage"], string> = {
    active: "Receiving events",
    "waiting-for-event": "Waiting for event",
    stale: "Stale",
    "not-installed": "Not installed",
  };
  const status = byId("setup-status");
  status.textContent = labels[setup.stage];
  status.className = `status-pill ${active ? "on" : "off"}`;

  byId("setup-next").textContent = setup.nextAction;
  const commandBox = byId("setup-next-command");
  commandBox.hidden = !setup.command;
  if (setup.command) {
    const code = commandBox.querySelector("code");
    const copy = commandBox.querySelector("button");
    if (code) code.textContent = setup.command;
    if (copy) copy.dataset.copy = setup.command;
  }

  const wrapped = setup.clients.some((c) => c.status === "proxy" || c.status === "native");
  const target = setup.clients.find((c) => c.id === setup.client);
  byId("step-install").classList.toggle("done", wrapped);
  byId("step-restart").classList.toggle("done", Boolean(target?.restarted));
  byId("step-event").classList.toggle("done", active);
  byId("setup-clients").innerHTML = setup.clients.map((c) => {
    const ok = c.status === "proxy" || c.status === "native";
    const chip = ok ? "ok" : c.status === "unwrapped" || c.status === "unreadable" ? "bad" : "";
    const detail = ok
      ? c.launcherMissing ? "launcher missing" : c.restarted ? "restarted" : "restart needed"
      : c.status === "missing-config" ? "no config"
        : c.status === "missing-entry" ? "no contextforge entry" : c.status;
    return `<div class="client-row"><span class="client-name">${escapeHtml(c.label)}</span>`
      + `<span class="status-chip ${chip}">${escapeHtml(c.status)}</span>`
      + `<span class="client-detail">${escapeHtml(detail)}</span></div>`;
  }).join("");

  const age = health?.lastEventAgeSeconds ?? null;
  const lastText = health?.lastEventTs ? fmtTime(health.lastEventTs) : "never";
  byId("setup-last-event").textContent = lastText;
  byId("setup-age").textContent = fmtAge(age);
  if (meta) byId("meta-last-event").textContent = lastText;
}

function sparkline(id: string, values: number[], color: string): void {
  const element = byId(id);
  const width = 72;
  const height = 18;
  if (!values.length || values.every((v) => v === 0)) {
    element.innerHTML = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><line x1="0" y1="${height - 2}" x2="${width}" y2="${height - 2}" stroke="#2a3446" stroke-width="2"/></svg>`;
    return;
  }
  const max = Math.max(...values);
  const points = values.map((v, i) => {
    const x = (i / Math.max(1, values.length - 1)) * width;
    const y = height - 2 - (v / max) * (height - 4);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  element.innerHTML = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <polyline points="${points.join(" ")}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>
  </svg>`;
}

function renderSparklines(): void {
  const points = timeseries?.points ?? [];
  sparkline("spark-events", points.map((p) => p.events), "#f6821f");
  sparkline("spark-errors", points.map((p) => p.errors), "#f25f5c");
}

function renderChart(): void {
  const host = byId("chart");
  const points = timeseries?.points ?? [];
  byId("chart-subtitle").textContent = timeseries?.bucket === "hour" ? "Tool calls per hour" : "Tool calls per day";
  if (!points.length || points.every((p) => p.events === 0 && p.errors === 0)) {
    host.innerHTML = '<div class="empty-state">Waiting for events…</div>';
    return;
  }
  const w = 720;
  const h = 215;
  const padL = 34;
  const padR = 10;
  const padT = 10;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const maxV = Math.max(1, ...points.map((p) => Math.max(p.events, p.errors)));
  const x = (i: number): number => padL + (i / Math.max(1, points.length - 1)) * plotW;
  const y = (v: number): number => padT + plotH - (v / maxV) * plotH;
  const line = (key: "events" | "errors"): string => points
    .map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join(" ");
  const area = `M${x(0).toFixed(1)},${(padT + plotH).toFixed(1)} `
    + points.map((p, i) => `L${x(i).toFixed(1)},${y(p.events).toFixed(1)}`).join(" ")
    + ` L${x(points.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const gy = padT + plotH * (1 - f);
    return `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${w - padR}" y2="${gy.toFixed(1)}" stroke="#202a3a" stroke-width="1"/>
      <text x="${padL - 7}" y="${(gy + 3).toFixed(1)}" fill="#7f8ca2" font-size="9" text-anchor="end">${Math.round(maxV * f)}</text>`;
  }).join("");
  const labelIndexes = [0, Math.floor((points.length - 1) / 2), points.length - 1];
  const labels = [...new Set(labelIndexes)].map((i) =>
    `<text x="${x(i).toFixed(1)}" y="${h - 7}" fill="#7f8ca2" font-size="9" text-anchor="${i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"}">${fmtBucket(points[i].ts, timeseries?.bucket ?? "hour")}</text>`,
  ).join("");
  host.innerHTML = `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Tool calls over time">
    <defs><linearGradient id="areaFill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f6821f" stop-opacity=".32"/><stop offset="100%" stop-color="#f6821f" stop-opacity="0"/>
    </linearGradient></defs>
    ${grid}
    <path d="${area}" fill="url(#areaFill)"/>
    <path d="${line("events")}" fill="none" stroke="#f6821f" stroke-width="2" stroke-linejoin="round"/>
    <path d="${line("errors")}" fill="none" stroke="#f25f5c" stroke-width="1.6" stroke-linejoin="round"/>
    ${labels}
  </svg>`;
}

function renderBars(
  id: string,
  record: Record<string, number> | undefined,
  modifier: string,
  filterKey?: "tool" | "client",
): void {
  const host = byId(id);
  const rows = Object.entries(record ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (!rows.length) {
    host.innerHTML = '<div class="empty-state">No events yet</div>';
    return;
  }
  const max = rows[0][1] || 1;
  host.innerHTML = rows.map(([name, count]) => `<div class="bar-row${filterKey ? " drill" : ""}"${filterKey ? ` role="button" tabindex="0" data-filter-key="${filterKey}" data-filter-value="${escapeHtml(name)}" title="Filter live traffic by ${filterKey}: ${escapeHtml(name)}"` : ""}>
    <span class="name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
    <span class="track"><span class="fill ${modifier}" style="width:${Math.max(3, (count / max) * 100)}%"></span></span>
    <span class="count">${fmtNum(count)}</span>
  </div>`).join("");
}

function drillDown(key: "tool" | "client", value: string): void {
  const select = key === "tool" ? toolFilter : clientFilter;
  ensureOption(select, value);
  select.value = value;
  applyFilter();
  setView("traffic");
  syncUrl();
}

function renderIndexSummary(): void {
  const host = byId("index-summary");
  const index = stats?.index;
  const repos = index?.repos ?? [];
  if (!index || index.status !== "available") {
    host.innerHTML = `<div class="empty-state">Index unavailable${index?.reason ? `: ${escapeHtml(index.reason)}` : ""}</div>`;
    return;
  }
  if (!repos.length) {
    host.innerHTML = '<div class="empty-state">No repositories indexed</div>';
    return;
  }
  const total = (key: "files" | "symbols" | "dirty_files" | "parse_success" | "parse_fallback" | "parse_failed"): number =>
    repos.reduce((sum, r) => sum + Number(r[key] || 0), 0);
  const rows: Array<[string, string]> = [
    ["Repositories", fmtNum(repos.length)],
    ["Indexed files", fmtNum(total("files"))],
    ["Symbols", fmtNum(total("symbols"))],
    ["Dirty files", fmtNum(total("dirty_files"))],
    ["Parse success / fallback / failed", `${fmtNum(total("parse_success"))} / ${fmtNum(total("parse_fallback"))} / ${fmtNum(total("parse_failed"))}`],
  ];
  host.innerHTML = rows.map(([label, value]) => `<div class="summary-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
}

function renderRepos(): void {
  const host = byId("repos");
  const repos = stats?.index?.repos ?? [];
  if (!repos.length) {
    host.innerHTML = `<div class="empty-state">${stats?.index?.status === "available" ? "No repositories indexed" : `Index unavailable: ${escapeHtml(stats?.index?.reason ?? "unknown")}`}</div>`;
    return;
  }
  host.innerHTML = repos.map((r) => {
    const name = basename(r.root);
    const branch = r.branch ? escapeHtml(r.branch) : "—";
    const head = r.head ? escapeHtml(String(r.head).slice(0, 8)) : "—";
    return `<article class="repo-card" data-repo="${escapeHtml(r.root)}" data-tip="${escapeHtml(r.root)}" aria-label="${escapeHtml(r.root)} — click to filter live traffic">
      <div class="repo-title"><span data-tip="${escapeHtml(r.root)}">${escapeHtml(name)}</span><span class="repo-branch">${branch}</span></div>
      <div class="repo-stats">
        <div class="repo-stat"><span>Files</span><strong>${fmtNum(r.files)}</strong></div>
        <div class="repo-stat"><span>Symbols</span><strong>${fmtNum(r.symbols)}</strong></div>
        <div class="repo-stat"><span>Dirty</span><strong>${fmtNum(r.dirty_files)}</strong></div>
      </div>
      <div class="repo-meta">HEAD ${head} · parsed ${fmtNum(r.parse_success)} / fallback ${fmtNum(r.parse_fallback)} / failed ${fmtNum(r.parse_failed)}<br>Indexed ${fmtIndexed(r.last_indexed)}</div>
    </article>`;
  }).join("");
}

function renderSavings(): void {
  const before = Number(stats?.tokens_before || 0);
  const after = Number(stats?.tokens_after || 0);
  const saved = Number(stats?.tokens_saved || 0);
  const rate = Number(stats?.usd_per_million ?? 2);
  const max = Math.max(before, after, 1);
  byId("s-saved").textContent = fmtUsd(stats?.usd_saved);
  byId("s-rate").textContent = `$${rate} / million tokens`;
  byId("s-tokens").textContent = `${fmtNum(before)} → ${fmtNum(after)}`;
  byId("s-samples").textContent = fmtNum(stats?.savings_samples);
  if (stats?.savings_source) byId("s-basis").textContent = `Historical baseline only — ${stats.savings_source}. Live proxy calls are not credited here. CLI totals from contextforge savings --all-repositories --json remain authoritative.`;
  byId("s-before").textContent = fmtNum(before);
  byId("s-after").textContent = fmtNum(after);
  byId("s-delta").textContent = fmtNum(saved);
  byId("s-reduction").textContent = before ? `${Math.round((saved / before) * 100)}%` : "0%";
  byId("s-bar-before").style.width = `${(before / max) * 100}%`;
  byId("s-bar-after").style.width = `${(after / max) * 100}%`;
}

function renderKpis(): void {
  if (!stats) return;
  byId("m-events").textContent = fmtNum(stats.events);
  byId("m-errors").textContent = fmtNum(stats.errors);
  byId("m-latency").textContent = fmtMs(stats.latency_p95_ms);
  byId("m-overhead").textContent = fmtMs(stats.relay_overhead_p95_ms);
  byId("m-saved").textContent = fmtUsd(stats.usd_saved);
  byId("m-saved-detail").textContent = `${fmtNum(stats.tokens_saved)} tok · $${stats.usd_per_million}/M baseline`;
  byId("m-tools").textContent = fmtNum(Object.keys(stats.by_tool ?? {}).length);
  byId("m-clients").textContent = fmtNum(Object.keys(stats.by_client ?? {}).length);
  byId("m-index").textContent = stats.index?.status ?? "—";
  byId("m-repos").textContent = `${fmtNum(stats.index?.repos?.length)} repositories`;
  // Collector health wins over index status: an empty events DB is not "healthy" capture.
  const collectorOk = health?.ok ?? false;
  const sideHealth = byId("side-health");
  sideHealth.textContent = collectorOk ? "healthy" : "degraded";
  sideHealth.style.color = collectorOk ? "var(--green)" : "var(--red)";
}

function renderAll(): void {
  if (!stats) return;
  renderKpis();
  renderBars("by-tool", stats.by_tool, "", "tool");
  renderBars("by-client", stats.by_client, "blue", "client");
  renderIndexSummary();
  renderRepos();
  renderSavings();
  syncFilters();
  renderFeed();
  renderChart();
  renderSparklines();
  renderSetup();
}

function syncFilters(): void {
  const clients = new Set(events.map((e) => e.client).filter((v): v is string => Boolean(v)));
  const tools = new Set(events.map((e) => e.tool).filter((v): v is string => Boolean(v)));
  for (const [select, values] of [[clientFilter, clients], [toolFilter, tools]] as const) {
    const current = select.value;
    if (current) values.add(current);
    const options = ["", ...[...values].sort()];
    select.innerHTML = options.map((v) => `<option value="${escapeHtml(v)}">${v || "all"}</option>`).join("");
    select.value = options.includes(current) ? current : "";
  }
  const repos = [...new Set([
    ...events.map((e) => e.repo).filter((v): v is string => Boolean(v)),
    ...(stats?.index?.repos ?? []).map((r) => r.root).filter(Boolean),
  ])].sort();
  const baseCounts = new Map<string, number>();
  for (const repo of repos) baseCounts.set(basename(repo), (baseCounts.get(basename(repo)) ?? 0) + 1);
  const currentRepo = repoFilter.value;
  const options = ["", ...repos];
  if (currentRepo && !options.includes(currentRepo)) options.push(currentRepo);
  repoFilter.innerHTML = options.map((v) => {
    if (!v) return '<option value="">all</option>';
    const duplicate = (baseCounts.get(basename(v)) ?? 0) > 1;
    const parts = v.split("/").filter(Boolean);
    const label = duplicate && parts.length >= 2 ? `${basename(v)} (${parts[parts.length - 2]})` : basename(v);
    return `<option value="${escapeHtml(v)}">${escapeHtml(label)}</option>`;
  }).join("");
  repoFilter.value = options.includes(currentRepo) ? currentRepo : "";
}

function visible(event: FeedEvent): boolean {
  if (clientFilter.value && event.client !== clientFilter.value) return false;
  if (toolFilter.value && event.tool !== toolFilter.value) return false;
  if (repoFilter.value && event.repo !== repoFilter.value) return false;
  if (errorsFilter.checked && !event.is_error) return false;
  const query = searchFilter.value.trim().toLowerCase();
  if (query && !`${event.tool ?? ""} ${event.client ?? ""} ${event.repo ?? ""} ${event.args_summary ?? ""}`.toLowerCase().includes(query)) return false;
  return true;
}

function updateErrorsTip(): void {
  const recent = events.slice(-10);
  const failures = recent.filter((e) => Number(e.is_error) === 1).length;
  const suffix = recent.length
    ? ` Latest ${recent.length} captured request${recent.length === 1 ? "" : "s"}: ${failures} error${failures === 1 ? "" : "s"}.`
    : " No requests captured yet.";
  byId("card-errors").dataset.tip =
    "Errors — calls where the tool returned a failure (is_error=1). Open Live traffic and check 'errors only' for the newest failures." + suffix;
}

function renderFeed(): void {
  updateErrorsTip();
  const rows = events.filter(visible).slice(-MAX_ROWS).reverse();
  feed.innerHTML = rows.map((e) => {
    const tokens = Number.isFinite(e.tokens_after) ? `${fmtNum(e.tokens_before)} → ${fmtNum(e.tokens_after)}` : "—";
    return `<tr class="${e.is_error ? "err" : "ok"}">
      <td>${fmtTime(e.ts_ms)}</td>
      <td><span class="badge">${escapeHtml(e.client ?? "")}</span></td>
      <td>${escapeHtml(e.tool ?? "")}</td>
      <td class="repo-cell" data-repo="${escapeHtml(e.repo ?? "")}" title="${escapeHtml(e.repo ?? "")}">${escapeHtml(basename(e.repo ?? ""))}</td>
      <td class="args" data-id="${e.id}" title="Open details">${escapeHtml(e.args_summary ?? "")}</td>
      <td>${fmtMs(e.latency_ms)}</td>
      <td>${fmtMs(e.relay_overhead_ms)}</td>
      <td>${tokens}</td>
      <td class="${e.is_error ? "status-err" : "status-ok"}">${e.is_error ? escapeHtml(e.error_kind ?? "error") : "ok"}</td>
    </tr>`;
  }).join("") || '<tr><td colspan="9" class="empty-state">No matching events</td></tr>';
  byId("feed-count").textContent = `${rows.length} shown`;
}

function openEventModal(event: FeedEvent): void {
  const tokens = Number.isFinite(event.tokens_after)
    ? `${fmtNum(event.tokens_before)} → ${fmtNum(event.tokens_after)}` : "—";
  const status = event.is_error ? escapeHtml(event.error_kind ?? "error") : '<span class="status-ok">ok</span>';
  byId("event-modal-title").textContent = event.tool || "Event";
  byId("event-modal-body").innerHTML = `
    <div class="modal-meta">
      ${metaRow("Time", escapeHtml(fmtTime(event.ts_ms)))}
      ${metaRow("Client", escapeHtml(event.client ?? "—"))}
      ${metaRow("Repo", escapeHtml(event.repo || "—"))}
      ${metaRow("Status", status)}
      ${metaRow("Latency", escapeHtml(fmtMs(event.latency_ms)))}
      ${metaRow("Overhead", escapeHtml(fmtMs(event.relay_overhead_ms)))}
      ${metaRow("Tokens", escapeHtml(tokens))}
      ${metaRow("Session", escapeHtml(event.session_id || "—"))}
    </div>
    <div class="muted" style="font-size:11px">Args (redacted)</div>
    <pre class="modal-args">${escapeHtml(prettyArgs(event.args_summary))}</pre>`;
  if (!eventModal.open) eventModal.showModal();
}

function addEvent(event: FeedEvent): void {
  if (events.some((e) => e.id === event.id)) return;
  events.push(event);
  if (events.length > MAX_ROWS * 2) events.splice(0, events.length - MAX_ROWS * 2);
  syncFilters();
  if (!paused) renderFeed();
  if (events.length === 1 || events.length % 5 === 0) void loadTimeseries();
  if (events.length === 1 || events.length % 10 === 0) void loadHealth();
}

function send(msg: unknown): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

function currentFilter(): Record<string, unknown> {
  return {
    client: clientFilter.value || null,
    tool: toolFilter.value || null,
    repo: repoFilter.value || null,
    errorsOnly: errorsFilter.checked,
    substring: searchFilter.value.trim() || null,
  };
}

function applyFilter(): void {
  renderFeed();
  send({ type: "filter", filter: currentFilter() });
  syncUrl();
}

function setRepoFilter(repo: string | null | undefined): void {
  if (!repo) return;
  ensureOption(repoFilter, repo);
  repoFilter.value = repo;
  applyFilter();
  setView("traffic");
}

function connect(): void {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${proto}//${location.host}/ws`);
  const conn = byId("conn");
  conn.textContent = "Connecting";
  conn.className = "status-pill off";
  socket.onopen = () => {
    conn.textContent = "Live";
    conn.className = "status-pill on";
    reconnectMs = 500;
    send({ type: "filter", filter: currentFilter() });
    send({ type: "resync" });
  };
  socket.onmessage = (ev: MessageEvent<string>) => {
    let msg: WsMessage;
    try { msg = JSON.parse(ev.data) as WsMessage; } catch { return; }
    switch (msg.type) {
      case "hello":
        if (msg.stats) { stats = msg.stats; renderAll(); }
        if (msg.maxId) send({ type: "resync" });
        break;
      case "event":
        addEvent(msg.event);
        break;
      case "stats":
        if (msg.stats) { stats = msg.stats; renderAll(); }
        break;
      case "resync":
        for (const event of msg.events ?? []) addEvent(event);
        if (msg.stats) { stats = msg.stats; renderAll(); }
        break;
      case "warning":
        console.warn("monitor:", msg.message ?? "unknown warning");
        break;
    }
  };
  socket.onclose = () => {
    conn.textContent = "Reconnecting";
    conn.className = "status-pill off";
    setTimeout(connect, reconnectMs);
    reconnectMs = Math.min(10_000, reconnectMs * 2);
  };
}

for (const element of [clientFilter, toolFilter, repoFilter, errorsFilter, searchFilter]) {
  element.addEventListener("change", applyFilter);
}
searchFilter.addEventListener("input", applyFilter);
for (const button of document.querySelectorAll<HTMLElement>("[data-view]")) {
  button.addEventListener("click", () => setView((button.dataset.view ?? "overview") as View));
}
for (const button of document.querySelectorAll<HTMLElement>("[data-range]")) {
  button.addEventListener("click", () => setTimeRange((button.dataset.range ?? "24h") as TimeRange));
}
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy ?? "");
      button.textContent = "Copied";
      setTimeout(() => { button.textContent = "Copy"; }, 1200);
    } catch { /* clipboard is best-effort */ }
  });
}
feed.addEventListener("click", (ev) => {
  const target = ev.target as HTMLElement | null;
  const args = target?.closest?.(".args") as HTMLElement | null;
  if (args?.dataset.id) {
    const event = events.find((e) => e.id === Number(args.dataset.id));
    if (event) openEventModal(event);
    return;
  }
  const repoCell = target?.closest?.(".repo-cell") as HTMLElement | null;
  if (repoCell?.dataset.repo) setRepoFilter(repoCell.dataset.repo);
});
byId("repos").addEventListener("click", (ev) => {
  const card = (ev.target as HTMLElement | null)?.closest?.("[data-repo]") as HTMLElement | null;
  if (card?.dataset.repo) setRepoFilter(card.dataset.repo);
});
for (const hostId of ["by-tool", "by-client"]) {
  const host = byId(hostId);
  host.addEventListener("click", (ev) => {
    const row = (ev.target as HTMLElement | null)?.closest?.("[data-filter-key]") as HTMLElement | null;
    const key = row?.dataset.filterKey as "tool" | "client" | undefined;
    if (key && row?.dataset.filterValue) drillDown(key, row.dataset.filterValue);
  });
  host.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const row = (ev.target as HTMLElement | null)?.closest?.("[data-filter-key]") as HTMLElement | null;
    const key = row?.dataset.filterKey as "tool" | "client" | undefined;
    if (key && row?.dataset.filterValue) {
      ev.preventDefault();
      drillDown(key, row.dataset.filterValue);
    }
  });
}
byId("setup-primary").addEventListener("click", async () => {
  const button = byId<HTMLButtonElement>("setup-primary");
  const command = health?.setup.command;
  if (!command) { void loadHealth(); return; }
  try {
    await navigator.clipboard.writeText(command);
    button.textContent = "Copied";
    setTimeout(renderSetup, 1200);
  } catch {
    button.textContent = command;
    setTimeout(renderSetup, 2400);
  }
});
byId("setup-goto").addEventListener("click", () => setView("settings"));
byId("setup-dismiss").addEventListener("click", () => {
  setupDismissed = true;
  sessionStorage.setItem("cf-setup-dismissed", "1");
  renderSetup();
});
window.addEventListener("popstate", () => {
  readUrlState();
  setView(view, false);
  applyFilter();
  setTimeRange(range, false);
});
byId("event-modal-close").addEventListener("click", () => eventModal.close());
eventModal.addEventListener("click", (ev) => { if (ev.target === eventModal) eventModal.close(); });
pauseButton.addEventListener("click", () => {
  paused = !paused;
  pauseButton.textContent = paused ? "▶ Resume" : "❚❚ Pause";
  send({ type: "pause", paused });
  if (!paused) renderFeed();
});
byId("resync").addEventListener("click", () => {
  events.length = 0;
  send({ type: "resync" });
  void loadTimeseries();
});

/** Set when the tooltip was opened by keyboard focus, so scrolling keeps it anchored. */
let tooltipAnchor: HTMLElement | null = null;

function placeTooltip(x: number, y: number): void {
  const pad = 12;
  const width = tooltip.offsetWidth;
  const height = tooltip.offsetHeight;
  const left = Math.min(Math.max(pad, x + 14), Math.max(pad, window.innerWidth - width - pad));
  const below = y + height + 18 <= window.innerHeight;
  const top = Math.max(pad, below ? y + 18 : y - height - 10);
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}
function showTooltip(target: HTMLElement, x: number, y: number, anchored = false): void {
  const text = target.dataset.tip;
  if (!text) return;
  tooltipAnchor = anchored ? target : null;
  tooltip.textContent = text;
  tooltip.classList.add("visible");
  tooltip.setAttribute("aria-hidden", "false");
  placeTooltip(x, y);
}
function hideTooltip(): void {
  tooltipAnchor = null;
  tooltip.classList.remove("visible");
  tooltip.setAttribute("aria-hidden", "true");
}
document.addEventListener("mouseover", (ev) => {
  const target = (ev.target as HTMLElement | null)?.closest?.("[data-tip]") as HTMLElement | null;
  if (target) showTooltip(target, ev.clientX, ev.clientY);
});
document.addEventListener("mousemove", (ev) => {
  if (tooltip.classList.contains("visible") && !tooltipAnchor) placeTooltip(ev.clientX, ev.clientY);
});
document.addEventListener("mouseout", (ev) => {
  const from = (ev.target as HTMLElement | null)?.closest?.("[data-tip]");
  const to = (ev.relatedTarget as HTMLElement | null)?.closest?.("[data-tip]");
  if (from && from !== to) hideTooltip();
});
document.addEventListener("focusin", (ev) => {
  const target = (ev.target as HTMLElement | null)?.closest?.("[data-tip]") as HTMLElement | null;
  if (!target) return;
  const rect = target.getBoundingClientRect();
  showTooltip(target, rect.left + rect.width / 2, rect.bottom, true);
});
document.addEventListener("focusout", hideTooltip);
window.addEventListener("scroll", () => {
  if (!tooltipAnchor?.isConnected) { hideTooltip(); return; }
  const rect = tooltipAnchor.getBoundingClientRect();
  showTooltip(tooltipAnchor, rect.left + rect.width / 2, rect.bottom, true);
}, { passive: true });

readUrlState();
setView(view, false);
setTimeRange(range, false);
setInterval(() => { byId("clock").textContent = new Date().toLocaleTimeString([], { hour12: false }); }, 1000);
setInterval(() => { void loadHealth(); }, 30_000);

void loadHealth();
void fetchJson<Stats>("/api/stats").then((initial) => {
  if (initial) { stats = initial; renderAll(); }
});
connect();
