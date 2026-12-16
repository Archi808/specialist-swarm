// Tiny DOM helpers. Every value goes in as a text node or attribute, never as markup:
// agent text comes from models.
import type { AgentKey } from "../../src/shared/contracts";

export type Child = Node | string | number | null | undefined | false;

function append(el: Element, kids: Child[]): void {
  for (const k of kids) {
    if (k === null || k === undefined || k === false) continue;
    el.append(typeof k === "number" ? String(k) : k);
  }
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string | null, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  append(el, kids);
  return el;
}

export function s(tag: string, attrs: Record<string, string | number>, ...kids: Child[]): SVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  append(el, kids);
  return el;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} is missing from index.html`);
  return el as T;
}

/** Only same-origin paths, so a model can never smuggle in a javascript: URL. */
export function safeUrl(u: string | null): string | null {
  return u && u.startsWith("/") && !u.startsWith("//") ? u : null;
}

export const AGENTS: Record<AgentKey, { name: string; mono: string }> = {
  maitre: { name: "Maître d'", mono: "Md" },
  chef: { name: "Chef", mono: "Ch" },
  seating: { name: "Seating", mono: "Se" },
  scheduler: { name: "Scheduler", mono: "Sc" },
  budget: { name: "Budget", mono: "Bu" },
  entertainment: { name: "Entertainment", mono: "En" },
};

export const AGENT_ORDER: AgentKey[] = ["maitre", "chef", "seating", "scheduler", "budget", "entertainment"];

export function avatar(agent: AgentKey): HTMLElement {
  const el = h("span", `avatar a-${agent}`, AGENTS[agent].mono);
  el.setAttribute("aria-hidden", "true");
  return el;
}

export function chip(text: string, cls = ""): HTMLElement {
  return h("span", `chip ${cls}`.trim(), text);
}

export const eur = (n: number): string => `€${n.toFixed(2).replace(/\.00$/, "")}`;

export function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
