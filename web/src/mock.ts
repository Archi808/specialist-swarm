// Dev only (?dev=1&mock=1): a built-in typed run that exercises every envelope type, every Plan
// section, a blocker that turns into an approval across two drafts, and each pdf status. No network.
import { emptyPlan } from "../../src/shared/contracts";
import type {
  AgentActivity, AgentKey, ConfigResponse, Constraints, Envelope, FeedKind, FeedPhase, Guest, Plan, ShoppingItem, SpecialistKey,
} from "../../src/shared/contracts";

const constraints: Constraints = { guest_count: 8, budget_eur: 120, ovens: 1, cook_skill: "mediocre", day: "Saturday", arrival_time: "19:00" };

const g = (name: string, o: Partial<Guest> = {}): Guest => ({ name, diet: [], allergies: [], vibe: "", tensions: [], bonds: [], notes: "", is_host: false, ...o });
const guests: Guest[] = [
  g("Host", { is_host: true, vibe: "nervous cook" }),
  g("Boss", { vibe: "VIP, to be impressed" }),
  g("Lauren", { bonds: ["Greg"] }),
  g("Greg", { notes: "His startup just failed. Only Lauren knows.", bonds: ["Lauren"] }),
  g("Brian", { tensions: ["Mike"] }),
  g("Jess", { bonds: ["Emily"] }),
  g("Emily", { diet: ["vegan"], vibe: "needs care", notes: "Just got dumped.", bonds: ["Jess"] }),
  g("Mike", { allergies: ["walnuts"], tensions: ["Brian"] }),
];

export const MOCK_CONFIG: ConfigResponse = {
  engines: ["managed", "local", "replay"],
  default_engine: "managed",
  sample_brief:
    "Dinner for 8 on Saturday, guests at 19:00. My boss is coming and I want to impress. Emily is vegan and just got dumped. Mike and Brian can't stand each other. Jess is Emily's best friend. Greg's startup just failed and Lauren is the only one he's told. Mike is allergic to walnuts. One oven, I'm a mediocre cook, budget €120.",
  themes: [
    { name: "1920s Paris", tagline: "Jazz, green cocktails and everyone slightly overdressed." },
    { name: "Southern barbecue night", tagline: "Brisket, sweet tea and a long table." },
    { name: "Murder mystery", tagline: "One of you did it. Dessert decides who." },
  ],
  memory: [{ date: "2026-10-03", guests: ["Emily", "Jess", "Mike"], served: ["Lentil curry", "Baklava"], hits: ["Baklava vanished"], misses: ["Curry too spicy for Jess"], clicked: [["Emily", "Jess"]], notes: "Mike and Brian argued about football." }],
  recordings: ["demo_run"],
};

const item = (name: string, qty: number, unit: string, aisle: string, unit_price: number, in_price_table = true): ShoppingItem =>
  ({ item: name, qty, unit, aisle, store: "Supermarket", unit_price, price: Math.round(qty * unit_price * 100) / 100, in_price_table });

function shop(plan: Plan, items: ShoppingItem[]): void {
  const total = Math.round(items.reduce((a, i) => a + i.price, 0) * 100) / 100;
  const budget = plan.constraints.budget_eur;
  plan.shopping = { items, total, per_head: Math.round((total / plan.constraints.guest_count) * 100) / 100, budget, remaining: budget === null ? null : Math.round((budget - total) * 100) / 100 };
}

const baseItems = (pastry: ShoppingItem): ShoppingItem[] => [
  item("Chestnut mushrooms", 1.2, "kg", "Produce", 6), item("Tomatoes", 2, "kg", "Produce", 2.5), item("Basil", 2, "bunch", "Produce", 1.2),
  item("Oranges", 2, "pcs", "Produce", 0.5), item("Sourdough", 1, "loaf", "Bakery", 3.5), pastry, item("Chestnuts", 2, "pack", "Pantry", 3.5),
  item("Dark chocolate", 4, "bar", "Pantry", 2.2), item("Chickpeas (for aquafaba)", 3, "tin", "Pantry", 0.9), item("Vinho Verde", 2, "bottle", "Drinks", 7.5),
  item("Light Pinot Noir", 3, "bottle", "Drinks", 9), item("Late harvest Riesling", 1, "bottle", "Drinks", 12), item("Elderflower cordial", 1, "bottle", "Drinks", 4.5),
  item("Dinner candles", 1, "pack", "Home", 3.5, false),
];

export function mockEnvelopes(): Envelope[] {
  const out: Envelope[] = [];
  let t = 0, version = 0, round = 1, draft = 0, fid = 0;
  const plan = emptyPlan(constraints);
  const base = (gap: number) => ({ seq: out.length + 1, t: (t += gap) });
  const feed = (kind: FeedKind, phase: FeedPhase, from: AgentKey, to: AgentKey | "all" | null, text: string, gap = 1100): void => {
    out.push({ ...base(gap), type: "feed", data: { id: `f${++fid}`, kind, phase, from, to, text, round, draft_version: draft } });
  };
  const agent = (a: AgentKey, status: AgentActivity, gap = 150): void => void out.push({ ...base(gap), type: "agent_status", data: { agent: a, status } });
  const snap = (gap = 250): void => void out.push({ ...base(gap), type: "plan", data: structuredClone({ ...plan, version: ++version }) });
  const verdict = (a: SpecialistKey, ok: boolean, text: string, reason = ""): void => {
    feed(ok ? "approve" : "blocker", "review", a, "maitre", text, 900);
    plan.approvals[a] = ok ? { status: "approve", reason: "", limit: null, draft_version: draft } : { status: "blocker", reason, limit: "allergy", draft_version: draft };
    if (!ok) plan.blockers.push({ agent: a, reason, limit: "allergy", draft_version: draft, resolved: false });
    agent(a, "done");
    snap(120);
  };
  const startDraft = (): void => {
    draft += 1; round += 1;
    plan.draft_version = draft;
    plan.status = "in_review";
    for (const k of ["chef", "seating", "scheduler", "budget", "entertainment"] as const) plan.approvals[k] = { status: "pending", reason: "", limit: null, draft_version: draft };
  };
  const all = (status: AgentActivity): void => { for (const a of ["chef", "seating", "scheduler", "budget", "entertainment"] as const) agent(a, status, 60); };

  out.push({ ...base(0), type: "run_status", data: { status: "starting", engine: "managed" } });
  out.push({ ...base(400), type: "run_status", data: { status: "extracting", engine: "managed" } });
  out.push({ ...base(900), type: "guests", data: { guests, constraints } });
  out.push({ ...base(300), type: "run_status", data: { status: "running", engine: "managed" } });
  agent("maitre", "working");
  feed("brief", "brief", "maitre", "all", "Eight for Saturday, one oven, €120, a vegan, a walnut allergy and two men who must not sit together. Everyone report back.");
  all("working");

  // Reports.
  plan.menu = [
    { course: "starter", dish: "Roasted tomato soup", description: "With basil oil and charred sourdough.", key_ingredients: ["tomatoes", "basil", "sourdough"], difficulty: 1, prep_ahead: "Make the soup the day before.", dietary_tags: ["vegan"] },
    { course: "main", dish: "Beef Wellington", description: "The showpiece. A separate vegan plate for Emily.", key_ingredients: ["beef fillet", "puff pastry", "mushrooms"], difficulty: 5, prep_ahead: "Sear and chill the beef the day before.", dietary_tags: [] },
    { course: "dessert", dish: "Dark chocolate mousse", description: "Made with aquafaba, orange zest on top.", key_ingredients: ["dark chocolate", "aquafaba", "orange"], difficulty: 2, prep_ahead: "Set it in the fridge overnight.", dietary_tags: ["vegan"] },
  ];
  plan.vetoes = [{ target: "Walnut tart", reason: "Mike is allergic to walnuts.", resolved: true }, { target: "Lentil curry", reason: "Emily had it last time.", resolved: true }];
  plan.wine = [
    { course: "starter", wine: "Vinho Verde", bottles: 2, price_per_bottle: 7.5, non_alcoholic: "Elderflower spritz" },
    { course: "main", wine: "Light Pinot Noir", bottles: 3, price_per_bottle: 9, non_alcoholic: "Sparkling elderflower" },
    { course: "dessert", wine: "Late harvest Riesling", bottles: 1, price_per_bottle: 12, non_alcoholic: "Cold brew tonic" },
  ];
  feed("report", "reports", "chef", "maitre", "Beef Wellington. The boss will be impressed. Separate vegan plate for Emily, naturally.", 2200);
  agent("chef", "done"); snap();
  feed("report", "reports", "budget", "maitre", "€15 a head, and the main can't cost more than €40. Beef fillet for eight is €68 on its own.", 900);
  agent("budget", "done");
  plan.timeline = [
    { day: "day_before", time: "10:00", category: "shopping", task: "Supermarket run with the list", resource: "none", duration_min: 60, alarm: false, coach: "" },
    { day: "day_before", time: "16:00", category: "prep", task: "Make the duxelles", resource: "hob", duration_min: 40, alarm: false, coach: "" },
    { day: "day_before", time: "17:00", category: "prep", task: "Chocolate mousse into the fridge", resource: "fridge", duration_min: 20, alarm: false, coach: "" },
    { day: "day_before", time: "17:30", category: "prep", task: "Tomato soup", resource: "hob", duration_min: 45, alarm: false, coach: "" },
    { day: "day_of", time: "17:30", category: "setup", task: "Set the table, candles, place cards", resource: "table", duration_min: 30, alarm: false, coach: "Table first. Candles, then place cards." },
    { day: "day_of", time: "18:30", category: "entertainment", task: "Arrival playlist on, lights to 70%", resource: "none", duration_min: 5, alarm: false, coach: "Arrival playlist on." },
    { day: "day_of", time: "18:45", category: "cooking", task: "Assemble the Wellington", resource: "none", duration_min: 15, alarm: false, coach: "Roll the pastry around the duxelles now." },
    { day: "day_of", time: "19:00", category: "guests", task: "Guests arrive", resource: "none", duration_min: 30, alarm: true, coach: "Doorbell time. Drinks in hands." },
    { day: "day_of", time: "19:05", category: "cooking", task: "Wellington into the oven", resource: "oven", duration_min: 45, alarm: true, coach: "Wellington in now. Set 45 minutes." },
    { day: "day_of", time: "19:20", category: "cooking", task: "Reheat the soup", resource: "hob", duration_min: 10, alarm: false, coach: "Soup on a low heat." },
    { day: "day_of", time: "19:30", category: "course", task: "Starter served", resource: "table", duration_min: 25, alarm: false, coach: "Starter out. Basil oil last." },
    { day: "day_of", time: "19:50", category: "cooking", task: "Wellington out, rest 10 minutes", resource: "oven", duration_min: 10, alarm: true, coach: "Wellington out. Let it rest." },
    { day: "day_of", time: "20:00", category: "course", task: "Main served", resource: "table", duration_min: 40, alarm: false, coach: "Slice thick and serve." },
    { day: "day_of", time: "20:40", category: "entertainment", task: "The toast", resource: "none", duration_min: 5, alarm: false, coach: "Glasses up. Your toast is on the plan." },
    { day: "day_of", time: "20:45", category: "course", task: "Dessert", resource: "fridge", duration_min: 30, alarm: false, coach: "Mousse from the fridge, zest on top." },
    { day: "day_of", time: "22:00", category: "wind_down", task: "Coffee, lights down", resource: "none", duration_min: 30, alarm: false, coach: "Coffee on. You did it." },
  ];
  feed("report", "reports", "scheduler", "maitre", "One oven, one slot: 19:05 to 19:50. Two mains in it will not happen.", 800);
  agent("scheduler", "done"); snap();
  plan.seating = { seats: [
    { position: 0, guest: "Host", reason: "Head of the table, nearest the kitchen." }, { position: 1, guest: "Boss", reason: "On the host's right, the VIP seat." },
    { position: 2, guest: "Lauren", reason: "Between the boss and Greg; she keeps Greg safe." }, { position: 3, guest: "Greg", reason: "Next to the one person who knows." },
    { position: 4, guest: "Brian", reason: "Far end, as far from Mike as the table allows." }, { position: 5, guest: "Jess", reason: "Beside her best friend." },
    { position: 6, guest: "Emily", reason: "Between Jess and Mike, who's easy company." }, { position: 7, guest: "Mike", reason: "Host's left; never facing Brian." },
  ] };
  plan.topics = {
    Greg: { opener: "Lauren says you've been out hiking a lot?", ask: ["the hiking trip"], avoid: ["how's work", "startups"] },
    Emily: { opener: "How's the pottery class going?", ask: ["pottery"], avoid: ["relationships", "who's seeing whom"] },
    Boss: { opener: "How was Lisbon?", ask: ["the Lisbon office"], avoid: ["quarterly numbers"] },
    Mike: { opener: "Still riding with the club on Sundays?", ask: ["cycling"], avoid: ["football"] },
  };
  plan.icebreakers = [{ pair: ["Emily", "Jess"], prompt: "Ask them about the time they got lost in Berat." }, { pair: ["Boss", "Lauren"], prompt: "Both just came back from Portugal." }];
  feed("report", "reports", "seating", "maitre", "Mike and Brian at opposite corners. Lauren beside Greg. Nobody asks Emily about her love life.", 700);
  agent("seating", "done"); snap();
  plan.theme = { name: "1920s Paris", tagline: "Jazz, green cocktails and everyone slightly overdressed.", roles: [
    { guest: "Host", role: "The salon host", hint: "Pour first, talk second." }, { guest: "Boss", role: "The gallery owner", hint: "Judge everything kindly." },
    { guest: "Lauren", role: "The photographer", hint: "Notice who laughs." }, { guest: "Greg", role: "The expat novelist", hint: "Speak only in openings." },
    { guest: "Brian", role: "The boxer", hint: "Gentle, despite the name." }, { guest: "Jess", role: "The dancer", hint: "Start the dancing." },
    { guest: "Emily", role: "The jazz singer", hint: "Pick the dessert song." }, { guest: "Mike", role: "The racing cyclist", hint: "Arrive breathless." },
  ] };
  plan.playlist = [
    { act: "arrival", title: "Paris, 1925", genre: "hot jazz", tracks: [{ title: "Petite Fleur", artist: "Sidney Bechet" }, { title: "J'ai deux amours", artist: "Josephine Baker" }, { title: "Minor Swing", artist: "Django Reinhardt" }], lighting: "Warm, 70%." },
    { act: "mains", title: "Low and warm", genre: "ballads", tracks: [{ title: "La Vie en rose", artist: "Louis Armstrong" }, { title: "Nuages", artist: "Django Reinhardt" }, { title: "Body and Soul", artist: "Coleman Hawkins" }], lighting: "Candles only." },
    { act: "dessert", title: "Up-tempo finish", genre: "swing", tracks: [{ title: "Sing, Sing, Sing", artist: "Benny Goodman" }, { title: "It Don't Mean a Thing", artist: "Duke Ellington" }, { title: "Puttin' On the Ritz", artist: "Fred Astaire" }], lighting: "Back to 60%, one lamp on the dancers." },
  ];
  feed("report", "reports", "entertainment", "maitre", "1920s Paris. Three acts, a role for everyone, and Emily is the jazz singer. You're welcome.", 700);
  agent("entertainment", "done"); snap();
  out.push({ ...base(300), type: "error", data: { message: "Entertainment sent one track without an artist; it was dropped.", fatal: false } });

  // Follow-up.
  round += 1;
  feed("clash", "followup", "maitre", null, "Chef's beef costs €68, Budget's ceiling for the main is €40. Two mains don't fit Scheduler's single oven slot.", 1300);
  feed("followup", "followup", "maitre", "chef", "One main for everyone, vegan, under €40, one 45-minute oven slot.", 900);
  agent("chef", "working");
  plan.menu[1] = { course: "main", dish: "Mushroom Wellington", description: "Chestnut and mushroom duxelles in vegan puff pastry.", key_ingredients: ["mushrooms", "vegan puff pastry", "chestnuts"], difficulty: 3, prep_ahead: "Make the duxelles the day before.", dietary_tags: ["vegan"] };
  plan.vetoes.unshift({ target: "Beef Wellington", reason: "Over budget, and two mains won't fit one oven.", resolved: true });
  feed("report", "followup", "chef", "maitre", "Mushroom Wellington for all eight. Still a showpiece. I'm told that's the point.", 1800);
  agent("chef", "done"); snap();
  feed("ruling", "followup", "maitre", null, "Mushroom Wellington for everyone. Budget and Scheduler, cost and schedule it.", 900);
  agent("budget", "working");
  shop(plan, baseItems(item("Puff pastry", 2, "pack", "Chilled", 2.4)));
  feed("report", "followup", "budget", "maitre", "€104.40 all in, drinks included. €15.60 to spare, which I'll be keeping an eye on.", 1500);
  agent("budget", "done"); snap();

  // Draft v1: one blocker.
  startDraft(); agent("maitre", "working");
  feed("draft", "draft", "maitre", "all", "Draft v1 is out. Only allergies, budget, oven time and known tensions can block.", 1200);
  snap(); all("working");
  verdict("seating", true, "Approve. Mike and Brian never make eye contact.");
  verdict("scheduler", true, "Approve. One oven, one dish, 19:05 to 19:50.");
  verdict("budget", true, "Approve. €104.40 of €120.");
  verdict("entertainment", true, "Approve. I'd have gone bolder on dessert, but taste doesn't block.");
  verdict("chef", false, "Blocker. That pastry has butter in it and Emily is vegan.", "Puff pastry on the shopping list contains butter. Emily is vegan.");

  // Revise.
  round += 1;
  plan.status = "revising"; snap(400);
  feed("revise", "revise", "maitre", "budget", "Swap the puff pastry for the vegan one. Everything else stays.", 900);
  agent("budget", "working");
  shop(plan, baseItems(item("Vegan puff pastry", 2, "pack", "Chilled", 3.2)));
  feed("report", "revise", "budget", "maitre", "Vegan pastry in. €106, €14 left.", 1400);
  agent("budget", "done"); snap();

  // Draft v2: all approve, the chef's blocker resolves.
  startDraft();
  feed("draft", "draft", "maitre", "all", "Draft v2 is out with the vegan pastry.", 1000);
  snap(); all("working");
  for (const b of plan.blockers) b.resolved = true;
  verdict("chef", true, "Approve. No butter anywhere. Emily eats everything on the table.");
  for (const k of ["seating", "scheduler", "budget", "entertainment"] as const) verdict(k, true, k === "entertainment" ? "Approve. Still think dessert needs sparklers." : "Approve. Nothing changed for me.");

  plan.status = "approved";
  plan.rulings = ["Mushroom Wellington for everyone; no second main.", "Vegan puff pastry only.", "Entertainment's sparklers are taste, not a blocker."];
  plan.toast = "Thank you all for coming. I promised myself this dinner would be calm, and somehow it is. To good company, to new chapters, to the people who show up, and to whoever finishes the mousse. Santé, as they say in 1925.";
  plan.memory_notes = ["You served Emily the lentil curry last time, so not again.", "Emily and Jess clicked last time, so they sit together."];
  feed("approved", "approved", "maitre", "all", "All five approve on draft v2. The plan is final.", 900);
  agent("maitre", "done"); snap();
  out.push({ ...base(300), type: "run_status", data: { status: "approved", engine: "managed" } });

  // Delivery, every pdf status.
  out.push({ ...base(800), type: "pdf", data: { status: "building", url: null, message: "The maître d' is typesetting your party plan…" } });
  out.push({ ...base(3000), type: "pdf", data: { status: "failed", url: null, message: "The PDF didn't arrive in time. Print to PDF works." } });
  out.push({ ...base(1500), type: "pdf", data: { status: "print_only", url: null, message: "This engine doesn't build PDFs. Print to PDF works." } });
  feed("delivered", "deliver", "maitre", null, "Party plan written to party-plan.pdf.", 1500);
  out.push({ ...base(400), type: "pdf", data: { status: "ready", url: "/api/runs/r_mock/pdf", message: "Your party plan is ready." } });
  return out;
}
