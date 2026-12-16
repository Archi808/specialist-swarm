// Stage engine 2: local orchestration on the Messages API (build-plan.md section 1). Our code is the hub;
// the maître d' is one JSON decision call per step, the specialists keep their own message histories.
import Anthropic from "@anthropic-ai/sdk";
import type { JSONOutputFormat, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { MAX_DRAFTS, SPECIALISTS, type AgentKey, type FeedKind, type FeedPhase, type Limit, type Plan, type SpecialistKey } from "../shared/contracts";
import type { Engine, RunHandle } from "./types";
import { parseReport } from "../report";
import { MAITRE_LOCAL_SYSTEM, SPECIALIST_SPECS, openingMessage } from "../roster";
import { CutOffError, callText, extractGuests, isObj, str, strs, thinkingFor, type LlmClient } from "../guests";

const MAITRE_MODEL = process.env.MODEL_MAITRE ?? "claude-opus-5-5";
const REPORT_TOKENS = 6000;
const VERDICT_TOKENS = 200;
const MAITRE_TOKENS = 4000;
const CALL_TIMEOUT_MS = 45_000;
/** Consecutive follow-up rounds before a draft is forced. */
const MAX_FOLLOWUP_ROUNDS = 2;
/** Hard stop on maître d' decisions, whatever it answers. */
const MAX_STEPS = 20;
const CUT_OFF_RETRY = "Your reply was cut off. Resend your full slice, more compactly.";
const VERDICT_CUT_OFF_RETRY = "Your reply was cut off. Reply again: SAY line, then the verdict JSON only.";
const DECISION_CUT_OFF_RETRY = "Your reply was cut off. Reply again with the decision JSON only, shorter.";
/** Each specialist's core slice; the loop does not draft while one is missing or empty. */
const CORE_SLICE: Record<SpecialistKey, [string, (p: Plan) => number]> = {
  chef: ["menu", (p) => p.menu.length],
  seating: ["seating.seats", (p) => p.seating.seats.length],
  scheduler: ["timeline", (p) => p.timeline.length],
  budget: ["shopping.items", (p) => p.shopping.items.length],
  entertainment: ["playlist", (p) => p.playlist.length],
};

type Action = "followup" | "draft" | "final";
interface Followup { agent: SpecialistKey; say: string; message: string }
interface Decision { say: string; clashes: string[]; rulings: string[]; followups: Followup[]; action: Action; toast: string; memory_notes: string[] }

const strArr = { type: "array", items: { type: "string" } };
const DECISION_FORMAT: JSONOutputFormat = {
  type: "json_schema",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["say", "clashes", "rulings", "followups", "action", "toast", "memory_notes"],
    properties: {
      say: { type: "string" },
      clashes: strArr,
      rulings: strArr,
      followups: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["agent", "say", "message"],
          properties: { agent: { type: "string", enum: [...SPECIALISTS] }, say: { type: "string" }, message: { type: "string" } },
        },
      },
      action: { type: "string", enum: ["followup", "draft", "final"] },
      toast: { type: "string" },
      memory_notes: strArr,
    },
  },
};

const isSpecialist = (v: unknown): v is SpecialistKey => typeof v === "string" && (SPECIALISTS as readonly string[]).includes(v);
const nameOf = (k: SpecialistKey): string => SPECIALIST_SPECS.find((s) => s.key === k)?.name ?? k;
const isLimit = (v: unknown): v is Limit => v === "allergy" || v === "budget" || v === "oven" || v === "tension";

export function toDecision(v: unknown): Decision | null {
  if (!isObj(v) || (v.action !== "followup" && v.action !== "draft" && v.action !== "final")) return null;
  const seen = new Set<SpecialistKey>();
  const followups: Followup[] = [];
  for (const f of Array.isArray(v.followups) ? v.followups : []) {
    // One follow-up per agent per batch, so parallel calls never share a history.
    if (isObj(f) && isSpecialist(f.agent) && typeof f.message === "string" && !seen.has(f.agent)) {
      seen.add(f.agent);
      followups.push({ agent: f.agent, say: str(f.say), message: f.message });
    }
  }
  return { say: str(v.say), clashes: strs(v.clashes), rulings: strs(v.rulings), followups, action: v.action, toast: str(v.toast), memory_notes: strs(v.memory_notes) };
}

export class LocalEngine implements Engine {
  constructor(private readonly client: LlmClient = new Anthropic()) {}

  async start(run: RunHandle): Promise<void> {
    try {
      await new LocalRun(run, this.client).go();
    } catch (err) {
      run.emit("error", { message: `Local engine stopped: ${err instanceof Error ? err.message : String(err)}`, fatal: true });
      run.emit("run_status", { status: "failed", engine: "local" });
    }
  }
}

/** State of one dinner: per-agent histories, round and draft counters, rulings so far. */
class LocalRun {
  private readonly histories = new Map<AgentKey, MessageParam[]>();
  private round = 1;
  private drafts = 0;
  private readonly rulings: string[] = [];
  /** Agents already given their one forced follow-up for a missing core slice. */
  private readonly forced = new Set<SpecialistKey>();
  private lastPlanVersion = -1;

  constructor(private readonly run: RunHandle, private readonly client: LlmClient) {}

  async go(): Promise<void> {
    const run = this.run;
    run.emit("run_status", { status: "extracting", engine: "local" });
    const g = await extractGuests(run.brief, this.client);
    run.guests = g.guests;
    run.constraints = g.constraints; // RunHandle's setter pushes these into the PlanBuilder.
    run.emit("guests", g);
    run.emit("run_status", { status: "running", engine: "local" });
    this.emitPlan();

    // Steps 1-2: the maître d's brief line and the five reports run in parallel; report lines wait for the brief line.
    const c = g.constraints;
    const opening = openingMessage(run);
    const brief = this.decide(`STEP: brief\nDRAFT: 0 of ${MAX_DRAFTS}\n\n${opening}`).then((d) => {
      const budget = c.budget_eur === null ? "no budget given" : `EUR ${c.budget_eur} to spend`;
      this.feed("brief", "brief", "maitre", "all", d?.say || `Briefing the cabinet: ${c.guest_count} at the table, ${c.day} at ${c.arrival_time}, ${budget}.`);
    });
    const reports = await Promise.all(SPECIALISTS.map((k) => this.report(k, opening, "reports", brief)));
    let step = "reports";
    let body = reports.join("\n\n");

    let followupRounds = 0;
    for (let i = 0; i < MAX_STEPS; i++) {
      const approved = this.drafts > 0 && this.allApproved();
      const mustFinal = approved || this.drafts >= MAX_DRAFTS;
      const mustDraft = !mustFinal && followupRounds >= MAX_FOLLOWUP_ROUNDS;
      const d = await this.decide(`STEP: ${step}\nDRAFT: ${this.drafts} of ${MAX_DRAFTS}\n${this.rule(approved, mustFinal, mustDraft)}\n\n${body}`);

      // The loop rules are enforced here, not trusted to the model.
      let action: Action = d?.action ?? (mustFinal ? "final" : "draft");
      if (mustFinal) action = "final";
      else if (action === "final" || (action === "followup" && (mustDraft || !d?.followups.length))) action = "draft";

      for (const x of d?.clashes ?? []) this.feed("clash", this.drafts ? "revise" : "followup", "maitre", null, x);
      for (const x of d?.rulings ?? []) this.feed("ruling", !this.drafts ? "followup" : mustFinal ? "approved" : "revise", "maitre", null, x);
      this.rulings.push(...(d?.rulings ?? []));

      if (action === "final") return this.finish(d, !approved);

      // No draft while a core slice is missing: one forced follow-up per agent per run, then proceed.
      const forced = action === "draft" ? this.forceMissing() : [];
      if (action === "followup" || forced.length) {
        if (!forced.length) followupRounds++;
        this.round++;
        const phase: FeedPhase = this.drafts ? "revise" : "followup";
        if (this.drafts) {
          run.plan.revising();
          this.emitPlan();
        }
        if (d?.say && !forced.length) this.feed(this.drafts ? "revise" : "note", phase, "maitre", null, d.say);
        const replies = await Promise.all(
          (forced.length ? forced : (d?.followups ?? [])).map((f) => {
            this.feed("followup", phase, "maitre", f.agent, f.say || f.message.slice(0, 140));
            return this.report(f.agent, `SAY: ${f.say}\n${f.message}`, phase);
          }),
        );
        step = "followup_replies";
        body = replies.join("\n\n");
        continue;
      }

      // Steps 4-5: draft card from the backend to all five, verdicts in parallel.
      followupRounds = 0;
      this.drafts = run.plan.startDraft();
      this.round++;
      this.feed("draft", "draft", "maitre", "all", d?.say || `Draft v${this.drafts} is going out to everyone.`);
      this.emitPlan();
      const card = run.plan.draftCard();
      const verdicts = await Promise.all(SPECIALISTS.map((k) => this.review(k, card)));
      step = "verdicts";
      body = `DRAFT CARD:\n${card}\n\nVERDICTS:\n${verdicts.join("\n")}`;
    }
    this.finish(null, !this.allApproved());
  }

  /** The backend's rule for this step, stated to the maître d' (and enforced in go() whatever it answers). */
  private rule(approved: boolean, mustFinal: boolean, mustDraft: boolean): string {
    return approved
      ? 'All five approved. Answer action "final" with the rulings, the toast and one to three memory notes.'
      : mustFinal
        ? `Draft v${MAX_DRAFTS} was the last. Answer action "final": in "say", name the blocker you overrule and why.`
        : mustDraft
          ? 'Follow-ups are done. Answer action "draft".'
          : 'Answer "followup" with targeted follow-ups (exact constraints as numbers), or "draft" once every slice reflects the ruled menu.';
  }

  private finish(d: Decision | null, finalCall: boolean): void {
    const run = this.run;
    run.plan.finalize([...new Set(this.rulings)], d?.toast ?? "", d?.memory_notes ?? [], finalCall);
    const fallback = finalCall ? "Final call: the open blockers are overruled." : "All five approve. The plan is final.";
    this.feed(finalCall ? "final_call" : "approved", "approved", "maitre", null, d?.say || fallback);
    this.emitPlan();
    run.emit("run_status", { status: "approved", engine: "local" });
    run.setPdf("print_only");
  }

  /** Follow-ups for specialists whose core slice is missing or empty and who have not had their forced one yet. */
  private forceMissing(): Followup[] {
    const plan = this.run.plan.snapshot();
    const out: Followup[] = [];
    for (const k of SPECIALISTS) {
      const [field, size] = CORE_SLICE[k];
      if (size(plan) > 0 || this.forced.has(k)) continue;
      this.forced.add(k);
      out.push({ agent: k, say: `Your ${field} is missing. Resend your full slice.`, message: `The plan has no ${field} from you yet. Resend your full slice now: a SAY line, then the JSON object with "slice".` });
    }
    return out;
  }

  private allApproved(): boolean {
    const a = this.run.plan.snapshot().approvals;
    return SPECIALISTS.every((k) => a[k].status === "approve");
  }

  private feed(kind: FeedKind, phase: FeedPhase, from: AgentKey, to: AgentKey | "all" | null, text: string): void {
    this.run.feed({ kind, phase, from, to, text, round: this.round, draft_version: this.drafts });
  }

  /** Emits the plan only when its version changed since the last emit. */
  private emitPlan(): void {
    const plan = this.run.plan.snapshot();
    if (plan.version === this.lastPlanVersion) return;
    this.lastPlanVersion = plan.version;
    this.run.emit("plan", plan);
  }

  private error(message: string): void {
    this.run.emit("error", { message, fatal: false });
  }

  /**
   * One turn for one agent on its own history. null on failure or timeout (a non-fatal error is emitted).
   * A reply cut off at max_tokens is a non-fatal error; with a retryCutOff message the agent is asked once to resend, else the partial text is returned.
   */
  private async ask(agent: AgentKey, content: string, maxTokens: number, format?: JSONOutputFormat, retryCutOff?: string): Promise<string | null> {
    const spec = agent === "maitre" ? { model: MAITRE_MODEL, system: MAITRE_LOCAL_SYSTEM } : SPECIALIST_SPECS.find((s) => s.key === agent);
    if (!spec) {
      this.error(`${agent}: no roster entry`);
      return null;
    }
    const messages: MessageParam[] = [...(this.histories.get(agent) ?? []), { role: "user", content }];
    this.histories.set(agent, messages); // kept even on failure, so the next message still has the context
    const t = thinkingFor(spec.model);
    this.run.emit("agent_status", { agent, status: "working" });
    try {
      const text = await callText(
        this.client,
        { model: spec.model, max_tokens: maxTokens, system: spec.system, messages, ...t, ...(format ? { output_config: { ...t.output_config, format } } : {}) },
        CALL_TIMEOUT_MS,
      );
      this.histories.set(agent, [...messages, { role: "assistant", content: text.trim() || "(no reply)" }]);
      return text;
    } catch (err) {
      if (!(err instanceof CutOffError)) {
        this.error(`${agent}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
      this.histories.set(agent, [...messages, { role: "assistant", content: err.partial.trim() || "(no reply)" }]);
      this.error(`${agent}: ${err.message}${retryCutOff ? ", asking once more" : ""}`);
      if (!retryCutOff) return err.partial;
    } finally {
      this.run.emit("agent_status", { agent, status: "done" });
    }
    return this.ask(agent, retryCutOff, maxTokens, format);
  }

  private async decide(content: string): Promise<Decision | null> {
    const text = await this.ask("maitre", content, MAITRE_TOKENS, DECISION_FORMAT, DECISION_CUT_OFF_RETRY);
    if (text === null) return null;
    const d = toDecision(parseReport(text).json);
    if (!d) this.error("maitre: unreadable decision JSON, continuing with the default step");
    return d;
  }

  /** A report or follow-up reply: feed line, slice applied, plan emitted. Returns the raw text for the maître d'. */
  private async report(agent: SpecialistKey, content: string, phase: FeedPhase, after?: Promise<void>): Promise<string> {
    const text = await this.ask(agent, content, REPORT_TOKENS, undefined, CUT_OFF_RETRY);
    await after;
    if (text === null) {
      this.feed("note", phase, agent, "maitre", "No answer this round.");
      return `${nameOf(agent)}: (unreadable)`;
    }
    const { say, json } = parseReport(text);
    this.feed("report", phase, agent, "maitre", say || "(no SAY line)");
    if (!isObj(json) || json.slice === undefined) this.error(`${agent}: reply had no readable slice JSON, slice unchanged`);
    else {
      const problems = this.run.plan.apply(agent, json.slice);
      if (problems.length) this.error(`${agent}: ${problems.join("; ")}`);
    }
    this.emitPlan();
    return `${nameOf(agent)}: ${text.trim()}`;
  }

  /** A verdict on the draft card. Unreadable verdicts leave the tile pending. Returns a one-line summary for the maître d'. */
  private async review(agent: SpecialistKey, card: string): Promise<string> {
    const text = await this.ask(agent, `SAY: Draft v${this.drafts} for your review.\n${card}`, VERDICT_TOKENS, undefined, VERDICT_CUT_OFF_RETRY);
    const who = nameOf(agent);
    if (text === null) return `${who}: (unreadable, tile stays pending)`;
    const { say, json } = parseReport(text);
    const v = isObj(json) ? json : {};
    if (v.verdict !== "approve" && v.verdict !== "blocker") {
      this.feed("note", "review", agent, "maitre", say || "No readable verdict.");
      this.error(`${agent}: no readable verdict on draft v${this.drafts}, tile stays pending`);
      return `${who}: (unreadable, tile stays pending)`;
    }
    const reason = str(v.reason);
    const limit = isLimit(v.limit) ? v.limit : null;
    this.run.plan.verdict(agent, v.verdict, reason, limit);
    const blocks = v.verdict === "blocker" && limit !== null;
    this.feed(blocks ? "blocker" : "approve", "review", agent, "maitre", say || reason || v.verdict);
    this.emitPlan();
    if (blocks) return `${who}: BLOCKER (${limit}): ${reason}`;
    return v.verdict === "blocker" ? `${who}: approve (blocked without a hard limit, so it counts as approve: ${reason})` : `${who}: approve${reason ? `: ${reason}` : ""}`;
  }
}
