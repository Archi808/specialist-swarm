// HTTP + SSE server for Dinner Party Swarm (build-plan.md section 2, "HTTP endpoints").
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import type {
  ConfigResponse,
  CreateRunResponse,
  EngineName,
  Envelope,
  PastDinner,
  Plan,
  PriceItem,
  ThemeDef,
} from "./shared/contracts";
import type { Engine } from "./engines/types";
import { ReplayEngine } from "./engines/replay";
import { isNum, isRecord, isStr, isStrArray } from "./planBuilder";
import { ROOT, createRun, getRun, type Run } from "./runs";

const PORT = Number(process.env.PORT) || 8787;
export const HOSTNAME = process.env.DPS_HOST || "127.0.0.1";
const PING_MS = 10_000;
const DEFAULT_BRIEF = "Dinner for 6 on Saturday, budget EUR 90. One oven. Sara is vegetarian, Tom and Ben don't get along.";
const CANNED_FIX = "Take the pan off the heat, add a tablespoon of cold water and whisk hard. If it will not come back, whisk an egg yolk in a clean bowl and drip the split sauce into it slowly.";

// ---------- Data files (safe defaults when missing) ----------

function readData<T>(file: string, guard: (x: unknown) => x is T): T[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(ROOT, "data", file), "utf8"));
    return Array.isArray(raw) ? raw.filter(guard) : [];
  } catch {
    return [];
  }
}
const isPair = (x: unknown): x is [string, string] => isStrArray(x) && x.length === 2;
const isPastDinner = (x: unknown): x is PastDinner =>
  isRecord(x) && isStr(x.date) && isStrArray(x.guests) && isStrArray(x.served) && isStrArray(x.hits) && isStrArray(x.misses) &&
  Array.isArray(x.clicked) && x.clicked.every(isPair) && isStr(x.notes);
const isPrice = (x: unknown): x is PriceItem => isRecord(x) && isStr(x.item) && isStr(x.unit) && isNum(x.unit_price) && isStr(x.aisle) && isStr(x.store);
const isThemeDef = (x: unknown): x is ThemeDef => isRecord(x) && isStr(x.name) && isStr(x.tagline);

const loadMemory = (): PastDinner[] => readData("memory.json", isPastDinner);
const loadPrices = (): PriceItem[] => readData("prices.json", isPrice);
const loadThemes = (): ThemeDef[] => readData("themes.json", isThemeDef);
function loadBrief(): string {
  try {
    return readFileSync(join(ROOT, "data", "sample_brief.txt"), "utf8").trim() || DEFAULT_BRIEF;
  } catch {
    return DEFAULT_BRIEF;
  }
}

// ---------- Engines ----------

const isEngineName = (x: unknown): x is EngineName => x === "managed" || x === "local" || x === "replay";

function stageEngines(): EngineName[] {
  if (!process.env.ANTHROPIC_API_KEY) return [];
  return existsSync(join(ROOT, ".swarm_ids.json")) ? ["managed", "local"] : ["local"];
}

function recordings(): string[] {
  const names = new Set<string>();
  for (const dir of ["fixtures", "runs"]) {
    try {
      for (const f of readdirSync(join(ROOT, dir))) if (f.endsWith(".jsonl")) names.add(f.slice(0, -6));
    } catch {
      // directory missing
    }
  }
  return [...names].sort();
}

type EngineCtor = new () => Engine;
const isCtor = (x: unknown): x is EngineCtor => typeof x === "function";
const isEngine = (x: unknown): x is Engine => isRecord(x) && typeof x.start === "function";

/** Engine files are imported by variable path so the server boots while they are missing. */
async function loadStageEngine(name: "managed" | "local"): Promise<Engine> {
  const [path, exportName] = name === "managed" ? ["./engines/managed.ts", "ManagedEngine"] : ["./engines/local.ts", "LocalEngine"];
  const mod: unknown = await import(path);
  const Ctor = isRecord(mod) ? mod[exportName] : undefined;
  if (!isCtor(Ctor)) throw new Error(`${path} does not export ${exportName}`);
  const engine: unknown = new Ctor();
  if (!isEngine(engine)) throw new Error(`${exportName} has no start()`);
  return engine;
}

async function runInBackground(run: Run, load: () => Promise<Engine>): Promise<void> {
  try {
    const engine = await load();
    await engine.start(run);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[run ${run.id}]`, err);
    run.emit("error", { message, fatal: true });
    run.emit("run_status", { status: "failed", engine: run.engine });
  }
}

// ---------- Handlers ----------

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
/** POST bodies must be declared JSON: a cross-site form post cannot send this content-type without a preflight. */
const isJsonRequest = (req: Request): boolean => (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() === "application/json";

function config(dev: boolean): ConfigResponse {
  const stage = stageEngines();
  const envDefault = process.env.DEFAULT_ENGINE;
  const engines: EngineName[] = dev ? [...stage, "replay"] : stage;
  const res: ConfigResponse = {
    engines,
    default_engine: isEngineName(envDefault) && engines.includes(envDefault) ? envDefault : (engines[0] ?? "local"),
    sample_brief: loadBrief(),
    themes: loadThemes(),
    memory: loadMemory(),
  };
  if (dev) res.recordings = recordings();
  return res;
}

async function createRunHandler(req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Body must be JSON" }, 400);
  }
  if (!isRecord(body)) return json({ error: "Body must be an object" }, 400);
  const brief = isStr(body.brief) ? body.brief.trim() : "";
  if (!brief) return json({ error: "Brief is empty" }, 400);
  const dev = body.dev === true;
  const engine: EngineName = isEngineName(body.engine) ? body.engine : config(dev).default_engine;
  if (engine === "replay" && !dev) return json({ error: "Replay is dev-only" }, 400);
  if (engine !== "replay" && !stageEngines().includes(engine)) return json({ error: `Engine "${engine}" is not available` }, 400);

  let theme: string | null = isStr(body.theme) && body.theme.trim() ? body.theme.trim() : null;
  if (theme === "roulette") {
    const themes = loadThemes();
    theme = themes[Math.floor(Math.random() * themes.length)]?.name ?? null;
  }

  const run = createRun({ engine, brief, theme, memory: loadMemory(), prices: loadPrices() });
  const load =
    engine === "replay"
      ? async () => new ReplayEngine({ recording: isStr(body.recording) ? body.recording : "demo_run", speed: isNum(body.speed) ? body.speed : 1 })
      : () => loadStageEngine(engine);
  void runInBackground(run, load);
  const res: CreateRunResponse = { run_id: run.id, engine, theme };
  return json(res, 201);
}

function events(req: Request, run: Run, srv: Bun.Server<undefined>): Response {
  srv.timeout(req, 0); // no idle timeout on SSE; pings keep proxies happy too
  const url = new URL(req.url);
  const after = Number(url.searchParams.get("after") ?? req.headers.get("last-event-id") ?? 0) || 0;
  const enc = new TextEncoder();
  let cleanup = (): void => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (s: string): void => controller.enqueue(enc.encode(s));
      send(": connected\n\n");
      const unsubscribe = run.subscribe(after, (e: Envelope) => send(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`));
      const ping = setInterval(() => {
        try {
          send(": ping\n\n");
        } catch {
          cleanup();
        }
      }, PING_MS);
      cleanup = () => {
        clearInterval(ping);
        unsubscribe();
      };
      req.signal.addEventListener("abort", () => cleanup());
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
  });
}

function pdf(run: Run): Response {
  if (run.pdfStatus === "ready" && run.pdfPath && existsSync(run.pdfPath)) {
    return new Response(Bun.file(run.pdfPath), {
      headers: { "content-type": "application/pdf", "content-disposition": 'attachment; filename="party-plan.pdf"' },
    });
  }
  return json({ status: run.pdfStatus === "ready" ? "failed" : run.pdfStatus }, 404);
}

type FixFn = (problem: string, plan: Plan | null) => Promise<unknown>;
const isFixFn = (x: unknown): x is FixFn => typeof x === "function";

async function liveFix(req: Request): Promise<Response> {
  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    // fall through with defaults
  }
  const problem = isRecord(body) && isStr(body.problem) ? body.problem : "the sauce split";
  const run = isRecord(body) && isStr(body.run_id) ? getRun(body.run_id) : undefined;
  const plan = run ? run.lastPlan ?? run.plan.snapshot() : null;
  try {
    const path = "./live.ts";
    const mod: unknown = await import(path);
    const fix = isRecord(mod) ? mod.fix : undefined;
    if (isFixFn(fix)) {
      const text = await fix(problem, plan);
      if (isStr(text) && text.trim()) return json({ fix: text });
    }
  } catch (err) {
    console.error("[live/fix]", err);
  }
  return json({ fix: CANNED_FIX });
}

function staticFile(pathname: string): Response {
  const rel = pathname === "/" ? "index.html" : normalize(pathname).replace(/^\/+/, "");
  const allowed = rel === "index.html" || rel === "styles.css" || rel.startsWith("dist/");
  if (!allowed || rel.includes("..")) return new Response("Not found", { status: 404 });
  const file = join(ROOT, "web", rel);
  return existsSync(file) ? new Response(Bun.file(file)) : new Response("Not found", { status: 404 });
}

// ---------- Router ----------

export async function handle(req: Request, srv: Bun.Server<undefined>): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const m = /^\/api\/runs\/([\w-]+)(\/events|\/pdf)?$/.exec(path);
  if (req.method === "GET" && path === "/api/config") return json(config(url.searchParams.get("dev") === "1"));
  if (req.method === "POST" && !isJsonRequest(req)) return json({ error: "Content-Type must be application/json" }, 415);
  if (req.method === "POST" && path === "/api/runs") return createRunHandler(req);
  if (req.method === "POST" && path === "/api/live/fix") return liveFix(req);
  if (req.method === "GET" && m) {
    const run = getRun(m[1] ?? "");
    if (!run) return json({ error: "Unknown run" }, 404);
    if (m[2] === "/events") return events(req, run, srv);
    if (m[2] === "/pdf") return pdf(run);
    return json(run.state());
  }
  if (req.method === "GET" && !path.startsWith("/api/")) return staticFile(path);
  return json({ error: "Not found" }, 404);
}

if (import.meta.main) {
  const server = Bun.serve({ hostname: HOSTNAME, port: PORT, idleTimeout: 255, fetch: handle });
  console.log(`Dinner Party Swarm on http://${server.hostname}:${server.port}`);
}
