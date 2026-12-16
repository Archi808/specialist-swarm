# Dinner Party Swarm: build plan

Target: a working web MVP in about 30 minutes of wall-clock build time, built by six parallel builders plus one orchestrator.
Source of truth for content: `dinner-party-swarm-plan.txt` (after the WP6 rewrite). This file is the source of truth for interfaces, the roster and the loop.

Revision 3. Changes from revision 2: Bun + TypeScript end to end (no Python anywhere), the demo is always a real live run (replay is a hidden build tool), a live run of 2 to 3 minutes is accepted, and the approve-or-block loop allows up to five drafts.

---

## 0. What the docs settled

Checked on 2026-12-16 against the live Managed Agents docs. The coordinator verified that `@anthropic-ai/sdk` 1.22.0 has beta agents, sessions and events (`thread_message_received`), environments, skills and `multiagent_20261001`. The doc pages show TypeScript samples for every call used below; builders confirm exact signatures with Context7 and the installed package's types before writing SDK calls.

| Question | Answer | Source |
| --- | --- | --- |
| Do thread events carry the message text? | **Yes.** On the session-level stream, `agent.thread_message_sent` has `to_agent_name`, `to_session_thread_id` and `content`; `agent.thread_message_received` has `from_agent_name`, `from_session_thread_id` and `content`. `content` is a list of blocks; text blocks have `.text`. | [Session threads, "Primary thread events"](https://platform.claude.com/docs/en/managed-agents/session-threads) |
| Can a session take a second message? | **Yes, after idle.** A `user.message` resumes an idle session with all thread histories intact. A message sent mid-run is queued, not injected. Used for the PDF turn only. | [Session event stream](https://platform.claude.com/docs/en/managed-agents/events-and-streaming) |
| Is multiagent gated? | Docs say "Multiagent orchestration is in beta on every model", availability "Available", header `managed-agents-2026-04-01`. **Unverified for this workspace** until the first run with the key. | [Multiagent orchestration, "Availability"](https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration) |
| Is there a pre-built PDF skill, and how is it attached? | **Yes.** Pre-built skills are `pptx`, `xlsx`, `docx`, `pdf`, "already available in every workspace". Attach on the agent: `skills: [{ type: "anthropic", skill_id: "pdf" }]`. | [Managed Agents skills](https://platform.claude.com/docs/en/managed-agents/skills) |
| Where does the PDF land, and how is it fetched? | The agent writes to `/mnt/session/outputs/`. List with `client.beta.files.list({ scope_id: session.id, betas: ["managed-agents-2026-04-01"] })`, download with `client.files.download(id)`. Files can appear "a few seconds after the session goes idle". | [Define outcomes, "Retrieve deliverables"](https://platform.claude.com/docs/en/managed-agents/define-outcomes) |
| What tools does the PDF skill need? | **Not stated.** Skills are "filesystem-based". Assumed: `read`, `write` and `bash` from `agent_toolset_20260401`. | Assumption, confirmed or refuted by the smoke run |
| Latency of a run, of sandbox start, of a PDF build | **Not documented. Must be measured.** The skills page warns that mounting skills lengthens sandbox start. | [Managed Agents skills](https://platform.claude.com/docs/en/managed-agents/skills) |

Other facts that shape the build:

- The current config type is `multiagent_20261001`; the repo's `coordinator` type is still accepted. With the new type, **dynamic workflows and inline agents are on by default**. Both are switched off.
- The session-level stream is a condensed view: specialists' own `agent.message` events are not on it, but each report arrives as `agent.thread_message_received` with text. That is all the feed needs.
- Subagent threads are persistent, so follow-ups and draft reviews keep history.
- `claude-opus-5-5` and `claude-sonnet-5-5` are in the docs' supported list.
- The repo's Python files stay as reference for the call sequence only. Nothing in the build runs Python.

---

## 1. Architecture

### Stack

- **Runtime and server:** Bun, `Bun.serve`, no framework. The server has eight routes and one SSE stream; a router library would add an install and nothing else.
- **Frontend:** TypeScript, no framework, bundled by `bun build web/src/main.ts --outdir web/dist` into static files served by the same server.
- **SDK:** `@anthropic-ai/sdk` (1.22.0 or newer).
- **Checks:** `bun test`, and `bunx tsc --noEmit` with `strict: true`. `any` is never used; unknown JSON is typed `unknown` and narrowed by small guard functions.
- **One shared types file**, `src/shared/contracts.ts`, imported by server and browser code, so the contract cannot drift between them.

`package.json` scripts:

| Script | Command |
| --- | --- |
| `start` | `bun build web/src/main.ts --outdir web/dist && bun run src/server.ts` |
| `test` | `bun test` |
| `typecheck` | `tsc --noEmit` |
| `setup:agents` | `bun run scripts/setup-agents.ts` |
| `smoke` | `bun run scripts/smoke.ts` (args: `managed` or `local`) |
| `check:fixture` | `bun run scripts/check-fixture.ts` |

`ANTHROPIC_API_KEY` is read from the environment only. The orchestrator exports it; no builder reads a key file.

### Components

```
Browser (bundled TS, static)         Bun server (one process)
┌──────────────────────────┐         ┌───────────────────────────────────────────┐
│ brief box, buttons       │ POST    │ src/server.ts      HTTP + SSE + PDF       │
│ feed (left)              │────────▶│ src/runs.ts        Run registry, emit(),  │
│ approval board + plan    │◀────────│                    recorder (JSONL)       │
│ (right), print view,     │  SSE    │ src/planBuilder.ts slices -> Plan, draft  │
│ live mode overlay        │         │                    card, approvals        │
└──────────────────────────┘         │ src/guests.ts      free text -> Guest[]   │
                                     │ src/engines/managed.ts  (stage, primary)  │
                                     │ src/engines/local.ts    (stage, fallback) │
                                     │ src/engines/replay.ts   (dev tool only)   │
                                     │ src/roster.ts      6 agents, prompts      │
                                     └───────────────────────────────────────────┘
```

### Slices

Each specialist owns one slice of the Plan and returns it as JSON in its report. The backend keeps the **latest slice per agent** and assembles the Plan from them. The maître d' decides, follows up, drafts, and writes the rulings and toast; it never retypes the full plan JSON.

- The plan panel fills in as reports land, and a follow-up reply overwrites that agent's slice.
- Shopping totals, per head and remaining budget are recomputed by the backend from the items.

### The loop, as the backend sees it

1. `POST /api/runs`. Backend runs `extractGuests(brief)` and emits `guests`.
2. **Brief.** Maître d' gets one message (brief, `Guest[]`, constraints, memory, theme, prices) and sends it to all five specialists at once.
3. **Report.** Five reports land; each becomes a `feed` event and a `plan` snapshot.
4. **Follow up.** Clashes are named; specific agents are sent back with exact constraints. Their replies replace their slices.
5. **Draft.** Maître d' announces draft v1 and sends the draft card to all five. Backend sets `draft_version` and all approvals to `pending`.
6. **Approve or block.** Each reply sets that agent's tile on the approval board.
7. **Revise.** Blockers are fixed by targeted follow-ups, then the next draft goes out. **At most five drafts (v1 to v5)**; after v5 the maître d' makes the final call and open blockers are marked `overruled`.
8. **Deliver.** Backend emits `run_status: approved`. The plan on screen is final. The PDF is then built (managed engine) or offered as print-to-PDF (local engine).

### How the draft is "sent to every agent" in the managed engine

**Decision: one message per thread, carrying a compact draft card. Not a shared file.**

- The maître d' writes one card of roughly 200 words (format in section 2) and sends the same text to all five agents in a single parallel step.
- The card holds only what the hard limits need: dishes with key ingredients, drinks, guest diets, total against budget, oven and hob slots with times, seating order. Each agent already has its own full slice in its thread history.
- Why not a shared file: every specialist would need the `read` tool and a sandbox round trip (one extra model call each, five per draft, up to twenty-five per run), and the feed would show a file path instead of the draft. Messages keep all five specialists tool-less, cost about 1,000 extra output tokens per draft for the maître d', and put the draft text straight onto the session stream.
- In the local engine the backend generates the same card from the Plan (`planBuilder.draftCard()`), so it is exact and costs no model time.

### Event flow to the UI

Every engine calls `run.emit(type, data)`. `emit` assigns `seq` and `t`, appends the envelope to `runs/<run_id>.jsonl`, and pushes it to SSE subscribers. Every live run is recorded this way; recordings are for debugging and for the dev-only replay.

SSE on `Bun.serve`: a `Response` over a `ReadableStream` with `content-type: text/event-stream`. Bun closes idle connections after 10 seconds by default, so the server sets `idleTimeout: 0` (or the per-request `server.timeout(req, 0)`) and sends a comment ping every 10 s. Builder confirms the option name against the installed Bun.

### Stage engine 1 (primary): Managed Agents multiagent

One coordinator (maître d') with five predefined subagents, one session per dinner, two turns: plan, then deliver.

```ts
multiagent: {
  type: "multiagent_20261001",
  subagents: {
    type: "enabled",
    inline_agents: { type: "disabled" },
    predefined_agents: specialistIds.map((id) => ({ type: "agent", id })),
  },
  workflows: { type: "disabled" },
}
```

**Tools and skills, exactly:**

| Agent | Tools | Skills |
| --- | --- | --- |
| Chef, Seating, Scheduler, Budget, Entertainment | none (`tools` omitted) | none |
| Maître d' | `agent_toolset_20260401` with `web_search` and `web_fetch` disabled via `configs` (leaves bash and file tools) | `[{ type: "anthropic", skill_id: "pdf" }]` |

The PDF skill goes on the maître d' because step 7 says the maître d' delivers, and a sixth agent would break the fixed roster. Its prompt forbids any tool use before a `DELIVER:` message.

What this costs (unmeasured, see section 6): the session needs a real sandbox with one skill mounted, which the docs say lengthens sandbox start; a coordinator with tools can wander; the PDF build is several tool calls. To keep that off the show, **the PDF is a separate second turn**:

- Turn one ends at `[APPROVED]` or `[FINAL]`. The plan is final on screen and the print-to-PDF button works immediately.
- The backend then sends `DELIVER:` plus the full Plan JSON (with backend-computed totals, so the PDF matches the screen) on the same session and emits `pdf: building`.
- On idle, the backend lists session files, retrying every 2 s for up to 20 s, downloads the first `.pdf`, saves it as `runs/<run_id>.pdf`, and emits `pdf: ready`. After 180 s without a file it emits `pdf: failed` and the UI keeps the print button.

Translation of session-level events (the TS stream is an async iterable; no threads needed):

| SDK event | Backend action |
| --- | --- |
| `agent.message` (maître d' text) | Split into tagged lines (section 2); each becomes a `feed` event. `[DRAFT vN]` starts a draft and resets approvals to `pending`. Parse the JSON after `[APPROVED]` or `[FINAL]`. |
| `agent.thread_message_sent` | `agent_status: working` for `to_agent_name`. Round-one briefs and draft cards produce no per-agent feed line (the `[BRIEF]` and `[DRAFT vN]` lines cover them). Anything else is a `followup` feed line from the message's `SAY:` line. |
| `agent.thread_message_received` | Parse `SAY:` + JSON. With `slice`: `report` feed line, apply slice, emit `plan`. With `verdict`: `approve` or `blocker` feed line, update approvals, emit `plan`. Then `agent_status: done`. |
| `session.thread_status_running` / `_idle` | `agent_status` only. |
| `session.status_idle`, `stop_reason.type === "end_turn"` | End of turn. Turn one without `[APPROVED]`/`[FINAL]`: finalize anyway and emit a non-fatal `error`. Turn two: fetch the PDF. |
| `session.status_idle`, `requires_action` | Send `user.tool_confirmation` with `allow` for each listed id (only the maître d' has tools). |
| `session.error` | `error` envelope, `run_status: failed`. |

A watchdog fails the run with a clear feed line if turn one passes 6 minutes.

### Stage engine 2 (live fallback): local orchestration on the Messages API

Same roster, prompts, report format, loop and envelopes, with our code as the hub:

- Each specialist is a system prompt plus its own message array in memory, so follow-ups and reviews keep history.
- Rounds run with `Promise.all` on `client.messages.create`.
- The maître d' is one call per step returning JSON: `{ say, clashes[], rulings[], followups: [{ agent, say, message }], action: "followup" | "draft" | "final", toast, memory_notes[] }`.
- On `draft`, the backend builds the card, sends it to all five in parallel, collects verdicts, and hands them to the next maître d' call. Draft counter capped at five, then `final`.
- No PDF build. `pdf` status is `print_only`.

It is still a real live run on whatever brief is typed. It exists because it has no sandbox, no beta dependency, and the loop and draft cap are enforced in code.

### Dev tool only: replay engine

Plays `fixtures/*.jsonl` or `runs/*.jsonl` through the same SSE endpoint, so the UI and server can be built and integrated without spending API calls. It never appears on stage:

- `/api/config` lists `replay` in `engines` only when called with `?dev=1`, and `POST /api/runs` rejects `engine: "replay"` without `dev: true`.
- The UI shows the replay option and speed control only when the page URL has `?dev=1`.

### Choosing between the two stage engines

Both are live. After the first measured runs:

- `managed` is the stage engine if two consecutive runs reach `approved` in about 3 minutes or less and the loop behaves (parallel brief, drafts, verdicts).
- Otherwise the stage engine is `local`, and `managed` stays selectable.

The selector on stage shows "Managed Agents" and "Local hub". There is no canned run to fall back to; if a live run fails on stage, the presenter clicks Plan again on the other engine.

---

## 2. Contracts

All JSON is snake_case. Guest names are the join key everywhere. The host is always the literal name `"Host"`. Every shape below is exported as a TypeScript type from `src/shared/contracts.ts`; enums are string-literal unions.

### AgentKey

`"maitre" | "chef" | "seating" | "scheduler" | "budget" | "entertainment"`

`SPECIALISTS` (order used by the approval board): `["chef", "seating", "scheduler", "budget", "entertainment"]`

`MAX_DRAFTS = 5`, exported from the same file and used by `PlanBuilder`, the local engine, the prompts, the tests and the fixture checker.

### Guest

```json
{
  "name": "Emily",
  "diet": ["vegan"],
  "allergies": [],
  "vibe": "needs care",
  "tensions": ["Mike"],
  "bonds": ["Jess"],
  "notes": "Just got dumped.",
  "is_host": false
}
```

`extractGuests` returns `{ "guests": Guest[], "constraints": { "guest_count": 8, "budget_eur": 120, "ovens": 1, "cook_skill": "mediocre", "day": "Saturday", "arrival_time": "19:00" } }`. `guest_count` includes the host. If the brief's count exceeds the names it mentions, pad with `"Guest 6"` style placeholders. `arrival_time` defaults to `"19:00"`. Any brief must work, not only the sample: missing budget defaults to `null` and the Budget agent then reports cost without a ceiling.

### Plan (full snapshot, sent on every change)

```json
{
  "status": "in_review",
  "version": 14,
  "draft_version": 1,
  "final_call": false,
  "approvals": {
    "chef":          { "status": "blocker", "reason": "Puff pastry on the shopping list contains butter. Emily is vegan.", "limit": "allergy", "draft_version": 1 },
    "seating":       { "status": "approve", "reason": "", "limit": null, "draft_version": 1 },
    "scheduler":     { "status": "approve", "reason": "", "limit": null, "draft_version": 1 },
    "budget":        { "status": "approve", "reason": "", "limit": null, "draft_version": 1 },
    "entertainment": { "status": "pending", "reason": "", "limit": null, "draft_version": 1 }
  },
  "blockers": [ { "agent": "chef", "reason": "Puff pastry on the shopping list contains butter. Emily is vegan.", "limit": "allergy", "draft_version": 1, "resolved": false } ],
  "constraints": { "guest_count": 8, "budget_eur": 120, "ovens": 1, "cook_skill": "mediocre", "day": "Saturday", "arrival_time": "19:00" },
  "theme": { "name": "1920s Paris", "tagline": "...", "roles": [ { "guest": "Emily", "role": "The jazz singer", "hint": "..." } ] },
  "menu": [ { "course": "main", "dish": "Mushroom Wellington", "description": "...", "key_ingredients": ["mushrooms", "vegan puff pastry", "chestnuts"], "difficulty": 3, "prep_ahead": "Make the duxelles the day before.", "dietary_tags": ["vegan"] } ],
  "vetoes": [ { "target": "Beef Wellington", "reason": "Emily is vegan.", "resolved": true } ],
  "wine": [ { "course": "main", "wine": "Light Pinot Noir", "bottles": 3, "price_per_bottle": 9.0, "non_alcoholic": "Sparkling elderflower" } ],
  "seating": { "seats": [ { "position": 0, "guest": "Host", "reason": "Head of the table, nearest the kitchen." } ] },
  "topics": { "Greg": { "opener": "...", "ask": ["the hiking trip"], "avoid": ["how's work"] } },
  "icebreakers": [ { "pair": ["Emily", "Jess"], "prompt": "..." } ],
  "timeline": [ { "day": "day_of", "time": "19:05", "category": "cooking", "task": "Wellington into the oven", "resource": "oven", "duration_min": 45, "alarm": true, "coach": "Wellington in now. Set 45 minutes." } ],
  "shopping": {
    "items": [ { "item": "Chestnut mushrooms", "qty": 1.2, "unit": "kg", "aisle": "Produce", "store": "Supermarket", "unit_price": 6.0, "price": 7.2, "in_price_table": true } ],
    "total": 106.0, "per_head": 13.25, "budget": 120, "remaining": 14.0
  },
  "playlist": [ { "act": "arrival", "title": "Bossa nova welcome", "genre": "bossa nova", "tracks": [ { "title": "...", "artist": "..." } ], "lighting": "Warm, 70%." } ],
  "toast": "",
  "memory_notes": ["You served Emily the lentil curry last time, so not again."],
  "rulings": ["Mushroom Wellington for everyone."]
}
```

Fixed enums and rules:

- `status`: `"drafting"` (reports and follow-ups, no draft yet) `| "in_review"` (a draft is out) `| "revising"` (blockers being fixed) `| "approved"` (final, including a final call).
- `draft_version`: 0 before the first draft, then 1 to 5.
- `approvals[agent].status`: `"pending" | "approve" | "blocker" | "overruled"`. Always all five keys.
- `limit`: `"allergy" | "budget" | "oven" | "tension" | null`. These four are the only grounds for a blocker.
- `blockers`: history across drafts. `resolved` flips to true when that agent approves a later draft. On a final call, open ones stay unresolved and the agent's approval becomes `overruled`.
- `final_call`: true only when the maître d' closed the plan after draft 5 with a blocker still open.
- `menu[].course`: `"starter" | "main" | "dessert"`, exactly three when approved; `difficulty` 1 to 5.
- `timeline`: the whole evening. `day`: `"day_before" | "day_of"`. `category`: `"shopping" | "prep" | "setup" | "cooking" | "guests" | "course" | "entertainment" | "wind_down"`. `resource`: `"oven" | "hob" | "fridge" | "table" | "none"`. `time` is `"HH:MM"` 24h. Sorted by day, then time.
- `playlist[].act`: `"arrival" | "mains" | "dessert"`, exactly three.
- `seating.seats`: clockwise from the host at position 0; seat count equals guests including the host.
- `theme` is `null` when none is chosen. `shopping.budget` and `remaining` are `null` when the brief gave no budget. Missing sections are their empty value, never absent.
- `shopping.total`, `per_head`, `budget`, `remaining` are computed by `PlanBuilder`. Drinks are costed as shopping items; `wine` prices are display only.

Slice ownership (what `planBuilder.apply(agent, slice)` replaces):

| Agent | Plan keys replaced |
| --- | --- |
| chef | `menu`, `vetoes`, `wine` |
| seating | `seating`, `topics`, `icebreakers` |
| scheduler | `timeline` |
| budget | `shopping.items` (totals recomputed) |
| entertainment | `playlist`, `theme` |
| maitre (JSON after `[APPROVED]` / `[FINAL]`) | `rulings`, `toast`, `memory_notes`, `status`, `final_call` |

Slices arrive as `unknown`. `PlanBuilder.apply` validates the owned keys with guard functions and drops anything malformed (with a non-fatal `error` envelope) rather than letting bad shapes reach the UI.

### Specialist reply formats (both stage engines)

A report (first answer, or any follow-up that changes the slice):

```
SAY: Beef Wellington. The boss will be impressed.
{"slice": { ...keys this agent owns... },
 "proposal": {"change": "Beef Wellington as main", "reason": "Impress the boss", "cost": 68, "conflicts": ["budget"]}}
```

A verdict (answer to a draft card):

```
SAY: Blocker. That pastry has butter in it and Emily is vegan.
{"verdict": "blocker", "limit": "allergy", "reason": "Puff pastry on the shopping list contains butter. Emily is vegan."}
```

```
SAY: Approve. I'd have gone bolder on dessert, but taste doesn't block.
{"verdict": "approve"}
```

- Line 1 starts with `SAY:`, in character, at most 35 words. This is the feed text.
- Then one JSON object, no fence, no other prose. A reply has `slice` or `verdict`, never both.
- Parser: `SAY:` by prefix; JSON from the first `{` to the last `}`. If JSON fails: still emit the feed line, skip the update, emit `error` with `fatal: false`. A draft reply with no readable verdict stays `pending`.

### Maître d' output protocol (managed engine)

Every line of its own text starts with one tag:

| Tag | Meaning |
| --- | --- |
| `[BRIEF] <sentence>` | before the first fan-out |
| `[CLASH] <what clashes with what>` | after reports |
| `[RULING] <decision>` | any decision |
| `[DRAFT v1] <sentence>` | a draft is going out (`v1` to `v5`) |
| `[REVISE] <which blocker, who is sent back>` | after a blocked draft |
| `[APPROVED] <sentence>` | all five approved; next line is the JSON |
| `[FINAL] <sentence naming what was overruled>` | final call after draft 5; next line is the JSON |
| `[DELIVERED] <sentence>` | turn two, PDF written |

JSON after `[APPROVED]` or `[FINAL]`: `{"rulings": [...], "toast": "...", "memory_notes": [...]}`.

Every message to a specialist starts with `SAY: <one-line summary>`. A draft message is the `SAY:` line, then the card:

```
DRAFT v1 - reply "approve" or "blocker: <reason>". Only allergies, budget, oven time and known tensions can block. Taste never blocks.
GUESTS: Emily (vegan); Mike x Brian (tension); ...
MENU: starter ... [ingredients]; main ... [ingredients]; dessert ... [ingredients]
DRINKS: ...
BUDGET: EUR 104 of 120
OVEN/HOB: 19:05-19:50 oven Wellington; 19:20-19:30 hob soup; ...
KEY TIMES: guests 19:00, starter 19:30, main 20:00, dessert 20:45
SEATING (clockwise): Host, Boss, Lauren, Greg, Brian, Jess, Emily, Mike
SHOPPING FLAGS: items relevant to diets, e.g. puff pastry (butter)
```

### SSE envelope and FeedEvent

Every SSE message is `id: <seq>` and `data: <envelope JSON>`, default event name. `Envelope` is a discriminated union on `type`.

```json
{ "seq": 12, "t": 8420, "type": "feed", "data": { } }
```

| `type` | `data` |
| --- | --- |
| `run_status` | `{ "status": "starting" \| "extracting" \| "running" \| "approved" \| "failed", "engine": "managed" \| "local" \| "replay" }` |
| `guests` | `{ "guests": Guest[], "constraints": {...} }` |
| `feed` | FeedEvent |
| `agent_status` | `{ "agent": AgentKey, "status": "idle" \| "working" \| "done" }` |
| `plan` | full Plan |
| `pdf` | `{ "status": "building" \| "ready" \| "failed" \| "print_only", "url": "/api/runs/r_ab12/pdf" \| null, "message": "The maître d' is typesetting your party plan..." }` |
| `error` | `{ "message": "...", "fatal": false }` |

FeedEvent:

```json
{
  "id": "f12",
  "kind": "blocker",
  "phase": "review",
  "from": "chef",
  "to": "maitre",
  "text": "Blocker. That pastry has butter in it and Emily is vegan.",
  "round": 4,
  "draft_version": 1
}
```

- `kind`: `"brief" | "report" | "clash" | "followup" | "ruling" | "draft" | "approve" | "blocker" | "revise" | "approved" | "final_call" | "delivered" | "note"`
- `phase` (section header in the feed): `"brief" | "reports" | "followup" | "draft" | "review" | "revise" | "approved" | "deliver"`
- `from`: AgentKey. `to`: AgentKey, `"all"`, or `null`.
- `round`: 1 for the first fan-out, +1 for each later fan-out or follow-up batch.
- `draft_version`: 0 until the first draft, then the draft the event belongs to.

### HTTP endpoints

Base `http://localhost:8787`. Bodies are JSON unless noted.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /` | | `web/index.html`; `/dist/*` and `/styles.css` serve the bundle and stylesheet |
| `GET /api/config` | optional `?dev=1` | `{ "engines": ["managed", "local"], "default_engine": "managed", "sample_brief": "...", "themes": [{"name","tagline"}], "memory": PastDinner[], "recordings": [] }`. `engines` lists only usable ones: `managed` needs the key and `.swarm_ids.json`, `local` needs the key. `replay` and `recordings` are included only with `?dev=1`. |
| `POST /api/runs` | `{ "brief": "...", "engine": "managed", "theme": null }`. `theme` is `null`, a name, or `"roulette"` (server picks). Dev only: `"dev": true, "engine": "replay", "recording": "demo_run", "speed": 2 }`. | `201 { "run_id": "r_ab12", "engine": "managed", "theme": "1920s Paris" }`; `400` for an empty brief or replay without `dev` |
| `GET /api/runs/{run_id}/events` | optional `?after=<seq>` or `Last-Event-ID` | SSE. Buffered envelopes after `seq`, then live. Comment ping every 10 s. |
| `GET /api/runs/{run_id}` | | `{ "run_id", "engine", "status", "guests", "plan", "pdf": {"status","url"} }` |
| `GET /api/runs/{run_id}/pdf` | | `200 application/pdf` with `Content-Disposition: attachment; filename="party-plan.pdf"` when ready; otherwise `404 { "status": "building" \| "failed" \| "print_only" \| "none" }` |
| `POST /api/live/fix` | `{ "problem": "the sauce split", "run_id": "r_ab12" }` | `{ "fix": "..." }` (model call with 8 s timeout, canned answer on timeout) |

`PastDinner`: `{ "date": "2026-10-03", "guests": ["Emily","Jess","Mike"], "served": ["Lentil curry","Baklava"], "hits": ["Baklava vanished"], "misses": ["Curry too spicy for Jess"], "clicked": [["Emily","Jess"]], "notes": "Mike and Brian argued about football." }`

### TypeScript interfaces between packages

Written once in step 0 (section 4) as `src/shared/contracts.ts` (all JSON shapes above) and `src/engines/types.ts` (below). Builders implement or consume these and do not change them.

```ts
// src/engines/types.ts
export interface PlanBuilderApi {
  apply(agent: SpecialistKey, slice: unknown): string[];          // returns validation problems, empty when clean
  startDraft(): number;                                           // draft_version += 1 (max MAX_DRAFTS), approvals -> pending
  verdict(agent: SpecialistKey, verdict: "approve" | "blocker", reason?: string, limit?: Limit | null): void;
  revising(): void;
  finalize(rulings: string[], toast: string, memoryNotes: string[], finalCall: boolean): void;
  draftCard(): string;
  snapshot(): Plan;
}

export interface RunHandle {
  readonly id: string;
  readonly brief: string;
  readonly theme: string | null;
  readonly memory: PastDinner[];
  readonly prices: PriceItem[];
  guests: Guest[];
  constraints: Constraints;
  readonly plan: PlanBuilderApi;
  emit<T extends Envelope["type"]>(type: T, data: Extract<Envelope, { type: T }>["data"]): void;
  feed(e: Omit<FeedEvent, "id">): void;
  setPdf(status: PdfStatus, path?: string, message?: string): void;
}

export interface Engine {
  start(run: RunHandle): Promise<void>;                           // whole run, including delivery
}

export interface AgentSpec {
  key: AgentKey; name: string; model: string; system: string;
  owns: (keyof Plan)[]; reviewLens: string;
}
```

Function signatures owned by packages:

```ts
// src/report.ts (WP1)
export function parseReport(text: string): { say: string; json: unknown | null };
export function parseMaitreLines(text: string): MaitreLine[];     // { tag, version?, text, json? }

// src/guests.ts (WP4)
export function extractGuests(brief: string): Promise<{ guests: Guest[]; constraints: Constraints }>;

// src/roster.ts (WP2)
export const SPECIALIST_SPECS: AgentSpec[];
export const MAITRE: AgentSpec & { tools: unknown[]; skills: unknown[] };   // typed with the SDK's param types, not unknown, in the real file
export const MAITRE_LOCAL_SYSTEM: string;
export const NAME_TO_KEY: Record<string, AgentKey>;
export function openingMessage(run: RunHandle): string;
export function deliverMessage(plan: Plan, guests: Guest[]): string;        // starts with "DELIVER:"
```

Engines are picked by name in `src/server.ts` through dynamic `import()` in a `try/catch`, so the server boots while an engine file is still missing.

---

## 3. Agent roster

Models: maître d' `claude-opus-5-5`, specialists `claude-sonnet-5-5`, read from env (`MODEL_MAITRE`, `MODEL_SPECIALIST`).

Shared rules in every specialist prompt: reply only in the two formats of section 2; `SAY` line in character; a report carries your full slice, never a diff; you never see or address another agent; when you get a draft card, check it only through your review lens and answer `approve` or `blocker`; taste, style and preference never block.

| Key | Name (exact) | Brief for the system prompt | Reads | Writes | Review lens (the only thing it may block on) |
| --- | --- | --- | --- | --- | --- |
| `maitre` | Maitre d' | Calm, British, slightly tired head of the cabinet. Runs the seven steps below exactly. Never writes another agent's slice. Writes the 30-second toast at approval. Builds the PDF only when told `DELIVER:`. | Everything | `rulings`, `toast`, `memory_notes`, status | n/a |
| `chef` | Chef | Ambitious showman with a strict food-safety conscience. Owns the menu, every allergy and diet restriction, and the drinks. First instinct is a showpiece (Wellington, souffle) and it ignores cost until told. Three courses with `key_ingredients`, a 1 to 5 difficulty for this host, and a day-before prep note each. Lists its own vetoes (what it ruled out and why, including hidden ingredients such as butter in pastry, stock, wine fining). One wine and one non-alcoholic pairing per course with bottle counts, prices from the table. Honors the theme and party memory. | Guests, constraints, theme, memory, prices | `menu`, `vetoes`, `wine` | `allergy`: any dish, drink or shopping item that breaks a guest's allergy, diet or religious restriction |
| `seating` | Seating | Plays the table like chess and gossips like a diplomat. Seats everyone clockwise from the host: tensions far apart, bonds together, the shy beside the storyteller, the VIP on the host's right, one reason per seat. One conversation card per guest (opener, ask, avoid) and icebreakers for pairs that need one. Never turns a sensitive fact into a question. Uses "who clicked" from memory and theme roles. | Guests, memory, theme | `seating`, `topics`, `icebreakers` | `tension`: a known-tension pair seated adjacent or facing, or the toast or an icebreaker touching an `avoid` topic |
| `scheduler` | Scheduler | Runs the whole evening by the minute and worries about all of it. Schedules the shopping trip and day-before prep, cleaning and table setup, cooking slots, guest arrival, each course, entertainment moments (playlist act changes, toast, theme reveal) and wind-down. Alone in round one it gives the skeleton and the kitchen limits; with a ruled menu it gives the full timeline with alarms and `coach` lines. Kitchen hard rules: one dish in the oven at a time, no hob double-booking, starter plated before the main leaves the oven, main served within 15 minutes of leaving the oven, times ascending. | Constraints, menu and playlist acts when given | `timeline` | `oven`: an oven or hob clash, or a timing that cannot physically work |
| `budget` | Budget | Cheerfully kills dreams. Alone in round one it gives the per-head figure and the ceiling for the main. With a ruled menu it gives the full shopping list grouped by aisle with store, using only the hardcoded price table (anything else is estimated and flagged `in_price_table: false`), drinks included, quantities scaled to the guest count. | Constraints, prices, menu and drinks when given | `shopping.items` | `budget`: total over the budget |
| `entertainment` | Entertainment | Very confident. Three-act playlist (arrival, mains, dessert), three tracks and one lighting cue per act. With a theme: a tagline and one character role with a hint for every guest. Has opinions about everything else and is told they do not count. | Guests, theme | `playlist`, `theme` | None of its own. It may block only if it spots one of the four hard limits; otherwise it approves, usually with a taste remark. |

### Maître d' rules: the seven steps

1. **Brief.** Emit `[BRIEF]`. Send the host's message with guests, constraints, memory, theme and prices to all five specialists **in one step, in parallel**.
2. **Report.** Wait for all five. Nobody sees anybody else's work, and you do not forward one agent's words to another.
3. **Follow up.** Check the reports against each other:
   - Chef's menu cost against Budget's ceiling. The budget is binding.
   - Chef's menu against Scheduler's kitchen limits (two oven dishes, long hob work).
   - A dish repeated for the same guest from party memory.
   - A missing or unreadable slice.

   For each clash emit `[CLASH]` with the agents and the numbers, then send **one specific agent** back with exact constraints as numbers or named rules ("one main for everyone, vegan, under EUR 40, one 45-minute oven slot"). Use the existing thread. Emit `[RULING]` when the menu is settled, then send Budget and Scheduler the ruled menu and drinks so they can cost and schedule it (in parallel). This step ends when every slice reflects the ruled menu.
4. **Draft.** Emit `[DRAFT v1]`. Write the draft card and send the same card to all five in one step.
5. **Approve or block.** Collect five verdicts. Only allergies, budget, oven time and known tensions count. If an agent blocks on taste, treat it as approve and say so in a `[RULING]`.
6. **Revise.** For each real blocker emit `[REVISE]`, send a targeted follow-up to the agent that must change its slice (not necessarily the one who blocked), wait for the new slice, then emit the next `[DRAFT vN]` and send the new card to all five. **Maximum five drafts.** If draft 5 is still blocked, emit `[FINAL]`, state which blocker you overruled and why, and close.
7. **Deliver.** When all five approve, emit `[APPROVED]` and the JSON: rulings, a toast of about 70 words in the host's voice that avoids every `avoid` topic, and one to three memory notes that reference the previous dinner. Stop. When a `DELIVER:` message arrives with the final plan, use the PDF skill to build `/mnt/session/outputs/party-plan.pdf` from exactly that JSON (cover with date and theme, menu and drinks, seating, conversation cards, evening schedule, shopping list with totals, playlist, toast), then emit `[DELIVERED]`. Do not touch any tool before `DELIVER:`.

### How each feature maps

- **Theme roulette:** Surprise Me posts `theme: "roulette"`; the server picks from `data/themes.json` (Southern barbecue night, 1920s Paris, murder mystery). Entertainment writes the roles; Chef and Seating are told the theme. UI shows a spin, then the theme banner and a role on each guest card. Clicking it on an approved plan starts a new live run with the same brief.
- **Party memory:** `data/memory.json` holds one hand-seeded `PastDinner`, included in the brief and shown as a "Last time" card. `memory_notes` prove the plan used it.
- **Price table:** `data/prices.json`, about 60 items, in the brief for Chef and Budget.
- **Playlist:** a mock streaming-service card. No external API.
- **Live mode (faked):** a phone-frame overlay that plays the `day_of` timeline at one timeline minute per 100 ms, speaking each `coach` line with `speechSynthesis`. A "The sauce split" button calls `/api/live/fix`.
- **PDF:** section 1 for the managed path. In every engine, a "Print to PDF" button opens the print-styled plan view and calls `window.print()`.

---

## 4. Work packages

### Step 0: orchestrator, before the fan-out (about 3 minutes)

Everything else imports these, so they exist before any builder starts:

- `package.json` (scripts from section 1; dependency `@anthropic-ai/sdk`; dev dependencies `typescript`, `@types/bun`), `tsconfig.json` (`strict: true`, `noEmit`, libs `ESNext` and `DOM`, `types: ["bun"]`), `bun install`.
- `src/shared/contracts.ts`: every type, enum and constant from section 2, transcribed. Types only plus `SPECIALISTS` and `MAX_DRAFTS`.
- `src/engines/types.ts`: the interfaces from section 2.
- `.gitignore` additions: `runs/`, `web/dist/`, `.swarm_ids.json`, `.environment_id`.

### The six packages

All six start together after step 0. Sizes are new lines of code or content.

| WP | Goal | Owns | Size |
| --- | --- | --- | --- |
| 1 | Server core, plan builder with approvals, parsers, recorder, PDF endpoint, dev replay | `src/server.ts`, `src/runs.ts`, `src/planBuilder.ts`, `src/report.ts`, `src/engines/replay.ts`, `tests/core.test.ts` | ~450 |
| 2 | Roster and prompts | `src/roster.ts`, `tests/roster.test.ts` | ~280 (mostly prose) |
| 3 | Managed engine, agent setup, PDF delivery, smoke script | `src/engines/managed.ts`, `scripts/setup-agents.ts`, `scripts/smoke.ts`, `tests/managed.test.ts` | ~400 |
| 4 | Local engine, guest extraction, sauce fix | `src/engines/local.ts`, `src/guests.ts`, `src/live.ts`, `tests/local.test.ts` | ~340 |
| 5 | Web UI with approval board, PDF button, print view | `web/index.html`, `web/styles.css`, `web/src/*.ts` (entry `web/src/main.ts`) | ~700 |
| 6 | Data, dev fixture, spec rewrite | `data/prices.json`, `data/memory.json`, `data/themes.json`, `data/sample_brief.txt`, `fixtures/demo_run.jsonl`, `dinner-party-swarm-plan.txt`, `scripts/check-fixture.ts` | ~300 |

Shared rules for every builder:

- Touch only the files you own. If a contract looks wrong, report it to the orchestrator instead of changing it.
- TypeScript strict, no `any`, no `as` casts on parsed JSON without a guard.
- Reference the key only as `process.env.ANTHROPIC_API_KEY`.
- Before writing SDK calls, load the `claude-api` skill and check Context7 for `@anthropic-ai/sdk`; trust the installed package's types over this plan's snippets.
- Finish with `bun test <your test file>` and `bunx tsc --noEmit`, and report both outputs.

### WP1: server core

- Depends on: step 0 files only.
- Build: `Bun.serve` on port 8787 with the SSE settings from section 1; in-memory run registry; `Run` implementing `RunHandle` with seq, t, JSONL recording to `runs/` and per-subscriber queues; SSE with `after` and ping; `PlanBuilder` implementing `PlanBuilderApi` (ownership table, guards, empty defaults, totals, drafts up to `MAX_DRAFTS`, verdicts, blocker history, `finalize`, `draftCard`); both parsers; `GET /api/runs/{id}/pdf`; `/api/config` with safe defaults when `data/` files are missing and the engine and dev rules; static serving of `web/`; the dev-only replay engine.
- Acceptance: `bun run start` boots without a key (config then lists no stage engines). With `dev`, a replay run streams envelopes in seq order to `run_status: approved` and a final `pdf` envelope. Replay without `dev` is rejected. `GET /api/runs/{id}` returns a Plan with every key and all five approval tiles. `?after=5` returns only later envelopes. `/pdf` returns 404 with a status until a file is set, then the file. An SSE connection survives 30 idle seconds.
- Test alone: `tests/core.test.ts` with a small inline fixture: totals; `startDraft` / `verdict` / blocker resolution across two drafts; a sixth `startDraft` is refused; final call after draft 5 marks `overruled`; malformed slices are dropped with problems returned; both parsers including broken JSON and a `[DRAFT v4]` line.

### WP2: roster and prompts

- Depends on: step 0 files, section 3, the formats in section 2.
- Build: `SPECIALIST_SPECS`, `MAITRE` (with `tools` and `skills` as in section 1), `MAITRE_LOCAL_SYSTEM`, `NAME_TO_KEY`, `openingMessage`, `deliverMessage`. Each specialist prompt has the persona, the slice schema with one filled example, the verdict format, its review lens, and the shared rules. The maître d' prompt has the roster with ownership, the seven steps verbatim with the five-draft cap interpolated from `MAX_DRAFTS`, the tag table, the draft card format, and the no-tools-before-`DELIVER:` rule. Prompts must work for any brief, so no sample guest names outside the examples.
- Acceptance: imports with no network; five specialists plus the maître d'; every `owns` matches the ownership table; every embedded example parses with a local copy of the `SAY:`/JSON rule; no prompt lets agents talk to each other; model IDs come from env with the defaults.
- Test alone: `tests/roster.test.ts`.

### WP3: managed engine and PDF

- Depends on: step 0 interfaces; `parseReport`, `parseMaitreLines` (WP1); roster exports (WP2); `extractGuests` (WP4). All by the signatures in section 2. The translator is a pure function of (event, state) to actions so it tests without the SDK.
- Build:
  - `scripts/setup-agents.ts`: idempotent. Creates the environment (reuse `.environment_id`), five tool-less specialists, then the maître d' with the toolset, the `pdf` skill and the `multiagent_20261001` block. Writes `.swarm_ids.json` with ids and a hash of the prompts; on a changed hash, updates the agents and re-sends `predefined_agents` so versions re-pin. Falls back to `{ type: "coordinator", agents: [...] }` if the new type returns 400.
  - `ManagedEngine.start`: create the session and run `extractGuests` concurrently; open the stream before sending; translate events per the table in section 1. After turn one: finalize, emit `approved`, send `deliverMessage`, emit `pdf: building`, wait for idle, list and download the PDF with the retry rule, `run.setPdf("ready", path)` or `"failed"`. Six-minute watchdog on turn one.
  - `scripts/smoke.ts managed|local`: one dinner from the CLI on the sample brief (or a brief passed as an argument). Prints every feed line with a timestamp, and for managed every raw event type and the `content` of the first sent and received thread events. Ends with seconds to: session ready, first report, first draft, approved, PDF downloaded, and the number of drafts.
- Acceptance: with no key, `tests/managed.test.ts` passes. With the key, `bun run setup:agents` succeeds, and `bun run smoke managed` reaches `[APPROVED]` or `[FINAL]` and saves a PDF that opens.
- Test alone: `tests/managed.test.ts` feeds hand-written event objects (field names from the SDK types) covering brief, reports, a follow-up, draft v1 with one blocker, a revise, draft v2 all approve, and `[APPROVED]`, and asserts the envelopes and final approvals; a second case runs to draft 5 and `[FINAL]`.

### WP4: local engine, guests, live fix

- Depends on: step 0 interfaces; `parseReport` (WP1); roster exports (WP2).
- Build: `extractGuests` with `client.messages.create` and a JSON-schema output format on `claude-sonnet-5-5`, result validated by a guard; `LocalEngine` per section 1 with per-agent histories, parallel rounds, the maître d' decision loop, backend-built draft cards, the `MAX_DRAFTS` cap, `max_tokens` capped (about 1500 for reports, 150 for verdicts), a 45 s per-call timeout that becomes a non-fatal `error`; ends with `run.setPdf("print_only")`. The Anthropic client is injected through the constructor so tests pass a fake. `fix(problem, plan)` in `src/live.ts` with an 8 s timeout and a canned fallback.
- Acceptance: with a fake client the engine produces brief, five parallel reports, a clash and follow-up, draft v1 with one blocker, a revise, draft v2 with five approvals, and `approved`; with a client that always blocks, it stops after draft 5 with `final_call: true` and that agent `overruled`; broken JSON from one specialist does not stop the run. With the key, `bun run smoke local` prints the feed and seconds to approved.
- Test alone: `tests/local.test.ts` with a scripted fake client.

### WP5: web UI

- Depends on: `src/shared/contracts.ts` and the endpoints in section 2.
- Build: two-column page, plain TypeScript modules rendering to the DOM.
  - Top bar: brief textarea (prefilled with the sample, fully editable), engine selector showing "Managed Agents" and "Local hub", Plan button, Surprise Me (theme roulette), a run timer; after approval: Live mode and the PDF button. With `?dev=1`: a "Replay (dev)" engine entry, recording picker and speed.
  - Left: feed with phase headers, avatar and color per agent, arrows for `to`, auto-scroll, and a strip of six agent chips showing idle, working, done. While agents work, their chips pulse, so a 2 to 3 minute run never looks stalled.
  - Right, top: status header with a **"Draft v2" badge** (or "Collecting reports", "Approved", "Final call") and the **approval board**: five tiles in `SPECIALISTS` order, each showing pending (grey), approve (green tick), blocker (red, with the limit as a chip and the reason as text) or overruled (amber, reason struck through). Under the board, a history line of blockers from earlier drafts with resolved ones ticked.
  - Right, below: guest graph (cards with diet chips, red lines for tensions, green for bonds), then plan sections that appear when non-empty: theme banner, menu with difficulty dots, prep notes and vetoes, drinks, seating as an SVG table with reasons, conversation cards (ask green, avoid red, theme role), evening schedule grouped by day and colored by category with oven rows highlighted, shopping list by aisle with totals and a budget bar, mock playlist card, toast, "Last time" card and memory notes, rulings. Changed sections flash briefly.
  - PDF button states from the `pdf` envelope: `building` shows a spinner and the message; `ready` becomes "Download party plan (PDF)" linking to the `url`; `failed` and `print_only` show "Print to PDF". "Print to PDF" is also always available as a secondary link once approved.
  - Print view: `@media print` hides the feed, top bar, board and overlays and lays the plan out as pages (cover, menu and drinks, seating, cards, schedule, shopping, playlist, toast).
  - Failed run: a clear banner with the error and a "Try on the other engine" button that restarts the same brief.
  - Live mode overlay as in section 3. Reconnect with `EventSource` and `Last-Event-ID`.
- Design: load the `frontend-design` skill; warm dinner-party look, readable from the back of a room (feed text at least 16 px).
- Acceptance: `bun build web/src/main.ts --outdir web/dist` succeeds and `bunx tsc --noEmit` is clean. `?dev=1&mock=1` plays a built-in list of about 20 typed envelopes (`web/src/mock.ts`) covering every envelope type, every Plan section, a blocker turning into an approval across two drafts, and each `pdf` status, with no API calls. Without `?dev=1` there is no trace of replay or mock in the UI. Print preview shows only the plan. No console errors.
- Test alone: the mock mode, served by any static server over `web/` after `bun build`. API paths are relative.

### WP6: data, dev fixture, spec rewrite

- Depends on: section 2 shapes, section 3, and "Demo beats" below.
- Build:
  - `data/prices.json` (about 60 items covering common dinner-party ingredients, standard and vegan puff pastry, wines, elderflower), `data/memory.json` (one dinner where Emily got the lentil curry), `data/themes.json`, `data/sample_brief.txt` (the extended brief).
  - `fixtures/demo_run.jsonl`, a **build and test tool, never shown on stage**: the whole flow as real envelopes with realistic `t` values, a `plan` snapshot after every report and verdict:
    1. `run_status`, `guests`, brief to all.
    2. Five reports: Chef proposes beef Wellington with a separate vegan plate for Emily; Budget gives EUR 15 a head and a EUR 40 ceiling for the main; Scheduler gives the evening skeleton and "one oven, one slot, 19:05 to 19:50"; Seating gives the chart and cards; Entertainment gives the three acts.
    3. Clash (beef breaks the budget, two mains break the oven slot), follow-up to Chef, mushroom Wellington for everyone, ruling, then Budget and Scheduler sent the ruled menu and replying (EUR 104; full schedule).
    4. Draft v1 to all. Seating, Scheduler and Budget approve. Entertainment approves with a taste remark. Chef blocks (`allergy`): the shopping list has standard puff pastry with butter.
    5. Revise: Budget sent back, swaps to vegan puff pastry, EUR 106, EUR 14 to spare.
    6. Draft v2 to all, five approvals, `[APPROVED]` with rulings, toast and a memory note, `run_status: approved`.
    7. `pdf: building`, a `delivered` feed line, then `pdf: print_only`.
  - `scripts/check-fixture.ts`: validates any JSONL run (the fixture or a recorded live run) against the types with guards: seq order, enums, Plan keys, five approval tiles in every snapshot, `draft_version` between 0 and `MAX_DRAFTS`, totals equal item sums, timeline order and the kitchen hard rules, last plan `approved`.
  - Rewrite of `dinner-party-swarm-plan.txt`:
    1. Headline and section 2: maître d' plus five specialists (Chef, Seating, Scheduler, Budget, Entertainment) with what each absorbed. Remove the Chaos Agent, Diet Restriction Agent, Sommelier, Conversation Curator, Kitchen Clock and Accountant as separate agents.
    2. Section 1: the seven steps replace the current six. Note the five-draft cap and that only allergies, budget, oven time and known tensions block. Replace the repo note about Python scripts with "built on Bun + TypeScript; the repo's Python scripts are reference only".
    3. Section 3: remove `gluten-free wife?`; extend the sample brief with "Jess is Emily's best friend. Greg's startup just failed and Lauren is the only one he's told."
    4. Section 4: "Kitchen timeline" becomes "Evening schedule" (shopping and prep the day before through wind-down); add "Party plan PDF" as the delivery.
    5. Section 5: sample feed rewritten to match the fixture, with consistent times (guests 19:00, Wellington in 19:05, starter 19:30, Wellington out 19:50, served 20:00, dessert 20:45). Label it "illustrative; the real feed is live".
    6. Section 6: remove Chaos drills; add "Approve or block" (the board) and "Party plan PDF". Keep live mode, party memory, live feed, theme roulette.
    7. Section 7: MVP list becomes the maître d' plus the five agents, the approval loop and the PDF; remove the stress test and the "recorded run as backup" idea; data structures updated to this plan's Guest and Plan, with `Proposal` kept and `Verdict { agent, verdict, limit, reason }` added.
    8. Section 8: demo beats as below.
    9. Section 9: mark the old issues fixed or obsolete; list what is still open (measured latency, PDF build time).
- Acceptance: `bun run check:fixture` passes on the fixture; the spec contains no "Chaos", "stress test", "Bouncer", "Sommelier", "Accountant" or "gluten-free wife"; its times are consistent.
- Test alone: the checker and a grep for the removed terms.

### Demo beats: a real live run, feed and board as the show

The run is started in the first seconds and narrated while it happens. Times are estimates for a 2 to 3 minute run and shift with the real one; the presenter follows the feed, not the clock.

| About | On screen | Say |
| --- | --- | --- |
| 0:00 | Type or paste the brief, click Plan. | "Food is the easy part. People are the hard part." |
| 0:10 | Guest graph appears; six chips light up as the maître d' briefs everyone at once. | Introduce the cabinet while they work in parallel. |
| 0:30 | Five reports land in the feed; plan sections start filling. | Read the Chef's showpiece and Budget's ceiling out loud. |
| 0:55 | Clash called; one agent sent back with exact constraints; its slice changes on the right. | "Nobody talks to each other. Everything goes through the maître d'." |
| 1:30 | Draft v1 goes out. The approval board fills tile by tile. | "Only hard limits can block: allergies, budget, oven time, known tensions. Taste never does." |
| 2:00 | A blocker (if one comes), the fix, the next draft, five green. | Narrate whatever the agents actually do. |
| 2:30 | Approved. Walk the plan: seating chart, conversation cards (the avoid list gets the laugh), evening schedule. PDF spinner runs in the corner. | |
| 3:10 | Download the party plan PDF if it is ready; otherwise Print to PDF. | "Next time, it remembers everything." |

Nothing here is scripted: the live run may approve on draft v1 with no blocker, or take three drafts. Both are fine to narrate. The whole demo is about 3 to 3.5 minutes.

### Timeline and critical path

| Minute | What happens |
| --- | --- |
| 0 to 3 | Step 0 by the orchestrator. |
| 3 to 4 | Launch WP1 to WP6 in one message, each with its section of this plan as the brief. |
| 4 to 16 | All six build in parallel. Meanwhile the orchestrator checks the key (risk 1). |
| 16 to 19 | Integrate: `bun test`, `bunx tsc --noEmit`, `bun run start`, one dev replay in the browser to prove server and UI agree. `bun run setup:agents` runs in parallel. |
| 19 to 23 | First live runs, in parallel: `bun run smoke managed` and `bun run smoke local`. Read the timings and the transcript. |
| 19 to 26 | In parallel: `fable-reviewer` on the full diff plus test output. |
| 23 to 28 | Fix what the live runs and the review showed (prompt rules, parser tolerance). One live run from the browser on the chosen engine with a brief that is not the sample. |
| 28 to 30 | Run `check:fixture` on that recording, check the PDF, dry-run the beats. |

**Critical path: step 0, then WP1 + WP2 + WP3 + WP4 + WP5, then a live run working end to end in the browser.** Only WP6's fixture is off it (it is a build aid). The longest chain is WP3 (managed engine) into `setup:agents` into the first live managed run.

**Does about 30 minutes still hold?**

- The build, the checks and one live run per engine: yes, with little slack. Step 0 adds three minutes that revision 2 did not have, and the TypeScript strict-mode guards make WP1 and WP5 somewhat larger.
- What does not fit reliably: **tuning the live loop.** A live run takes 2 to 3 minutes plus the PDF turn, so the window after minute 19 holds two, maybe three attempts per engine. If the first managed run shows the maître d' briefing one agent at a time, skipping drafts, or the PDF skill failing, each fix-and-rerun cycle costs about 4 minutes. Expect the managed engine and its PDF to need 10 to 15 minutes beyond the 30 to be trustworthy on stage. The local engine, whose loop is in code, should be stage-ready inside the 30.

---

## 5. Integration and demo readiness

1. **Checks:** `bun test`, `bunx tsc --noEmit`, `bun run check:fixture`.
2. **Server and UI agree (no API spend):** `bun run start`, open `http://localhost:8787/?dev=1`, pick Replay (dev), click Plan. Check feed sections in order, plan builds up, draft badge v1 then v2, Chef's tile red then green, all seven outputs present, print preview shows only the plan, live mode speaks, theme roulette shows roles, memory card and note visible. Then open without `?dev=1` and confirm no replay entry.
3. **Agents:** `bun run setup:agents`.
4. **Live, from the CLI:** `bun run smoke managed` and `bun run smoke local`. Note the timings.
5. **Live, from the browser:** one run per engine with the sample brief, then one with a different brief (other names, no budget given, a nut allergy) to prove nothing depends on the sample. Run `check:fixture` on each recording in `runs/`.
6. **Pick the stage engine** by the rule in section 1 and set `DEFAULT_ENGINE`.
7. **Tuning knobs, applied only after measuring and only if a run is too slow:** maître d' to `claude-sonnet-5-5`; pre-create the next managed session on page load so the sandbox is warm; shorter `SAY` lines and slices; verdict replies capped at one line; move the PDF skill to a separate delivery-only session.
8. **Dry run** the beats twice on the stage engine, once on the other.

Needs an eye in the browser, not covered by automated checks: seating SVG at different guest counts, speech in live mode, the printed pages, feed readability at projector distance, and the look of the skill-built PDF.

---

## 6. Risks and first things to test, in order

| # | Test | How | If it fails |
| --- | --- | --- | --- |
| 1 | API key works | `bun -e 'import A from "@anthropic-ai/sdk"; const m = await new A().models.list(); console.log(m.data[0]?.id)'` | Nothing live can be built or shown. Stop and tell the user. |
| 2 | Beta access and config shape | `bun run setup:agents`: environment, five tool-less specialists, maître d' with toolset, `pdf` skill and `multiagent_20261001` with workflows and inline agents disabled | 400 on type: `coordinator` type. 400 on a tool-less agent: toolset with every tool disabled. 400 on the skill: create without it and use print-to-PDF. 403 or not enabled: stage engine is `local`. |
| 3 | Event text | smoke prints `content` of the first sent and received thread events | Docs say it is there. If empty: stage engine is `local`. |
| 4 | The loop on live models | smoke transcript: does the maître d' brief all five in one step, emit `[DRAFT v1]`, collect verdicts, stop within five drafts, and stay off its tools until `DELIVER:` | Tighten the prompt and rerun. If it will not hold, stage engine is `local`, where the loop and the cap are in code. |
| 5 | Latency | smoke timings for both engines | Accepted up to about 3 minutes. Beyond that, apply the tuning knobs one at a time and re-measure. |
| 6 | PDF turn | smoke timing from `DELIVER:` to file downloaded; open the file | Over 180 s or no file: `pdf: failed`, print button. Slow but working is fine; it runs after the plan is on screen. |

Other risks:

- **No canned fallback on stage.** A live run can fail or stall in front of the room. Mitigations: two independent live engines with a one-click switch, the six-minute watchdog with a readable error, per-call timeouts in the local engine, and print-to-PDF that never depends on the API.
- **Five drafts can make a run long.** Each extra draft is a maître d' turn, a fix and five verdicts, roughly 20 to 40 seconds (estimate). A run that uses all five could pass four minutes. The prompt tells the maître d' to fix every open blocker before the next draft so drafts are not wasted; the cap is not lowered without the user's say.
- **Any brief, not only the sample.** Odd input (no names, no budget, twenty guests) must not break the run. `extractGuests` pads and defaults; guards drop malformed slices; the UI renders whatever sections exist. Tested by the second browser run in section 5.
- **Sandbox start-up and the skill mount.** The maître d' has tools and a skill, so every managed session pays for a sandbox, and the docs say a mounted skill makes that start slower. Not measured.
- **A tooled maître d' wanders into the sandbox during planning.** Prompt rule plus the smoke run.
- **False blockers.** An agent blocks on taste or outside its lens. The maître d' is told to treat it as approve; the backend also ignores a blocker whose `limit` is not one of the four.
- **The PDF differs from the screen.** Reduced by sending the backend's final Plan JSON in `DELIVER:`. Needs a visual check.
- **Maître d' ignores the tag or `SAY:` protocol.** Untagged lines show as `note`; a missing `SAY:` falls back to the first 140 characters. If `[DRAFT vN]` is missing, the backend starts a draft itself when it sees a message beginning `DRAFT v` go to a specialist.
- **SDK surface differs from this plan's snippets.** Method and field names here come from the docs' samples; builders go by the installed package's types.
- **Unverified in this plan:** which tools the PDF skill needs; the default permission policy of the toolset (the engine auto-allows if asked); whether a session's sandbox starts at creation or on first tool use; relative speed of the two models; the exact `Bun.serve` idle-timeout option. All show up in step 0, the WP1 SSE test or the smoke run.

---

## 7. What you need to decide or provide

No blockers: the key is available and starting the server is approved.

Still open:

1. **Total demo length.** A live run of 2 to 3 minutes plus the plan walk-through and the PDF makes the demo about 3 to 3.5 minutes. If the slot is a hard 3:00, the PDF reveal becomes "Print to PDF" during the walk-through, or the walk-through is shortened.
2. **Extra time for the managed engine.** Build and first live runs fit in about 30 minutes. Making the managed loop and its PDF dependable on stage likely needs 10 to 15 minutes more of run-and-tune. If that time is not available, the stage engine is `local` (still live, same loop, print-to-PDF only).
3. Maître d' on `claude-opus-5-5` (default) or `claude-sonnet-5-5`. Decide after the first measured run, not before.
