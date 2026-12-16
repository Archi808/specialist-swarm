# Dinner Party Swarm: mobile web app (mock)

Mobile-first front end. It runs on mock data today; the backend plugs in by replacing `api.js`.

## Run it

```bash
python3 -m http.server 5173 --directory web
```

Open http://localhost:5173 (or your laptop's IP on the same wifi, from a phone). It must be served over http: ES modules don't load from `file://`. Add `?speed=3` to make the mock run faster.

## Screens

- **Host:** one message describing the dinner (type or dictate), plus a sample.
- **Live:** the maître d' and five specialists, with each one's state (working, done, approved, blocker), and the feed: brief, reports, follow-ups, approval rounds.
- **Plan:** menu, seating chart, conversation cards, timeline, shopping list (tick items off), vibe (playlist, lighting, game, toast). Stress test and Word doc download.

## Files

| File | What it is |
|---|---|
| `index.html`, `styles.css`, `app.js` | The UI. No build step. |
| `agents.js` | Agent ids, names, colours. |
| `api.js` | **The only file the backend needs to replace.** Mock today. |
| `mock-data.js` | Sample plan, and how the mock changes it on a stress test. Delete once live. |

## Contract for the backend

Keep the four functions `api.js` exports:

| Function | Suggested endpoint |
|---|---|
| `start(message)` → `{ id }` | `POST /api/sessions` with `{ message }` |
| `subscribe(id, onEvent)` → `unsubscribe()` | `GET /api/sessions/:id/events`, Server-Sent Events, one JSON event per message. Keep it open: stress tests stream into the same session. |
| `stress(id, text)` → `{ ok }` | `POST /api/sessions/:id/stress` with `{ text }` |
| `docUrl(id)` → URL or `null` | `GET /api/sessions/:id/doc`, returns the .docx |

Agent ids: `maitre`, `chef`, `host`, `clock`, `budget`, `fun`, `chaos`. Display names also work (see `agents.js`).

Events:

```
{type:"status",  state:"planning"|"reviewing"|"done"|"error"}
{type:"thread",  agent, state:"running"|"idle"}              // session.thread_created / thread_status_running
{type:"message", from, to, text, kind}                         // to: agent id, list of ids, or "all"; "" for a ruling
                 kind: "brief"|"report"|"followup"|"ruling"|"approve"|"blocker"|"chaos"
{type:"round",   round, version}                               // plan vN sent to all agents
{type:"plan",    plan}                                         // full plan, shape below
{type:"done",    version}
{type:"error",   message}
```

Rough mapping from the Managed Agents stream in `run_deal_desk.py`: `agent.thread_message_sent` → `message` (kind `brief`/`followup`, from `maitre`), `agent.thread_message_received` → `message` (kind `report`, or `approve`/`blocker` during a round), `session.status_idle` → `done`.

Plan shape (see `mock-data.js` for a full example):

```
{ version, guests, budget:{limit,total},
  menu:[{course,dish,difficulty:1-3,prep}], wine:[{name,qty,price,note}],
  seating:[{name,tag,why}],            // clockwise, starting with "Host"
  cards:[{guest,ask:[],avoid:[]}],
  timeline:[{time:"19:25",task,agent}],
  shopping:[{aisle,items:[{name,price}]}],
  vibe:{playlist:[{act,style,when}], lighting:[], game:{name,how}, toast} }
```
