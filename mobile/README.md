# It's cooking: mobile web app

Mobile-first front end for Dinner Party Swarm. Plain HTML, CSS and ES modules: no build step.
It talks to the Bun backend in `src/` using the contract in `src/shared/contracts.ts`.

## Run it

1. Start the backend (needs [Bun](https://bun.sh); set `ANTHROPIC_API_KEY` for real runs):

   ```bash
   bun install
   ANTHROPIC_API_KEY=... bun run src/server.ts      # http://127.0.0.1:8787
   ```

2. Start the app. It serves `mobile/` and proxies `/api/*` (SSE included) to the backend:

   ```bash
   python3 mobile/serve.py                           # http://127.0.0.1:5173
   ```

   Options: `--port 5173`, `--backend http://127.0.0.1:8787` (or `PORT` / `BACKEND` env vars).

Open it on a phone on the same network, or in a desktop browser's mobile view.

## Modes (badge in the top right)

| Badge          | When                                       | What runs                                      |
|----------------|--------------------------------------------|------------------------------------------------|
| `Live · local` | backend up with an API key                 | real agents, engine from `/api/config`         |
| `Replay`       | backend up, no API key                     | backend replays `fixtures/demo_run.jsonl`      |
| `Offline demo` | backend not reachable                      | the browser plays `fixtures/demo_run.jsonl`    |

Add `?speed=20` to the URL to speed up replays.

## Screens

- **Host**: the brief (typed, sample, or dictated), plus a "Surprise theme" toggle (`theme: "roulette"`).
- **Live**: run status, the six agents (working / approved / blocked), and the feed grouped by phase.
- **Plan**: approval board for the current draft, then tabs: Menu (wine, ruled-out dishes),
  Seating (table chart, clockwise from the host), Talk (topics, icebreakers), Timeline (day before /
  on the day), Shopping (by aisle, tick-off saved on the phone), Vibe (theme roles, playlist, toast,
  rulings). Download PDF when the backend has built it, otherwise Print.

## How it maps to the backend

| App                    | Backend                                         |
|------------------------|-------------------------------------------------|
| `api.init()`           | `GET /api/config`                               |
| `api.start()`          | `POST /api/runs` → `run_id`                     |
| `api.subscribe()`      | `GET /api/runs/{id}/events` (SSE `Envelope`s)   |
| PDF button             | `pdf` envelope `url` → `GET /api/runs/{id}/pdf` |

Envelope types handled in `app.js` → `onEnvelope`: `run_status`, `guests`, `feed`, `agent_status`,
`plan`, `pdf`, `error`. All text from the agents is rendered as text, never HTML.

## Files

- `index.html`, `styles.css`: layout and the animated logo
- `app.js`: screens, envelope handling, plan rendering
- `api.js`: backend client and offline replay
- `agents.js`: agent names and colours (keys match `AgentKey`)
- `serve.py`: static server and `/api` proxy
