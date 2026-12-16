// Parsers for specialist replies and maître d' tagged lines (build-plan.md section 2).
import type { MaitreLine, MaitreTag } from "./shared/contracts";

/** Text before any JSON, used when a reply has no SAY: line. */
const FALLBACK_SAY_LEN = 140;

/** JSON from the first `{` to the last `}`; null when absent or unparsable. */
export function extractJson(text: string): unknown | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return parsed;
  } catch {
    return null;
  }
}

/** Specialist reply: `SAY:` line by prefix, then one JSON object. */
export function parseReport(text: string): { say: string; json: unknown | null } {
  const sayLine = text
    .split("\n")
    .map((l) => l.trim().replace(/^[*_]+/, ""))
    .find((l) => /^SAY:/i.test(l));
  let say = sayLine ? sayLine.replace(/^SAY:\s*/i, "").replace(/[*_]+$/, "").trim() : "";
  if (!sayLine) {
    const brace = text.indexOf("{");
    say = (brace >= 0 ? text.slice(0, brace) : text).trim().slice(0, FALLBACK_SAY_LEN);
  }
  return { say, json: extractJson(text) };
}

const TAG_RE = /^\[(BRIEF|CLASH|RULING|DRAFT\s*v?(\d+)|REVISE|APPROVED|FINAL|DELIVERED)\][*_]*\s*(.*)$/i;

/** Maître d' text: one MaitreLine per tagged line. APPROVED / FINAL carry the JSON that follows. Untagged lines are dropped. */
export function parseMaitreLines(text: string): MaitreLine[] {
  const out: MaitreLine[] = [];
  const lines = text.split("\n").map((l) => l.trim().replace(/^[-*_#>\s]+/, ""));
  for (let i = 0; i < lines.length; i++) {
    const m = TAG_RE.exec(lines[i] ?? "");
    if (!m) continue;
    const raw = (m[1] ?? "").toUpperCase();
    const tag: MaitreTag = raw.startsWith("DRAFT") ? "DRAFT" : toTag(raw);
    const line: MaitreLine = { tag, text: (m[3] ?? "").trim() };
    if (tag === "DRAFT") line.version = Number(m[2]);
    if (tag === "APPROVED" || tag === "FINAL") {
      // JSON may sit on the same line or on the following untagged lines.
      const rest: string[] = [line.text];
      for (let j = i + 1; j < lines.length && !TAG_RE.test(lines[j] ?? ""); j++) rest.push(lines[j] ?? "");
      const json = extractJson(rest.join("\n"));
      if (json !== null) {
        line.json = json;
        const brace = line.text.indexOf("{");
        if (brace >= 0) line.text = line.text.slice(0, brace).trim();
      }
    }
    out.push(line);
  }
  return out;
}

function toTag(raw: string): MaitreTag {
  switch (raw) {
    case "BRIEF":
    case "CLASH":
    case "RULING":
    case "REVISE":
    case "APPROVED":
    case "FINAL":
    case "DELIVERED":
      return raw;
    default:
      return "RULING";
  }
}
