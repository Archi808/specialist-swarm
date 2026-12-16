import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_DRAFTS, SPECIALISTS, type Constraints, type Envelope, type Guest } from "../src/shared/contracts";
import { PlanBuilder } from "../src/planBuilder";
import { parseMaitreLines, parseReport } from "../src/report";
import { Run } from "../src/runs";
import { ReplayEngine } from "../src/engines/replay";
import { handle } from "../src/server";

const tmp = mkdtempSync(join(tmpdir(), "dps-core-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const C: Constraints = { guest_count: 4, budget_eur: 50, ovens: 1, cook_skill: "mediocre", day: "Saturday", arrival_time: "19:00" };
const G: Guest[] = [
  { name: "Host", diet: [], allergies: [], vibe: "", tensions: [], bonds: [], notes: "", is_host: true },
  { name: "Elira", diet: ["vegan"], allergies: [], vibe: "", tensions: ["Marko"], bonds: [], notes: "", is_host: false },
];
const item = (name: string, qty: number, unit_price: number) => ({ item: name, qty, unit: "kg", aisle: "Produce", store: "S", unit_price, in_price_table: true });

describe("PlanBuilder", () => {
  test("totals recomputed from items; per head and remaining", () => {
    const pb = new PlanBuilder(C);
    expect(pb.apply("budget", { shopping: { items: [item("Mushrooms", 2, 6), item("Pastry", 1, 4.5)], total: 999 } })).toEqual([]);
    const s = pb.snapshot().shopping;
    expect(s.total).toBe(16.5);
    expect(s.per_head).toBe(4.13);
    expect(s.budget).toBe(50);
    expect(s.remaining).toBe(33.5);
  });

  test("no budget gives null budget and remaining", () => {
    const pb = new PlanBuilder({ ...C, budget_eur: null });
    pb.apply("budget", { shopping: { items: [item("Rice", 1, 2)] } });
    expect(pb.snapshot().shopping.remaining).toBeNull();
  });

  test("malformed slices are dropped with problems returned", () => {
    const pb = new PlanBuilder(C);
    expect(pb.apply("chef", "nope")).toEqual(["chef: slice is not an object"]);
    const problems = pb.apply("chef", {
      menu: [{ course: "main", dish: "Wellington", key_ingredients: ["mushrooms"] }, { course: "brunch", dish: "X" }],
      vetoes: "bad",
      wine: [],
    });
    expect(problems.length).toBe(2);
    const plan = pb.snapshot();
    expect(plan.menu.map((m) => m.dish)).toEqual(["Wellington"]);
    expect(plan.menu[0]?.difficulty).toBe(3);
    expect(plan.vetoes).toEqual([]);
    expect(pb.apply("scheduler", { timeline: [{ day: "day_of", time: "25-00" }] })).toEqual(["scheduler.timeline: dropped 1 malformed item(s)"]);
  });

  test("timeline sorted by day then time", () => {
    const pb = new PlanBuilder(C);
    const t = (day: string, time: string) => ({ day, time, category: "cooking", task: time, resource: "oven", duration_min: 10 });
    pb.apply("scheduler", { timeline: [t("day_of", "19:05"), t("day_before", "18:00"), t("day_of", "9:30")] });
    expect(pb.snapshot().timeline.map((x) => `${x.day} ${x.time}`)).toEqual(["day_before 18:00", "day_of 09:30", "day_of 19:05"]);
  });

  test("draft, verdict and blocker resolution across two drafts", () => {
    const pb = new PlanBuilder(C);
    expect(pb.startDraft()).toBe(1);
    expect(pb.snapshot().status).toBe("in_review");
    for (const k of SPECIALISTS) if (k !== "chef") pb.verdict(k, "approve");
    pb.verdict("chef", "blocker", "Butter in pastry.", "allergy");
    let p = pb.snapshot();
    expect(p.approvals.chef).toEqual({ status: "blocker", reason: "Butter in pastry.", limit: "allergy", draft_version: 1 });
    expect(p.blockers).toEqual([{ agent: "chef", reason: "Butter in pastry.", limit: "allergy", draft_version: 1, resolved: false }]);
    pb.revising();
    expect(pb.snapshot().status).toBe("revising");
    expect(pb.startDraft()).toBe(2);
    p = pb.snapshot();
    expect(SPECIALISTS.every((k) => p.approvals[k].status === "pending" && p.approvals[k].draft_version === 2)).toBe(true);
    pb.verdict("chef", "approve");
    p = pb.snapshot();
    expect(p.blockers[0]?.resolved).toBe(true);
    expect(p.approvals.chef.status).toBe("approve");
  });

  test("blocker without one of the four limits counts as approve", () => {
    const pb = new PlanBuilder(C);
    pb.startDraft();
    pb.verdict("entertainment", "blocker", "Too beige.", null);
    expect(pb.snapshot().approvals.entertainment.status).toBe("approve");
    expect(pb.snapshot().blockers).toEqual([]);
  });

  test("a sixth startDraft is refused; final call marks overruled", () => {
    const pb = new PlanBuilder(C);
    for (let i = 1; i <= MAX_DRAFTS; i++) expect(pb.startDraft()).toBe(i);
    pb.verdict("budget", "blocker", "Over by EUR 6.", "budget");
    const before = pb.snapshot().version;
    expect(pb.startDraft()).toBe(MAX_DRAFTS);
    expect(pb.snapshot().approvals.budget.status).toBe("blocker");
    expect(pb.snapshot().version).toBe(before);
    pb.finalize(["Overruled budget by EUR 6."], "To friends.", ["Not the curry again."], true);
    const p = pb.snapshot();
    expect(p.status).toBe("approved");
    expect(p.final_call).toBe(true);
    expect(p.approvals.budget).toMatchObject({ status: "overruled", reason: "Over by EUR 6.", limit: "budget" });
    expect(p.blockers[0]?.resolved).toBe(false);
    expect(p.toast).toBe("To friends.");
    expect(p.rulings).toEqual(["Overruled budget by EUR 6."]);
  });

  test("snapshot has every key and is a copy", () => {
    const pb = new PlanBuilder(C);
    const p = pb.snapshot();
    expect(Object.keys(p.approvals)).toEqual([...SPECIALISTS]);
    p.menu.push({ course: "main", dish: "x", description: "", key_ingredients: [], difficulty: 1, prep_ahead: "", dietary_tags: [] });
    expect(pb.snapshot().menu).toEqual([]);
  });

  test("draftCard follows the card format", () => {
    const pb = new PlanBuilder(C, G);
    pb.apply("chef", {
      menu: [{ course: "main", dish: "Mushroom Wellington", key_ingredients: ["mushrooms", "puff pastry"] }],
      vetoes: [],
      wine: [{ course: "main", wine: "Pinot Noir", bottles: 2, price_per_bottle: 9, non_alcoholic: "Elderflower" }],
    });
    pb.apply("budget", { shopping: { items: [item("Puff pastry", 0.5, 4), item("Mushrooms", 1, 6)] } });
    pb.apply("scheduler", { timeline: [{ day: "day_of", time: "19:05", category: "cooking", task: "Wellington", resource: "oven", duration_min: 45 }, { day: "day_of", time: "19:00", category: "guests", task: "guests", resource: "none" }] });
    pb.apply("seating", { seating: { seats: [{ position: 1, guest: "Elira" }, { position: 0, guest: "Host" }] }, topics: {}, icebreakers: [] });
    pb.startDraft();
    const card = pb.draftCard().split("\n");
    expect(card[0]).toStartWith("DRAFT v1 - reply");
    expect(card[1]).toBe("GUESTS: Elira (vegan); Elira x Marko (tension)");
    expect(card[2]).toBe("MENU: main Mushroom Wellington [mushrooms, puff pastry]");
    expect(card[3]).toBe("DRINKS: main: Pinot Noir x2, Elderflower");
    expect(card[4]).toBe("BUDGET: EUR 8 of 50");
    expect(card[5]).toBe("OVEN/HOB: 19:05-19:50 oven Wellington");
    expect(card[6]).toBe("KEY TIMES: guests 19:00");
    expect(card[7]).toBe("SEATING (clockwise): Host, Elira");
    expect(card[8]).toBe("SHOPPING FLAGS: Puff pastry (0.50 kg)");
  });
});

describe("parsers", () => {
  test("parseReport: SAY and JSON", () => {
    const r = parseReport('SAY: Beef Wellington.\n{"slice": {"menu": []}, "proposal": {"cost": 68}}');
    expect(r.say).toBe("Beef Wellington.");
    expect(r.json).toEqual({ slice: { menu: [] }, proposal: { cost: 68 } });
  });
  test("parseReport: broken JSON keeps the SAY line", () => {
    const r = parseReport('SAY: Blocker. Butter.\n{"verdict": "blocker", ');
    expect(r).toEqual({ say: "Blocker. Butter.", json: null });
  });
  test("parseReport: missing SAY falls back to leading text", () => {
    expect(parseReport('Approve, fine.\n{"verdict":"approve"}')).toEqual({ say: "Approve, fine.", json: { verdict: "approve" } });
  });
  test("parseMaitreLines: tags, draft version, final JSON, untagged dropped", () => {
    const lines = parseMaitreLines(
      ["[BRIEF] Briefing all five.", "chatter", "[DRAFT v4] Fourth draft out.", "**[CLASH]** Beef vs budget.", "[APPROVED] All five approve.", '{"rulings": ["A"], "toast": "T", "memory_notes": []}'].join("\n"),
    );
    expect(lines.map((l) => l.tag)).toEqual(["BRIEF", "DRAFT", "CLASH", "APPROVED"]);
    expect(lines[1]).toEqual({ tag: "DRAFT", version: 4, text: "Fourth draft out." });
    expect(lines[2]?.text).toBe("Beef vs budget.");
    expect(lines[3]).toEqual({ tag: "APPROVED", text: "All five approve.", json: { rulings: ["A"], toast: "T", memory_notes: [] } });
  });
  test("parseMaitreLines: broken final JSON leaves json unset", () => {
    const [l] = parseMaitreLines('[FINAL] Overruled budget.\n{"rulings": [');
    expect(l).toEqual({ tag: "FINAL", text: "Overruled budget." });
  });
});

describe("Run and replay", () => {
  test("emit assigns seq, records JSONL, replays after a seq", () => {
    const run = new Run({ id: "r_test", engine: "local", brief: "b", theme: null, dir: tmp });
    run.emit("run_status", { status: "running", engine: "local" });
    run.feed({ kind: "brief", phase: "brief", from: "maitre", to: "all", text: "hi", round: 1, draft_version: 0 });
    run.emit("plan", run.plan.snapshot());
    const got: Envelope[] = [];
    const off = run.subscribe(1, (e) => got.push(e));
    run.setPdf("print_only");
    off();
    run.emit("error", { message: "x", fatal: false });
    expect(got.map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(got[0]?.type === "feed" && got[0].data.id).toBe("f1");
    const lines = readFileSync(join(tmp, "r_test.jsonl"), "utf8").trim().split("\n");
    expect(lines.length).toBe(5);
    expect(run.state()).toMatchObject({ status: "running", pdf: { status: "print_only", url: null } });
  });

  test("replay engine re-emits a recording and picks up a sibling PDF", async () => {
    mkdirSync(join(tmp, "fixtures"), { recursive: true });
    const recs = [
      { seq: 1, t: 0, type: "run_status", data: { status: "running", engine: "local" } },
      { seq: 2, t: 5, type: "feed", data: { id: "f1", kind: "brief", phase: "brief", from: "maitre", to: "all", text: "hi", round: 1, draft_version: 0 } },
      { seq: 3, t: 9, type: "bogus", data: {} },
      { seq: 4, t: 10, type: "run_status", data: { status: "approved", engine: "local" } },
      { seq: 5, t: 12, type: "pdf", data: { status: "print_only", url: null, message: "m" } },
    ];
    writeFileSync(join(tmp, "fixtures", "mini.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(tmp, "fixtures", "mini.pdf"), "%PDF-1.4");
    const run = new Run({ engine: "replay", brief: "b", theme: null, dir: null });
    await new ReplayEngine({ recording: "mini", speed: 10, root: tmp }).start(run);
    expect(run.log.map((e) => e.type)).toEqual(["run_status", "feed", "run_status", "pdf", "pdf"]);
    expect(run.log.every((e, i) => e.seq === i + 1)).toBe(true);
    expect(run.status).toBe("approved");
    expect(run.state().pdf).toEqual({ status: "ready", url: `/api/runs/${run.id}/pdf` });
    await expect(new ReplayEngine({ recording: "../etc", root: tmp }).start(run)).rejects.toThrow();
  });
});

describe("server security", () => {
  const srv = {} as unknown as Bun.Server<undefined>; // only the SSE route uses it
  const post = (path: string, type: string | null, body: string) =>
    handle(new Request(`http://127.0.0.1${path}`, { method: "POST", headers: type ? { "content-type": type } : {}, body }), srv);

  test("binds to 127.0.0.1 unless DPS_HOST is set; the generic HOST is ignored", () => {
    const hostnameWith = (env: Record<string, string>) => {
      const { DPS_HOST: _, ...rest } = process.env;
      const code = `import { HOSTNAME } from ${JSON.stringify(join(import.meta.dir, "..", "src", "server.ts"))}; console.log(HOSTNAME);`;
      return Bun.spawnSync([process.execPath, "-e", code], { env: { ...rest, ...env } }).stdout.toString().trim();
    };
    expect(hostnameWith({ HOST: "0.0.0.0" })).toBe("127.0.0.1");
    expect(hostnameWith({ DPS_HOST: "0.0.0.0" })).toBe("0.0.0.0");
  });

  test("POST endpoints reject non-JSON content types with 415", async () => {
    for (const path of ["/api/runs", "/api/live/fix"]) {
      expect((await post(path, "application/x-www-form-urlencoded", "brief=x")).status).toBe(415);
      expect((await post(path, "text/plain", '{"brief":"x"}')).status).toBe(415);
      expect((await post(path, null, '{"brief":"x"}')).status).toBe(415);
    }
    // JSON passes the gate (an empty brief is then a plain 400).
    expect((await post("/api/runs", "application/json; charset=utf-8", '{"brief":""}')).status).toBe(400);
  });
});
