// Interfaces between packages, from build-plan.md section 2. Builders implement or consume these and do not change them.
import type {
  AgentKey,
  Constraints,
  Envelope,
  FeedEvent,
  Guest,
  Limit,
  PastDinner,
  PdfStatus,
  Plan,
  PriceItem,
  SpecialistKey,
} from "../shared/contracts";

export interface PlanBuilderApi {
  /** Returns validation problems, empty when clean. */
  apply(agent: SpecialistKey, slice: unknown): string[];
  /** draft_version += 1 (max MAX_DRAFTS), approvals -> pending. */
  startDraft(): number;
  verdict(agent: SpecialistKey, verdict: "approve" | "blocker", reason?: string, limit?: Limit | null): void;
  revising(): void;
  finalize(rulings: string[], toast: string, memoryNotes: string[], finalCall: boolean): void;
  draftCard(): string;
  snapshot(): Plan;
}

export interface RunHandle {
  readonly id: string;
  readonly brief: string;
  readonly theme: string | null;
  readonly memory: PastDinner[];
  readonly prices: PriceItem[];
  guests: Guest[];
  constraints: Constraints;
  readonly plan: PlanBuilderApi;
  emit<T extends Envelope["type"]>(type: T, data: Extract<Envelope, { type: T }>["data"]): void;
  feed(e: Omit<FeedEvent, "id">): void;
  setPdf(status: PdfStatus, path?: string, message?: string): void;
}

export interface Engine {
  /** Whole run, including delivery. */
  start(run: RunHandle): Promise<void>;
}

export interface AgentSpec {
  key: AgentKey;
  name: string;
  model: string;
  system: string;
  owns: (keyof Plan)[];
  reviewLens: string;
}
