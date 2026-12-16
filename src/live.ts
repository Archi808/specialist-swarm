// Live mode "The sauce split" button: one quick model call with an 8 s timeout, canned answer otherwise.
import Anthropic from "@anthropic-ai/sdk";
import type { Plan } from "./shared/contracts";
import { callText, SPECIALIST_MODEL, thinkingFor, type LlmClient } from "./guests";

const TIMEOUT_MS = 8_000;

/** Keyword -> fix. First match wins; the last entry is the default. */
const CANNED: [RegExp, string][] = [
  [/split|curdl|broke/i, "Take the pan off the heat. Whisk in a tablespoon of cold water (or an ice cube), then whisk hard. Still split? Start a fresh yolk or spoon of mustard in a clean bowl and drizzle the sauce back in."],
  [/burn|burnt|scorch/i, "Don't stir. Tip the unburnt part into a clean pan and leave the bottom behind. A splash of stock and a knob of butter or olive oil hides the rest. Nobody will know."],
  [/salt/i, "Add volume, not sugar: more stock, cream or unsalted veg, plus a squeeze of lemon. A raw potato won't save it; dilution will."],
  [/oven|undercook|raw|not done/i, "Turn the oven up 20 degrees, cover loosely with foil and give it 10 more minutes. Serve the starter slowly and pour another glass. The schedule has slack."],
  [/late|running behind|time/i, "Push the next course 15 minutes and say nothing. Put out bread, olives and the next wine now. Guests remember the mood, not the clock."],
  [/spill|wine|stain/i, "Blot, don't rub. Salt or soda water on the stain, refill the glass, carry on. Laugh first; the host sets the tone."],
  [/.*/, "Breathe. Turn the heat down, taste, and fix one thing at a time. Buy yourself ten minutes with bread and a top-up. A calm host beats a perfect dish."],
];

export function cannedFix(problem: string): string {
  return (CANNED.find(([re]) => re.test(problem)) ?? CANNED[CANNED.length - 1])?.[1] ?? "";
}

export async function fix(problem: string, plan: Plan | null, client: LlmClient = new Anthropic()): Promise<string> {
  const menu = plan?.menu.map((m) => `${m.course}: ${m.dish} (${m.key_ingredients.join(", ")})`).join("; ") || "unknown";
  try {
    const text = await callText(
      client,
      {
        model: SPECIALIST_MODEL,
        max_tokens: 300,
        ...thinkingFor(SPECIALIST_MODEL),
        system: "You are a calm chef talking a nervous home cook through a kitchen emergency mid-dinner-party. Reply with at most three short, practical sentences. No preamble, no lists.",
        messages: [{ role: "user", content: `Tonight's menu: ${menu}.\nProblem: ${problem}` }],
      },
      TIMEOUT_MS,
    );
    return text.trim() || cannedFix(problem);
  } catch {
    return cannedFix(problem);
  }
}
