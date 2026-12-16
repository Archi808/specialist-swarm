import { describe, expect, test } from "bun:test";
import { MAX_DRAFTS, SPECIALISTS, emptyPlan, type AgentKey, type Constraints, type Guest, type Plan, type PriceItem } from "../src/shared/contracts";
import type { PlanBuilderApi, RunHandle } from "../src/engines/types";
import {
  MAITRE,
  MAITRE_LOCAL_SYSTEM,
  NAME_TO_KEY,
  SPECIALIST_SPECS,
  deliverMessage,
  openingMessage,
  type MaitreDecision,
} from "../src/roster";

// Local copy of the section 2 parse rule: SAY by prefix, JSON from the first "{" to the last "}".
function parseReply(text: string): { say: string; json: unknown | null } {
  const line = text.split("\n").find((l) => l.startsWith("SAY:")) ?? "";
  const say = line.slice(4).trim();
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a < 0 || b <= a) return { say, json: null };
  try {
    return { say, json: JSON.parse(text.slice(a, b + 1)) };
  } catch {
    return { say, json: null };
  }
}

/** Every example in a specialist prompt: a line starting "SAY:" plus the line after it. */
function examples(system: string): string[] {
  const lines = system.split("\n");
  const out: string[] = [];
  lines.forEach((l, i) => {
    if (l.startsWith("SAY:")) out.push(`${l}\n${lines[i + 1] ?? ""}`);
  });
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const words = (s: string): number => s.split(/\s+/).filter(Boolean).length;

const OWNERSHIP: Record<AgentKey, (keyof Plan)[]> = {
  chef: ["menu", "vetoes", "wine"],
  seating: ["seating", "topics", "icebreakers"],
  scheduler: ["timeline"],
  budget: ["shopping"],
  entertainment: ["playlist", "theme"],
  maitre: ["rulings", "toast", "memory_notes", "status", "final_call"],
};

describe("roster", () => {
  test("five specialists in SPECIALISTS order plus the maitre d', exact names", () => {
    expect(SPECIALIST_SPECS.map((s) => s.key)).toEqual([...SPECIALISTS]);
    expect(SPECIALIST_SPECS.map((s) => s.name)).toEqual(["Chef", "Seating", "Scheduler", "Budget", "Entertainment"]);
    expect(MAITRE.key).toBe("maitre");
    expect(MAITRE.name).toBe("Maitre d'");
  });

  test("every owns matches the ownership table", () => {
    for (const spec of [...SPECIALIST_SPECS, MAITRE]) expect(spec.owns).toEqual(OWNERSHIP[spec.key]);
  });

  test("maitre d' tools and skills", () => {
    expect(MAITRE.tools).toEqual([
      { type: "agent_toolset_20260401", configs: [{ name: "web_search", enabled: false }, { name: "web_fetch", enabled: false }] },
    ]);
    expect(MAITRE.skills).toEqual([{ type: "anthropic", skill_id: "pdf" }]);
  });

  test("every specialist example parses, has slice xor verdict, owned keys only, SAY <= 35 words", () => {
    for (const spec of SPECIALIST_SPECS) {
      const ex = examples(spec.system);
      expect(ex.length).toBeGreaterThanOrEqual(2);
      let reports = 0;
      let verdicts = 0;
      for (const text of ex) {
        const { say, json } = parseReply(text);
        expect(say.length).toBeGreaterThan(0);
        expect(words(say)).toBeLessThanOrEqual(35);
        if (!isRecord(json)) throw new Error(`${spec.key}: example JSON does not parse:\n${text}`);
        expect("slice" in json && "verdict" in json).toBe(false);
        if ("slice" in json) {
          reports++;
          const slice = json.slice;
          if (!isRecord(slice)) throw new Error(`${spec.key}: slice is not an object`);
          expect(Object.keys(slice).sort()).toEqual([...OWNERSHIP[spec.key]].sort());
        } else {
          verdicts++;
          expect(["approve", "blocker"]).toContain(String(json.verdict));
          if (json.verdict === "blocker") {
            expect(["allergy", "budget", "oven", "tension"]).toContain(String(json.limit));
            expect(typeof json.reason).toBe("string");
          }
        }
      }
      expect(reports).toBeGreaterThanOrEqual(1);
      expect(verdicts).toBeGreaterThanOrEqual(1);
    }
  });

  test("budget example prices equal qty x unit_price", () => {
    const budget = SPECIALIST_SPECS.find((s) => s.key === "budget");
    const ex = examples(budget?.system ?? "").map(parseReply).find((r) => isRecord(r.json) && "slice" in r.json);
    const slice = isRecord(ex?.json) ? ex.json.slice : null;
    const items = isRecord(slice) && isRecord(slice.shopping) ? slice.shopping.items : null;
    if (!Array.isArray(items)) throw new Error("no budget items");
    for (const it of items) {
      if (!isRecord(it)) throw new Error("bad item");
      expect(Math.round(Number(it.qty) * Number(it.unit_price) * 100) / 100).toBe(Number(it.price));
    }
  });

  test("maitre d' example JSON parses (managed final line and local decision)", () => {
    const finalLine = MAITRE.system.split("\n").find((l) => l.startsWith('{"rulings"'));
    const final: unknown = JSON.parse(finalLine ?? "null");
    if (!isRecord(final)) throw new Error("no final JSON example");
    expect(Object.keys(final).sort()).toEqual(["memory_notes", "rulings", "toast"]);

    const decisionLine = MAITRE_LOCAL_SYSTEM.split("\n").findLast((l) => l.startsWith('{"say"'));
    const decision: unknown = JSON.parse(decisionLine ?? "null");
    if (!isRecord(decision)) throw new Error("no local decision example");
    const keys: (keyof MaitreDecision)[] = ["say", "clashes", "rulings", "followups", "action", "toast", "memory_notes"];
    expect(Object.keys(decision).sort()).toEqual([...keys].sort());
    expect(["followup", "draft", "final"]).toContain(String(decision.action));
    expect(words(String(decision.say))).toBeLessThanOrEqual(35);
  });

  test("no prompt lets agents talk to each other", () => {
    const talk = /\b(send|forward|message|ask|tell|contact|reply to)\s+(a\s+message\s+to\s+)?(the\s+)?(chef|seating|scheduler|budget|entertainment)\b/i;
    for (const spec of SPECIALIST_SPECS) {
      expect(spec.system).toContain("You never see, address or message another specialist");
      expect(spec.system).toContain("every reply goes back only to the Maitre d'");
      expect(spec.system).not.toMatch(talk);
    }
    expect(MAITRE.system).toContain("Never forward one agent's words to another");
    expect(MAITRE_LOCAL_SYSTEM).toContain("Never forward one agent's words to another");
  });

  test("maitre d' managed prompt has the protocol pieces", () => {
    const s = MAITRE.system;
    for (const tag of ["[BRIEF]", "[CLASH]", "[RULING]", "[DRAFT v1]", "[REVISE]", "[APPROVED]", "[FINAL]", "[DELIVERED]"]) expect(s).toContain(tag);
    expect(s).toContain(`**Maximum ${MAX_DRAFTS} drafts.** If draft ${MAX_DRAFTS} is still blocked`);
    expect(s).toContain("**in one step, in parallel**");
    expect(s).toContain("Brief all five in ONE step in parallel");
    expect(s).toContain('Every message to a specialist starts with "SAY:');
    expect(s).toContain("Do not touch any tool, file or skill before a message starting \"DELIVER:\"");
    expect(s).toContain("/mnt/session/outputs/party-plan.pdf");
    expect(s).toContain("SEATING (clockwise):");
    expect(s).toContain("Write a tagged line only for a real event");
    expect(s).toContain("Never narrate waiting or progress");
    expect(MAITRE_LOCAL_SYSTEM).toContain(`Maximum ${MAX_DRAFTS} drafts`);
  });

  test("specialist review lenses and shared rules present", () => {
    for (const spec of SPECIALIST_SPECS) {
      expect(spec.reviewLens.length).toBeGreaterThan(0);
      expect(spec.system).toContain(spec.reviewLens);
      expect(spec.system).toContain("Taste, style and preference never block");
      expect(spec.system).toContain("never a diff");
    }
  });

  test("sample guest names never appear in prompts", () => {
    for (const s of [...SPECIALIST_SPECS.map((x) => x.system), MAITRE.system, MAITRE_LOCAL_SYSTEM]) {
      for (const name of ["Emily", "Mike", "Brian", "Jess", "Greg", "Lauren"]) expect(s).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  test("NAME_TO_KEY tolerates case, accents and spacing", () => {
    expect(NAME_TO_KEY["Maitre d'"]).toBe("maitre");
    expect(NAME_TO_KEY["maître d'"]).toBe("maitre");
    expect(NAME_TO_KEY["MAITRE_D"]).toBe("maitre");
    expect(NAME_TO_KEY[" Chef "]).toBe("chef");
    expect(NAME_TO_KEY["ENTERTAINMENT"]).toBe("entertainment");
    expect(NAME_TO_KEY["sched uler"]).toBe("scheduler");
    expect(NAME_TO_KEY["budget"]).toBe("budget");
    expect(NAME_TO_KEY["Sommelier"]).toBeUndefined();
    expect("seating" in NAME_TO_KEY).toBe(true);
    expect(Object.keys(NAME_TO_KEY)).toEqual(["Maitre d'", "Chef", "Seating", "Scheduler", "Budget", "Entertainment"]);
  });

  test("model ids come from env with defaults; import needs no key or network", () => {
    const script = `import { MAITRE, SPECIALIST_SPECS } from "./src/roster.ts"; console.log(JSON.stringify([MAITRE.model, ...new Set(SPECIALIST_SPECS.map((s) => s.model))]));`;
    const run = (env: Record<string, string>): unknown => {
      const base: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !["ANTHROPIC_API_KEY", "MODEL_MAITRE", "MODEL_SPECIALIST"].includes(k)) base[k] = v;
      const p = Bun.spawnSync(["bun", "-e", script], { env: { ...base, ...env }, cwd: `${import.meta.dir}/..` });
      return JSON.parse(p.stdout.toString());
    };
    expect(run({})).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(run({ MODEL_MAITRE: "m1", MODEL_SPECIALIST: "m2" })).toEqual(["m1", "m2"]);
  });
});

describe("messages", () => {
  const constraints: Constraints = { guest_count: 3, budget_eur: null, ovens: 1, cook_skill: "good", day: "Friday", arrival_time: "19:00" };
  const guests: Guest[] = [
    { name: "Host", diet: [], allergies: [], vibe: "", tensions: [], bonds: [], notes: "", is_host: true },
    { name: "Zed", diet: ["vegan"], allergies: ["peanuts"], vibe: "shy", tensions: [], bonds: [], notes: "", is_host: false },
  ];
  const prices: PriceItem[] = [
    { item: "Lemons", unit: "each", unit_price: 0.4, aisle: "Produce", store: "Supermarket" },
    { item: "Red wine", unit: "bottle", unit_price: 9, aisle: "Drinks", store: "Wine shop" },
  ];
  const plan = emptyPlan(constraints);
  const run = (theme: string | null): RunHandle => ({
    id: "r_test",
    brief: "  Dinner for three on Friday.  ",
    theme,
    memory: [],
    prices,
    guests,
    constraints,
    plan: {} as PlanBuilderApi,
    emit: () => {},
    feed: () => {},
    setPdf: () => {},
  });

  test("openingMessage carries brief, guests, constraints, memory, theme and a compact price table", () => {
    const m = openingMessage(run(null));
    expect(m).toContain("Dinner for three on Friday.");
    expect(m).toContain(JSON.stringify(guests[1]));
    expect(m).toContain(JSON.stringify(constraints));
    expect(m).toContain("PARTY MEMORY (previous dinners, JSON):\nnone");
    expect(m).toContain("THEME: none");
    expect(m).toContain("Lemons | each | 0.40 | Produce | Supermarket");
    expect(m).toContain("Red wine | bottle | 9.00 | Drinks | Wine shop");
    expect(openingMessage(run("1920s Paris"))).toContain("THEME: 1920s Paris");
    const block = m.slice(m.indexOf("GUESTS"), m.indexOf("CONSTRAINTS"));
    const parsed: unknown = JSON.parse(block.slice(block.indexOf("["), block.lastIndexOf("]") + 1));
    expect(parsed).toEqual(guests);
  });

  test("deliverMessage starts with DELIVER: and carries the final plan JSON", () => {
    const m = deliverMessage(plan, guests);
    expect(m.startsWith("DELIVER:")).toBe(true);
    expect(m).toContain(JSON.stringify(plan));
    expect(m).toContain(JSON.stringify(guests));
  });
});
