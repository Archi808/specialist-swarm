// Managed engine translator: hand-written session events (SDK field names) through a fake RunHandle. No network.
import { describe, expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { MAX_DRAFTS, SPECIALISTS, emptyPlan, type Constraints, type FeedEvent, type Plan, type SpecialistKey } from "../src/shared/contracts";
import type { PlanBuilderApi, RunHandle } from "../src/engines/types";
import { ManagedEngine, NUDGE, applyActions, initialState, translate, type Action, type StreamEvent } from "../src/engines/managed";
import { SPECIALIST_SPECS } from "../src/roster";

type Sent = Anthropic.Beta.Sessions.BetaManagedAgentsAgentThreadMessageSentEvent;
type Received = Anthropic.Beta.Sessions.BetaManagedAgentsAgentThreadMessageReceivedEvent;
type Idle = Anthropic.Beta.Sessions.BetaManagedAgentsSessionStatusIdleEvent;

const CONSTRAINTS: Constraints = { guest_count: 8, budget_eur: 120, ovens: 1, cook_skill: "mediocre", day: "Saturday", arrival_time: "19:00" };
const nameOf = (k: SpecialistKey) => SPECIALIST_SPECS.find((s) => s.key === k)?.name ?? k;

let n = 0;
const base = () => ({ id: `sevt_${++n}`, processed_at: "2026-12-16T12:00:00Z" });
const text = (t: string) => [{ type: "text" as const, text: t }];
const maitre = (t: string): StreamEvent => ({ ...base(), type: "agent.message", content: text(t) });
const sent = (k: SpecialistKey, t: string): Sent =>
  ({ ...base(), type: "agent.thread_message_sent", to_agent_name: nameOf(k), to_session_thread_id: `sthr_${k}`, content: text(t) });
const recv = (k: SpecialistKey, t: string): Received =>
  ({ ...base(), type: "agent.thread_message_received", from_agent_name: nameOf(k), from_session_thread_id: `sthr_${k}`, content: text(t) });
const idle = (stop_reason: Idle["stop_reason"] = { type: "end_turn" }): Idle => ({ ...base(), type: "session.status_idle", stop_reason, stop_details: null });
const all = <T>(f: (k: SpecialistKey) => T): T[] => SPECIALISTS.map(f);

const report = (k: SpecialistKey) => recv(k, `SAY: ${k} reporting.\n{"slice": {"note": "${k}"}}`);
const approve = (k: SpecialistKey) => recv(k, `SAY: Approve.\n{"verdict": "approve"}`);
const block = (k: SpecialistKey, limit = "allergy") => recv(k, `SAY: Blocker.\n{"verdict": "blocker", "limit": "${limit}", "reason": "Butter in pastry."}`);
const card = (v: number) => `SAY: Draft v${v} for review.\nDRAFT v${v} - reply "approve" or "blocker: <reason>".\nMENU: ...`;

class FakePlan implements PlanBuilderApi {
  calls: string[] = [];
  draft = 0;
  approvals: Record<SpecialistKey, string> = { chef: "pending", seating: "pending", scheduler: "pending", budget: "pending", entertainment: "pending" };
  final: { rulings: string[]; toast: string; notes: string[]; finalCall: boolean } | null = null;
  apply(agent: SpecialistKey): string[] { this.calls.push(`apply:${agent}`); return []; }
  startDraft(): number {
    this.draft = Math.min(this.draft + 1, MAX_DRAFTS);
    for (const k of SPECIALISTS) this.approvals[k] = "pending";
    this.calls.push(`draft:${this.draft}`);
    return this.draft;
  }
  verdict(agent: SpecialistKey, v: "approve" | "blocker", _r?: string, limit?: string | null): void {
    this.approvals[agent] = v;
    this.calls.push(`verdict:${agent}:${v}${limit ? `:${limit}` : ""}`);
  }
  revising(): void { this.calls.push("revising"); }
  finalize(rulings: string[], toast: string, notes: string[], finalCall: boolean): void { this.final = { rulings, toast, notes, finalCall }; }
  draftCard(): string { return ""; }
  snapshot(): Plan { return { ...emptyPlan(CONSTRAINTS), draft_version: this.draft }; }
}

class FakeRun implements RunHandle {
  readonly id = "r_test";
  readonly brief = "Dinner for eight.";
  readonly theme = null;
  readonly memory = [];
  readonly prices = [];
  guests = [];
  constraints = CONSTRAINTS;
  readonly plan = new FakePlan();
  readonly log: { type: string; data: unknown }[] = [];
  readonly feeds: Omit<FeedEvent, "id">[] = [];
  readonly emit: RunHandle["emit"] = (type, data) => { this.log.push({ type, data }); };
  feed(e: Omit<FeedEvent, "id">): void { this.feeds.push(e); }
  setPdf(status: string): void { this.log.push({ type: "pdf", data: status }); }
  errors(fatal: boolean): number { return this.log.filter((e) => e.type === "error" && JSON.stringify(e.data).includes(`"fatal":${fatal}`)).length; }
}

function drive(events: StreamEvent[]) {
  const run = new FakeRun();
  const state = initialState();
  const engine: Action[] = [];
  for (const e of events) engine.push(...applyActions(run, translate(e, state)));
  return { run, state, engine };
}

describe("managed translator", () => {
  test("brief, reports, follow-up, draft v1 blocked, revise, draft v2 approved, delivery turn", () => {
    const { run, engine } = drive([
      maitre("[BRIEF] Briefing the cabinet."),
      ...all((k) => sent(k, "SAY: Here is the brief.\nGuests: ...")),
      ...all(report),
      maitre("[CLASH] Chef's Wellington EUR 68 against Budget's EUR 40 ceiling."),
      sent("chef", "SAY: One vegan main under EUR 40.\nRedo the menu."),
      report("chef"),
      maitre("[RULING] Mushroom Wellington for everyone.\n[DRAFT v1] Draft one is out."),
      ...all((k) => sent(k, card(1))),
      ...all((k) => (k === "chef" ? block(k) : approve(k))),
      maitre("[REVISE] Puff pastry has butter; Chef goes back."),
      sent("chef", "SAY: Use vegan pastry.\nFix the pastry."),
      report("chef"),
      maitre("[DRAFT v2] Draft two."),
      ...all((k) => sent(k, card(2))),
      ...all(approve),
      maitre('[APPROVED] All five approve.\n{"rulings": ["R1"], "toast": "Cheers", "memory_notes": ["N1"]}'),
      idle(),
      { ...base(), type: "session.status_running" },
      idle({ type: "requires_action", event_ids: ["sevt_tool1"] }),
      maitre("[DELIVERED] The PDF is written."),
      idle(),
    ]);
    expect(run.feeds.map((f) => f.kind)).toEqual([
      "brief", "report", "report", "report", "report", "report", "clash", "followup", "report", "ruling", "draft",
      "blocker", "approve", "approve", "approve", "approve", "revise", "followup", "report", "draft",
      "approve", "approve", "approve", "approve", "approve", "approved", "delivered",
    ]);
    const followups = run.feeds.filter((f) => f.kind === "followup");
    expect(followups.map((f) => [f.to, f.phase, f.text])).toEqual([
      ["chef", "followup", "One vegan main under EUR 40."],
      ["chef", "revise", "Use vegan pastry."],
    ]);
    expect(run.feeds[0]).toMatchObject({ kind: "brief", round: 1, to: "all", draft_version: 0 });
    expect(run.feeds[1]).toMatchObject({ kind: "report", phase: "reports", from: "chef", round: 1 });
    expect(followups[0]?.round).toBe(2);
    expect(run.feeds.find((f) => f.kind === "blocker")).toMatchObject({ from: "chef", phase: "review", draft_version: 1 });
    expect(run.feeds.find((f) => f.kind === "approved")).toMatchObject({ draft_version: 2, phase: "approved" });
    expect(run.plan.calls.filter((c) => c.startsWith("draft") || c.startsWith("verdict:chef") || c === "revising")).toEqual([
      "draft:1", "verdict:chef:blocker:allergy", "revising", "draft:2", "verdict:chef:approve",
    ]);
    expect(run.plan.approvals).toEqual({ chef: "approve", seating: "approve", scheduler: "approve", budget: "approve", entertainment: "approve" });
    expect(run.plan.final).toEqual({ rulings: ["R1"], toast: "Cheers", notes: ["N1"], finalCall: false });
    expect(engine).toEqual([{ kind: "turn_end", turn: 1 }, { kind: "confirm_tools", ids: ["sevt_tool1"] }, { kind: "turn_end", turn: 2 }]);
    expect(run.log.some((e) => e.type === "plan")).toBe(true);
    expect(run.log).toContainEqual({ type: "agent_status", data: { agent: "chef", status: "working" } });
    expect(run.errors(false) + run.errors(true)).toBe(0);
  });

  test("five blocked drafts end in [FINAL]; a sixth draft is refused", () => {
    const events: StreamEvent[] = [maitre("[BRIEF] Go."), ...all((k) => sent(k, "SAY: Brief.")), ...all(report)];
    for (let v = 1; v <= MAX_DRAFTS + 1; v++) {
      events.push(maitre(`[DRAFT v${v}] Draft ${v}.`), ...all((k) => sent(k, card(v))));
      events.push(...all((k) => (k === "budget" ? block(k, "budget") : approve(k))));
      if (v < MAX_DRAFTS) events.push(maitre("[REVISE] Budget over."), sent("budget", "SAY: Trim it."), report("budget"));
    }
    events.push(maitre('[FINAL] Overruled Budget on EUR 4.\n{"rulings": [], "toast": "T", "memory_notes": []}'), idle());
    const { run, engine } = drive(events);
    expect(run.plan.calls.filter((c) => c.startsWith("draft:"))).toEqual(["draft:1", "draft:2", "draft:3", "draft:4", "draft:5"]);
    expect(run.feeds.filter((f) => f.kind === "draft").map((f) => f.draft_version)).toEqual([1, 2, 3, 4, 5, 5]);
    expect(run.feeds.at(-1)).toMatchObject({ kind: "final_call", phase: "approved", draft_version: 5 });
    expect(run.plan.final?.finalCall).toBe(true);
    expect(run.plan.approvals.budget).toBe("blocker");
    expect(engine).toEqual([{ kind: "turn_end", turn: 1 }]);
  });

  test("protocol slips: missing [DRAFT] tag, bad JSON, blocker without a valid limit, untagged text", () => {
    const { run } = drive([
      ...all((k) => sent(k, "SAY: Brief.")),
      ...all(report),
      ...all((k) => sent(k, card(1))), // no [DRAFT v1] line
      recv("chef", "SAY: Approve, I think.\nnot json"),
      block("seating", "taste"),
      maitre("Just thinking out loud."),
    ]);
    expect(run.plan.calls).toContain("draft:1");
    expect(run.plan.approvals.chef).toBe("pending");
    expect(run.plan.approvals.seating).toBe("approve");
    expect(run.feeds.filter((f) => f.from === "chef").at(-1)).toMatchObject({ kind: "note", text: "Approve, I think." });
    expect(run.feeds.at(-1)).toMatchObject({ kind: "note", from: "maitre", text: "Just thinking out loud." });
    expect(run.errors(false)).toBe(2);
  });

  test("turn end without [APPROVED] nudges once, then finalizes; errors and refusals fail the run", () => {
    const early = drive([maitre("[BRIEF] Go."), ...all((k) => sent(k, "SAY: Brief.")), ...all(report), idle()]);
    expect(early.run.plan.final).toBeNull();
    expect(early.engine).toEqual([{ kind: "nudge" }]);
    const twice = drive([maitre("[BRIEF] Go."), ...all((k) => sent(k, "SAY: Brief.")), ...all(report), idle(), idle()]);
    expect(twice.run.plan.final?.finalCall).toBe(false);
    expect(twice.run.errors(false)).toBe(1);
    expect(twice.engine).toEqual([{ kind: "nudge" }, { kind: "turn_end", turn: 1 }]);

    const error = (type: "retrying" | "terminal"): StreamEvent => ({
      ...base(), type: "session.error", error: { type: "model_overloaded_error", message: "Overloaded", retry_status: { type } },
    });
    expect(drive([error("retrying")]).engine).toEqual([]);
    expect(drive([error("terminal")]).engine).toEqual([{ kind: "failed", message: "Session error: Overloaded" }]);
    expect(drive([idle({ type: "retries_exhausted" })]).engine[0]?.kind).toBe("failed");
  });

  test("drafts count by version: a repeated [DRAFT vN] tag or card keeps approvals and other tiles", () => {
    const { run, state } = drive([
      maitre("[BRIEF] Go."), ...all((k) => sent(k, "SAY: Brief.")), ...all(report),
      maitre("[DRAFT v1] Draft one."), ...all((k) => sent(k, card(1))),
      approve("seating"), approve("budget"),
      maitre("[DRAFT v1] Draft one has gone to all five."), // repeated tag
      sent("chef", card(1)), // card re-sent to one agent
      approve("chef"),
    ]);
    expect(run.plan.calls.filter((c) => c.startsWith("draft:"))).toEqual(["draft:1"]);
    expect(state.draftVersion).toBe(1);
    expect(run.plan.approvals).toMatchObject({ seating: "approve", budget: "approve", chef: "approve", scheduler: "pending" });
  });

  test("a repeated [DRAFT vN] is a note, not a second draft line", () => {
    const { run } = drive([maitre("[DRAFT v1] Draft one."), ...all((k) => sent(k, card(1))), maitre("[DRAFT v1] Draft one has gone to all five.")]);
    expect(run.feeds.map((f) => f.kind)).toEqual(["draft", "note"]);
    expect(run.feeds[1]).toMatchObject({ text: "Draft one has gone to all five.", to: null, draft_version: 1 });
  });

  test("filler like a bare [empty message] is skipped; other untagged text is a note", () => {
    const { run } = drive([maitre("[empty message]"), maitre("  [empty message]  "), maitre("Thinking it over.")]);
    expect(run.feeds.map((f) => [f.kind, f.text])).toEqual([["note", "Thinking it over."]]);
    expect(run.errors(false) + run.errors(true)).toBe(0);
  });

  test("finalizing as it stands after the nudge applies the open-blocker rule", () => {
    const { run, engine } = drive([
      maitre("[DRAFT v1] One."), ...all((k) => sent(k, card(1))), ...all((k) => (k === "chef" ? block(k) : approve(k))), idle(), idle(),
    ]);
    expect(engine).toEqual([{ kind: "nudge" }, { kind: "turn_end", turn: 1 }]);
    expect(run.plan.final?.finalCall).toBe(true);
    expect(run.feeds.at(-1)).toMatchObject({ kind: "note", phase: "approved" });
    expect(run.feeds.at(-1)?.text).toContain("Chef");
  });

  test("a second [BRIEF] after round 1 is a note", () => {
    const { run } = drive([maitre("[BRIEF] Go."), ...all((k) => sent(k, "SAY: Brief.")), maitre("[BRIEF] All five briefs are out.")]);
    expect(run.feeds.map((f) => f.kind)).toEqual(["brief", "note"]);
    expect(run.feeds[1]).toMatchObject({ text: "All five briefs are out.", to: null });
  });

  test("[APPROVED] over an open blocker is a final call with that agent overruled, plus a note", () => {
    const { run } = drive([
      maitre("[BRIEF] Go."), ...all((k) => sent(k, "SAY: Brief.")), ...all(report),
      maitre("[DRAFT v1] Draft one."), ...all((k) => sent(k, card(1))),
      ...all((k) => (k === "chef" ? block(k) : approve(k))),
      maitre('[APPROVED] Close enough.\n{"rulings": [], "toast": "T", "memory_notes": []}'),
    ]);
    expect(run.plan.final?.finalCall).toBe(true);
    expect(run.feeds.at(-2)).toMatchObject({ kind: "approved" });
    expect(run.feeds.at(-1)).toMatchObject({ kind: "note", phase: "approved", from: "maitre" });
    expect(run.feeds.at(-1)?.text).toContain("Chef");
  });

  test("a blocker approved on a later draft is not open any more", () => {
    const { run } = drive([
      maitre("[DRAFT v1] One."), ...all((k) => sent(k, card(1))), ...all((k) => (k === "chef" ? block(k) : approve(k))),
      maitre("[DRAFT v2] Two."), ...all((k) => sent(k, card(2))), ...all(approve),
      maitre('[APPROVED] Done.\n{"rulings": [], "toast": "T", "memory_notes": []}'),
    ]);
    expect(run.plan.final?.finalCall).toBe(false);
    expect(run.feeds.at(-1)?.kind).toBe("approved");
  });
});

// ---------- Engine loop with a fake session client (no network) ----------

interface Opts { afterApproval?: StreamEvent[]; streamThrows?: boolean; filesThrow?: boolean; turnOne?: StreamEvent[]; nudgeFailures?: number }

/** A fake of the session and files API the loop uses. The first stream yields the script; reopened streams yield nothing. */
function fakeSessions(o: Opts) {
  const sent: string[] = [];
  let opened = 0;
  let nudgeFailures = o.nudgeFailures ?? 0;
  const approved = [maitre('[APPROVED] Done.\n{"rulings": [], "toast": "T", "memory_notes": []}'), idle()];
  const script = [...(o.turnOne ?? approved), ...(o.afterApproval ?? [])];
  const client = {
    beta: {
      sessions: {
        events: {
          stream: async () => {
            const evs = ++opened === 1 ? script : [];
            return {
              controller: new AbortController(),
              async *[Symbol.asyncIterator]() {
                yield* evs;
                if (o.streamThrows) throw new Error("socket hang up");
              },
            };
          },
          send: async (_id: string, body: { events: { type: string; content?: { text: string }[] }[] }) => {
            if (body.events[0]?.content?.[0]?.text === NUDGE && nudgeFailures-- > 0) throw new Error("socket hang up");
            for (const e of body.events) sent.push(e.content?.[0]?.text ?? e.type);
            return {};
          },
          list: async function* (): AsyncGenerator<StreamEvent> {},
        },
      },
      files: {
        list: async function* () {
          if (o.filesThrow) throw new Error("disk full");
          yield { id: "file_1", filename: "party-plan.pdf", mime_type: "application/pdf", downloadable: true };
        },
        download: async () => new Response("%PDF"),
      },
    },
  };
  return { client: client as unknown as Anthropic, sent };
}

async function runLoop(o: Opts) {
  const run = new FakeRun();
  const { client, sent } = fakeSessions(o);
  await new ManagedEngine()["loop"](client, "sesn_test", run);
  const statuses = run.log.filter((e) => e.type === "run_status").map((e) => (e.data as { status: string }).status);
  const pdf = run.log.filter((e) => e.type === "pdf").map((e) => e.data);
  return { run, sent, statuses, pdf };
}

describe("managed engine loop", () => {
  const terminal: StreamEvent = { ...base(), type: "session.error", error: { type: "model_overloaded_error", message: "Overloaded", retry_status: { type: "terminal" } } };
  const cases: [string, Opts][] = [
    ["a terminal session.error", { afterApproval: [terminal] }],
    ["status_terminated", { afterApproval: [{ ...base(), type: "session.status_terminated" }] }],
    ["a stream that keeps dropping", { streamThrows: true }],
    ["a non-HTTP throw while fetching the PDF", { afterApproval: [maitre("[DELIVERED] Written."), idle()], filesThrow: true }],
  ];
  for (const [name, o] of cases) {
    test(`after approval, ${name} fails only the PDF; the run stays approved`, async () => {
      const { run, statuses, pdf } = await runLoop(o);
      expect(statuses).toEqual(["approved"]);
      expect(pdf).toEqual(["building", "failed"]);
      expect(run.errors(true)).toBe(0);
    });
  }

  test("a failure between [APPROVED] and the turn-one idle fails only the PDF; the run stays approved", async () => {
    const approvedOnly = maitre('[APPROVED] Done.\n{"rulings": [], "toast": "T", "memory_notes": []}');
    for (const after of [terminal, { ...base(), type: "session.status_terminated" } as StreamEvent]) {
      const { run, statuses, pdf } = await runLoop({ turnOne: [approvedOnly, after] });
      expect(statuses).toEqual(["approved"]);
      expect(pdf).toEqual(["failed"]);
      expect(run.errors(true)).toBe(0);
    }
  });

  const early = () => [maitre("[BRIEF] Go."), ...all((k) => sent(k, "SAY: Brief.")), ...all(report), idle()];

  test("a nudge that fails to send is retried once", async () => {
    const { sent: sends, statuses, run } = await runLoop({ turnOne: [...early(), ...approvedAfterNudge()], nudgeFailures: 1 });
    expect(sends.filter((t) => t === NUDGE).length).toBe(1);
    expect(statuses).toEqual(["approved"]);
    expect(run.plan.final?.finalCall).toBe(false);
    expect(run.errors(false)).toBe(0);
  });

  test("a nudge that fails twice finalizes the plan as it stands without failing the run", async () => {
    const { sent: sends, statuses, pdf, run } = await runLoop({ turnOne: early(), afterApproval: [maitre("[DELIVERED] Written."), idle()], nudgeFailures: 2 });
    expect(sends.filter((t) => t === NUDGE).length).toBe(0);
    expect(statuses).toEqual(["approved"]);
    expect(pdf).toEqual(["building", "ready"]);
    expect(run.plan.final?.finalCall).toBe(false);
    expect(run.errors(true)).toBe(0);
    expect(run.log).toContainEqual({ type: "error", data: { message: "The nudge could not be sent; finalizing the plan as it stands.", fatal: false } });
  }, 10_000);

  test("turn one ending early gets one nudge on the same session before finalizing", async () => {
    const early = [maitre("[BRIEF] Go."), ...all((k) => sent(k, "SAY: Brief.")), ...all(report), idle()];
    const { sent: sends, statuses, run } = await runLoop({ turnOne: [...early, ...approvedAfterNudge()] });
    expect(sends.filter((t) => t === NUDGE).length).toBe(1);
    expect(statuses).toEqual(["approved"]);
    expect(run.plan.final?.finalCall).toBe(false);
    expect(run.errors(false)).toBe(0); // no "finalizing as it stands"
  });
});

function approvedAfterNudge(): StreamEvent[] {
  return [
    maitre("[DRAFT v1] One."), ...all((k) => sent(k, card(1))), ...all(approve),
    maitre('[APPROVED] Done.\n{"rulings": [], "toast": "T", "memory_notes": []}'), idle(),
  ];
}
