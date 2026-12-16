// Idempotent Managed Agents setup: environment, five tool-less specialists, the maitre d' coordinator.
// Writes .swarm_ids.json. Rerun after prompt changes: a changed hash updates the agents and re-pins versions.
import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SPECIALISTS, type SpecialistKey } from "../src/shared/contracts";
import { MAITRE, SPECIALIST_SPECS } from "../src/roster";

type Ref = { id: string; version: number };
type MultiagentType = "multiagent_20261001" | "coordinator";
interface SwarmIdsFile {
  environment_id: string;
  multiagent_type: MultiagentType;
  prompt_hash: string;
  maitre: Ref;
  specialists: Record<SpecialistKey, Ref>;
  updated_at: string;
}

const IDS_PATH = join(import.meta.dir, "..", ".swarm_ids.json");
const ENV_PATH = join(import.meta.dir, "..", ".environment_id");
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isRef = (x: unknown): x is Ref => isRecord(x) && typeof x.id === "string" && typeof x.version === "number";

function readIds(): SwarmIdsFile | null {
  if (!existsSync(IDS_PATH)) return null;
  const raw: unknown = JSON.parse(readFileSync(IDS_PATH, "utf8"));
  if (!isRecord(raw) || typeof raw.environment_id !== "string" || typeof raw.prompt_hash !== "string"
    || !isRef(raw.maitre) || !isRecord(raw.specialists)) return null;
  const specialists = completeRefs(raw.specialists);
  if (!specialists) return null;
  const multiagent_type = raw.multiagent_type === "coordinator" ? "coordinator" : "multiagent_20261001";
  return { environment_id: raw.environment_id, multiagent_type, prompt_hash: raw.prompt_hash, maitre: raw.maitre, specialists,
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "" };
}

function completeRefs(src: Record<string, unknown>): Record<SpecialistKey, Ref> | null {
  const { chef, seating, scheduler, budget, entertainment } = src;
  if (!isRef(chef) || !isRef(seating) || !isRef(scheduler) || !isRef(budget) || !isRef(entertainment)) return null;
  return { chef, seating, scheduler, budget, entertainment };
}

function promptHash(): string {
  const payload = {
    specialists: SPECIALIST_SPECS.map((s) => ({ key: s.key, name: s.name, model: s.model, system: s.system })),
    maitre: { name: MAITRE.name, model: MAITRE.model, system: MAITRE.system, tools: MAITRE.tools, skills: MAITRE.skills },
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function multiagent(type: MultiagentType, refs: Ref[]): Anthropic.Beta.Sessions.BetaManagedAgentsMultiagentParams {
  const agents = refs.map((r) => ({ type: "agent" as const, id: r.id, version: r.version }));
  if (type === "coordinator") return { type: "coordinator", agents };
  return {
    type: "multiagent_20261001",
    subagents: { type: "enabled", inline_agents: { type: "disabled" }, predefined_agents: agents },
    workflows: { type: "disabled" },
  };
}

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("Set ANTHROPIC_API_KEY before running setup:agents.");
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const existing = readIds();
  const hash = promptHash();

  // 1. Environment (reuse .environment_id).
  let environmentId = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8").trim() : existing?.environment_id ?? "";
  if (environmentId) {
    console.log(`Environment: reusing ${environmentId}`);
  } else {
    const env = await client.beta.environments.create({
      name: "dinner-party-swarm-env",
      config: { type: "cloud", networking: { type: "limited", allow_package_managers: true } },
    });
    environmentId = env.id;
    console.log(`Environment: created ${environmentId}`);
  }
  writeFileSync(ENV_PATH, environmentId);

  if (existing && existing.prompt_hash === hash && existing.environment_id === environmentId) {
    console.log(`Agents: up to date (prompt hash ${hash}). Maitre d' ${existing.maitre.id} v${existing.maitre.version}. Nothing to do.`);
    return;
  }

  if (existing) console.log(`Agents: prompts changed (${existing.prompt_hash} -> ${hash}), updating.`);

  // 2. Specialists: no tools, no skills.
  const created: Partial<Record<SpecialistKey, Ref>> = {};
  for (const spec of SPECIALIST_SPECS) {
    if (spec.key === "maitre") continue;
    const body = {
      name: spec.name,
      model: spec.model,
      system: spec.system,
      description: `${spec.name}: owns ${spec.owns.join(", ")}. Replies with a SAY line and one JSON object.`,
    };
    const prior = existing?.specialists[spec.key];
    const agent = prior
      ? await client.beta.agents.update(prior.id, body)
      : await client.beta.agents.create({ ...body, metadata: { app: "dinner-party-swarm", role: spec.key } });
    created[spec.key] = { id: agent.id, version: agent.version };
    console.log(`Specialist ${spec.name.padEnd(14)} ${prior ? "updated" : "created"} ${agent.id} v${agent.version}`);
  }
  const specialists = completeRefs(created);
  if (!specialists) throw new Error("SPECIALIST_SPECS must hold all five specialists.");
  const refs = SPECIALISTS.map((k) => specialists[k]);

  // 3. Maitre d': toolset, pdf skill, multiagent block (re-sent so specialist versions re-pin).
  const maitreBody = { name: MAITRE.name, model: MAITRE.model, system: MAITRE.system, tools: MAITRE.tools, skills: MAITRE.skills };
  const saveMaitre = (type: MultiagentType) => existing
    ? client.beta.agents.update(existing.maitre.id, { ...maitreBody, multiagent: multiagent(type, refs) })
    : client.beta.agents.create({ ...maitreBody, multiagent: multiagent(type, refs), metadata: { app: "dinner-party-swarm", role: "maitre" } });

  let type: MultiagentType = "multiagent_20261001";
  let maitre: Anthropic.Beta.Agents.BetaManagedAgentsAgent;
  try {
    maitre = await saveMaitre(type);
  } catch (err) {
    if (!(err instanceof Anthropic.BadRequestError)) throw err;
    console.log(`Maitre d': multiagent_20261001 was refused (400: ${err.message}). Falling back to the coordinator type.`);
    type = "coordinator";
    maitre = await saveMaitre(type);
  }
  console.log(`Maitre d'     ${existing ? "updated" : "created"} ${maitre.id} v${maitre.version} (multiagent: ${type})`);

  const out: SwarmIdsFile = {
    environment_id: environmentId,
    multiagent_type: type,
    prompt_hash: hash,
    maitre: { id: maitre.id, version: maitre.version },
    specialists,
    updated_at: new Date().toISOString(),
  };
  writeFileSync(IDS_PATH, JSON.stringify(out, null, 2) + "\n");
  console.log(`Wrote .swarm_ids.json (prompt hash ${hash}).`);
}

main().catch((err: unknown) => {
  const msg = err instanceof Anthropic.APIError ? `${err.status ?? ""} ${err.message}` : err instanceof Error ? err.message : String(err);
  console.error(`setup:agents failed: ${msg}`);
  process.exit(1);
});
