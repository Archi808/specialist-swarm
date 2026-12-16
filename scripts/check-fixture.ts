// Validates a run recording (JSONL, one Envelope per line) against src/shared/contracts.ts.
// Usage: bun run scripts/check-fixture.ts [path]   (default: fixtures/demo_run.jsonl)
// Exits 1 with a list of problems on failure.
import { join, relative } from "node:path";
import { MAX_DRAFTS, SPECIALISTS } from "../src/shared/contracts";
import type { Envelope, Guest, Plan, TimelineItem } from "../src/shared/contracts";

// ---------- tiny schema checker ----------

type Check = (v: unknown, path: string, out: string[]) => void;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v === "string" ? `"${v.slice(0, 40)}"` : typeof v;
}

const str: Check = (v, p, o) => {
  if (typeof v !== "string") o.push(`${p}: expected string, got ${describe(v)}`);
};
const num: Check = (v, p, o) => {
  if (typeof v !== "number" || !Number.isFinite(v)) o.push(`${p}: expected number, got ${describe(v)}`);
};
const int = (min: number, max = Number.MAX_SAFE_INTEGER): Check => (v, p, o) => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    o.push(`${p}: expected integer ${min}..${max === Number.MAX_SAFE_INTEGER ? "" : max}, got ${describe(v)}${typeof v === "number" ? ` ${v}` : ""}`);
  }
};
const bool: Check = (v, p, o) => {
  if (typeof v !== "boolean") o.push(`${p}: expected boolean, got ${describe(v)}`);
};
const oneOf = (values: readonly (string | null)[]): Check => (v, p, o) => {
  if (!values.some((x) => x === v)) o.push(`${p}: expected one of ${values.map((x) => JSON.stringify(x)).join(" | ")}, got ${describe(v)}`);
};
const nullable = (c: Check): Check => (v, p, o) => {
  if (v !== null) c(v, p, o);
};
const arrayOf = (c: Check): Check => (v, p, o) => {
  if (!Array.isArray(v)) return void o.push(`${p}: expected array, got ${describe(v)}`);
  v.forEach((x, i) => c(x, `${p}[${i}]`, o));
};
const recordOf = (c: Check): Check => (v, p, o) => {
  if (!isRecord(v)) return void o.push(`${p}: expected object, got ${describe(v)}`);
  for (const [k, x] of Object.entries(v)) c(x, `${p}.${k}`, o);
};
const tuple = (...cs: Check[]): Check => (v, p, o) => {
  if (!Array.isArray(v) || v.length !== cs.length) return void o.push(`${p}: expected ${cs.length}-tuple, got ${describe(v)}`);
  cs.forEach((c, i) => c(v[i], `${p}[${i}]`, o));
};
/** `shape` must name every key of T (compile-time); missing and extra keys fail at runtime. */
const objectOf = <T>(shape: { [K in keyof T]-?: Check }): Check => (v, p, o) => {
  if (!isRecord(v)) return void o.push(`${p}: expected object, got ${describe(v)}`);
  const entries: [string, Check][] = Object.entries(shape);
  for (const [k, c] of entries) {
    if (!(k in v)) o.push(`${p}.${k}: missing`);
    else c(v[k], `${p}.${k}`, o);
  }
  for (const k of Object.keys(v)) if (!(k in shape)) o.push(`${p}.${k}: unexpected key`);
};

// ---------- schemas mirroring contracts.ts ----------

const AGENTS = ["maitre", ...SPECIALISTS] as const;
const LIMITS = ["allergy", "budget", "oven", "tension"] as const;
const COURSES = ["starter", "main", "dessert"] as const;
const DAYS = ["day_before", "day_of"] as const;

const constraintsC = objectOf<Plan["constraints"]>({
  guest_count: int(1), budget_eur: nullable(num), ovens: int(0), cook_skill: str, day: str, arrival_time: str,
});
const guestC = objectOf<Guest>({
  name: str, diet: arrayOf(str), allergies: arrayOf(str), vibe: str, tensions: arrayOf(str), bonds: arrayOf(str), notes: str, is_host: bool,
});
const approvalC = objectOf<Plan["approvals"]["chef"]>({
  status: oneOf(["pending", "approve", "blocker", "overruled"]), reason: str, limit: oneOf([...LIMITS, null]), draft_version: int(0, MAX_DRAFTS),
});
const approvalsC = objectOf<Plan["approvals"]>({
  chef: approvalC, seating: approvalC, scheduler: approvalC, budget: approvalC, entertainment: approvalC,
});
const timelineItemC = objectOf<TimelineItem>({
  day: oneOf(DAYS),
  time: (v, p, o) => {
    if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) o.push(`${p}: expected "HH:MM" 24h, got ${describe(v)}`);
  },
  category: oneOf(["shopping", "prep", "setup", "cooking", "guests", "course", "entertainment", "wind_down"]),
  task: str,
  resource: oneOf(["oven", "hob", "fridge", "table", "none"]),
  duration_min: num,
  alarm: bool,
  coach: str,
});
const planC = objectOf<Plan>({
  status: oneOf(["drafting", "in_review", "revising", "approved"]),
  version: int(0),
  draft_version: int(0, MAX_DRAFTS),
  final_call: bool,
  approvals: approvalsC,
  blockers: arrayOf(objectOf<Plan["blockers"][number]>({
    agent: oneOf(SPECIALISTS), reason: str, limit: oneOf([...LIMITS, null]), draft_version: int(1, MAX_DRAFTS), resolved: bool,
  })),
  constraints: constraintsC,
  theme: nullable(objectOf<NonNullable<Plan["theme"]>>({
    name: str, tagline: str, roles: arrayOf(objectOf<NonNullable<Plan["theme"]>["roles"][number]>({ guest: str, role: str, hint: str })),
  })),
  menu: arrayOf(objectOf<Plan["menu"][number]>({
    course: oneOf(COURSES), dish: str, description: str, key_ingredients: arrayOf(str), difficulty: int(1, 5), prep_ahead: str, dietary_tags: arrayOf(str),
  })),
  vetoes: arrayOf(objectOf<Plan["vetoes"][number]>({ target: str, reason: str, resolved: bool })),
  wine: arrayOf(objectOf<Plan["wine"][number]>({
    course: oneOf(COURSES), wine: str, bottles: num, price_per_bottle: num, non_alcoholic: str,
  })),
  seating: objectOf<Plan["seating"]>({
    seats: arrayOf(objectOf<Plan["seating"]["seats"][number]>({ position: int(0), guest: str, reason: str })),
  }),
  topics: recordOf(objectOf<Plan["topics"][string]>({ opener: str, ask: arrayOf(str), avoid: arrayOf(str) })),
  icebreakers: arrayOf(objectOf<Plan["icebreakers"][number]>({ pair: tuple(str, str), prompt: str })),
  timeline: arrayOf(timelineItemC),
  shopping: objectOf<Plan["shopping"]>({
    items: arrayOf(objectOf<Plan["shopping"]["items"][number]>({
      item: str, qty: num, unit: str, aisle: str, store: str, unit_price: num, price: num, in_price_table: bool,
    })),
    total: num, per_head: num, budget: nullable(num), remaining: nullable(num),
  }),
  playlist: arrayOf(objectOf<Plan["playlist"][number]>({
    act: oneOf(["arrival", "mains", "dessert"]), title: str, genre: str,
    tracks: arrayOf(objectOf<Plan["playlist"][number]["tracks"][number]>({ title: str, artist: str })), lighting: str,
  })),
  toast: str,
  memory_notes: arrayOf(str),
  rulings: arrayOf(str),
});

type Data<T extends Envelope["type"]> = Extract<Envelope, { type: T }>["data"];
const dataChecks: { [T in Envelope["type"]]: Check } = {
  run_status: objectOf<Data<"run_status">>({
    status: oneOf(["starting", "extracting", "running", "approved", "failed"]), engine: oneOf(["managed", "local", "replay"]),
  }),
  guests: objectOf<Data<"guests">>({ guests: arrayOf(guestC), constraints: constraintsC }),
  feed: objectOf<Data<"feed">>({
    id: str,
    kind: oneOf(["brief", "report", "clash", "followup", "ruling", "draft", "approve", "blocker", "revise", "approved", "final_call", "delivered", "note"]),
    phase: oneOf(["brief", "reports", "followup", "draft", "review", "revise", "approved", "deliver"]),
    from: oneOf(AGENTS),
    to: oneOf([...AGENTS, "all", null]),
    text: str,
    round: int(1),
    draft_version: int(0, MAX_DRAFTS),
  }),
  agent_status: objectOf<Data<"agent_status">>({ agent: oneOf(AGENTS), status: oneOf(["idle", "working", "done"]) }),
  plan: planC,
  pdf: objectOf<Data<"pdf">>({ status: oneOf(["building", "ready", "failed", "print_only"]), url: nullable(str), message: str }),
  error: objectOf<Data<"error">>({ message: str, fatal: bool }),
};

function isEnvelopeType(v: unknown): v is Envelope["type"] {
  return typeof v === "string" && v in dataChecks;
}

/** Validates the envelope shape; on success the value is an Envelope. */
function checkEnvelope(v: unknown, out: string[]): v is Envelope {
  const before = out.length;
  if (!isRecord(v)) {
    out.push(`envelope: expected object, got ${describe(v)}`);
    return false;
  }
  int(0)(v.seq, "seq", out);
  num(v.t, "t", out);
  if (!isEnvelopeType(v.type)) out.push(`type: unknown envelope type ${describe(v.type)}`);
  else dataChecks[v.type](v.data, "data", out);
  for (const k of Object.keys(v)) if (!["seq", "t", "type", "data"].includes(k)) out.push(`${k}: unexpected key`);
  return out.length === before;
}

// ---------- semantic checks on a typed Plan ----------

const near = (a: number, b: number) => Math.abs(a - b) <= 0.01;
const minutes = (hhmm: string) => {
  const [h = "0", m = "0"] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
};
const eur = (n: number) => `EUR ${n.toFixed(2)}`;

function checkKitchen(items: TimelineItem[], out: string[], warn: string[]) {
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1];
    const b = items[i];
    if (!a || !b) continue;
    const dayA = DAYS.indexOf(a.day);
    const dayB = DAYS.indexOf(b.day);
    if (dayB < dayA || (dayA === dayB && minutes(b.time) < minutes(a.time))) {
      out.push(`timeline: not sorted by day then time ("${a.day} ${a.time} ${a.task}" before "${b.day} ${b.time} ${b.task}")`);
    }
  }
  for (const day of DAYS) {
    const onDay = items.filter((x) => x.day === day);
    for (const resource of ["oven", "hob"] as const) {
      const slots = onDay.filter((x) => x.resource === resource);
      for (let i = 0; i < slots.length; i++) {
        for (let j = i + 1; j < slots.length; j++) {
          const a = slots[i];
          const b = slots[j];
          if (!a || !b) continue;
          const [s1, e1, s2, e2] = [minutes(a.time), minutes(a.time) + a.duration_min, minutes(b.time), minutes(b.time) + b.duration_min];
          if (s1 < e2 && s2 < e1) {
            out.push(`timeline: ${resource} double-booked on ${day}: "${a.time} ${a.task}" (${a.duration_min} min) overlaps "${b.time} ${b.task}" (${b.duration_min} min)`);
          }
        }
      }
    }
  }
  const dayOf = items.filter((x) => x.day === "day_of");
  const course = (re: RegExp) => dayOf.find((x) => x.category === "course" && re.test(x.task));
  const starter = course(/starter/i);
  const main = course(/\bmain/i);
  const ovens = dayOf.filter((x) => x.resource === "oven");
  if (!main || ovens.length === 0) {
    warn.push("timeline: no day_of main course or oven slot found; main-course timing rules not checked");
    return;
  }
  const served = minutes(main.time);
  const covering = ovens.find((x) => minutes(x.time) < served && served < minutes(x.time) + x.duration_min);
  if (covering) {
    out.push(`timeline: main served at ${main.time} while "${covering.task}" is still in the oven`);
    return;
  }
  const ends = ovens.map((x) => minutes(x.time) + x.duration_min).filter((e) => e <= served);
  if (ends.length === 0) {
    out.push(`timeline: main served at ${main.time} but no oven slot ends before it`);
    return;
  }
  const ovenOut = Math.max(...ends);
  if (served - ovenOut > 15) out.push(`timeline: main served ${served - ovenOut} min after leaving the oven (max 15)`);
  if (starter && minutes(starter.time) > ovenOut) {
    out.push(`timeline: starter at ${starter.time} is plated after the main leaves the oven`);
  }
  if (!starter) warn.push("timeline: no day_of starter course found; starter rule not checked");
}

function checkPlan(plan: Plan, out: string[], warn: string[]) {
  // draft and status consistency
  if (plan.status === "drafting" && plan.draft_version !== 0) out.push(`status "drafting" with draft_version ${plan.draft_version}`);
  if ((plan.status === "in_review" || plan.status === "revising") && plan.draft_version < 1) {
    out.push(`status "${plan.status}" with draft_version 0`);
  }
  if (plan.final_call && plan.status !== "approved") out.push(`final_call true while status is "${plan.status}"`);
  for (const k of SPECIALISTS) {
    const a = plan.approvals[k];
    if (a.draft_version > plan.draft_version) out.push(`approvals.${k}.draft_version ${a.draft_version} is ahead of draft_version ${plan.draft_version}`);
    if (a.status === "blocker" && a.limit === null) out.push(`approvals.${k}: blocker without a limit`);
    if (a.status === "overruled" && !plan.final_call) out.push(`approvals.${k}: "overruled" without a final call`);
  }
  for (const b of plan.blockers) {
    if (b.draft_version > plan.draft_version) out.push(`blockers: ${b.agent} on draft ${b.draft_version}, ahead of draft_version ${plan.draft_version}`);
  }

  // shopping totals
  const s = plan.shopping;
  const sum = s.items.reduce((acc, i) => acc + i.price, 0);
  if (!near(s.total, sum)) out.push(`shopping.total ${eur(s.total)} but items sum to ${eur(sum)}`);
  const perHead = plan.constraints.guest_count > 0 ? s.total / plan.constraints.guest_count : 0;
  if (!near(s.per_head, perHead)) out.push(`shopping.per_head ${eur(s.per_head)}, expected ${eur(perHead)}`);
  if (s.budget !== plan.constraints.budget_eur) out.push(`shopping.budget ${s.budget} but constraints.budget_eur ${plan.constraints.budget_eur}`);
  if (s.budget === null ? s.remaining !== null : s.remaining === null || !near(s.remaining, s.budget - s.total)) {
    out.push(`shopping.remaining ${s.remaining}, expected ${s.budget === null ? "null" : eur(s.budget - s.total)}`);
  }
  for (const i of s.items) {
    if (!near(i.price, i.qty * i.unit_price)) warn.push(`shopping: "${i.item}" price ${eur(i.price)} is not qty x unit_price (${eur(i.qty * i.unit_price)})`);
  }

  // seating
  const seats = plan.seating.seats;
  if (seats.length > 0) {
    if (seats.length !== plan.constraints.guest_count) out.push(`seating: ${seats.length} seats for guest_count ${plan.constraints.guest_count}`);
    const positions = seats.map((x) => x.position).sort((a, b) => a - b);
    if (positions.some((p, i) => p !== i)) out.push(`seating: positions are not 0..${seats.length - 1}`);
    const host = seats.find((x) => x.position === 0);
    if (host && host.guest !== "Host") out.push(`seating: position 0 is "${host.guest}", expected "Host"`);
  }

  // timeline order and kitchen hard rules
  if (plan.timeline.length > 0) checkKitchen(plan.timeline, out, warn);

  // shape rules that hold once approved
  if (plan.status === "approved") {
    const courses = plan.menu.map((m) => m.course).sort().join(",");
    if (courses !== "dessert,main,starter") out.push(`approved plan: menu courses are [${courses}], expected one starter, main and dessert`);
    const acts = plan.playlist.map((a) => a.act).sort().join(",");
    if (acts !== "arrival,dessert,mains") out.push(`approved plan: playlist acts are [${acts}], expected arrival, mains, dessert`);
    if (!plan.final_call) {
      for (const k of SPECIALISTS) {
        if (plan.approvals[k].status !== "approve") out.push(`approved plan without final call: ${k} is "${plan.approvals[k].status}"`);
      }
    }
  }
}

// ---------- main ----------

const root = join(import.meta.dir, "..");
const path = process.argv[2] ?? join(root, "fixtures/demo_run.jsonl");
const file = Bun.file(path);
if (!(await file.exists())) {
  console.error(`check-fixture: file not found: ${path}`);
  process.exit(1);
}
const lines = (await file.text()).split("\n");

const errors = new Map<string, number[]>();
const warnings = new Map<string, number[]>();
const add = (m: Map<string, number[]>, msg: string, line: number) => m.set(msg, [...(m.get(msg) ?? []), line]);

let count = 0;
let lastSeq = -1;
let lastT = -1;
let lastPlan: Plan | null = null;
let lastPlanLine = 0;
let lastPlanValid = true;
let plans = 0;
let maxDraft = 0;
const counts: Record<string, number> = {};
const feedIds = new Set<string>();

for (const [idx, raw] of lines.entries()) {
  const lineNo = idx + 1;
  if (raw.trim() === "") continue;
  count++;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    add(errors, `invalid JSON: ${e instanceof Error ? e.message : String(e)}`, lineNo);
    continue;
  }
  const env: unknown = parsed;
  const out: string[] = [];
  const valid = checkEnvelope(env, out);
  if (isRecord(env) && env.type === "plan") {
    lastPlanLine = lineNo;
    lastPlanValid = valid;
  }
  if (!valid) {
    const label = isRecord(env) ? ` [${String(env.type)}]` : "";
    for (const m of out) add(errors, `${m}${label}`, lineNo);
    continue;
  }
  counts[env.type] = (counts[env.type] ?? 0) + 1;
  if (env.seq <= lastSeq) add(errors, `seq ${env.seq} is not after previous seq ${lastSeq}`, lineNo);
  if (env.t < lastT) add(errors, `t ${env.t} goes backwards (previous ${lastT})`, lineNo);
  lastSeq = env.seq;
  lastT = env.t;

  const sem: string[] = [];
  const warn: string[] = [];
  if (env.type === "plan") {
    plans++;
    if (lastPlan && env.data.version <= lastPlan.version) sem.push(`plan version ${env.data.version} is not after ${lastPlan.version}`);
    checkPlan(env.data, sem, warn);
    maxDraft = Math.max(maxDraft, env.data.draft_version);
    lastPlan = env.data;
  } else if (env.type === "feed") {
    if (feedIds.has(env.data.id)) sem.push(`feed id "${env.data.id}" repeated`);
    feedIds.add(env.data.id);
  } else if (env.type === "guests") {
    const { guests, constraints } = env.data;
    const hosts = guests.filter((g) => g.is_host);
    if (hosts.length !== 1 || hosts[0]?.name !== "Host") sem.push(`guests: expected exactly one host named "Host"`);
    if (guests.length !== constraints.guest_count) sem.push(`guests: ${guests.length} guests but guest_count ${constraints.guest_count}`);
  }
  for (const m of sem) add(errors, `${m} [${env.type}]`, lineNo);
  for (const m of warn) add(warnings, m, lineNo);
}

if (count === 0) add(errors, "file has no envelopes", 0);
const finalPlan = lastPlan;
if (lastPlanLine === 0) add(errors, "no plan snapshot in the run", 0);
else if (!lastPlanValid) add(errors, `last plan snapshot (line ${lastPlanLine}) failed validation, so "approved" cannot be confirmed`, 0);
else if (finalPlan === null) add(errors, "no valid plan snapshot in the run", 0);
else if (finalPlan.status !== "approved") add(errors, `last plan status is "${finalPlan.status}", expected "approved"`, 0);

const lineList = (ls: number[]) => {
  const shown = ls.slice(0, 5).join(", ");
  return ls.length > 5 ? `lines ${shown} (+${ls.length - 5} more)` : ls.length === 1 ? `line ${shown}` : `lines ${shown}`;
};
const rel = relative(process.cwd(), path);
const name = rel === "" || rel.startsWith("..") ? path : rel;
for (const [msg, ls] of warnings) console.warn(`warn  ${lineList(ls)}: ${msg}`);
if (errors.size > 0) {
  for (const [msg, ls] of errors) console.error(`FAIL  ${ls[0] === 0 ? "run" : lineList(ls)}: ${msg}`);
  console.error(`\ncheck-fixture: ${name}: ${errors.size} distinct problem(s) in ${count} envelopes`);
  process.exit(1);
}

const summary = Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(", ");
const shop = finalPlan?.shopping;
console.log(`check-fixture: ${name}: OK`);
console.log(`  ${count} envelopes (${summary}), ${plans} plan snapshots, ${maxDraft} draft(s)`);
if (shop) {
  console.log(`  final: status ${finalPlan?.status}, total ${eur(shop.total)}, per head ${eur(shop.per_head)}, ` +
    `budget ${shop.budget === null ? "none" : eur(shop.budget)}, remaining ${shop.remaining === null ? "n/a" : eur(shop.remaining)}`);
}
