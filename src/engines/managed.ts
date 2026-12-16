// Stage engine 1: Managed Agents multiagent session (build-plan.md section 1, WP3).
// translate() is a pure state machine over session-level events; applyActions() puts its output on a RunHandle.
import Anthropic from "@anthropic-ai/sdk";
import { mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_DRAFTS,
  type AgentActivity,
  type AgentKey,
  type FeedEvent,
  type FeedPhase,
  type Limit,
  type SpecialistKey,
} from "../shared/contracts";
import type { Engine, RunHandle } from "./types";
import { parseMaitreLines, parseReport } from "../report";
import { NAME_TO_KEY, SPECIALIST_SPECS, deliverMessage, openingMessage } from "../roster";
import { extractGuests } from "../guests";

export type StreamEvent = Anthropic.Beta.Sessions.BetaManagedAgentsStreamSessionEvents;
type Feed = Omit<FeedEvent, "id">;

export type Action =
  | { kind: "feed"; e: Feed }
  | { kind: "status"; agent: AgentKey; status: AgentActivity }
  | { kind: "apply"; agent: SpecialistKey; slice: unknown }
  | { kind: "start_draft" }
  | { kind: "verdict"; agent: SpecialistKey; verdict: "approve" | "blocker"; reason: string; limit: Limit | null }
  | { kind: "revising" }
  | { kind: "finalize"; rulings: string[]; toast: string; memoryNotes: string[]; finalCall: boolean }
  | { kind: "error"; message: string; fatal: boolean }
  | { kind: "confirm_tools"; ids: string[] }
  | { kind: "turn_end"; turn: 1 | 2 }
  | { kind: "nudge" }
  | { kind: "failed"; message: string };

export interface TranslatorState {
  turn: 1 | 2;
  round: number;
  draftVersion: number;
  phase: FeedPhase;
  lastWasSend: boolean;
  received: number;
  briefed: boolean; // a [BRIEF] line was shown; later ones become notes
  awaitingVerdict: Set<SpecialistKey>;
  openBlockers: Set<SpecialistKey>; // blocked and not approved since
  nudged: boolean; // turn one ended early once and was nudged to continue
  finalized: boolean;
  done: boolean;
}

export function initialState(): TranslatorState {
  return { turn: 1, round: 0, draftVersion: 0, phase: "brief", lastWasSend: false, received: 0,
    briefed: false, awaitingVerdict: new Set(), openBlockers: new Set(), nudged: false, finalized: false, done: false };
}

const LIMITS: readonly Limit[] = ["allergy", "budget", "oven", "tension"];
export const NUDGE = "Continue the seven steps from where you stopped. You must end with [APPROVED] or [FINAL].";
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);

export function agentKey(name: string | null | undefined): AgentKey | null {
  return name ? NAME_TO_KEY[name] ?? null : null; // NAME_TO_KEY normalizes case, accents and spacing
}
const specialist = (k: AgentKey | null): SpecialistKey | null => (k && k !== "maitre" ? k : null);

export function blockText(content: ReadonlyArray<{ type: string }>): string {
  return content.map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).join("\n").trim();
}

function sayOf(text: string, say: string): string {
  return say.trim() || text.slice(0, 140);
}

function feed(s: TranslatorState, kind: FeedEvent["kind"], phase: FeedPhase, from: AgentKey, to: FeedEvent["to"], text: string, round = s.round): Action {
  return { kind: "feed", e: { kind, phase, from, to, text, round, draft_version: s.draftVersion } };
}

function maitreMessage(text: string, s: TranslatorState): Action[] {
  const out: Action[] = [];
  const lines = parseMaitreLines(text);
  // Skip filler the model sometimes emits between thread messages, e.g. a bare "[empty message]".
  if (lines.length === 0 && text && !/^\[[^\]]*\]$/.test(text.trim())) out.push(feed(s, "note", s.phase, "maitre", null, text.slice(0, 280)));
  for (const line of lines) {
    switch (line.tag) {
      case "BRIEF":
        if (s.briefed) out.push(feed(s, "note", s.phase, "maitre", null, line.text));
        else out.push(feed(s, "brief", "brief", "maitre", "all", line.text, s.round + 1));
        s.briefed = true;
        break;
      case "CLASH":
        s.phase = s.draftVersion > 0 ? "revise" : "followup";
        out.push(feed(s, "clash", s.phase, "maitre", null, line.text));
        break;
      case "RULING":
        out.push(feed(s, "ruling", s.phase, "maitre", null, line.text));
        break;
      case "DRAFT": {
        const n = line.version ?? 0;
        // A repeated [DRAFT vN] (N not ahead of the current draft) is a note, like a repeated [BRIEF].
        if (n <= s.draftVersion) out.push(feed(s, "note", s.phase, "maitre", null, line.text));
        else out.push(...startDraft(s, n), feed(s, "draft", "draft", "maitre", "all", line.text, s.round + 1));
        break;
      }
      case "REVISE":
        s.phase = "revise";
        out.push({ kind: "revising" }, feed(s, "revise", "revise", "maitre", null, line.text));
        break;
      case "APPROVED":
      case "FINAL": {
        const finalCall = line.tag === "FINAL";
        if (s.finalized) {
          out.push(feed(s, "note", s.phase, "maitre", null, line.text));
          break;
        }
        const j = isRecord(line.json) ? line.json : {};
        if (!isRecord(line.json)) out.push({ kind: "error", message: `No readable JSON after [${line.tag}]`, fatal: false });
        s.phase = "approved";
        s.finalized = true;
        const overruled = openBlockerNames(s);
        out.push(
          { kind: "finalize", rulings: strings(j.rulings), toast: typeof j.toast === "string" ? j.toast : "", memoryNotes: strings(j.memory_notes), finalCall: finalCall || overruled.length > 0 },
          feed(s, finalCall ? "final_call" : "approved", "approved", "maitre", "all", line.text),
        );
        if (!finalCall && overruled.length) out.push(overruledNote(s, overruled));
        break;
      }
      case "DELIVERED":
        out.push(feed(s, "delivered", "deliver", "maitre", null, line.text));
        break;
    }
  }
  return out;
}

const openBlockerNames = (s: TranslatorState): string[] => [...s.openBlockers].map((k) => SPECIALIST_SPECS.find((x) => x.key === k)?.name ?? k);
const overruledNote = (s: TranslatorState, names: string[]): Action =>
  feed(s, "note", "approved", "maitre", null, `Approved with an open blocker from ${names.join(", ")}, so it counts as overruled.`);

/**
 * Ends turn one without [APPROVED] or [FINAL]: finalizes the plan as it stands. As with [APPROVED],
 * an open blocker makes it a final call with that agent overruled.
 */
export function finalizeAsItStands(s: TranslatorState, why: string): Action[] {
  s.finalized = true;
  const overruled = openBlockerNames(s);
  const out: Action[] = [
    { kind: "error", message: `${why}; finalizing the plan as it stands.`, fatal: false },
    { kind: "finalize", rulings: [], toast: "", memoryNotes: [], finalCall: overruled.length > 0 },
  ];
  if (overruled.length) out.push(overruledNote(s, overruled));
  s.turn = 2;
  s.phase = "deliver";
  return [...out, { kind: "turn_end", turn: 1 }];
}

/** Starts draft N only when N is ahead of the current draft; a repeated tag or card for the same N changes nothing. */
function startDraft(s: TranslatorState, n: number): Action[] {
  if (n <= s.draftVersion) return [];
  s.phase = "review";
  if (s.draftVersion >= MAX_DRAFTS) return [];
  s.draftVersion += 1;
  return [{ kind: "start_draft" }];
}

function threadSent(to: SpecialistKey, text: string, s: TranslatorState): Action[] {
  const out: Action[] = [{ kind: "status", agent: to, status: "working" }];
  if (!s.lastWasSend) s.round += 1;
  s.lastWasSend = true;
  const card = /^DRAFT v(\d+)/m.exec(text);
  if (card) {
    out.push(...startDraft(s, Number(card[1]))); // starts a draft only if the maitre skipped the [DRAFT vN] tag
    s.awaitingVerdict.add(to);
    return out;
  }
  s.awaitingVerdict.delete(to);
  if (s.received === 0 && s.draftVersion === 0) return out; // round-one brief: covered by [BRIEF]
  s.phase = s.draftVersion > 0 ? "revise" : "followup";
  out.push(feed(s, "followup", s.phase, "maitre", to, sayOf(text, parseReport(text).say)));
  return out;
}

function threadReceived(from: SpecialistKey, text: string, s: TranslatorState): Action[] {
  s.received += 1;
  const { say: rawSay, json } = parseReport(text);
  const say = sayOf(text, rawSay);
  const out: Action[] = [];
  if (s.phase === "brief") s.phase = "reports";
  const reportPhase: FeedPhase = s.draftVersion > 0 ? "revise" : s.phase === "reports" ? "reports" : "followup";
  if (isRecord(json) && (json.verdict === "approve" || json.verdict === "blocker")) {
    s.awaitingVerdict.delete(from);
    const limit = LIMITS.find((l) => l === json.limit) ?? null;
    const reason = typeof json.reason === "string" ? json.reason : "";
    if (json.verdict === "blocker" && limit === null) {
      out.push({ kind: "error", message: `${from} blocked without a valid limit; counted as approve`, fatal: false });
    }
    const verdict = json.verdict === "blocker" && limit ? "blocker" : "approve";
    if (verdict === "blocker") s.openBlockers.add(from);
    else s.openBlockers.delete(from);
    out.push(feed(s, verdict, "review", from, "maitre", say), { kind: "verdict", agent: from, verdict, reason, limit });
  } else if (isRecord(json) && "slice" in json) {
    out.push(feed(s, "report", reportPhase, from, "maitre", say), { kind: "apply", agent: from, slice: json.slice });
  } else {
    const kind = s.awaitingVerdict.has(from) ? "note" : "report";
    out.push(feed(s, kind, kind === "note" ? "review" : reportPhase, from, "maitre", say),
      { kind: "error", message: `Could not read the JSON in ${from}'s reply`, fatal: false });
  }
  out.push({ kind: "status", agent: from, status: "done" });
  return out;
}

/** Pure translation of one session-level event. Mutates only `s`. */
export function translate(event: StreamEvent, s: TranslatorState): Action[] {
  if (s.done) return [];
  if (event.type === "agent.message" || event.type === "agent.thread_message_received") s.lastWasSend = false;
  switch (event.type) {
    case "agent.message":
      return maitreMessage(blockText(event.content), s);
    case "agent.thread_message_sent": {
      const to = specialist(agentKey(event.to_agent_name));
      return to ? threadSent(to, blockText(event.content), s) : [];
    }
    case "agent.thread_message_received": {
      const from = specialist(agentKey(event.from_agent_name));
      return from ? threadReceived(from, blockText(event.content), s) : [];
    }
    case "session.thread_status_running":
    case "session.thread_status_idle": {
      const k = agentKey(event.agent_name);
      if (!k) return [];
      const idle = event.type === "session.thread_status_idle";
      if (idle && event.stop_reason.type === "requires_action") return [];
      return [{ kind: "status", agent: k, status: idle ? "done" : "working" }];
    }
    case "session.status_running":
      return [{ kind: "status", agent: "maitre", status: "working" }];
    case "session.status_idle": {
      const reason = event.stop_reason;
      if (reason.type === "requires_action") return [{ kind: "confirm_tools", ids: reason.event_ids }];
      const out: Action[] = [{ kind: "status", agent: "maitre", status: "idle" }];
      if (s.turn === 2) {
        s.done = true;
        return [...out, { kind: "turn_end", turn: 2 }];
      }
      if (!s.finalized) {
        if (reason.type !== "end_turn") {
          s.done = true;
          return [...out, { kind: "failed", message: `The session stopped (${reason.type}) before the plan was approved.` }];
        }
        if (!s.nudged) {
          s.nudged = true;
          return [...out, { kind: "nudge" }];
        }
        return [...out, ...finalizeAsItStands(s, "Turn ended without [APPROVED] or [FINAL]")];
      }
      s.turn = 2;
      s.phase = "deliver";
      return [...out, { kind: "turn_end", turn: 1 }];
    }
    case "session.error": {
      const message = `Session error: ${event.error.message}`;
      if (event.error.retry_status.type === "retrying") return [{ kind: "error", message, fatal: false }];
      s.done = true;
      return [{ kind: "failed", message }];
    }
    case "session.status_terminated":
      s.done = true;
      return [{ kind: "failed", message: "The session was terminated." }];
    default:
      return [];
  }
}

/** Applies RunHandle actions; returns the engine-level ones (confirm_tools, turn_end, failed). */
export function applyActions(run: RunHandle, actions: Action[]): Action[] {
  const rest: Action[] = [];
  let planChanged = false;
  for (const a of actions) {
    switch (a.kind) {
      case "feed": run.feed(a.e); break;
      case "status": run.emit("agent_status", { agent: a.agent, status: a.status }); break;
      case "error": run.emit("error", { message: a.message, fatal: a.fatal }); break;
      case "apply":
        for (const p of run.plan.apply(a.agent, a.slice)) run.emit("error", { message: `${a.agent}: ${p}`, fatal: false });
        planChanged = true;
        break;
      case "start_draft": run.plan.startDraft(); planChanged = true; break;
      case "verdict": run.plan.verdict(a.agent, a.verdict, a.reason, a.limit); planChanged = true; break;
      case "revising": run.plan.revising(); planChanged = true; break;
      case "finalize": run.plan.finalize(a.rulings, a.toast, a.memoryNotes, a.finalCall); planChanged = true; break;
      default: rest.push(a);
    }
  }
  if (planChanged) run.emit("plan", run.plan.snapshot());
  return rest;
}

// ---------- Engine ----------

export interface SwarmIds {
  environment_id: string;
  maitre: { id: string; version: number };
}

export function readSwarmIds(path = join(import.meta.dir, "..", "..", ".swarm_ids.json")): SwarmIds {
  if (!existsSync(path)) throw new Error("Missing .swarm_ids.json. Run `bun run setup:agents` first.");
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(raw) || typeof raw.environment_id !== "string" || !isRecord(raw.maitre)
    || typeof raw.maitre.id !== "string" || typeof raw.maitre.version !== "number") {
    throw new Error(".swarm_ids.json is malformed. Rerun `bun run setup:agents`.");
  }
  return { environment_id: raw.environment_id, maitre: { id: raw.maitre.id, version: raw.maitre.version } };
}

const RUNS_DIR = join(import.meta.dir, "..", "..", "runs");
const TURN_ONE_MS = 6 * 60_000;
/** A fresh turn-one watchdog once the nudge is sent. */
const NUDGE_MS = 4 * 60_000;
const NUDGE_RETRY_MS = 2000;
const PDF_MS = 180_000;
const BETAS: Anthropic.Beta.AnthropicBeta[] = ["managed-agents-2026-04-01"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ManagedEngine implements Engine {
  /** Optional tap for the smoke script: every raw session event. */
  onEvent?: (event: StreamEvent) => void;
  /** Set once the session exists. */
  sessionId: string | null = null;

  async start(run: RunHandle): Promise<void> {
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    try {
      const ids = readSwarmIds();
      run.emit("run_status", { status: "extracting", engine: "managed" });
      const [session] = await Promise.all([
        client.beta.sessions.create({
          agent: { type: "agent", id: ids.maitre.id, version: ids.maitre.version },
          environment_id: ids.environment_id,
          title: `Dinner Party Swarm ${run.id}`,
        }),
        extractGuests(run.brief).then((extracted) => {
          run.guests = extracted.guests;
          run.constraints = extracted.constraints;
          run.emit("guests", extracted);
        }),
      ]);
      this.sessionId = session.id;
      run.emit("run_status", { status: "running", engine: "managed" });
      await this.loop(client, session.id, run);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      run.emit("error", { message, fatal: true });
      run.emit("run_status", { status: "failed", engine: "managed" });
    }
  }

  private async loop(client: Anthropic, sessionId: string, run: RunHandle): Promise<void> {
    const state = initialState();
    const seen = new Set<string>();
    const send = (events: Anthropic.Beta.Sessions.BetaManagedAgentsEventParams[]) =>
      client.beta.sessions.events.send(sessionId, { events });
    const fail = (text: string) => {
      run.feed({ kind: "note", phase: state.phase, from: "maitre", to: null, text, round: state.round, draft_version: state.draftVersion });
      run.emit("error", { message: text, fatal: true });
      run.emit("run_status", { status: "failed", engine: "managed" });
    };
    // Once the plan is approved ([APPROVED], [FINAL] or finalized as it stands), a failure only costs the PDF.
    let approvedSent = false;
    const approve = () => {
      if (!approvedSent) run.emit("run_status", { status: "approved", engine: "managed" });
      approvedSent = true;
    };
    const pdfFailed = (text: string) => {
      approve();
      run.setPdf("failed", undefined, text);
    };
    const nudge = () => send([{ type: "user.message", content: [{ type: "text", text: NUDGE }] }]);
    let stream = await client.beta.sessions.events.stream(sessionId); // open before sending
    let timedOut: "turn1" | "pdf" | null = null;
    const arm = (ms: number, why: "turn1" | "pdf") => setTimeout(() => {
      timedOut = why;
      stream.controller.abort();
    }, ms);
    let timer = arm(TURN_ONE_MS, "turn1");
    let finished = false;
    try {
      await send([{ type: "user.message", content: [{ type: "text", text: openingMessage(run) }] }]);
      for (let attempt = 0; !finished && timedOut === null; attempt++) {
        if (attempt > 3) throw new Error("The session event stream kept closing early.");
        const backlog: StreamEvent[] = [];
        if (attempt > 0) {
          stream = await client.beta.sessions.events.stream(sessionId); // reopen, then catch up from history
          for await (const e of client.beta.sessions.events.list(sessionId)) backlog.push(e);
        }
        try {
          for await (const event of withBacklog(backlog, stream)) {
            if ("id" in event) {
              if (seen.has(event.id)) continue;
              seen.add(event.id);
            }
            this.onEvent?.(event);
            const actions = applyActions(run, translate(event, state));
            for (const a of actions) { // may grow while iterating (a failed nudge finalizes the plan)
              if (a.kind === "confirm_tools") {
                await send(a.ids.map((id) => ({ type: "user.tool_confirmation" as const, tool_use_id: id, result: "allow" as const })));
              } else if (a.kind === "nudge") {
                clearTimeout(timer);
                timer = arm(NUDGE_MS, "turn1");
                const ok = await nudge().then(() => true, () => sleep(NUDGE_RETRY_MS).then(nudge).then(() => true, () => false));
                if (!ok) actions.push(...applyActions(run, finalizeAsItStands(state, "The nudge could not be sent")));
              } else if (a.kind === "failed") {
                if (state.finalized) pdfFailed(`${a.message} Use Print to PDF.`);
                else fail(a.message);
                finished = true;
              } else if (a.kind === "turn_end" && a.turn === 1) {
                clearTimeout(timer);
                approve();
                run.setPdf("building", undefined, "The maître d' is typesetting your party plan...");
                timer = arm(PDF_MS, "pdf");
                await send([{ type: "user.message", content: [{ type: "text", text: deliverMessage(run.plan.snapshot(), run.guests) }] }]);
              } else if (a.kind === "turn_end") {
                clearTimeout(timer);
                finished = true;
                await this.fetchPdf(client, sessionId, run).catch((err: unknown) =>
                  run.setPdf("failed", undefined, `The PDF could not be fetched (${err instanceof Error ? err.message : String(err)}). Use Print to PDF.`));
              }
            }
            if (finished) break;
          }
        } catch (err) {
          // A refused send is final; a dropped or aborted stream falls through to reconnect or timeout handling.
          if (err instanceof Anthropic.APIError && err.status !== undefined && err.status < 500 && err.status !== 429) throw err;
        }
      }
      if (timedOut === "turn1") {
        if (state.finalized) pdfFailed("The session stopped before the PDF was started. Use Print to PDF.");
        else fail(`The maître d' ran past the ${state.nudged ? "4-minute limit after the nudge" : "6-minute limit"}, so this run is stopped. Try again or switch to the Local hub.`);
      }
      if (timedOut === "pdf") pdfFailed("The PDF did not arrive in time. Use Print to PDF.");
    } catch (err) {
      if (!state.finalized) throw err;
      // The plan is already approved: a broken delivery turn only costs the PDF.
      pdfFailed(`The PDF could not be fetched (${err instanceof Error ? err.message : String(err)}). Use Print to PDF.`);
    } finally {
      clearTimeout(timer);
      stream.controller.abort();
      if (timedOut !== null) await send([{ type: "user.interrupt" }]).catch(() => undefined);
    }
  }

  /** Lists session files every 2 s for up to 20 s and saves the first PDF as runs/<id>.pdf. */
  private async fetchPdf(client: Anthropic, sessionId: string, run: RunHandle): Promise<void> {
    for (let i = 0; i < 10; i++) {
      if (i > 0) await sleep(2000);
      for await (const f of client.beta.files.list({ scope_id: sessionId, betas: BETAS })) {
        const isPdf = f.mime_type === "application/pdf" || f.filename.toLowerCase().endsWith(".pdf");
        if (!isPdf || f.downloadable === false) continue;
        const resp = await client.beta.files.download(f.id, { betas: BETAS });
        await mkdir(RUNS_DIR, { recursive: true });
        const path = join(RUNS_DIR, `${run.id}.pdf`);
        await Bun.write(path, await resp.arrayBuffer());
        run.setPdf("ready", path);
        return;
      }
    }
    run.setPdf("failed", undefined, "No PDF was found in the session. Use Print to PDF.");
  }
}

async function* withBacklog(backlog: StreamEvent[], stream: AsyncIterable<StreamEvent>): AsyncGenerator<StreamEvent> {
  yield* backlog;
  yield* stream;
}
