import { describe, expect, test } from "bun:test";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { LocalEngine } from "../src/engines/local";
import { CutOffError, callText, extractGuests, normalizeGuests, type LlmClient } from "../src/guests";
import { cannedFix, fix } from "../src/live";
import { PlanBuilder } from "../src/planBuilder";
import { MAITRE_LOCAL_SYSTEM, SPECIALIST_SPECS } from "../src/roster";
import type { RunHandle } from "../src/engines/types";
import type { AgentKey, Constraints, Envelope, FeedEvent, Guest, Plan } from "../src/shared/contracts";

// ---------- Fake client ----------

type Who = AgentKey | "extract";
interface Call { who: Who; last: string; history: number }
type Script = (who: Who, last: string, n: number) => string | { text: string; stop_reason: string };

class FakeClient implements LlmClient {
  calls: Call[] = [];
  inFlight = 0;
  maxInFlight = 0;
  private counts = new Map<Who, number>();
  constructor(private readonly script: Script) {}
  messages = {
    create: async (body: MessageCreateParamsNonStreaming) => {
      const system = typeof body.system === "string" ? body.system : "";
      const who: Who = system === MAITRE_LOCAL_SYSTEM ? "maitre" : (SPECIALIST_SPECS.find((s) => s.system === system)?.key ?? "extract");
      const lastMsg = body.messages[body.messages.length - 1];
      const last = typeof lastMsg?.content === "string" ? lastMsg.content : "";
      const n = (this.counts.get(who) ?? 0) + 1;
      this.counts.set(who, n);
      this.calls.push({ who, last, history: body.messages.length });
      this.inFlight++;
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
      await Bun.sleep(5);
      this.inFlight--;
      const out = this.script(who, last, n);
      const r = typeof out === "string" ? { text: out, stop_reason: "end_turn" } : out;
      return { content: [{ type: "text", text: r.text }], stop_reason: r.stop_reason };
    },
  };
}

// ---------- Fake run ----------

const BRIEF = "Dinner for 8 guests on Saturday, EUR 120. Elira is vegan. Marko and Arben don't get along. Dea is Elira's best friend.";
const DEFAULTS: Constraints = { guest_count: 1, budget_eur: null, ovens: 1, cook_skill: "average", day: "Saturday", arrival_time: "19:00" };

function fakeRun() {
  const envs: { type: Envelope["type"]; data: unknown }[] = [];
  const plan = new PlanBuilder(DEFAULTS);
  let guests: Guest[] = [];
  let constraints = DEFAULTS;
  let id = 0;
  const run: RunHandle = {
    id: "r_test", brief: BRIEF, theme: null, memory: [], prices: [], plan,
    get guests() { return guests; },
    set guests(g) { guests = g; plan.setGuests(g); },
    get constraints() { return constraints; },
    set constraints(c) { constraints = c; plan.setConstraints(c); },
    emit(type, data) { envs.push({ type, data }); },
    feed(e) { envs.push({ type: "feed", data: { id: `f${++id}`, ...e } }); },
    setPdf(status) { envs.push({ type: "pdf", data: { status, url: null, message: "" } }); },
  };
  const of = <T>(type: Envelope["type"]) => envs.filter((e) => e.type === type).map((e) => e.data as T);
  return { run, envs, feeds: () => of<FeedEvent>("feed"), plans: () => of<Plan>("plan"), of };
}

// ---------- Scripted replies ----------

const EXTRACT = JSON.stringify({
  guests: [
    { name: "Host", diet: [], allergies: [], vibe: "nervous", tensions: [], bonds: [], notes: "", is_host: true },
    { name: "Elira", diet: ["vegan"], allergies: [], vibe: "needs care", tensions: [], bonds: ["Dea"], notes: "", is_host: false },
    { name: "Marko", diet: [], allergies: [], vibe: "loud", tensions: ["Arben"], bonds: [], notes: "", is_host: false },
    { name: "Arben", diet: [], allergies: [], vibe: "proud", tensions: ["Marko"], bonds: [], notes: "", is_host: false },
    { name: "Dea", diet: [], allergies: [], vibe: "warm", tensions: [], bonds: ["Elira"], notes: "", is_host: false },
  ],
  constraints: { guest_count: 8, budget_eur: 120, ovens: 1, cook_skill: "mediocre", day: "Saturday", arrival_time: "19:00" },
});

const menu = (main: string) => [
  { course: "starter", dish: "Soup", key_ingredients: ["leeks"], difficulty: 2 },
  { course: "main", dish: main, key_ingredients: ["mushrooms", "puff pastry"], difficulty: 3 },
  { course: "dessert", dish: "Sorbet", key_ingredients: ["lemon"], difficulty: 1 },
];
const reply = (say: string, json: unknown) => `SAY: ${say}\n${JSON.stringify(json)}`;
const items = (pastry: string, price: number) => [
  { item: pastry, qty: 2, unit: "pack", unit_price: price / 2, price, in_price_table: true },
  { item: "Mushrooms", qty: 1, unit: "kg", unit_price: 6, price: 6, in_price_table: true },
];

function specialistReply(who: AgentKey, last: string, n: number): string {
  const v = /^SAY: Draft v(\d+)/.exec(last);
  if (v) {
    if (who === "chef" && v[1] === "1") return reply("Blocker. Butter in that pastry.", { verdict: "blocker", limit: "allergy", reason: "Puff pastry has butter. Elira is vegan." });
    return reply("Approve.", { verdict: "approve" });
  }
  switch (who) {
    case "chef": return reply(n === 1 ? "Beef Wellington!" : "Mushroom Wellington for all.", { slice: { menu: menu(n === 1 ? "Beef Wellington" : "Mushroom Wellington"), vetoes: [], wine: [] } });
    case "seating": return reply("Marko far from Arben.", { slice: { seating: { seats: [{ position: 0, guest: "Host", reason: "head" }] }, topics: {}, icebreakers: [] } });
    case "scheduler": return reply("One oven, one slot.", { slice: { timeline: [{ day: "day_of", time: "19:05", category: "cooking", task: "Wellington in", resource: "oven", duration_min: 45 }] } });
    case "budget": return reply(n === 1 ? "EUR 15 a head." : "Vegan pastry, EUR 106.", { slice: { shopping: { items: n === 1 ? items("Puff pastry", 6) : items("Vegan puff pastry", 8) } } });
    default: return "SAY: Bossa nova!\n{\"slice\": {\"playlist\": [ broken"; // entertainment: broken JSON every time
  }
}

const decision = (action: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ say: `maitre ${action}`, clashes: [], rulings: [], followups: [], action, toast: "", memory_notes: [], ...extra });

// ---------- Tests ----------

describe("LocalEngine", () => {
  test("happy path: clash, follow-up, draft v1 blocked, revise, draft v2 approved", async () => {
    const maitre = [
      decision("followup", { say: "Evening, all. Eight at the table." }),
      decision("followup", { clashes: ["Beef breaks the budget"], rulings: ["Mushroom Wellington for everyone."], followups: [{ agent: "chef", say: "One vegan main.", message: "One main for everyone, vegan, under EUR 40." }] }),
      decision("draft"), // Entertainment's playlist is missing: one forced follow-up instead of the draft
      decision("draft"),
      decision("followup", { followups: [{ agent: "budget", say: "Vegan pastry please.", message: "Swap to vegan puff pastry." }] }),
      decision("draft"),
      decision("final", { rulings: ["Sorbet stays."], toast: "To friends.", memory_notes: ["No lentil curry again."] }),
    ];
    const client = new FakeClient((who, last, n) => (who === "extract" ? EXTRACT : who === "maitre" ? (maitre[n - 1] ?? decision("final")) : specialistReply(who, last, n)));
    const { run, feeds, plans, of } = fakeRun();
    await new LocalEngine(client).start(run);

    expect(of<{ status: string }>("run_status").map((s) => s.status)).toEqual(["extracting", "running", "approved"]);
    const g = of<{ guests: Guest[]; constraints: Constraints }>("guests")[0];
    expect(g?.guests.length).toBe(8);
    expect(g?.guests[0]?.name).toBe("Host");
    expect(g?.guests.map((x) => x.name)).toContain("Guest 8");
    expect(run.constraints.budget_eur).toBe(120);

    const f = feeds();
    expect(f[0]?.kind).toBe("brief");
    expect(f[0]?.text).toBe("Evening, all. Eight at the table.");
    expect(f.filter((e) => e.kind === "report" && e.round === 1).length).toBe(5);
    expect(client.maxInFlight).toBeGreaterThanOrEqual(5);
    expect(f.some((e) => e.kind === "clash")).toBe(true);
    expect(f.some((e) => e.kind === "followup" && e.to === "chef")).toBe(true);
    expect(f.filter((e) => e.kind === "draft").map((e) => e.draft_version)).toEqual([1, 2]);
    expect(f.filter((e) => e.kind === "blocker").map((e) => [e.from, e.draft_version])).toEqual([["chef", 1]]);
    expect(f.some((e) => e.kind === "followup" && e.to === "budget" && e.phase === "revise")).toBe(true);
    expect(f.at(-1)?.kind).toBe("approved");

    const last = plans().at(-1);
    expect(last?.status).toBe("approved");
    expect(last?.draft_version).toBe(2);
    expect(last?.final_call).toBe(false);
    expect(Object.values(last?.approvals ?? {}).every((a) => a.status === "approve")).toBe(true);
    expect(last?.blockers[0]?.resolved).toBe(true);
    expect(last?.menu.find((m) => m.course === "main")?.dish).toBe("Mushroom Wellington");
    expect(last?.shopping.total).toBe(14);
    expect(last?.toast).toBe("To friends.");
    expect(last?.rulings).toEqual(["Mushroom Wellington for everyone.", "Sorbet stays."]);
    // Rulings after an all-approve verdict round sit under "approved", not "revise".
    expect(f.filter((e) => e.kind === "ruling").map((e) => e.phase)).toEqual(["followup", "approved"]);
    // Plan snapshots only when the version changed (check:fixture rejects repeats).
    const versions = plans().map((p) => p.version);
    expect(versions.every((v, i) => i === 0 || v > (versions[i - 1] ?? -1))).toBe(true);
    expect(of<{ status: string }>("pdf").map((p) => p.status)).toEqual(["print_only"]);

    // Broken JSON from Entertainment: a non-fatal error, the run went on.
    const errors = of<{ message: string; fatal: boolean }>("error");
    expect(errors.some((e) => e.message.startsWith("entertainment") && !e.fatal)).toBe(true);
    expect(errors.some((e) => e.fatal)).toBe(false);

    // Per-agent history: the chef's follow-up carries its first exchange.
    const chefFollowup = client.calls.find((c) => c.who === "chef" && c.last.startsWith("SAY: One vegan main."));
    expect(chefFollowup?.history).toBe(3);

    const status = of<{ agent: string; status: string }>("agent_status");
    expect(status.filter((s) => s.status === "working").length).toBe(status.filter((s) => s.status === "done").length);
    expect(status.filter((s) => s.agent === "maitre" && s.status === "working").length).toBe(7);
  });

  test("always blocked: stops after draft 5 with a final call and the blocker overruled", async () => {
    const client = new FakeClient((who, last, n) => {
      if (who === "extract") return EXTRACT;
      if (who === "maitre") return n === 2 ? decision("final") : decision("draft"); // n=1 is the brief; an early "final" is not allowed
      if (who === "chef" && last.startsWith("SAY: Draft v")) return reply("Blocker.", { verdict: "blocker", limit: "allergy", reason: "Butter." });
      return specialistReply(who, last, n);
    });
    const { run, feeds, plans, of } = fakeRun();
    await new LocalEngine(client).start(run);

    expect(feeds().filter((e) => e.kind === "draft").map((e) => e.draft_version)).toEqual([1, 2, 3, 4, 5]);
    expect(feeds().at(-1)?.kind).toBe("final_call");
    const last = plans().at(-1);
    expect(last?.draft_version).toBe(5);
    expect(last?.final_call).toBe(true);
    expect(last?.status).toBe("approved");
    expect(last?.approvals.chef.status).toBe("overruled");
    expect(last?.approvals.seating.status).toBe("approve");
    expect(of<{ status: string }>("run_status").at(-1)?.status).toBe("approved");
    expect(client.calls.filter((c) => c.who === "maitre").length).toBe(8); // brief, reports, forced follow-up replies, then one per draft
  });

  test("a failing specialist call is non-fatal", async () => {
    const client = new FakeClient((who, last, n) => {
      if (who === "extract") return EXTRACT;
      if (who === "maitre") return n <= 2 ? decision("draft") : decision("final");
      if (who === "seating" && !last.startsWith("SAY: Draft v")) throw new Error("boom");
      return specialistReply(who, last, n);
    });
    const { run, of } = fakeRun();
    await new LocalEngine(client).start(run);
    expect(of<{ status: string }>("run_status").at(-1)?.status).toBe("approved");
    expect(of<{ message: string; fatal: boolean }>("error").some((e) => e.message === "seating: boom" && !e.fatal)).toBe(true);
  });

  test("missing core slice: one forced follow-up per agent, then the draft goes out", async () => {
    const emptySeats = reply("Thinking.", { slice: { seating: { seats: [] }, topics: {}, icebreakers: [] } });
    const client = new FakeClient((who, last, n) => {
      if (who === "extract") return EXTRACT;
      if (who === "maitre") return n <= 3 ? decision("draft") : decision("final");
      if (who === "seating" && n === 1) return emptySeats;
      return specialistReply(who, last, n); // Entertainment stays broken
    });
    const { run, feeds, plans } = fakeRun();
    await new LocalEngine(client).start(run);
    const f = feeds();
    const firstDraft = f.findIndex((e) => e.kind === "draft");
    const forced = f.filter((e) => e.kind === "followup").map((e) => e.to);
    expect(forced).toEqual(["seating", "entertainment"]); // once each, never again
    expect(f.findIndex((e) => e.kind === "followup")).toBeLessThan(firstDraft);
    expect(f.filter((e) => e.kind === "draft").map((e) => e.draft_version)).toEqual([1, 2]);
    expect(client.calls.filter((c) => c.who === "entertainment" && !c.last.startsWith("SAY: Draft v")).length).toBe(2);
    expect(plans().at(-1)?.seating.seats.length).toBe(1);
    expect(plans().at(-1)?.status).toBe("approved");
  });

  test("a report cut off at max_tokens is a non-fatal error and is asked for once more", async () => {
    const client = new FakeClient((who, last, n) => {
      if (who === "extract") return EXTRACT;
      if (who === "maitre") return n <= 2 ? decision("draft") : decision("final");
      if (who === "chef" && n === 1) return { text: 'SAY: Beef Wellington!\n{"slice": {"menu": [', stop_reason: "max_tokens" };
      return specialistReply(who, last, n);
    });
    const { run, feeds, plans, of } = fakeRun();
    await new LocalEngine(client).start(run);
    const retry = client.calls.filter((c) => c.who === "chef" && c.last === "Your reply was cut off. Resend your full slice, more compactly.");
    expect(retry.length).toBe(1);
    expect(retry[0]?.history).toBe(3); // brief, cut-off reply, retry
    const errors = of<{ message: string; fatal: boolean }>("error");
    expect(errors).toContainEqual({ message: "chef: reply was cut off at max_tokens, asking once more", fatal: false });
    expect(errors.some((e) => e.fatal)).toBe(false);
    expect(plans().find((p) => p.menu.length > 0)).toBeDefined();
    expect(feeds().some((e) => e.kind === "followup" && e.to === "chef")).toBe(false); // the retry filled the menu
    const status = of<{ agent: string; status: string }>("agent_status");
    expect(status.filter((s) => s.status === "working").length).toBe(status.filter((s) => s.status === "done").length);
  });

  test("a cut-off verdict and a cut-off maitre d' decision are each asked for once more", async () => {
    const verdictRetry = "Your reply was cut off. Reply again: SAY line, then the verdict JSON only.";
    const decisionRetry = "Your reply was cut off. Reply again with the decision JSON only, shorter.";
    const client = new FakeClient((who, last, n) => {
      if (who === "extract") return EXTRACT;
      if (who === "maitre") {
        if (n === 2) return { text: '{"say": "Draft', stop_reason: "max_tokens" };
        return last === decisionRetry ? decision("draft") : n <= 3 ? decision("draft") : decision("final");
      }
      if (who === "chef" && last.startsWith("SAY: Draft v")) return { text: 'SAY: Approve.\n{"verd', stop_reason: "max_tokens" };
      if (who === "chef" && last === verdictRetry) return reply("Approve.", { verdict: "approve" });
      return specialistReply(who, last, n);
    });
    const { run, plans, of } = fakeRun();
    await new LocalEngine(client).start(run);
    expect(client.calls.filter((c) => c.who === "maitre" && c.last === decisionRetry).length).toBe(1);
    expect(client.calls.filter((c) => c.who === "chef" && c.last === verdictRetry).length).toBeGreaterThanOrEqual(1);
    const errors = of<{ message: string; fatal: boolean }>("error");
    expect(errors).toContainEqual({ message: "maitre: reply was cut off at max_tokens, asking once more", fatal: false });
    expect(errors).toContainEqual({ message: "chef: reply was cut off at max_tokens, asking once more", fatal: false });
    expect(errors.some((e) => e.fatal || e.message.startsWith("chef: no readable verdict"))).toBe(false);
    expect(plans().at(-1)?.approvals.chef.status).toBe("approve");
  });

  test("a clash after a draft sits under revise; before any draft under followup", async () => {
    const client = new FakeClient((who, last, n) => {
      if (who === "extract") return EXTRACT;
      if (who === "maitre") {
        if (n === 2) return decision("draft", { clashes: ["Beef breaks the budget"] }); // forced follow-up for Entertainment, no draft yet
        if (n === 4) return decision("draft", { clashes: ["Butter in the pastry"] }); // after draft v1's verdicts
        return n <= 3 ? decision("draft") : decision("final");
      }
      return specialistReply(who, last, n);
    });
    const { run, feeds } = fakeRun();
    await new LocalEngine(client).start(run);
    expect(feeds().filter((e) => e.kind === "clash").map((e) => [e.text, e.phase, e.draft_version])).toEqual([
      ["Beef breaks the budget", "followup", 0],
      ["Butter in the pastry", "revise", 1],
    ]);
  });
});

describe("guests", () => {
  test("garbage in: host plus padding from the brief", () => {
    const g = normalizeGuests("nonsense", "a table for 4 people");
    expect(g.guests.map((x) => x.name)).toEqual(["Host", "Guest 2", "Guest 3", "Guest 4"]);
    expect(g.constraints).toEqual({ guest_count: 4, budget_eur: null, ovens: 1, cook_skill: "average", day: "Saturday", arrival_time: "19:00" });
  });

  test("host renamed to Host everywhere, a second host dropped", () => {
    const g = normalizeGuests({ guests: [{ name: "Ana", is_host: true }, { name: "Bo", tensions: ["Ana"] }, { name: "Host", is_host: true }], constraints: { arrival_time: "7pm", budget_eur: 0 } });
    expect(g.guests.map((x) => x.name)).toEqual(["Host", "Bo"]);
    expect(g.guests[1]?.tensions).toEqual(["Host"]);
    expect(g.constraints.arrival_time).toBe("19:00");
    expect(g.constraints.budget_eur).toBeNull();
  });

  test("guests sharing a name are numbered, not merged; their diets and allergies survive", () => {
    const g = normalizeGuests({ guests: [
      { name: "Host", is_host: true }, { name: "Sister", diet: ["vegan"] }, { name: "Sister", allergies: ["peanuts"] }, { name: "Sister", diet: ["halal"] },
    ], constraints: { guest_count: 4 } });
    expect(g.guests.map((x) => [x.name, x.diet, x.allergies])).toEqual([
      ["Host", [], []], ["Sister", ["vegan"], []], ["Sister 2", [], ["peanuts"]], ["Sister 3", ["halal"], []],
    ]);
    expect(g.constraints.guest_count).toBe(4);
  });

  test("people named only by role are extracted under that role; padding only for the unmentioned", async () => {
    let system = "";
    const client: LlmClient = {
      messages: {
        create: async (body) => {
          system = typeof body.system === "string" ? body.system : "";
          const out = { guests: [{ name: "Host", is_host: true }, { name: "Boss" }], constraints: { guest_count: 3 } };
          return { content: [{ type: "text", text: JSON.stringify(out) }], stop_reason: "end_turn" };
        },
      },
    };
    const g = await extractGuests("Dinner for 3: me, my boss and one more.", client);
    expect(system).toContain('("Boss", "Sister")');
    expect(system).toContain('("Sister 1", "Sister 2")');
    expect(g.guests.map((x) => x.name)).toEqual(["Host", "Boss", "Guest 3"]);
  });

  test("extractGuests never throws", async () => {
    const failing = new FakeClient(() => { throw new Error("down"); });
    const g = await extractGuests("Dinner for 3 friends", failing);
    expect(g.guests.length).toBe(3);
  });
});

describe("callText", () => {
  test("a hanging call times out", async () => {
    const hanging: LlmClient = { messages: { create: () => new Promise(() => {}) } };
    const body = { model: "m", max_tokens: 1, messages: [{ role: "user" as const, content: "hi" }] };
    await expect(callText(hanging, body, 30)).rejects.toThrow("timed out");
  });

  test("a max_tokens stop throws CutOffError with the partial text", async () => {
    const cut: LlmClient = { messages: { create: async () => ({ content: [{ type: "text", text: "SAY: half" }], stop_reason: "max_tokens" }) } };
    const body = { model: "m", max_tokens: 1, messages: [{ role: "user" as const, content: "hi" }] };
    const err = await callText(cut, body, 1000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CutOffError);
    expect(err instanceof CutOffError && err.partial).toBe("SAY: half");
  });
});

describe("live fix", () => {
  test("canned fallback on failure", async () => {
    const failing = new FakeClient(() => { throw new Error("down"); });
    expect(await fix("the sauce split", null, failing)).toBe(cannedFix("the sauce split"));
    expect(cannedFix("the sauce split")).toContain("cold water");
    expect(cannedFix("something odd")).toContain("Breathe");
  });

  test("model answer when it works", async () => {
    const ok = new FakeClient(() => "Whisk in an ice cube.");
    expect(await fix("the sauce split", null, ok)).toBe("Whisk in an ice cube.");
  });
});
