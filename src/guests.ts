// Free-text brief -> Guest[] + Constraints (build-plan.md section 2), plus the small LLM helpers WP4 shares.
import Anthropic from "@anthropic-ai/sdk";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import type { Constraints, Guest, GuestsData } from "./shared/contracts";

/** The slice of the SDK client WP4 uses, so tests can inject a fake. `new Anthropic()` satisfies it. */
export interface LlmClient {
  messages: {
    create(
      body: MessageCreateParamsNonStreaming,
      options?: { timeout?: number; signal?: AbortSignal },
    ): PromiseLike<{ content: ReadonlyArray<{ type: string; text?: string }>; stop_reason?: string | null }>;
  };
}

export const SPECIALIST_MODEL = process.env.MODEL_SPECIALIST ?? "claude-sonnet-5-5";

/** Sonnet 5.5 can switch thinking off (fast, and short max_tokens are not eaten by reasoning); other models run adaptive at low effort. */
export function thinkingFor(model: string): Pick<MessageCreateParamsNonStreaming, "thinking" | "output_config"> {
  return model.startsWith("claude-sonnet-5-5") ? { thinking: { type: "between_tools" } } : { output_config: { effort: "low" } };
}

/** Thrown when a reply stops at max_tokens; carries the partial text. */
export class CutOffError extends Error {
  constructor(readonly partial: string) {
    super("reply was cut off at max_tokens");
  }
}

/** One call with a hard wall-clock timeout. Returns the joined text blocks, or throws (CutOffError on max_tokens). */
export async function callText(client: LlmClient, body: MessageCreateParamsNonStreaming, timeoutMs: number): Promise<string> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error(`timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
  });
  try {
    const res = await Promise.race([client.messages.create(body, { timeout: timeoutMs, signal: ctrl.signal }), timeout]);
    if (res.stop_reason === "refusal") throw new Error("model declined the request");
    const text = res.content.map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
    if (res.stop_reason === "max_tokens") throw new CutOffError(text);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

const strArr = { type: "array", items: { type: "string" } };
const GUESTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["guests", "constraints"],
  properties: {
    guests: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "diet", "allergies", "vibe", "tensions", "bonds", "notes", "is_host"],
        properties: { name: { type: "string" }, diet: strArr, allergies: strArr, vibe: { type: "string" }, tensions: strArr, bonds: strArr, notes: { type: "string" }, is_host: { type: "boolean" } },
      },
    },
    constraints: {
      type: "object",
      additionalProperties: false,
      required: ["guest_count", "budget_eur", "ovens", "cook_skill", "day", "arrival_time"],
      properties: {
        guest_count: { type: "integer" },
        budget_eur: { anyOf: [{ type: "number" }, { type: "null" }] },
        ovens: { type: "integer" },
        cook_skill: { type: "string" },
        day: { type: "string" },
        arrival_time: { type: "string" },
      },
    },
  },
};

const SYSTEM = `You extract dinner-party guests and constraints from a host's free-text brief.
- One entry per named guest, plus the host as {"name": "Host", "is_host": true}. Never invent names.
- People mentioned by role but not by name ("my boss", "my sister") are guests too: use the role, capitalized, as the name ("Boss", "Sister"). Number people who share a role ("Sister 1", "Sister 2"). Leave out only people the brief does not mention at all.
- diet: e.g. "vegan", "vegetarian", "halal", "no pork". allergies: e.g. "peanuts". vibe: a few words. notes: sensitive facts, short.
- tensions / bonds: names of other guests this guest clashes with / is close to. Use "Host" for the host.
- guest_count includes the host; use the number the brief states if it is larger than the names given.
- budget_eur: total budget in euros, or null if none is given. ovens: default 1. cook_skill: default "average".
- day: default "Saturday". arrival_time: "HH:MM" 24h, default "19:00".`;

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown, d = ""): string => (typeof v === "string" ? v.trim() : d);
export const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : []);
const MAX_GUESTS = 30;

/** Guards, defaults, exactly one "Host", padding with "Guest N" placeholders. Works on any input, including garbage. */
export function normalizeGuests(raw: unknown, brief = ""): GuestsData {
  const r = isObj(raw) ? raw : {};
  const c = isObj(r.constraints) ? r.constraints : {};
  const seen = new Set<string>();
  const guests: Guest[] = [];
  let hostAlias: string | null = null;
  for (const g of Array.isArray(r.guests) ? r.guests : []) {
    if (!isObj(g) || guests.length >= MAX_GUESTS) continue;
    let name = str(g.name);
    const isHost = g.is_host === true || name.toLowerCase() === "host";
    if (isHost) {
      if (seen.has("Host")) continue;
      if (name && name !== "Host") hostAlias = name;
      name = "Host";
    }
    if (!name) continue;
    // A repeated name is a second person (two guests called "Sister"), not a duplicate: number it.
    for (let n = 2, base = name; seen.has(name); n++) name = `${base} ${n}`;
    seen.add(name);
    guests.push({ name, diet: strs(g.diet), allergies: strs(g.allergies), vibe: str(g.vibe), tensions: strs(g.tensions), bonds: strs(g.bonds), notes: str(g.notes), is_host: isHost });
  }
  if (hostAlias) for (const g of guests) for (const k of ["tensions", "bonds"] as const) g[k] = g[k].map((n) => (n === hostAlias ? "Host" : n));
  if (!seen.has("Host")) guests.unshift({ name: "Host", diet: [], allergies: [], vibe: "hosting", tensions: [], bonds: [], notes: "", is_host: true });
  else guests.sort((a, b) => Number(b.is_host) - Number(a.is_host));

  const statedCount = typeof c.guest_count === "number" && Number.isFinite(c.guest_count) ? Math.round(c.guest_count) : countFromBrief(brief);
  const guest_count = Math.min(MAX_GUESTS, Math.max(guests.length, statedCount));
  for (let n = guests.length + 1; guests.length < guest_count; n++) {
    const name = `Guest ${n}`;
    if (!seen.has(name)) guests.push({ name, diet: [], allergies: [], vibe: "", tensions: [], bonds: [], notes: "", is_host: false });
    seen.add(name);
  }
  const budget = typeof c.budget_eur === "number" && Number.isFinite(c.budget_eur) && c.budget_eur > 0 ? c.budget_eur : null;
  const arrival = str(c.arrival_time);
  const constraints: Constraints = {
    guest_count: guests.length,
    budget_eur: budget,
    ovens: typeof c.ovens === "number" && c.ovens >= 1 ? Math.round(c.ovens) : 1,
    cook_skill: str(c.cook_skill) || "average",
    day: str(c.day) || "Saturday",
    arrival_time: /^([01]\d|2[0-3]):[0-5]\d$/.test(arrival) ? arrival : "19:00",
  };
  return { guests, constraints };
}

function countFromBrief(brief: string): number {
  const m = /(\d{1,2})\s*(?:guests|people|of us|persons|friends)/i.exec(brief);
  return m ? Number(m[1]) : 0;
}

/** Never throws: on any model or parse failure it returns the defaults (host only, or padded from a count in the brief). */
export async function extractGuests(brief: string, client: LlmClient = new Anthropic()): Promise<GuestsData> {
  const t = thinkingFor(SPECIALIST_MODEL);
  try {
    const text = await callText(
      client,
      {
        model: SPECIALIST_MODEL,
        max_tokens: 3000,
        ...t,
        output_config: { ...t.output_config, format: { type: "json_schema", schema: GUESTS_SCHEMA } },
        system: SYSTEM,
        messages: [{ role: "user", content: brief }],
      },
      45_000,
    );
    return normalizeGuests(JSON.parse(text), brief);
  } catch (err) {
    console.error(`extractGuests failed, using defaults: ${err instanceof Error ? err.message : String(err)}`);
    return normalizeGuests(null, brief);
  }
}
