// Assembles the Plan from the latest slice per agent, tracks drafts, approvals and blockers.
import {
  MAX_DRAFTS,
  SPECIALISTS,
  emptyPlan,
  type Constraints,
  type Course,
  type Guest,
  type Icebreaker,
  type Limit,
  type MenuItem,
  type Plan,
  type PlaylistAct,
  type Seat,
  type ShoppingItem,
  type SpecialistKey,
  type Theme,
  type TimelineItem,
  type Topic,
  type Veto,
  type WinePairing,
} from "./shared/contracts";
import type { PlanBuilderApi } from "./engines/types";

// ---------- Guards (shared; other packages may import these) ----------

export const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
export const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
export const isStr = (x: unknown): x is string => typeof x === "string";
export const isStrArray = (x: unknown): x is string[] => Array.isArray(x) && x.every(isStr);
const oneOf = <T extends string>(opts: readonly T[]) => (x: unknown): x is T => isStr(x) && (opts as readonly string[]).includes(x);
export const isLimit = oneOf<Limit>(["allergy", "budget", "oven", "tension"]);
export const isSpecialist = oneOf<SpecialistKey>(SPECIALISTS);
const isCourse = oneOf<Course>(["starter", "main", "dessert"]);
const isDay = oneOf<TimelineItem["day"]>(["day_before", "day_of"]);
const isCategory = oneOf<TimelineItem["category"]>(["shopping", "prep", "setup", "cooking", "guests", "course", "entertainment", "wind_down"]);
const isResource = oneOf<TimelineItem["resource"]>(["oven", "hob", "fridge", "table", "none"]);
const isAct = oneOf<PlaylistAct["act"]>(["arrival", "mains", "dessert"]);

const str = (x: unknown, d = ""): string => (isStr(x) ? x : d);
const num = (x: unknown, d = 0): number => (isNum(x) ? x : d);
const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter(isStr) : []);
const round2 = (n: number): number => Math.round(n * 100) / 100;

// Normalizers: required fields checked, optional ones defaulted. null means "drop this item".
type Norm<T> = (x: unknown) => T | null;

const menuItem: Norm<MenuItem> = (x) =>
  isRecord(x) && isCourse(x.course) && isStr(x.dish)
    ? {
        course: x.course, dish: x.dish, description: str(x.description), key_ingredients: strs(x.key_ingredients),
        difficulty: Math.min(5, Math.max(1, Math.round(num(x.difficulty, 3)))), prep_ahead: str(x.prep_ahead), dietary_tags: strs(x.dietary_tags),
      }
    : null;
const veto: Norm<Veto> = (x) => (isRecord(x) && isStr(x.target) ? { target: x.target, reason: str(x.reason), resolved: x.resolved === true } : null);
const wine: Norm<WinePairing> = (x) =>
  isRecord(x) && isCourse(x.course) && isStr(x.wine)
    ? { course: x.course, wine: x.wine, bottles: num(x.bottles), price_per_bottle: num(x.price_per_bottle), non_alcoholic: str(x.non_alcoholic) }
    : null;
const seat: Norm<Seat> = (x) => (isRecord(x) && isNum(x.position) && isStr(x.guest) ? { position: x.position, guest: x.guest, reason: str(x.reason) } : null);
const topic: Norm<Topic> = (x) => (isRecord(x) ? { opener: str(x.opener), ask: strs(x.ask), avoid: strs(x.avoid) } : null);
const icebreaker: Norm<Icebreaker> = (x) => {
  if (!isRecord(x) || !isStrArray(x.pair) || x.pair.length !== 2 || !isStr(x.prompt)) return null;
  const [a = "", b = ""] = x.pair;
  return { pair: [a, b], prompt: x.prompt };
};
const timelineItem: Norm<TimelineItem> = (x) =>
  isRecord(x) && isDay(x.day) && isStr(x.time) && /^\d{1,2}:\d{2}$/.test(x.time) && isCategory(x.category) && isStr(x.task)
    ? {
        day: x.day, time: x.time.padStart(5, "0"), category: x.category, task: x.task, resource: isResource(x.resource) ? x.resource : "none",
        duration_min: num(x.duration_min), alarm: x.alarm === true, coach: str(x.coach),
      }
    : null;
const shoppingItem: Norm<ShoppingItem> = (x) =>
  isRecord(x) && isStr(x.item) && isNum(x.qty)
    ? {
        item: x.item, qty: x.qty, unit: str(x.unit), aisle: str(x.aisle, "Other"), store: str(x.store), unit_price: num(x.unit_price),
        price: round2(num(x.price, x.qty * num(x.unit_price))), in_price_table: x.in_price_table === true,
      }
    : null;
const act: Norm<PlaylistAct> = (x) =>
  isRecord(x) && isAct(x.act)
    ? {
        act: x.act, title: str(x.title), genre: str(x.genre), lighting: str(x.lighting),
        tracks: Array.isArray(x.tracks) ? x.tracks.filter(isRecord).map((t) => ({ title: str(t.title), artist: str(t.artist) })) : [],
      }
    : null;
const theme: Norm<Theme> = (x) =>
  isRecord(x) && isStr(x.name)
    ? {
        name: x.name, tagline: str(x.tagline),
        roles: Array.isArray(x.roles) ? x.roles.filter(isRecord).filter((r) => isStr(r.guest)).map((r) => ({ guest: str(r.guest), role: str(r.role), hint: str(r.hint) })) : [],
      }
    : null;

/** Keeps valid items, reports dropped ones. Returns null (and a problem) when `x` is not an array. */
function list<T>(x: unknown, norm: Norm<T>, label: string, problems: string[]): T[] | null {
  if (!Array.isArray(x)) {
    problems.push(`${label}: missing or not a list`);
    return null;
  }
  const out: T[] = [];
  for (const item of x) {
    const v = norm(item);
    if (v) out.push(v);
  }
  if (out.length < x.length) problems.push(`${label}: dropped ${x.length - out.length} malformed item(s)`);
  return out;
}

const timeKey = (t: TimelineItem): string => `${t.day === "day_before" ? 0 : 1}${t.time}`;
const addMin = (hhmm: string, min: number): string => {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  const total = (h * 60 + m + min) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};
const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(2));
const FLAG_WORDS = /butter|pastry|cream|cheese|milk|yog|egg|honey|gelatin|stock|broth|anchov|fish|nut|almond|peanut|pistach|hazel|flour|bread|pasta|wine|beef|pork|chicken|lamb|bacon|ham|sesame|soy|shrimp|prawn/i;

// ---------- PlanBuilder ----------

export class PlanBuilder implements PlanBuilderApi {
  private plan: Plan;
  private guests: Guest[] = [];

  constructor(constraints: Constraints, guests: Guest[] = []) {
    this.plan = emptyPlan(constraints);
    this.guests = guests;
  }

  setConstraints(c: Constraints): void {
    this.plan.constraints = { ...c };
    this.recompute();
    this.plan.version++;
  }

  setGuests(g: Guest[]): void {
    this.guests = g;
  }

  apply(agent: SpecialistKey, slice: unknown): string[] {
    const p: string[] = [];
    if (!isRecord(slice)) return [`${agent}: slice is not an object`];
    const plan = this.plan;
    const set = <T>(v: T | null, write: (v: T) => void): void => {
      if (v !== null) write(v);
    };
    switch (agent) {
      case "chef":
        set(list(slice.menu, menuItem, "chef.menu", p), (v) => (plan.menu = v));
        set(list(slice.vetoes, veto, "chef.vetoes", p), (v) => (plan.vetoes = v));
        set(list(slice.wine, wine, "chef.wine", p), (v) => (plan.wine = v));
        break;
      case "seating": {
        const seats = list(isRecord(slice.seating) ? slice.seating.seats : undefined, seat, "seating.seats", p);
        set(seats, (v) => (plan.seating = { seats: [...v].sort((a, b) => a.position - b.position) }));
        if (isRecord(slice.topics)) {
          const topics: Record<string, Topic> = {};
          for (const [name, t] of Object.entries(slice.topics)) {
            const v = topic(t);
            if (v) topics[name] = v;
          }
          plan.topics = topics;
        } else p.push("seating.topics: missing or not an object");
        set(list(slice.icebreakers, icebreaker, "seating.icebreakers", p), (v) => (plan.icebreakers = v));
        break;
      }
      case "scheduler":
        set(list(slice.timeline, timelineItem, "scheduler.timeline", p), (v) => (plan.timeline = [...v].sort((a, b) => timeKey(a).localeCompare(timeKey(b)))));
        break;
      case "budget": {
        const shop = isRecord(slice.shopping) ? slice.shopping : slice;
        set(list(shop.items, shoppingItem, "budget.shopping.items", p), (v) => (plan.shopping.items = v));
        break;
      }
      case "entertainment":
        set(list(slice.playlist, act, "entertainment.playlist", p), (v) => (plan.playlist = v));
        if (slice.theme === null) plan.theme = null;
        else if (slice.theme !== undefined) {
          const t = theme(slice.theme);
          if (t) plan.theme = t;
          else p.push("entertainment.theme: malformed");
        }
        break;
    }
    this.recompute();
    plan.version++;
    return p;
  }

  /** Returns the new draft version, or the current one unchanged when MAX_DRAFTS is reached (refused). */
  startDraft(): number {
    const plan = this.plan;
    if (plan.draft_version >= MAX_DRAFTS) return plan.draft_version;
    plan.draft_version++;
    for (const k of SPECIALISTS) plan.approvals[k] = { status: "pending", reason: "", limit: null, draft_version: plan.draft_version };
    plan.status = "in_review";
    plan.version++;
    return plan.draft_version;
  }

  /** A blocker without one of the four limits is ignored and counts as approve. */
  verdict(agent: SpecialistKey, verdict: "approve" | "blocker", reason = "", limit: Limit | null = null): void {
    const plan = this.plan;
    const dv = plan.draft_version;
    if (verdict === "blocker" && isLimit(limit)) {
      plan.approvals[agent] = { status: "blocker", reason, limit, draft_version: dv };
      plan.blockers = plan.blockers.filter((b) => !(b.agent === agent && b.draft_version === dv));
      plan.blockers.push({ agent, reason, limit, draft_version: dv, resolved: false });
    } else {
      plan.approvals[agent] = { status: "approve", reason, limit: null, draft_version: dv };
      for (const b of plan.blockers) if (b.agent === agent) b.resolved = true;
    }
    plan.version++;
  }

  revising(): void {
    this.plan.status = "revising";
    this.plan.version++;
  }

  finalize(rulings: string[], toast: string, memoryNotes: string[], finalCall: boolean): void {
    const plan = this.plan;
    Object.assign(plan, { rulings: [...rulings], toast, memory_notes: [...memoryNotes], status: "approved", final_call: finalCall });
    if (finalCall) {
      for (const k of SPECIALISTS) {
        const open = plan.blockers.find((b) => b.agent === k && !b.resolved);
        if (plan.approvals[k].status === "blocker" || open) {
          const a = plan.approvals[k];
          plan.approvals[k] = { ...a, status: "overruled", reason: a.reason || open?.reason || "", limit: a.limit ?? open?.limit ?? null };
        }
      }
    }
    plan.version++;
  }

  draftCard(): string {
    const plan = this.plan;
    const diets = this.guests
      .filter((g) => g.diet.length || g.allergies.length)
      .map((g) => `${g.name} (${[...g.diet, ...g.allergies.map((a) => `${a} allergy`)].join(", ")})`);
    const pairs = new Set<string>();
    for (const g of this.guests) for (const t of g.tensions) pairs.add([g.name, t].sort().join(" x "));
    const guestBits = [...diets, ...[...pairs].map((p) => `${p} (tension)`)];
    const day = plan.timeline;
    const kitchen = day
      .filter((t) => t.resource === "oven" || t.resource === "hob")
      .map((t) => `${t.day === "day_before" ? "(day before) " : ""}${t.time}-${addMin(t.time, t.duration_min)} ${t.resource} ${t.task}`);
    const keyTimes = day.filter((t) => t.day === "day_of" && (t.category === "guests" || t.category === "course")).map((t) => `${t.task} ${t.time}`);
    const s = plan.shopping;
    const flags = s.items.filter((i) => FLAG_WORDS.test(i.item)).map((i) => `${i.item} (${fmt(i.qty)} ${i.unit})`.replace(" )", ")"));
    const or = (xs: string[], sep = "; "): string => (xs.length ? xs.join(sep) : "none yet");
    return [
      `DRAFT v${plan.draft_version} - reply "approve" or "blocker: <reason>". Only allergies, budget, oven time and known tensions can block. Taste never blocks.`,
      `GUESTS: ${guestBits.length ? guestBits.join("; ") : "no restrictions or tensions"}`,
      `MENU: ${or(plan.menu.map((m) => `${m.course} ${m.dish} [${m.key_ingredients.join(", ")}]`))}`,
      `DRINKS: ${or(plan.wine.map((w) => `${w.course}: ${w.wine} x${w.bottles}${w.non_alcoholic ? `, ${w.non_alcoholic}` : ""}`))}`,
      `BUDGET: EUR ${fmt(s.total)}${s.budget === null ? " (no budget given)" : ` of ${fmt(s.budget)}`}`,
      `OVEN/HOB: ${or(kitchen)}`,
      `KEY TIMES: ${or(keyTimes, ", ")}`,
      `SEATING (clockwise): ${or(plan.seating.seats.map((x) => x.guest), ", ")}`,
      `SHOPPING FLAGS: ${or(flags, ", ")}`,
    ].join("\n");
  }

  snapshot(): Plan {
    return structuredClone(this.plan);
  }

  private recompute(): void {
    const s = this.plan.shopping;
    const c = this.plan.constraints;
    s.total = round2(s.items.reduce((sum, i) => sum + i.price, 0));
    s.per_head = c.guest_count > 0 ? round2(s.total / c.guest_count) : 0;
    s.budget = c.budget_eur;
    s.remaining = c.budget_eur === null ? null : round2(c.budget_eur - s.total);
  }
}
