// Talks to the Bun backend (src/server.ts) using the contract in src/shared/contracts.ts.
// If /api/config doesn't answer, it falls back to playing fixtures/demo_run.jsonl in the
// browser, so the UI still works with no backend running.
const params = new URLSearchParams(location.search);
const SPEED = Number(params.get("speed")) || 1;
const DEV = params.get("dev") === "1";

export let MODE = "offline"; // "live" | "replay" | "offline"
export let CONFIG = null;

export async function init() {
  try {
    const r = await fetch("/api/config" + (DEV ? "?dev=1" : ""));
    if (!r.ok) throw new Error(String(r.status));
    CONFIG = await r.json();
    MODE = CONFIG.engines.some((e) => e !== "replay") ? "live" : "replay";
  } catch {
    CONFIG = null;
    MODE = "offline";
  }
  return MODE;
}

/** POST /api/runs. Returns run_id. theme: null, a theme name, or "roulette". */
export async function start(brief, theme = null) {
  if (MODE === "offline") return "offline";
  const live = MODE === "live";
  const body = live
    ? { brief, engine: CONFIG.default_engine, theme }
    : { brief, engine: "replay", theme, dev: true, recording: "demo_run", speed: SPEED };
  const r = await fetch("/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j.run_id;
}

/** Streams Envelopes ({seq, t, type, data}) to onEnv. Returns an unsubscribe function. */
export function subscribe(runId, onEnv) {
  if (runId === "offline") return playFixture(onEnv);
  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`);
  es.onmessage = (m) => { try { onEnv(JSON.parse(m.data)); } catch {} };
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) onEnv({ type: "error", data: { message: "Lost the connection to the server.", fatal: false } }); };
  return () => es.close();
}

/** Same pacing as src/engines/replay.ts: real gaps, capped at 10 s, divided by speed. */
function playFixture(onEnv) {
  let stop = false, timer = 0;
  (async () => {
    const text = await fetch("/fixtures/demo_run.jsonl").then((r) => (r.ok ? r.text() : Promise.reject(new Error(r.status))))
      .catch(() => null);
    if (!text) { onEnv({ type: "error", data: { message: "No backend and no recording to play.", fatal: true } }); return; }
    const envs = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    let prev = 0;
    for (const e of envs) {
      const wait = Math.min(e.t - prev, 10_000) / SPEED;
      prev = e.t;
      await new Promise((res) => (timer = setTimeout(res, wait)));
      if (stop) return;
      onEnv(e);
    }
  })();
  return () => { stop = true; clearTimeout(timer); };
}
