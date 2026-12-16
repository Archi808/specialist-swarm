// Entry: top bar, run lifecycle, SSE connection, mock player.
import type {
  ConfigResponse, CreateRunRequest, CreateRunResponse, EngineName, Envelope, GuestsData, LiveFixRequest, PdfData, Plan, RunStatus,
} from "../../src/shared/contracts";
import { byId, h, reducedMotion, safeUrl } from "./dom";
import { Feed } from "./feed";
import { openLive } from "./live";
import { MOCK_CONFIG, mockEnvelopes } from "./mock";
import { renderBoard, renderPlan, renderStatus, resetPlanView } from "./plan";

const params = new URLSearchParams(location.search);
const DEV = params.get("dev") === "1";
const MOCK = DEV && params.get("mock") === "1";
const ENGINE_LABEL: Record<EngineName, string> = { managed: "Managed Agents", local: "Local hub", replay: "Replay (dev)" };
const ENGINES: EngineName[] = ["managed", "local", "replay"];

const el = {
  brief: byId<HTMLTextAreaElement>("brief"),
  engine: byId<HTMLSelectElement>("engine"),
  plan: byId<HTMLButtonElement>("plan-btn"),
  surprise: byId<HTMLButtonElement>("surprise-btn"),
  timer: byId("timer"),
  after: byId("after"),
  dev: byId("dev"),
  recording: byId<HTMLSelectElement>("recording"),
  speed: byId<HTMLInputElement>("speed"),
  banner: byId("banner"),
  status: byId("status"),
  board: byId("board"),
  history: byId("history"),
  spin: byId("spin"),
  planRoot: byId("plan"),
  live: byId("live"),
};
const feed = new Feed(byId("feed"), byId("strip"), byId("working"));

const state = {
  config: null as ConfigResponse | null,
  runId: null as string | null,
  lastSeq: 0,
  guests: null as GuestsData | null,
  plan: null as Plan | null,
  pdf: null as PdfData | null,
  status: null as RunStatus | null,
  theme: null as string | null,
  startedAt: 0,
  done: false,
  lastError: "",
};
let es: EventSource | null = null;
let ticker = 0;
let spinner = 0;
let mockTimers: number[] = [];

// ---------- guards for JSON from the server ----------

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;
const TYPES = new Set(["run_status", "guests", "feed", "agent_status", "plan", "pdf", "error"]);
function isEnvelope(x: unknown): x is Envelope {
  return isObj(x) && typeof x.seq === "number" && typeof x.t === "number" && typeof x.type === "string" && TYPES.has(x.type) && isObj(x.data);
}
function isConfig(x: unknown): x is ConfigResponse {
  return isObj(x) && Array.isArray(x.engines) && typeof x.sample_brief === "string" && Array.isArray(x.themes) && Array.isArray(x.memory);
}
function isCreated(x: unknown): x is CreateRunResponse {
  return isObj(x) && typeof x.run_id === "string";
}

// ---------- rendering ----------

function renderAll(): void {
  renderStatus(el.status, state.plan);
  renderBoard(el.board, el.history, state.plan);
  renderPlan(el.planRoot, state.plan, { guests: state.guests?.guests ?? [], memory: state.config?.memory ?? [] });
  renderAfter();
}

function renderAfter(): void {
  const approved = state.status === "approved" || state.plan?.status === "approved";
  el.after.hidden = !approved;
  if (!approved) return;
  const print = (label: string, cls: string): HTMLButtonElement => {
    const b = h("button", cls, label);
    b.addEventListener("click", () => window.print());
    return b;
  };
  const live = h("button", "btn btn-ghost", "Live mode");
  live.addEventListener("click", () => state.plan && openLive(el.live, state.plan, liveFix));
  const pdf = state.pdf;
  const url = safeUrl(pdf?.url ?? null);
  const nodes: HTMLElement[] = [live];
  if (pdf?.status === "building") {
    nodes.push(h("span", "pdf-building", h("i", "spinner"), pdf.message || "Building the PDF…"), print("Print to PDF", "link"));
  } else if (pdf?.status === "ready" && url) {
    const a = h("a", "btn btn-primary", "Download party plan (PDF)");
    a.href = url;
    a.setAttribute("download", "party-plan.pdf");
    nodes.push(a, print("Print to PDF", "link"));
  } else {
    nodes.push(print("Print to PDF", "btn btn-primary"));
    if (pdf?.message && pdf.status === "failed") nodes.push(h("span", "muted", pdf.message));
  }
  el.after.replaceChildren(...nodes);
}

function showBanner(message: string, offerOtherEngine: boolean, title = "The run stopped."): void {
  const other = (state.config?.engines ?? []).find((e) => e !== el.engine.value && e !== "replay");
  const kids: (HTMLElement | string)[] = [h("strong", null, title), message];
  if (offerOtherEngine && other) {
    const b = h("button", "btn", `Try on ${ENGINE_LABEL[other]}`);
    b.addEventListener("click", () => {
      el.engine.value = other;
      void startRun(state.theme);
    });
    kids.push(b);
  }
  el.banner.replaceChildren(...kids);
  el.banner.hidden = false;
}

// ---------- timer and theme roulette ----------

function stopTimer(): void {
  window.clearInterval(ticker);
}
function startTimer(): void {
  stopTimer();
  state.startedAt = Date.now();
  const tick = (): void => {
    const sec = Math.floor((Date.now() - state.startedAt) / 1000);
    el.timer.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  };
  tick();
  ticker = window.setInterval(tick, 250);
}

function stopSpin(): void {
  window.clearInterval(spinner);
  el.spin.hidden = true;
}
function startSpin(): void {
  const names = (state.config?.themes ?? []).map((t) => t.name);
  el.spin.hidden = false;
  if (reducedMotion() || !names.length) return void (el.spin.textContent = "Picking a theme…");
  let i = 0;
  spinner = window.setInterval(() => (el.spin.textContent = names[i++ % names.length] ?? ""), 110);
}

// ---------- envelopes ----------

function handle(env: Envelope): void {
  if (env.seq <= state.lastSeq) return;
  state.lastSeq = env.seq;
  switch (env.type) {
    case "run_status":
      state.status = env.data.status;
      if (env.data.status === "approved" || env.data.status === "failed") stopSpin();
      if (env.data.status === "approved") stopTimer();
      if (env.data.status === "failed") {
        stopTimer();
        finish();
        showBanner(state.lastError || "The engine reported a failure.", true);
      }
      renderAfter();
      break;
    case "guests":
      state.guests = env.data;
      renderAll();
      break;
    case "feed":
      feed.add(env.data);
      break;
    case "agent_status":
      feed.setAgent(env.data.agent, env.data.status);
      break;
    case "plan":
      state.plan = env.data;
      if (env.data.theme) stopSpin();
      renderAll();
      break;
    case "pdf":
      state.pdf = env.data;
      if (env.data.status !== "building" && !MOCK) finish();
      renderAfter();
      break;
    case "error":
      state.lastError = env.data.message;
      if (env.data.fatal) {
        stopTimer();
        stopSpin();
        finish();
        showBanner(env.data.message, true);
      } else feed.note(env.data.message);
      break;
  }
}

function finish(): void {
  state.done = true;
  es?.close();
  es = null;
}

function connect(runId: string): void {
  es?.close();
  const after = state.lastSeq > 0 ? `?after=${state.lastSeq}` : "";
  const src = new EventSource(`api/runs/${encodeURIComponent(runId)}/events${after}`);
  es = src;
  src.onmessage = (m: MessageEvent<string>) => {
    let data: unknown;
    try {
      data = JSON.parse(m.data);
    } catch {
      return;
    }
    if (isEnvelope(data)) handle(data);
  };
  // The browser retries on its own with Last-Event-ID; if it gives up, reopen with ?after=.
  src.onerror = () => {
    if (src.readyState === EventSource.CLOSED && es === src && !state.done) window.setTimeout(() => es === src && connect(runId), 1500);
  };
}

// ---------- run lifecycle ----------

function resetRun(): void {
  es?.close();
  es = null;
  for (const t of mockTimers) window.clearTimeout(t);
  mockTimers = [];
  Object.assign(state, { runId: null, lastSeq: 0, guests: null, plan: null, pdf: null, status: null, done: false, lastError: "" });
  el.banner.hidden = true;
  stopSpin();
  feed.reset();
  resetPlanView();
  renderAll();
}

function playMock(): void {
  const speed = Math.max(0.25, Number(el.speed.value) || 1);
  for (const env of mockEnvelopes()) mockTimers.push(window.setTimeout(() => handle(env), env.t / speed));
}

async function startRun(theme: string | null): Promise<void> {
  const brief = el.brief.value.trim();
  if (!brief) {
    el.brief.focus();
    return showBanner("Write a brief first, then press Plan.", false, "Nothing to plan yet.");
  }
  resetRun();
  state.theme = theme;
  startTimer();
  if (theme === "roulette") startSpin();
  if (MOCK) return playMock();
  const engine = ENGINES.find((e) => e === el.engine.value) ?? "managed";
  const body: CreateRunRequest = { brief, engine, theme };
  if (DEV && engine === "replay") Object.assign(body, { dev: true, recording: el.recording.value, speed: Number(el.speed.value) || 1 });
  try {
    const res = await fetch("api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok || !isCreated(json)) throw new Error(isObj(json) && typeof json.error === "string" ? json.error : `The server answered ${res.status}.`);
    state.runId = json.run_id;
    connect(json.run_id);
  } catch (e) {
    stopTimer();
    stopSpin();
    showBanner(e instanceof Error ? e.message : "The run could not start.", true);
  }
}

async function liveFix(): Promise<string> {
  const canned = "Take it off the heat, add a spoon of cold water and whisk hard. If it stays split, blend it for ten seconds.";
  if (MOCK || !state.runId) return canned;
  const body: LiveFixRequest = { problem: "the sauce split", run_id: state.runId };
  try {
    const res = await fetch("api/live/fix", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json: unknown = await res.json();
    return isObj(json) && typeof json.fix === "string" ? json.fix : canned;
  } catch {
    return canned;
  }
}

// ---------- boot ----------

async function loadConfig(): Promise<ConfigResponse | null> {
  if (MOCK) return MOCK_CONFIG;
  try {
    const res = await fetch(DEV ? "api/config?dev=1" : "api/config");
    const json: unknown = await res.json();
    return isConfig(json) ? json : null;
  } catch {
    return null;
  }
}

async function boot(): Promise<void> {
  const cfg = await loadConfig();
  state.config = cfg;
  const engines = ENGINES.filter((e) => (cfg?.engines ?? []).includes(e) && (DEV || e !== "replay"));
  el.engine.replaceChildren(...engines.map((e) => Object.assign(h("option", null, ENGINE_LABEL[e]), { value: e })));
  if (cfg && engines.includes(cfg.default_engine)) el.engine.value = cfg.default_engine;
  if (cfg && !el.brief.value) el.brief.value = cfg.sample_brief;
  if (DEV) {
    el.dev.hidden = false;
    el.recording.replaceChildren(...(cfg?.recordings ?? []).map((r) => Object.assign(h("option", null, r), { value: r })));
  }
  if (!engines.length) {
    el.plan.disabled = el.surprise.disabled = true;
    showBanner(cfg ? "No engine is available. Set ANTHROPIC_API_KEY and restart the server." : "The server didn't answer /api/config.", false, "Can't start a run.");
  }
  el.plan.addEventListener("click", () => void startRun(null));
  el.surprise.addEventListener("click", () => void startRun("roulette"));
  renderAll();
  if (MOCK) void startRun(null);
}

void boot();
