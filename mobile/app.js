import { SPECIALISTS, agent } from "./agents.js";
import * as api from "./api.js";

const $ = (id) => document.getElementById(id);
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
// h("div", {class:"x", onclick}, child, "text") — text is always set as text, never HTML.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const svg = (tag, attrs = {}, text) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text != null) el.textContent = text;
  return el;
};
const money = (n) => "€" + (Math.round((n || 0) * 100) / 100).toString(); // contract fields are *_eur
const avatar = (id) => h("span", { class: "av", style: `background:${agent(id).color}`, "aria-hidden": "true" }, agent(id).short);
const toast = (t) => { const el = $("toast"); el.textContent = t; el.classList.add("on"); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove("on"), 2200); };


const FALLBACK_SAMPLE = "8 people Saturday, me included. Emily is vegan and just got dumped. Mike and Brian don't talk since the football argument. My boss is coming, so I want to impress. Budget 120. I have one oven and I'm a mediocre cook.";
const TABS = [["menu", "Menu"], ["seating", "Seating"], ["talk", "Talk"], ["timeline", "Timeline"], ["shopping", "Shopping"], ["vibe", "Vibe"]];
const FEED_TAG = { clash: "Clash", ruling: "Ruling", draft: "Draft", blocker: "Blocker", revise: "Revise", approved: "Approved", final_call: "Final call", delivered: "Delivered" };
const PHASE_TITLE = { brief: "The brief", reports: "Reports", followup: "Follow-ups", draft: "Draft", review: "Review", revise: "Revisions", approved: "Approved", deliver: "Delivery" };
const CAT_COLOR = { shopping: "#d9d0c0", prep: "#ff9a62", setup: "#7fc8e8", cooking: "#f2b544", guests: "#ff9b9b", course: "#f2b544", entertainment: "#9fb6ff", wind_down: "#b9a0c8" };

// run: RunStatus from the server. agents: AgentKey -> AgentActivity. plan: the latest Plan snapshot.
const S = { screen: "host", runId: null, run: null, engine: null, guests: [], agents: {}, plan: null, pdf: null, unsub: null, tab: "menu", lastHeader: "", theme: null };
const busy = () => ["starting", "extracting", "running"].includes(S.run);

/* ---------- navigation ---------- */
function go(screen) {
  S.screen = screen;
  for (const id of ["host", "live", "plan"]) $(id).hidden = id !== screen;
  document.querySelectorAll(".nav button").forEach((b) => b.dataset.go === screen ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"));
  if (screen === "live") $("liveBadge").hidden = true;
  if (screen === "plan") { $("planBadge").hidden = true; renderPlan(); }
  renderBar();
  if (location.hash.slice(1) !== screen) history.replaceState(null, "", "#" + screen);
  window.scrollTo(0, 0);
}
document.querySelectorAll(".nav button").forEach((b) => b.addEventListener("click", () => go(b.dataset.go)));

const safeUrl = (u) => (u && u.startsWith("/") && !u.startsWith("//") ? u : null);
function pdfButton() {
  const url = safeUrl(S.pdf?.url);
  if (S.pdf?.status === "ready" && url) return h("a", { class: "primary", href: url, download: "party-plan.pdf" }, "Download PDF");
  if (S.pdf?.status === "building") return h("button", { class: "primary", type: "button", disabled: true }, "Building PDF…");
  return h("button", { class: "primary", type: "button", onclick: () => { go("plan"); setTimeout(() => window.print(), 50); } }, "Print plan");
}
function renderBar() {
  const bar = $("bar");
  bar.replaceChildren();
  const approved = S.run === "approved";
  if (S.screen === "host") {
    bar.append(h("button", { class: "primary", type: "button", disabled: busy(), onclick: startPlan }, busy() ? "Planning…" : S.runId ? "Plan again" : "Plan my dinner"));
  } else if (S.screen === "live") {
    if (!S.runId) return;
    bar.append(h("button", { class: approved ? "ghost" : "primary", type: "button", disabled: !S.plan?.menu.length, onclick: () => go("plan") }, "See the plan"));
    if (approved) bar.append(pdfButton());
  } else if (S.plan) {
    bar.append(h("button", { class: "ghost", type: "button", onclick: () => go("host") }, "New dinner"));
    if (approved) bar.append(pdfButton());
  }
}

/* ---------- host screen ---------- */
const msg = $("msg");
msg.value = store.get("dps.draft", "");
msg.addEventListener("input", () => store.set("dps.draft", msg.value));
$("sample").addEventListener("click", () => { const SAMPLE = api.CONFIG?.sample_brief || FALLBACK_SAMPLE; msg.value = SAMPLE; store.set("dps.draft", SAMPLE); $("err").textContent = ""; });
$("clear").addEventListener("click", () => { msg.value = ""; store.set("dps.draft", ""); msg.focus(); });

const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Rec) {
  const mic = $("mic");
  mic.hidden = false;
  let rec = null;
  mic.addEventListener("click", () => {
    if (rec) { rec.stop(); return; }
    rec = new Rec();
    rec.lang = "en-US";
    rec.interimResults = false;
    rec.onresult = (e) => { msg.value = (msg.value + " " + [...e.results].map((r) => r[0].transcript).join(" ")).trim(); store.set("dps.draft", msg.value); };
    rec.onend = () => { rec = null; mic.classList.remove("on"); mic.textContent = "Speak"; };
    rec.onerror = () => toast("Couldn't use the microphone");
    try { rec.start(); mic.classList.add("on"); mic.textContent = "Stop"; } catch { rec = null; }
  });
}


$("roulette").addEventListener("click", (e) => {
  S.theme = S.theme ? null : "roulette";
  e.currentTarget.setAttribute("aria-pressed", String(!!S.theme));
});

async function startPlan() {
  const text = msg.value.trim();
  if (text.length < 15) { $("err").textContent = "Tell it a bit more: who's coming, diets, budget."; msg.focus(); return; }
  $("err").textContent = "";
  S.unsub?.();
  Object.assign(S, { runId: null, run: "starting", engine: null, guests: [], agents: {}, plan: null, pdf: null, lastHeader: "" });
  $("feed").replaceChildren();
  renderStatus(); renderStrip(); renderBoard();
  go("live");
  try {
    S.runId = await api.start(text, S.theme);
    S.unsub = api.subscribe(S.runId, onEnvelope);
  } catch (e) {
    onEnvelope({ type: "error", data: { message: "Couldn't start: " + e.message, fatal: true } });
  }
  renderBar();
}

/* ---------- live feed: one handler per Envelope type ---------- */
function onEnvelope(env) {
  const d = env.data || {};
  switch (env.type) {
    case "run_status":
      S.run = d.status; S.engine = d.engine;
      if (d.status === "approved") toast(S.plan?.final_call ? "Plan closed by the maître d'" : "All five specialists approved");
      break;
    case "guests":
      S.guests = d.guests || [];
      break;
    case "agent_status":
      S.agents[d.agent] = d.status;
      renderStrip();
      break;
    case "feed":
      addFeed(d);
      if (S.screen !== "live") $("liveBadge").hidden = false;
      break;
    case "plan":
      S.plan = d;
      renderStrip(); renderBoard();
      if (S.screen === "plan") renderPlan(); else if (d.menu?.length) $("planBadge").hidden = false;
      break;
    case "pdf":
      S.pdf = d;
      break;
    case "error":
      addError(d.message || "Something went wrong");
      if (d.fatal) S.run = "failed";
      break;
  }
  renderStatus(); renderBar();
  document.querySelector(".top").classList.toggle("cooking", busy());
}

function addFeed(e) {
  const feed = $("feed");
  const header = PHASE_TITLE[e.phase] + (e.draft_version > 0 && (e.phase === "draft" || e.phase === "review") ? ` v${e.draft_version}` : "");
  if (header && header !== S.lastHeader) { S.lastHeader = header; feed.append(h("li", { class: "phase" }, header)); }
  const to = e.to === "all" ? "all agents" : e.to ? agent(e.to).name : "";
  const tag = FEED_TAG[e.kind];
  feed.append(h("li", { class: [e.kind, e.kind === "approve" ? "compact" : ""].join(" ") },
    avatar(e.from),
    h("div", {},
      h("div", { class: "who", style: `color:${agent(e.from).color}` }, agent(e.from).name, " ", h("span", { class: "to" }, to ? "→ " + to : ""), tag ? h("span", { class: "tag" }, tag) : null),
      h("div", { class: "t" }, e.text || ""))));
  scrollFeed();
}
function addError(text) { $("feed").append(h("li", { class: "error" }, text)); scrollFeed(); }
function scrollFeed() { if (S.screen === "live" && follow) window.scrollTo(0, document.documentElement.scrollHeight); }
// Follow new messages unless the user has scrolled up to read.
let follow = true;
addEventListener("touchmove", () => (follow = false), { passive: true });
addEventListener("wheel", (e) => { if (e.deltaY < 0) follow = false; }, { passive: true });
addEventListener("scroll", () => { if (innerHeight + scrollY >= document.documentElement.scrollHeight - 40) follow = true; }, { passive: true });

function approvedCount(p) { return p ? SPECIALISTS.filter((k) => p.approvals[k]?.status === "approve" && p.approvals[k].draft_version === p.draft_version).length : 0; }

function renderStatus() {
  const p = S.plan, v = p?.draft_version || 0;
  let title = "Waiting", sub = "Describe your dinner on the Host tab.", dot = "";
  if (S.run === "starting" || S.run === "extracting") { title = "Reading your brief…"; sub = "Pulling out guests, diets, budget and the kitchen."; dot = "busy"; }
  else if (S.run === "running") {
    dot = "busy";
    if (!p || p.status === "drafting") { title = "Specialists at work"; sub = "Each one reports back to the maître d'."; }
    else if (p.status === "in_review") { title = `Draft v${v} in review`; sub = `${approvedCount(p)} of 5 approved so far.`; }
    else if (p.status === "revising") { title = `Revising draft v${v}`; sub = "A blocker came back. The maître d' is fixing it."; }
    else { title = `Draft v${v} approved`; sub = "Finishing up."; }
  } else if (S.run === "approved") { title = `Approved · draft v${v}`; sub = p?.final_call ? "The maître d' made the final call." : "All five specialists signed off."; dot = "done"; }
  else if (S.run === "failed") { title = "The run stopped"; sub = "Check the feed below, then try again."; dot = "error"; }
  $("stTitle").textContent = title; $("stSub").textContent = sub; $("stDot").className = "dot " + dot;
}

function renderStrip() {
  const p = S.plan;
  $("strip").replaceChildren(...["maitre", ...SPECIALISTS].map((k) => {
    let st = S.agents[k] === "working" ? "running" : S.agents[k] === "done" ? "done" : "";
    const ap = p?.approvals?.[k];
    if (st !== "running" && ap && ap.draft_version === p.draft_version && p.draft_version > 0) st = ap.status === "approve" ? "ok" : ap.status === "blocker" ? "blocked" : st;
    if (k === "maitre" && S.run === "approved") st = "ok";
    return h("div", { class: "ag " + st, title: `${agent(k).name}${st ? ": " + st : ""}` }, avatar(k), agent(k).name);
  }));
}

// Approval board on the Plan screen: one tile per specialist for the current draft.
function renderBoard() { if (S.screen === "plan") renderPlan(); }
function board(p) {
  return h("div", { class: "board", "aria-label": "Approvals" }, ...SPECIALISTS.map((k) => {
    const a = p.approvals[k] || {};
    const cur = a.draft_version === p.draft_version && p.draft_version > 0;
    const st = cur ? a.status : "pending";
    return h("div", { class: st, title: a.reason || "" }, agent(k).short, h("b", {}, { approve: "✓ OK", blocker: "✕ Block", overruled: "Overruled" }[st] || "…"));
  }));
}

/* ---------- plan ---------- */
function renderPlan() {
  const head = $("planHead"), tabs = $("tabs"), body = $("planBody");
  const p = S.plan;
  if (!p || !p.menu.length) {
    head.replaceChildren(); tabs.replaceChildren();
    body.replaceChildren(h("div", { class: "empty" }, h("h2", {}, busy() ? "Still cooking" : "No plan yet"), h("p", {}, busy() ? "The first draft shows up here as soon as the specialists report." : "Describe your dinner on the Host tab and the swarm will build one.")));
    return;
  }
  const c = p.constraints, sh = p.shopping;
  const state = p.status === "approved" ? (p.final_call ? "final call" : "approved by all five") : p.status.replace("_", " ");
  head.replaceChildren(
    h("div", { class: "phead" },
      h("div", {}, h("h1", {}, p.theme?.name || "Your dinner"), h("p", { class: "sub" }, `${c.guest_count} at the table · ${c.day} ${c.arrival_time} · draft v${p.draft_version} · ${state}`)),
      h("div", { style: "text-align:right" }, h("div", { class: "big" }, money(sh.total)), sh.budget != null ? h("div", { class: "sub", style: "font-size:13px" }, `of ${money(sh.budget)}`) : null)),
    board(p));
  tabs.replaceChildren(...TABS.map(([k, label]) => h("button", { type: "button", role: "tab", "aria-selected": String(S.tab === k), onclick: () => { S.tab = k; renderPlan(); } }, label)));
  body.replaceChildren(...(VIEWS[S.tab] || VIEWS.menu)(p));
}

const guest = (name) => S.guests.find((g) => g.name === name);
const tagFor = (g) => (!g ? "" : g.is_host ? "you" : g.diet.length ? g.diet.join(", ") : g.allergies.length ? "allergy: " + g.allergies.join(", ") : g.tensions.length ? "feud" : g.vibe);
const dots = (n) => "●".repeat(n) + "○".repeat(Math.max(0, 5 - n));

const VIEWS = {
  menu: (p) => [
    ...p.menu.map((m) => h("div", { class: "card" },
      h("div", { class: "k" }, m.course), h("h3", {}, m.dish),
      h("div", { class: "diff", "aria-label": `Difficulty ${m.difficulty} of 5` }, dots(m.difficulty)),
      h("p", { style: "margin:6px 0 0" }, m.description),
      m.dietary_tags.length ? h("div", { class: "tags good" }, ...m.dietary_tags.map((t) => h("span", {}, t))) : null,
      m.prep_ahead && h("p", { class: "sub", style: "margin:6px 0 0" }, "Prep ahead: " + m.prep_ahead))),
    p.wine.length ? h("div", { class: "card" }, h("div", { class: "k" }, "To drink"),
      ...p.wine.map((w) => h("div", { class: "kv" }, h("span", {}, `${w.wine}${w.bottles ? " ×" + w.bottles : ""}`, h("br"), h("small", { class: "sub" }, `${w.course} · alcohol-free: ${w.non_alcoholic}`)), h("span", {}, w.bottles ? money(w.bottles * w.price_per_bottle) : "")))) : null,
    p.vetoes.length ? h("div", { class: "card" }, h("div", { class: "k" }, "Ruled out"),
      ...p.vetoes.map((v) => h("div", { class: "kv" }, h("span", {}, h("b", {}, v.target), h("br"), h("small", { class: "sub" }, v.reason))))) : null,
  ],
  seating: (p) => {
    const seats = [...p.seating.seats].sort((a, b) => a.position - b.position).map((s) => ({ name: s.guest, tag: tagFor(guest(s.guest)), why: s.reason }));
    return [
      h("div", { class: "card" }, tableSvg(seats)),
      ...seats.map((s) => h("div", { class: "kv" }, h("span", {}, h("b", {}, s.name), h("br"), h("small", { class: "sub" }, s.why)), h("span", { class: "sub", style: "font-size:14px" }, s.tag))),
    ];
  },
  talk: (p) => [
    ...Object.entries(p.topics).map(([name, t]) => h("div", { class: "card" },
      h("h3", {}, name), t.opener ? h("p", { class: "quote" }, `“${t.opener}”`) : null,
      t.ask.length ? [h("div", { class: "k" }, "Ask about"), h("div", { class: "tags good" }, ...t.ask.map((x) => h("span", {}, x)))] : null,
      t.avoid.length ? [h("div", { class: "k" }, "Avoid"), h("div", { class: "tags bad" }, ...t.avoid.map((x) => h("span", {}, x)))] : null)),
    p.icebreakers.length ? h("div", { class: "card" }, h("div", { class: "k" }, "Icebreakers"),
      ...p.icebreakers.map((i) => h("div", { class: "kv" }, h("span", {}, h("b", {}, i.pair.join(" & ")), h("br"), h("small", { class: "sub" }, i.prompt))))) : null,
  ],
  timeline: (p) => ["day_before", "day_of"].flatMap((day) => {
    const items = p.timeline.filter((x) => x.day === day);
    if (!items.length) return [];
    return [h("div", { class: "day" }, day === "day_before" ? "The day before" : "On the day"),
      h("ol", { class: "tl" }, ...items.map((x) => h("li", {},
        h("span", { class: "tm" }, x.time), h("span", { class: "sw", style: `background:${CAT_COLOR[x.category] || "#d2b3ba"}` }),
        h("span", {}, x.task, x.alarm ? h("span", { class: "alarm", "aria-label": "alarm" }, "⏰") : null,
          h("small", {}, [x.duration_min ? `${x.duration_min} min` : "", x.resource !== "none" ? x.resource : "", x.coach].filter(Boolean).join(" · "))))))];
  }),
  shopping: (p) => {
    const sh = p.shopping;
    const key = (it) => `dps.shop.${S.runId}.${it.item}`;
    const aisles = [...new Set(sh.items.map((i) => i.aisle))];
    return [
      h("div", { class: "card" }, h("div", { class: "kv" }, h("b", {}, "Total"), h("b", {}, money(sh.total))),
        sh.budget ? h("div", { class: "meter" }, h("i", { style: `width:${Math.min(100, (sh.total / sh.budget) * 100)}%` })) : null,
        h("div", { class: "sub", style: "font-size:14px" }, [sh.remaining != null ? `${money(sh.remaining)} to spare` : "", `${money(sh.per_head)} a head`].filter(Boolean).join(" · "))),
      ...aisles.map((a) => h("div", { class: "card" }, h("div", { class: "k" }, a),
        ...sh.items.filter((i) => i.aisle === a).map((it) => {
          const got = store.get(key(it), false);
          const row = h("label", { class: "check" + (got ? " got" : "") },
            h("input", { type: "checkbox", checked: got, onchange: (e) => { store.set(key(it), e.target.checked); row.classList.toggle("got", e.target.checked); } }),
            h("span", {}, `${it.item} · ${it.qty} ${it.unit}`, h("br"), h("small", { class: "sub" }, it.store)), h("span", { class: "sub" }, money(it.price)));
          return row;
        }))),
    ];
  },
  vibe: (p) => [
    p.theme ? h("div", { class: "card" }, h("div", { class: "k" }, "Theme"), h("h3", {}, p.theme.name), h("p", { class: "sub" }, p.theme.tagline),
      ...p.theme.roles.map((r) => h("div", { class: "kv" }, h("span", {}, h("b", {}, r.guest), h("br"), h("small", { class: "sub" }, r.hint)), h("span", {}, r.role)))) : null,
    ...p.playlist.map((a) => h("div", { class: "card" }, h("div", { class: "k" }, `${a.act} · ${a.genre}`), h("h3", {}, a.title),
      a.lighting ? h("p", { class: "sub" }, "Lighting: " + a.lighting) : null,
      ...a.tracks.map((t) => h("div", { class: "kv" }, h("span", {}, t.title), h("span", { class: "sub" }, t.artist))))),
    p.toast ? h("div", { class: "card" }, h("div", { class: "k" }, "The toast"), h("p", { style: "font-size:18px;margin-top:6px" }, p.toast),
      h("button", { type: "button", class: "copy", onclick: async () => { try { await navigator.clipboard.writeText(p.toast); toast("Toast copied"); } catch { toast("Select the text to copy it"); } } }, "Copy")) : null,
    p.rulings.length ? h("div", { class: "card" }, h("div", { class: "k" }, "The maître d' ruled"), ...p.rulings.map((r) => h("p", { style: "margin:6px 0 0" }, r))) : null,
  ],
};

function tableSvg(seats) {
  const W = 400, H = 300, cx = W / 2, cy = H / 2, n = seats.length;
  const el = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "table", role: "img", "aria-label": "Seating chart, clockwise from the host: " + seats.map((s) => s.name).join(", ") });
  el.append(svg("ellipse", { cx, cy, rx: 82, ry: 46, fill: "#f7ece6" }), svg("ellipse", { cx, cy, rx: 73, ry: 38, fill: "none", stroke: "#e2cfc6", "stroke-width": 2 }));
  seats.forEach((s, i) => {
    // Host (position 0) at the left end, then clockwise.
    const a = Math.PI + (i * 2 * Math.PI) / n, c = Math.cos(a), sn = Math.sin(a);
    const x = cx + 104 * c, y = cy + 66 * sn;
    // Label sits outside the seat: to the side for left/right seats, above/below otherwise.
    const side = Math.abs(c) > 0.55;
    const lx = side ? x + 20 * Math.sign(c) : x, ly = side ? y : y + (sn < 0 ? -34 : 26);
    const anchor = side ? (c > 0 ? "start" : "end") : "middle";
    const col = /feud/.test(s.tag) ? "#ff9b9b" : /vegan|gluten/.test(s.tag) ? "#b9e39d" : "#d2b3ba";
    el.append(
      svg("circle", { cx: x, cy: y, r: 12, fill: s.name === "Host" ? "#f2b544" : "#fffaf6" }),
      svg("text", { x: lx, y: ly - 1, "text-anchor": anchor, "font-size": 14, fill: "#f7ece6", "font-family": "Work Sans,sans-serif", "font-weight": 600 }, s.name),
      svg("text", { x: lx, y: ly + 14, "text-anchor": anchor, "font-size": 12, fill: col, "font-family": "Work Sans,sans-serif" }, s.tag));
  });
  return el;
}


/* ---------- boot ---------- */
(async () => {
  renderStatus(); renderStrip();
  go(["host", "live", "plan"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "host");
  const mode = await api.init();
  $("mode").textContent = mode === "live" ? "Live · " + api.CONFIG.default_engine : mode === "replay" ? "Replay" : "Offline demo";
  if (mode === "replay") $("err").textContent = "The server has no API key, so runs replay the recorded demo.";
  if (mode === "offline") $("err").textContent = "Backend not running: Plan plays the recorded demo run.";
  if (!msg.value) msg.placeholder = api.CONFIG?.sample_brief || msg.placeholder;
})();
