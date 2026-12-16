// Run registry, Run (RunHandle) with seq/t, JSONL recording and SSE fan-out.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  Constraints,
  EngineName,
  Envelope,
  FeedEvent,
  Guest,
  PastDinner,
  PdfStatus,
  Plan,
  PriceItem,
  RunStateResponse,
  RunStatus,
} from "./shared/contracts";
import type { RunHandle } from "./engines/types";
import { PlanBuilder } from "./planBuilder";

export const ROOT = join(import.meta.dir, "..");
export const RUNS_DIR = join(ROOT, "runs");

export const DEFAULT_CONSTRAINTS: Constraints = {
  guest_count: 1, budget_eur: null, ovens: 1, cook_skill: "average", day: "Saturday", arrival_time: "19:00",
};

const PDF_MESSAGES: Record<PdfStatus, string> = {
  building: "The maître d' is typesetting your party plan...",
  ready: "Your party plan is ready.",
  failed: "The PDF could not be built. Use Print to PDF instead.",
  print_only: "Use Print to PDF to save the party plan.",
};

type Listener = (e: Envelope) => void;

export interface RunInit {
  id?: string;
  engine: EngineName;
  brief: string;
  theme: string | null;
  memory?: PastDinner[];
  prices?: PriceItem[];
  /** Directory for the JSONL recording; null disables recording. */
  dir?: string | null;
}

export class Run implements RunHandle {
  readonly id: string;
  readonly engine: EngineName;
  readonly brief: string;
  readonly theme: string | null;
  readonly memory: PastDinner[];
  readonly prices: PriceItem[];
  readonly plan: PlanBuilder;
  status: RunStatus = "starting";
  pdfStatus: PdfStatus | "none" = "none";
  pdfPath: string | null = null;
  /** Last `plan` envelope, so replayed runs report their real plan. */
  lastPlan: Plan | null = null;
  readonly log: Envelope[] = [];
  private _guests: Guest[] = [];
  private _constraints: Constraints = { ...DEFAULT_CONSTRAINTS };
  private seq = 0;
  private feedCount = 0;
  private readonly t0 = Date.now();
  private readonly file: string | null;
  private readonly listeners = new Set<Listener>();

  constructor(init: RunInit) {
    this.id = init.id ?? `r_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
    this.engine = init.engine;
    this.brief = init.brief;
    this.theme = init.theme;
    this.memory = init.memory ?? [];
    this.prices = init.prices ?? [];
    this.plan = new PlanBuilder(this._constraints);
    const dir = init.dir === undefined ? RUNS_DIR : init.dir;
    if (dir) mkdirSync(dir, { recursive: true });
    this.file = dir ? join(dir, `${this.id}.jsonl`) : null;
  }

  get guests(): Guest[] {
    return this._guests;
  }
  set guests(g: Guest[]) {
    this._guests = g;
    this.plan.setGuests(g);
  }
  get constraints(): Constraints {
    return this._constraints;
  }
  set constraints(c: Constraints) {
    this._constraints = c;
    this.plan.setConstraints(c);
  }

  // Arrow property typed by RunHandle: TS 7 rejects a re-declared identical generic method signature.
  readonly emit: RunHandle["emit"] = (type, data) => {
    // TS cannot narrow a generic discriminated union; type and data are tied by RunHandle["emit"].
    const env = { seq: ++this.seq, t: Date.now() - this.t0, type, data } as Envelope;
    if (env.type === "run_status") this.status = env.data.status;
    else if (env.type === "plan") this.lastPlan = env.data;
    else if (env.type === "guests") {
      this.guests = env.data.guests;
      this.constraints = env.data.constraints;
    }
    this.log.push(env);
    if (this.file) {
      try {
        appendFileSync(this.file, JSON.stringify(env) + "\n");
      } catch (err) {
        console.error(`[run ${this.id}] recording failed:`, err);
      }
    }
    for (const l of this.listeners) {
      try {
        l(env);
      } catch {
        this.listeners.delete(l);
      }
    }
  };

  feed(e: Omit<FeedEvent, "id">): void {
    this.emit("feed", { ...e, id: `f${++this.feedCount}` });
  }

  setPdf(status: PdfStatus, path?: string, message?: string): void {
    this.pdfStatus = status;
    if (path) this.pdfPath = path;
    const url = status === "ready" ? `/api/runs/${this.id}/pdf` : null;
    this.emit("pdf", { status, url, message: message ?? PDF_MESSAGES[status] });
  }

  /** Sends buffered envelopes with seq > after, then live ones. Returns the unsubscribe function. */
  subscribe(after: number, listener: Listener): () => void {
    for (const e of this.log) if (e.seq > after) listener(e);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  state(): RunStateResponse {
    return {
      run_id: this.id,
      engine: this.engine,
      status: this.status,
      guests: this._guests,
      plan: this.lastPlan ?? this.plan.snapshot(),
      pdf: { status: this.pdfStatus, url: this.pdfStatus === "ready" ? `/api/runs/${this.id}/pdf` : null },
    };
  }
}

const registry = new Map<string, Run>();

export function createRun(init: RunInit): Run {
  const run = new Run(init);
  registry.set(run.id, run);
  return run;
}

export function getRun(id: string): Run | undefined {
  return registry.get(id);
}
