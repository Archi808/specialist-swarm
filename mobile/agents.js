// The maître d' and five specialists. Keys match AgentKey in src/shared/contracts.ts.
export const AGENTS = {
  maitre:        { name: "Maître d'",     short: "Md", color: "#f2b544" },
  chef:          { name: "Chef",          short: "Ch", color: "#ff9a62" },
  seating:       { name: "Seating",       short: "Se", color: "#7fc8e8" },
  scheduler:     { name: "Scheduler",     short: "Sc", color: "#8cc76a" },
  budget:        { name: "Budget",        short: "Bu", color: "#d9d0c0" },
  entertainment: { name: "Entertainment", short: "En", color: "#9fb6ff" },
};
export const SPECIALISTS = ["chef", "seating", "scheduler", "budget", "entertainment"];
export const agent = (k) => AGENTS[k] || AGENTS.maitre;
