// Left column: the agent strip and the conversation feed.
import type { AgentActivity, AgentKey, FeedEvent, FeedKind, FeedPhase } from "../../src/shared/contracts";
import { AGENT_ORDER, AGENTS, avatar, h } from "./dom";

const PHASE_TITLE: Record<FeedPhase, string> = {
  brief: "The brief",
  reports: "Reports",
  followup: "Follow-ups",
  draft: "Draft",
  review: "Review",
  revise: "Revisions",
  approved: "Approved",
  deliver: "Delivery",
};

const KIND_TAG: Partial<Record<FeedKind, string>> = {
  clash: "Clash",
  ruling: "Ruling",
  draft: "Draft",
  approve: "Approves",
  blocker: "Blocker",
  revise: "Revise",
  approved: "Approved",
  final_call: "Final call",
  delivered: "Delivered",
};

export class Feed {
  private lastHeader = "";
  private chips = new Map<AgentKey, HTMLElement>();
  private activity = new Map<AgentKey, AgentActivity>();

  constructor(
    private list: HTMLElement,
    private strip: HTMLElement,
    private working: HTMLElement,
  ) {
    for (const a of AGENT_ORDER) {
      const c = h("li", `agent-chip a-${a} st-idle`, avatar(a), h("span", "chip-name", AGENTS[a].name));
      this.chips.set(a, c);
      this.strip.append(c);
    }
    this.reset();
  }

  reset(): void {
    this.lastHeader = "";
    this.list.replaceChildren(
      h("li", "feed-empty", "The maître d' and the five specialists talk here. Every message goes through the maître d'."),
    );
    for (const a of AGENT_ORDER) this.setAgent(a, "idle");
  }

  setAgent(agent: AgentKey, status: AgentActivity): void {
    this.activity.set(agent, status);
    const c = this.chips.get(agent);
    if (c) c.className = `agent-chip a-${agent} st-${status}`;
    const busy = AGENT_ORDER.filter((a) => this.activity.get(a) === "working").map((a) => AGENTS[a].name);
    this.working.textContent = busy.length ? `${busy.join(", ")} ${busy.length === 1 ? "is" : "are"} working…` : "";
  }

  add(e: FeedEvent): void {
    const header = PHASE_TITLE[e.phase] + (e.draft_version > 0 && (e.phase === "draft" || e.phase === "review") ? ` v${e.draft_version}` : "");
    const items: HTMLElement[] = [];
    if (header !== this.lastHeader) {
      this.lastHeader = header;
      items.push(h("li", "phase", h("span", null, header)));
    }
    const to = e.to === null ? null : e.to === "all" ? "everyone" : AGENTS[e.to].name;
    const tag = KIND_TAG[e.kind];
    items.push(
      h(
        "li",
        `msg a-${e.from} k-${e.kind}`,
        avatar(e.from),
        h(
          "div",
          "msg-body",
          h(
            "div",
            "msg-head",
            h("strong", null, AGENTS[e.from].name),
            to ? h("span", "msg-to", ` → ${to}`) : null,
            tag ? h("span", `tag tag-${e.kind}`, tag) : null,
          ),
          h("p", "msg-text", e.text),
        ),
      ),
    );
    this.push(items);
  }

  note(text: string): void {
    this.push([h("li", "msg-note", text)]);
  }

  private push(items: HTMLElement[]): void {
    const l = this.list;
    const stick = l.scrollHeight - l.scrollTop - l.clientHeight < 120;
    l.querySelector(".feed-empty")?.remove();
    l.append(...items);
    if (stick) l.scrollTop = l.scrollHeight;
  }
}
