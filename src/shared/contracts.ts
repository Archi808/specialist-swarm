// Shared contracts: every JSON shape, enum and constant from build-plan.md section 2.
// Imported by server and browser code. Plain TS, no imports. Do not change without the orchestrator.
// All JSON is snake_case. Guest names are the join key everywhere. The host is always "Host".

// ---------- Agents ----------

export type AgentKey = "maitre" | "chef" | "seating" | "scheduler" | "budget" | "entertainment";
export type SpecialistKey = Exclude<AgentKey, "maitre">;

/** Order used by the approval board. */
export const SPECIALISTS = ["chef", "seating", "scheduler", "budget", "entertainment"] as const satisfies readonly SpecialistKey[];

export const MAX_DRAFTS = 5;

// ---------- Guests and constraints ----------

export interface Guest {
  name: string;
  diet: string[];
  allergies: string[];
  vibe: string;
  tensions: string[];
  bonds: string[];
  notes: string;
  is_host: boolean;
}

export interface Constraints {
  /** Includes the host. */
  guest_count: number;
  /** null when the brief gave no budget. */
  budget_eur: number | null;
  ovens: number;
  cook_skill: string;
  day: string;
  /** "HH:MM", defaults to "19:00". */
  arrival_time: string;
}

/** Result of extractGuests, and the data of the `guests` envelope. */
export interface GuestsData {
  guests: Guest[];
  constraints: Constraints;
}

// ---------- Plan ----------

export type PlanStatus = "drafting" | "in_review" | "revising" | "approved";
export type ApprovalStatus = "pending" | "approve" | "blocker" | "overruled";
/** The only four grounds for a blocker. Nullable where used. */
export type Limit = "allergy" | "budget" | "oven" | "tension";

export interface Approval {
  status: ApprovalStatus;
  reason: string;
  limit: Limit | null;
  draft_version: number;
}

/** Always all five specialist keys. */
export type Approvals = Record<SpecialistKey, Approval>;

export interface Blocker {
  agent: SpecialistKey;
  reason: string;
  limit: Limit | null;
  draft_version: number;
  resolved: boolean;
}

export type Course = "starter" | "main" | "dessert";

export interface MenuItem {
  course: Course;
  dish: string;
  description: string;
  key_ingredients: string[];
  /** 1 to 5. */
  difficulty: number;
  prep_ahead: string;
  dietary_tags: string[];
}

export interface Veto {
  target: string;
  reason: string;
  resolved: boolean;
}

export interface WinePairing {
  course: Course;
  wine: string;
  bottles: number;
  /** Display only; drinks are costed as shopping items. */
  price_per_bottle: number;
  non_alcoholic: string;
}

export interface Seat {
  /** Clockwise from the host at position 0. */
  position: number;
  guest: string;
  reason: string;
}

export interface Seating {
  /** Seat count equals guests including the host. */
  seats: Seat[];
}

export interface Topic {
  opener: string;
  ask: string[];
  avoid: string[];
}

export interface Icebreaker {
  pair: [string, string];
  prompt: string;
}

export type TimelineDay = "day_before" | "day_of";
export type TimelineCategory =
  | "shopping"
  | "prep"
  | "setup"
  | "cooking"
  | "guests"
  | "course"
  | "entertainment"
  | "wind_down";
export type TimelineResource = "oven" | "hob" | "fridge" | "table" | "none";

export interface TimelineItem {
  day: TimelineDay;
  /** "HH:MM" 24h. Timeline is sorted by day, then time. */
  time: string;
  category: TimelineCategory;
  task: string;
  resource: TimelineResource;
  duration_min: number;
  alarm: boolean;
  coach: string;
}

export interface ShoppingItem {
  item: string;
  qty: number;
  unit: string;
  aisle: string;
  store: string;
  unit_price: number;
  price: number;
  in_price_table: boolean;
}

/** total, per_head, budget and remaining are computed by PlanBuilder. */
export interface Shopping {
  items: ShoppingItem[];
  total: number;
  per_head: number;
  /** null when the brief gave no budget. */
  budget: number | null;
  /** null when the brief gave no budget. */
  remaining: number | null;
}

export type PlaylistActName = "arrival" | "mains" | "dessert";

export interface Track {
  title: string;
  artist: string;
}

export interface PlaylistAct {
  act: PlaylistActName;
  title: string;
  genre: string;
  tracks: Track[];
  lighting: string;
}

export interface ThemeRole {
  guest: string;
  role: string;
  hint: string;
}

export interface Theme {
  name: string;
  tagline: string;
  roles: ThemeRole[];
}

/** Full snapshot, sent on every change. Missing sections are their empty value, never absent. */
export interface Plan {
  status: PlanStatus;
  version: number;
  /** 0 before the first draft, then 1 to MAX_DRAFTS. */
  draft_version: number;
  /** True only when the maitre closed the plan after the last draft with a blocker still open. */
  final_call: boolean;
  approvals: Approvals;
  /** History across drafts. */
  blockers: Blocker[];
  constraints: Constraints;
  /** null when none is chosen. */
  theme: Theme | null;
  menu: MenuItem[];
  vetoes: Veto[];
  wine: WinePairing[];
  seating: Seating;
  /** Keyed by guest name. */
  topics: Record<string, Topic>;
  icebreakers: Icebreaker[];
  timeline: TimelineItem[];
  shopping: Shopping;
  playlist: PlaylistAct[];
  toast: string;
  memory_notes: string[];
  rulings: string[];
}

// Slice ownership: what planBuilder.apply(agent, slice) replaces.
export type ChefSlice = Pick<Plan, "menu" | "vetoes" | "wine">;
export type SeatingSlice = Pick<Plan, "seating" | "topics" | "icebreakers">;
export type SchedulerSlice = Pick<Plan, "timeline">;
/** Only shopping.items; totals are recomputed. */
export type BudgetSlice = { shopping: { items: ShoppingItem[] } };
export type EntertainmentSlice = Pick<Plan, "playlist" | "theme">;

/** A fully populated empty plan: every key present, all approvals pending, draft 0, status "drafting". */
export function emptyPlan(constraints: Constraints): Plan {
  const pending = (): Approval => ({ status: "pending", reason: "", limit: null, draft_version: 0 });
  return {
    status: "drafting",
    version: 0,
    draft_version: 0,
    final_call: false,
    approvals: {
      chef: pending(),
      seating: pending(),
      scheduler: pending(),
      budget: pending(),
      entertainment: pending(),
    },
    blockers: [],
    constraints: { ...constraints },
    theme: null,
    menu: [],
    vetoes: [],
    wine: [],
    seating: { seats: [] },
    topics: {},
    icebreakers: [],
    timeline: [],
    shopping: {
      items: [],
      total: 0,
      per_head: 0,
      budget: constraints.budget_eur,
      remaining: constraints.budget_eur,
    },
    playlist: [],
    toast: "",
    memory_notes: [],
    rulings: [],
  };
}

// ---------- Specialist reply JSON (both stage engines) ----------

export interface Proposal {
  change: string;
  reason: string;
  cost: number;
  conflicts: AgentKey[];
}

/** Report: first answer, or a follow-up that changes the slice. `slice` is validated by PlanBuilder.apply. */
export interface ReportJson {
  slice: unknown;
  proposal?: Proposal;
}

/** Verdict: answer to a draft card. */
export interface VerdictJson {
  verdict: "approve" | "blocker";
  limit?: Limit;
  reason?: string;
}

// ---------- Maitre d' output protocol (managed engine) ----------

/** Line tags without brackets: "[DRAFT v2] ..." parses to tag "DRAFT", version 2. */
export type MaitreTag = "BRIEF" | "CLASH" | "RULING" | "DRAFT" | "REVISE" | "APPROVED" | "FINAL" | "DELIVERED";

export interface MaitreLine {
  tag: MaitreTag;
  /** Only for DRAFT lines. */
  version?: number;
  text: string;
  /** Only for APPROVED / FINAL: the parsed JSON on the next line (shape MaitreFinalJson, unvalidated). */
  json?: unknown;
}

/** JSON after [APPROVED] or [FINAL]. */
export interface MaitreFinalJson {
  rulings: string[];
  toast: string;
  memory_notes: string[];
}

// ---------- Feed ----------

export type FeedKind =
  | "brief"
  | "report"
  | "clash"
  | "followup"
  | "ruling"
  | "draft"
  | "approve"
  | "blocker"
  | "revise"
  | "approved"
  | "final_call"
  | "delivered"
  | "note";

/** Section header in the feed. */
export type FeedPhase = "brief" | "reports" | "followup" | "draft" | "review" | "revise" | "approved" | "deliver";

export interface FeedEvent {
  id: string;
  kind: FeedKind;
  phase: FeedPhase;
  from: AgentKey;
  to: AgentKey | "all" | null;
  text: string;
  /** 1 for the first fan-out, +1 for each later fan-out or follow-up batch. */
  round: number;
  /** 0 until the first draft, then the draft the event belongs to. */
  draft_version: number;
}

// ---------- SSE envelope ----------

export type RunStatus = "starting" | "extracting" | "running" | "approved" | "failed";
export type EngineName = "managed" | "local" | "replay";
export type PdfStatus = "building" | "ready" | "failed" | "print_only";
export type AgentActivity = "idle" | "working" | "done";

export interface RunStatusData {
  status: RunStatus;
  engine: EngineName;
}

export interface AgentStatusData {
  agent: AgentKey;
  status: AgentActivity;
}

export interface PdfData {
  status: PdfStatus;
  /** e.g. "/api/runs/r_ab12/pdf", null until ready. */
  url: string | null;
  message: string;
}

export interface ErrorData {
  message: string;
  fatal: boolean;
}

interface EnvelopeBase {
  seq: number;
  /** Milliseconds since run start. */
  t: number;
}

export type Envelope =
  | (EnvelopeBase & { type: "run_status"; data: RunStatusData })
  | (EnvelopeBase & { type: "guests"; data: GuestsData })
  | (EnvelopeBase & { type: "feed"; data: FeedEvent })
  | (EnvelopeBase & { type: "agent_status"; data: AgentStatusData })
  | (EnvelopeBase & { type: "plan"; data: Plan })
  | (EnvelopeBase & { type: "pdf"; data: PdfData })
  | (EnvelopeBase & { type: "error"; data: ErrorData });

export type EnvelopeType = Envelope["type"];

// ---------- HTTP ----------

export interface PastDinner {
  /** "YYYY-MM-DD". */
  date: string;
  guests: string[];
  served: string[];
  hits: string[];
  misses: string[];
  clicked: [string, string][];
  notes: string;
}

/** One row of data/prices.json. */
export interface PriceItem {
  item: string;
  unit: string;
  unit_price: number;
  aisle: string;
  store: string;
}

/** One row of data/themes.json. */
export interface ThemeDef {
  name: string;
  tagline: string;
}

/** GET /api/config. `replay` in engines and `recordings` only with ?dev=1. */
export interface ConfigResponse {
  engines: EngineName[];
  default_engine: EngineName;
  sample_brief: string;
  themes: ThemeDef[];
  memory: PastDinner[];
  recordings?: string[];
}

/** POST /api/runs. theme: null, a theme name, or "roulette". dev/recording/speed are dev-only (replay). */
export interface CreateRunRequest {
  brief: string;
  engine: EngineName;
  theme: string | null;
  dev?: boolean;
  recording?: string;
  speed?: number;
}

/** 201 from POST /api/runs. */
export interface CreateRunResponse {
  run_id: string;
  engine: EngineName;
  theme: string | null;
}

/** GET /api/runs/{run_id}. pdf.status is "none" before any PDF is requested. */
export interface RunStateResponse {
  run_id: string;
  engine: EngineName;
  status: RunStatus;
  guests: Guest[];
  plan: Plan;
  pdf: { status: PdfStatus | "none"; url: string | null };
}

/** 404 body from GET /api/runs/{run_id}/pdf. */
export interface PdfNotReadyResponse {
  status: Exclude<PdfStatus, "ready"> | "none";
}

/** POST /api/live/fix. */
export interface LiveFixRequest {
  problem: string;
  run_id: string;
}

export interface LiveFixResponse {
  fix: string;
}
