// Dev-only engine: re-emits a recorded run (fixtures/<name>.jsonl or runs/<name>.jsonl) through the same SSE path.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Envelope } from "../shared/contracts";
import type { Engine, RunHandle } from "./types";
import { isNum, isRecord, isStr } from "../planBuilder";

const ROOT = join(import.meta.dir, "..", "..");
const MAX_GAP_MS = 10_000;

/** Shallow envelope guard: known type, numeric seq/t, and the key fields each data shape needs. */
export function isEnvelope(x: unknown): x is Envelope {
  if (!isRecord(x) || !isNum(x.seq) || !isNum(x.t) || !isRecord(x.data)) return false;
  const d = x.data;
  switch (x.type) {
    case "run_status": return isStr(d.status) && isStr(d.engine);
    case "guests": return Array.isArray(d.guests) && isRecord(d.constraints);
    case "feed": return isStr(d.id) && isStr(d.kind) && isStr(d.text) && isStr(d.from);
    case "agent_status": return isStr(d.agent) && isStr(d.status);
    case "plan": return isRecord(d.approvals) && isRecord(d.shopping) && Array.isArray(d.menu);
    case "pdf": return isStr(d.status);
    case "error": return isStr(d.message) && typeof d.fatal === "boolean";
    default: return false;
  }
}

export function findRecording(name: string, root = ROOT): string | null {
  if (!/^[\w.-]+$/.test(name)) return null;
  for (const dir of ["fixtures", "runs"]) {
    const p = join(root, dir, `${name}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

export class ReplayEngine implements Engine {
  constructor(private readonly opts: { recording: string; speed?: number; root?: string }) {}

  async start(run: RunHandle): Promise<void> {
    const path = findRecording(this.opts.recording, this.opts.root);
    if (!path) throw new Error(`Recording "${this.opts.recording}" not found in fixtures/ or runs/`);
    const speed = this.opts.speed && this.opts.speed > 0 ? this.opts.speed : 1;
    const envelopes: Envelope[] = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (isEnvelope(parsed)) envelopes.push(parsed);
    }
    if (!envelopes.length) throw new Error(`Recording "${this.opts.recording}" has no valid envelopes`);
    envelopes.sort((a, b) => a.seq - b.seq);
    let prevT = envelopes[0]?.t ?? 0;
    for (const e of envelopes) {
      const gap = Math.min(MAX_GAP_MS, Math.max(0, e.t - prevT) / speed);
      prevT = e.t;
      if (gap > 0) await Bun.sleep(gap);
      // A recorded "ready" points at the old run's file; the sibling .pdf check below covers it.
      if (e.type === "pdf") {
        if (e.data.status !== "ready") run.setPdf(e.data.status, undefined, e.data.message);
      }
      else if (e.type === "run_status") run.emit("run_status", { ...e.data, engine: "replay" });
      else run.emit(e.type, e.data);
    }
    const pdf = path.replace(/\.jsonl$/, ".pdf");
    if (existsSync(pdf)) run.setPdf("ready", pdf);
  }
}
