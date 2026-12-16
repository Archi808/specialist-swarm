// One live dinner from the CLI: `bun run smoke managed|local ["brief text"]`.
// Prints feed lines with timestamps, raw session events (managed), and timings at the end.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineName, Envelope, PastDinner, PriceItem } from "../src/shared/contracts";
import type { Engine } from "../src/engines/types";
import { Run } from "../src/runs";
import { ManagedEngine, blockText, type StreamEvent } from "../src/engines/managed";

const ROOT = join(import.meta.dir, "..");
const mode = process.argv[2] ?? "managed";
if (mode !== "managed" && mode !== "local") {
  console.error("Usage: bun run smoke managed|local [brief]");
  process.exit(2);
}
const engineName: EngineName = mode;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
function readArray<T>(file: string, guard: (x: unknown) => x is T): T[] {
  const path = join(ROOT, "data", file);
  if (!existsSync(path)) return [];
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  return Array.isArray(raw) ? raw.filter(guard) : [];
}
const isPrice = (x: unknown): x is PriceItem => isRecord(x) && typeof x.item === "string" && typeof x.unit_price === "number";
const isDinner = (x: unknown): x is PastDinner => isRecord(x) && typeof x.date === "string" && Array.isArray(x.guests);

const briefPath = join(ROOT, "data", "sample_brief.txt");
const brief = process.argv[3] ?? (existsSync(briefPath) ? readFileSync(briefPath, "utf8").trim() : "");
if (!brief) {
  console.error("No brief: pass one as an argument or add data/sample_brief.txt.");
  process.exit(2);
}

const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
const stamp = () => `[${secs().padStart(6)}s]`;
const marks: Record<string, string> = {};
const mark = (k: string) => { marks[k] ??= secs(); };

const run = new Run({ engine: engineName, brief, theme: null, memory: readArray("memory.json", isDinner), prices: readArray("prices.json", isPrice) });
let finalStatus = "";
run.subscribe(0, (env: Envelope) => {
  switch (env.type) {
    case "feed": {
      const f = env.data;
      if (f.kind === "report") mark("first report");
      if (f.kind === "draft") mark("first draft");
      console.log(`${stamp()} ${f.kind.padEnd(10)} ${f.from} -> ${f.to ?? "-"} (r${f.round} d${f.draft_version}) | ${f.text}`);
      break;
    }
    case "run_status":
      if (env.data.status === "running") mark("session ready");
      if (env.data.status === "approved") mark("approved");
      finalStatus = env.data.status;
      console.log(`${stamp()} RUN ${env.data.status}`);
      break;
    case "pdf":
      if (env.data.status === "ready") mark("PDF downloaded");
      console.log(`${stamp()} PDF ${env.data.status} ${run.pdfPath ?? ""} ${env.data.message}`);
      break;
    case "error":
      console.log(`${stamp()} ERROR${env.data.fatal ? " (fatal)" : ""}: ${env.data.message}`);
      break;
    case "guests":
      console.log(`${stamp()} GUESTS ${env.data.guests.map((g) => g.name).join(", ")} | ${JSON.stringify(env.data.constraints)}`);
      break;
    default:
      break;
  }
});

let engine: Engine;
if (engineName === "managed") {
  const managed = new ManagedEngine();
  let firstSent = true;
  let firstReceived = true;
  managed.onEvent = (e: StreamEvent) => {
    const who = "to_agent_name" in e ? ` -> ${e.to_agent_name ?? "?"}` : "from_agent_name" in e ? ` <- ${e.from_agent_name ?? "?"}` : "agent_name" in e ? ` (${e.agent_name})` : "";
    const why = e.type === "session.status_idle" ? ` stop_reason=${e.stop_reason.type}` : "";
    console.log(`${stamp()}   · ${e.type}${who}${why}`);
    if (e.type === "agent.thread_message_sent" && firstSent) {
      firstSent = false;
      console.log(`----- first thread_message_sent content -----\n${JSON.stringify(e.content, null, 2)}\n-----`);
    }
    if (e.type === "agent.thread_message_received" && firstReceived) {
      firstReceived = false;
      console.log(`----- first thread_message_received content (text: ${blockText(e.content).length} chars) -----\n${JSON.stringify(e.content, null, 2)}\n-----`);
    }
    if (e.type === "agent.tool_use") console.log(`${stamp()}   · tool ${e.name} ${JSON.stringify(e.input).slice(0, 200)}`);
  };
  engine = managed;
} else {
  const { LocalEngine } = await import("../src/engines/local");
  engine = new LocalEngine();
}

await engine.start(run);

const plan = run.plan.snapshot();
console.log("\n===== timings (seconds from start) =====");
for (const k of ["session ready", "first report", "first draft", "approved", "PDF downloaded"]) {
  console.log(`${k.padEnd(16)} ${marks[k] ?? "-"}`);
}
console.log(`${"total".padEnd(16)} ${secs()}`);
console.log(`drafts           ${plan.draft_version}`);
console.log(`final status     ${finalStatus} (plan ${plan.status}${plan.final_call ? ", final call" : ""})`);
console.log(`approvals        ${Object.entries(plan.approvals).map(([k, a]) => `${k}=${a.status}`).join(" ")}`);
console.log(`recording        runs/${run.id}.jsonl`);
