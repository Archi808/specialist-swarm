// Live mode (faked): a phone frame that plays the day_of timeline, one timeline minute per 100 ms,
// and speaks each coach line.
import type { Plan } from "../../src/shared/contracts";
import { h } from "./dom";

const toMin = (t: string): number => {
  const [hh, mm] = t.split(":").map(Number);
  return (hh ?? 0) * 60 + (mm ?? 0);
};
const fmt = (m: number): string => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function speak(text: string): void {
  if (!text || !("speechSynthesis" in window)) return;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-GB";
  window.speechSynthesis.speak(u);
}

export function openLive(root: HTMLElement, plan: Plan, getFix: () => Promise<string>): void {
  const items = plan.timeline.filter((i) => i.day === "day_of");
  const clock = h("div", "phone-clock", "--:--");
  const list = h("ol", "phone-list");
  const fixBtn = h("button", "btn btn-ghost", "The sauce split");
  const closeBtn = h("button", "btn", "Close");
  const sheet = h(
    "div",
    "phone",
    h("div", "phone-notch"),
    h("p", "phone-title", "Tonight, live"),
    clock,
    list,
    h("div", "phone-actions", fixBtn, closeBtn),
  );
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-label", "Live mode");
  root.replaceChildren(h("div", "live-backdrop", sheet));
  root.hidden = false;

  let timer = 0;
  const close = (): void => {
    window.clearInterval(timer);
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    root.hidden = true;
    root.replaceChildren();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") close();
  };
  document.addEventListener("keydown", onKey);
  closeBtn.addEventListener("click", close);

  const show = (time: string, title: string, body: string, cls = ""): void => {
    list.append(h("li", `note ${cls}`.trim(), h("time", null, time), h("strong", null, title), body ? h("p", null, body) : null));
    list.scrollTop = list.scrollHeight;
  };

  fixBtn.addEventListener("click", async () => {
    fixBtn.disabled = true;
    show(clock.textContent ?? "", "The sauce split", "Asking the Chef…", "help");
    const fix = await getFix();
    show(clock.textContent ?? "", "Chef says", fix, "help");
    speak(fix);
    fixBtn.disabled = false;
  });
  closeBtn.focus();

  if (!items.length) return show("", "Nothing to play", "This plan has no schedule for the day itself.");
  let minute = toMin(items[0]?.time ?? "18:00") - 5;
  const end = toMin(items[items.length - 1]?.time ?? "23:00") + 10;
  let next = 0;
  timer = window.setInterval(() => {
    minute += 1;
    clock.textContent = fmt(minute);
    while (next < items.length && toMin(items[next]?.time ?? "99:99") <= minute) {
      const it = items[next++];
      if (!it) break;
      show(it.time, it.task, it.coach, it.alarm ? "alarm" : "");
      speak(it.coach);
    }
    if (minute >= end) {
      window.clearInterval(timer);
      show(fmt(minute), "That's the evening", "Enjoy the coffee.");
    }
  }, 100);
}
