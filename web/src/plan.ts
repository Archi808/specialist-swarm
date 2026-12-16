// Right column: status header, approval board, guest graph and every plan section.
import { MAX_DRAFTS, SPECIALISTS } from "../../src/shared/contracts";
import type { Approval, Guest, PastDinner, Plan, SpecialistKey, TimelineItem } from "../../src/shared/contracts";
import { AGENTS, avatar, chip, eur, h, s, type Child } from "./dom";

// ---------- status header and approval board ----------

function badge(p: Plan): [string, string] {
  if (p.status === "approved") return p.final_call ? ["Final call", "final"] : ["Approved", "ok"];
  if (p.draft_version === 0) return ["Collecting reports", "idle"];
  if (p.status === "revising") return [`Revising draft v${p.draft_version}`, "warn"];
  return [`Draft v${p.draft_version}`, "draft"];
}

export function renderStatus(root: HTMLElement, p: Plan | null): void {
  if (!p) return void root.replaceChildren(h("p", "status-idle", "Write the brief and press Plan. The guests, approval board and plan appear here as the agents work."));
  const [label, cls] = badge(p);
  const pips = h("span", "pips");
  pips.setAttribute("aria-label", `${p.draft_version} of at most ${MAX_DRAFTS} drafts`);
  for (let i = 1; i <= MAX_DRAFTS; i++) pips.append(h("i", i <= p.draft_version ? "on" : ""));
  root.replaceChildren(h("span", `badge b-${cls}`, label), pips, h("span", "status-note", `Drafts used, ${MAX_DRAFTS} at most`));
}

const TILE_WORD: Record<Approval["status"], string> = { pending: "Waiting", approve: "Approved", blocker: "Blocked", overruled: "Overruled" };

export function renderBoard(board: HTMLElement, history: HTMLElement, p: Plan | null): void {
  board.replaceChildren(
    ...SPECIALISTS.map((k: SpecialistKey) => {
      const a = p?.approvals[k] ?? { status: "pending", reason: "", limit: null, draft_version: 0 };
      return h(
        "li",
        `tile t-${a.status}`,
        h("div", "tile-head", avatar(k), h("strong", null, AGENTS[k].name)),
        h("div", "tile-state", h("span", "tile-mark", a.status === "approve" ? "✓" : a.status === "blocker" ? "✕" : a.status === "overruled" ? "!" : "…"), TILE_WORD[a.status]),
        a.limit && a.status !== "approve" ? chip(a.limit, "chip-limit") : null,
        a.reason ? h("p", "tile-reason", a.reason) : null,
      );
    }),
  );
  const bl = p?.blockers ?? [];
  history.replaceChildren(
    ...(bl.length ? [h("span", "history-label", "Blockers so far")] : []),
    ...bl.map((b) => h("span", `hist ${b.resolved ? "resolved" : "open"}`, `${b.resolved ? "✓ " : ""}v${b.draft_version} ${AGENTS[b.agent].name}: ${b.limit ?? "other"}`)),
  );
}

// ---------- plan sections ----------

const prevSig = new Map<string, string>();
export function resetPlanView(): void {
  prevSig.clear();
}

export interface PlanCtx {
  guests: Guest[];
  memory: PastDinner[];
}

type SectionDef = [key: string, title: string | null, sig: unknown, build: () => Child[] | null];

export function renderPlan(root: HTMLElement, p: Plan | null, ctx: PlanCtx): void {
  if (!p && !ctx.guests.length) return void root.replaceChildren();
  const roles = new Map((p?.theme?.roles ?? []).map((r) => [r.guest, r]));
  const defs: SectionDef[] = [
    ["guests", "The guests", [ctx.guests, p?.theme?.roles], () => (ctx.guests.length ? guestGraph(ctx.guests, roles) : null)],
  ];
  if (p) {
    defs.push(
      ["theme", null, p.theme, () => (p.theme ? [h("p", "theme-kicker", "Tonight's theme"), h("h2", "theme-name", p.theme.name), h("p", "theme-tag", p.theme.tagline)] : null)],
      ["menu", "Menu", [p.menu, p.vetoes], () => (p.menu.length || p.vetoes.length ? menu(p) : null)],
      ["drinks", "Drinks", p.wine, () => (p.wine.length ? drinks(p) : null)],
      ["seating", "Seating", p.seating, () => (p.seating.seats.length ? seating(p) : null)],
      ["talk", "Conversation cards", [p.topics, p.icebreakers, p.theme?.roles], () => (Object.keys(p.topics).length || p.icebreakers.length ? talk(p, roles) : null)],
      ["schedule", "Evening schedule", p.timeline, () => (p.timeline.length ? schedule(p.timeline) : null)],
      ["shopping", "Shopping", p.shopping, () => (p.shopping.items.length ? shopping(p) : null)],
      ["playlist", "Playlist", p.playlist, () => (p.playlist.length ? playlist(p) : null)],
      ["toast", "The toast", p.toast, () => (p.toast ? [h("blockquote", "toast", p.toast)] : null)],
      ["memory", "Last time", [ctx.memory, p.memory_notes], () => (ctx.memory.length || p.memory_notes.length ? memory(ctx.memory, p.memory_notes) : null)],
      ["rulings", "Rulings", p.rulings, () => (p.rulings.length ? [h("ul", "rulings", ...p.rulings.map((r) => h("li", null, r)))] : null)],
    );
  }
  const nodes: HTMLElement[] = [];
  if (p) nodes.push(printCover(p, ctx.guests.length));
  for (const [key, title, sigData, build] of defs) {
    const body = build();
    if (!body) continue;
    const sec = h("section", `sec sec-${key}`, title ? h("h2", "sec-title", title) : null, ...body);
    const sig = JSON.stringify(sigData) ?? "";
    if (prevSig.has(key) && prevSig.get(key) !== sig) sec.classList.add("flash");
    prevSig.set(key, sig);
    nodes.push(sec);
  }
  root.replaceChildren(...nodes);
}

function printCover(p: Plan, guestCount: number): HTMLElement {
  const c = p.constraints;
  return h(
    "section",
    "print-cover",
    h("h1", null, p.theme ? p.theme.name : "Party plan"),
    h("p", null, `${c.day}, guests from ${c.arrival_time}. ${guestCount || c.guest_count} at the table.`),
    p.theme ? h("p", null, p.theme.tagline) : null,
  );
}

function guestGraph(guests: Guest[], roles: Map<string, { role: string }>): Child[] {
  const n = guests.length;
  const pos = guests.map((_, i) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    return { x: 50 + 40 * Math.cos(a), y: 50 + 38 * Math.sin(a) };
  });
  const idx = new Map(guests.map((g, i) => [g.name, i]));
  const svg = s("svg", { class: "graph-lines", viewBox: "0 0 100 100", preserveAspectRatio: "none", "aria-hidden": "true" });
  const seen = new Set<string>();
  guests.forEach((g, i) => {
    for (const [list, kind] of [[g.tensions, "tension"], [g.bonds, "bond"]] as const) {
      for (const other of list) {
        const j = idx.get(other);
        const pair = [i, j ?? -1].sort().join("-") + kind;
        if (j === undefined || seen.has(pair)) continue;
        seen.add(pair);
        const a = pos[i], b = pos[j];
        if (a && b) svg.append(s("line", { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: `ln-${kind}`, "vector-effect": "non-scaling-stroke" }));
      }
    }
  });
  const cards = guests.map((g, i) => {
    const card = h(
      "div",
      `gcard${g.is_host ? " host" : ""}`,
      h("strong", null, g.name),
      roles.get(g.name) ? h("span", "grole", roles.get(g.name)?.role) : null,
      h("span", "gchips", ...g.diet.map((d) => chip(d, "chip-diet")), ...g.allergies.map((d) => chip(`no ${d}`, "chip-allergy"))),
    );
    card.style.left = `${pos[i]?.x ?? 50}%`;
    card.style.top = `${pos[i]?.y ?? 50}%`;
    if (g.notes || g.vibe) card.title = [g.vibe, g.notes].filter(Boolean).join(". ");
    return card;
  });
  return [h("div", "graph", svg, ...cards), h("p", "legend", h("span", "lg-tension", "Tension"), h("span", "lg-bond", "Bond"))];
}

function dots(n: number): HTMLElement {
  const d = h("span", "dots");
  d.setAttribute("aria-label", `Difficulty ${n} of 5`);
  for (let i = 1; i <= 5; i++) d.append(h("i", i <= n ? "on" : ""));
  return d;
}

const cap = (x: string): string => x.charAt(0).toUpperCase() + x.slice(1).replace(/_/g, " ");

function menu(p: Plan): Child[] {
  return [
    h(
      "ol",
      "menu",
      ...p.menu.map((m) =>
        h(
          "li",
          "dish",
          h("span", "course", cap(m.course)),
          h("h3", "dish-name", m.dish),
          m.description ? h("p", "dish-desc", m.description) : null,
          h("div", "dish-meta", dots(m.difficulty), ...m.dietary_tags.map((t) => chip(t, "chip-diet"))),
          m.key_ingredients.length ? h("p", "dish-ing", m.key_ingredients.join(", ")) : null,
          m.prep_ahead ? h("p", "dish-prep", `Ahead: ${m.prep_ahead}`) : null,
        ),
      ),
    ),
    p.vetoes.length ? h("ul", "vetoes", ...p.vetoes.map((v) => h("li", v.resolved ? "resolved" : "", h("s", null, v.target), ` ${v.reason}`))) : null,
  ];
}

function drinks(p: Plan): Child[] {
  return [
    h(
      "ul",
      "drinks",
      ...p.wine.map((w) =>
        h("li", null, h("span", "course", cap(w.course)), h("strong", null, w.wine), h("span", "muted", ` ${w.bottles} × ${eur(w.price_per_bottle)}`), w.non_alcoholic ? h("span", "na", `Without alcohol: ${w.non_alcoholic}`) : null),
      ),
    ),
  ];
}

function seating(p: Plan): Child[] {
  const seats = [...p.seating.seats].sort((a, b) => a.position - b.position);
  const n = seats.length;
  const svg = s("svg", { class: "table-svg", viewBox: "0 -36 520 336", role: "img", "aria-label": "Seating plan, clockwise from the host" });
  svg.append(s("ellipse", { cx: 260, cy: 130, rx: 170, ry: 62, class: "tabletop" }));
  seats.forEach((st, i) => {
    const a = Math.PI + (i * 2 * Math.PI) / n;
    const x = 260 + 222 * Math.cos(a), y = 130 + 100 * Math.sin(a);
    svg.append(
      s("circle", { cx: x, cy: y, r: 20, class: st.guest === "Host" ? "seat host" : "seat" }),
      s("text", { x, y: y + 5, class: "seat-num", "text-anchor": "middle" }, st.position + 1),
      s("text", { x, y: y + (Math.sin(a) < -0.2 ? -28 : 38), class: "seat-name", "text-anchor": "middle" }, st.guest),
    );
  });
  return [svg, h("ol", "seat-reasons", ...seats.map((st) => h("li", null, h("strong", null, st.guest), ` ${st.reason}`)))];
}

function talk(p: Plan, roles: Map<string, { role: string; hint: string }>): Child[] {
  return [
    h(
      "div",
      "cards",
      ...Object.entries(p.topics).map(([guest, t]) => {
        const r = roles.get(guest);
        return h(
          "article",
          "tcard",
          h("h3", null, guest),
          r ? h("p", "grole", `${r.role}. ${r.hint}`) : null,
          t.opener ? h("p", "opener", `“${t.opener}”`) : null,
          h("div", "chips", ...t.ask.map((x) => chip(`Ask: ${x}`, "chip-ask")), ...t.avoid.map((x) => chip(`Avoid: ${x}`, "chip-avoid"))),
        );
      }),
    ),
    p.icebreakers.length ? h("ul", "icebreakers", ...p.icebreakers.map((i) => h("li", null, h("strong", null, `${i.pair[0]} & ${i.pair[1]}`), ` ${i.prompt}`))) : null,
  ];
}

function schedule(items: TimelineItem[]): Child[] {
  const days: [TimelineItem["day"], string][] = [["day_before", "The day before"], ["day_of", "On the day"]];
  return days.map(([day, label]) => {
    const rows = items.filter((i) => i.day === day);
    if (!rows.length) return null;
    return h(
      "div",
      "day",
      h("h3", "day-title", label),
      h(
        "ol",
        "timeline",
        ...rows.map((r) =>
          h(
            "li",
            `trow c-${r.category}${r.resource === "oven" ? " oven" : ""}`,
            h("time", null, r.time),
            h("span", "cat", cap(r.category)),
            h("span", "task", r.task, r.coach ? h("small", null, r.coach) : null),
            h("span", "res", `${r.duration_min} min${r.resource !== "none" ? `, ${r.resource}` : ""}${r.alarm ? ", alarm" : ""}`),
          ),
        ),
      ),
    );
  });
}

function shopping(p: Plan): Child[] {
  const sh = p.shopping;
  const aisles = new Map<string, typeof sh.items>();
  for (const it of sh.items) aisles.set(it.aisle, [...(aisles.get(it.aisle) ?? []), it]);
  const pct = sh.budget ? Math.min(100, (sh.total / sh.budget) * 100) : 0;
  const over = sh.budget !== null && sh.total > sh.budget;
  const fill = h("i");
  fill.style.width = `${pct}%`;
  return [
    h(
      "div",
      "totals",
      h("span", null, h("strong", null, eur(sh.total)), " total"),
      h("span", null, h("strong", null, eur(sh.per_head)), " a head"),
      sh.budget !== null
        ? h("span", over ? "over" : null, h("strong", null, eur(Math.abs(sh.remaining ?? 0))), over ? " over budget" : ` left of ${eur(sh.budget)}`)
        : h("span", "muted", "No budget set"),
    ),
    sh.budget !== null ? h("div", `budget-bar${over ? " over" : ""}`, fill) : null,
    h(
      "div",
      "aisles",
      ...[...aisles].map(([aisle, list]) =>
        h(
          "div",
          "aisle",
          h("h3", null, aisle),
          h("ul", null, ...list.map((it) => h("li", null, h("span", null, `${it.item}, ${it.qty} ${it.unit}`, it.in_price_table ? null : chip("estimated", "chip-est")), h("span", "price", eur(it.price))))),
        ),
      ),
    ),
  ];
}

function playlist(p: Plan): Child[] {
  return [
    h(
      "div",
      "player",
      ...p.playlist.map((a, i) =>
        h(
          "div",
          "act",
          h("div", "act-cover", String(i + 1)),
          h("div", null, h("strong", null, a.title), h("span", "muted", ` ${cap(a.act)}, ${a.genre}`), h("ol", "tracks", ...a.tracks.map((t) => h("li", null, `${t.title}, ${t.artist}`))), h("p", "lighting", `Lights: ${a.lighting}`)),
        ),
      ),
      h("div", "player-bar", h("i")),
    ),
  ];
}

function memory(mem: PastDinner[], notes: string[]): Child[] {
  const last = mem[0];
  return [
    last
      ? h(
          "div",
          "lasttime",
          h("p", "muted", `${last.date} with ${last.guests.join(", ")}`),
          h("p", null, h("strong", null, "Served "), last.served.join(", ")),
          last.hits.length ? h("p", null, h("strong", null, "Hits "), last.hits.join("; ")) : null,
          last.misses.length ? h("p", null, h("strong", null, "Misses "), last.misses.join("; ")) : null,
          last.notes ? h("p", null, last.notes) : null,
        )
      : null,
    notes.length ? h("ul", "memnotes", ...notes.map((n) => h("li", null, n))) : null,
  ];
}
