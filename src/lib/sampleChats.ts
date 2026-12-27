// Made-up chats and turns for the sample data. One of them goes on while you watch.
import type { ChatItem, ChatPage, ChatPicture, ChatSharing, ChatSummary, DashboardSnapshot, OwnTurn, OwnTurnPage, RunningTurn, TurnWarning } from "../types";

const MIN = 60_000;
type Fresh = ChatItem extends infer One ? (One extends ChatItem ? Omit<One, "id" | "at" | "rev"> : never) : never;
type Step = Extract<ChatItem, { kind: "step" }>;
interface Chat {
  about: Omit<ChatSummary, "running">;
  running: ChatSummary["running"];
  items: ChatItem[];
  rev: number;
}

const step = (what: Step["what"], title: string, over: Partial<Step> = {}): Fresh => ({ kind: "step", what, title, command: null, output: "", diffs: [], pictures: [], status: "done", ms: 900, ...over });

const phone = (ground: string, ink: string, accent: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 700"><rect width="390" height="700" fill="${ground}"/><rect x="24" y="36" width="150" height="22" rx="6" fill="${ink}"/><rect x="24" y="86" width="342" height="190" rx="18" fill="${accent}"/><rect x="24" y="300" width="240" height="16" rx="5" fill="${ink}" opacity=".8"/><rect x="24" y="328" width="310" height="12" rx="5" fill="${ink}" opacity=".35"/><rect x="24" y="350" width="280" height="12" rx="5" fill="${ink}" opacity=".35"/><rect x="24" y="400" width="164" height="150" rx="14" fill="${ink}" opacity=".12"/><rect x="202" y="400" width="164" height="150" rx="14" fill="${ink}" opacity=".12"/><rect x="24" y="590" width="342" height="54" rx="14" fill="${ink}"/></svg>`;
const wide = (ground: string, ink: string, accent: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 800"><rect width="1280" height="800" fill="${ground}"/><rect x="60" y="40" width="160" height="26" rx="7" fill="${ink}"/><rect x="60" y="190" width="520" height="54" rx="10" fill="${ink}"/><rect x="60" y="262" width="430" height="54" rx="10" fill="${ink}"/><rect x="60" y="350" width="440" height="18" rx="6" fill="${ink}" opacity=".35"/><rect x="60" y="430" width="170" height="54" rx="14" fill="${accent}"/><rect x="680" y="120" width="540" height="560" rx="26" fill="${accent}" opacity=".7"/></svg>`;
const PICTURES: Record<string, string> = {
  phone: phone("#fbf6ec", "#2c2417", "#e58f4c"),
  phonedark: phone("#17130d", "#f3e9d8", "#c96f2f"),
  wide: wide("#fbf6ec", "#2c2417", "#e58f4c"),
};
const picture = (id: string): ChatPicture => ({ id, type: "image/svg+xml" });

const HERO_BEFORE = `export function Hero() {
  return (
    <section className="hero">
      <h1>Bread, baked at 4 in the morning</h1>
      <p>Order before nine and it is still warm.</p>
      <a href="/order">Order now</a>
    </section>
  );
}
`;
const HERO_AFTER = `import oven from "../images/oven.jpg";

export function Hero() {
  return (
    <section className="hero">
      <div className="hero-text">
        <h1>Bread, baked at 4 in the morning</h1>
        <p>Order before nine and it is still warm.</p>
        <a className="button" href="/order">Order now</a>
      </div>
      <img src={oven} alt="The oven, just opened" />
    </section>
  );
}
`;

export function sampleChats(scenario: string, state: DashboardSnapshot) {
  const start = Date.now();
  const mayaIsOn = state.activeSessions.some((one) => one.grantId === "grant-maya");
  const chats: Chat[] = [];
  const choices = new Map<string, boolean>();
  for (const { ticket } of state.borrowedGrants) if (scenario !== "busy" || ticket.lenderName !== "Jonas") choices.set(ticket.lenderNodeId, true);
  let warnings: TurnWarning[] = scenario === "busy" ? [{ kind: "fast", text: "It used $4.84 in the last 5 minutes, about 5 times as fast as Maya usually does.", at: start - MIN }] : [];

  function chat(id: string, who: string, name: string, project: string, title: string, model: string, ago: number, items: [number, Fresh][]): Chat {
    let at = start - ago;
    const made: Chat = {
      about: { id, who, name, tool: "Claude Code", project, model, title, startedAt: at, updatedAt: at, turns: items.filter(([, one]) => one.kind === "ended").length, usd: 0 },
      running: null,
      items: [],
      rev: 0,
    };
    for (const [after, item] of items) {
      at += after;
      put(made, item, at);
      if (item.kind === "ended") made.about.usd += item.usd;
    }
    made.about.updatedAt = at;
    chats.push(made);
    return made;
  }
  function put(to: Chat, item: Fresh, at: number): ChatItem {
    const made = { ...item, id: `i${to.items.length}`, at, rev: ++to.rev } as ChatItem;
    to.items.push(made);
    return made;
  }

  if (scenario !== "quiet" && mayaIsOn) {
    chat("chat-hero", "maya", "Maya", "corner-bakery", "Put a photo of the oven next to the headline", "Opus", 11 * MIN, [
      [0, { kind: "asked", text: "Put a photo of the oven next to the headline, and check how it looks on a phone. The photo is in `images/oven.jpg`.", files: ["images/oven.jpg"], pictures: [] }],
      [4000, { kind: "said", text: "I'll look at how the front page is built first." }],
      [2000, step("read", "Read src/Hero.tsx", { ms: 120 })],
      [900, step("search", "Search for \"hero\" in src/styles", { ms: 340 })],
      [6000, { kind: "todo", entries: [{ text: "Put the photo beside the headline", status: "completed" }, { text: "Stack them on narrow screens", status: "in_progress" }, { text: "Check both sizes in a browser", status: "pending" }] }],
      [9000, step("edit", "Edit src/Hero.tsx", { diffs: [{ path: "src/Hero.tsx", before: HERO_BEFORE, after: HERO_AFTER }], ms: 210 })],
      [5000, step("execute", "Check the types", { command: "npx tsc --noEmit", output: "src/Hero.tsx(1,18): error TS2307: Cannot find module '../images/oven.jpg'\nor its corresponding type declarations.", status: "failed", ms: 6200 })],
      [7000, step("edit", "Edit src/vite-env.d.ts", { diffs: [{ path: "src/vite-env.d.ts", before: null, after: "/// <reference types=\"vite/client\" />\n" }], ms: 90 })],
      [3000, step("execute", "Check the types", { command: "npx tsc --noEmit", output: "", ms: 5900 })],
      [8000, step("other", "Take screenshots of the front page", { pictures: [picture("phone"), picture("wide"), picture("phonedark")], ms: 3800 })],
      [5000, { kind: "said", text: "The photo is in, and it moves **under the headline** on narrow screens:\n\n- On a phone the button stays above the fold\n- Dark mode keeps the warm tint\n\nNext I'll run the tests." }],
    ]).running = { turnId: "turn-maya", at: start - 134_000, usd: 4.84, now: "Running npm test" };
    put(chats[0], step("execute", "Run the tests", { command: "npm test", status: "running", ms: null }), start - 12_000);
  }
  if (scenario !== "quiet" && state.issuedGrants.length) {
    chat("chat-order", "maya", "Maya", "corner-bakery", "Why does the order form lose the name?", "Opus", 26 * 60 * MIN, [
      [0, { kind: "asked", text: "Why does the order form lose the name when you go back a page?", files: [], pictures: [] }],
      [5000, step("read", "Read src/OrderForm.tsx", { ms: 80 })],
      [9000, { kind: "said", text: "The name is only kept in the form itself, so it goes away with the page. Keeping it one level up fixes that.\n\n```tsx\nconst [name, setName] = useState(\"\");\n```" }],
      [4000, { kind: "ended", end: "done", why: null, usd: 0.41, ms: 48_000 }],
    ]);
    chat("chat-invoice", "priya", "Priya", "invoice-export", "The PDF has the wrong page size", "Sonnet", 52 * 60 * MIN, [
      [0, { kind: "asked", text: "The PDF has the wrong page size. It should be A4.", files: [], pictures: [] }],
      [7000, step("execute", "Make the PDF", { command: "node scripts/pdf.js", output: "TypeError: Cannot read properties of undefined (reading 'width')\n    at size (scripts/pdf.js:41:19)", status: "failed", ms: 1900 })],
      [4000, { kind: "ended", end: "stopped", why: "stoppedByFriend", usd: 0.22, ms: 21_000 }],
    ]);
  }

  // Jonas is on something too in this one, without sharing chats.
  const jonas = scenario === "onmaya" || scenario === "busy" ? { id: "turn-jonas", usd: 0.63, stopping: false } : null;
  const goingOn: [number, () => void][] = [];
  const hero = chats.find((one) => one.about.id === "chat-hero");
  if (hero) {
    goingOn.push([6000, () => {
      const last = hero.items.at(-1) as Step;
      Object.assign(last, { status: "done", ms: 18_000, output: " ✓ src/Hero.test.tsx (3 tests) 41ms\n ✓ src/OrderForm.test.tsx (7 tests) 88ms\n\n Test Files  2 passed (2)\n      Tests  10 passed (10)", rev: ++hero.rev });
      hero.running!.now = "Writing";
    }]);
    const words = "All ten tests pass. I'm checking the page once more at the smallest size, then I'm done.".split(" ");
    words.forEach((_, i) => goingOn.push([7000 + i * 250, () => {
      const text = words.slice(0, i + 1).join(" ");
      if (i === 0) put(hero, { kind: "said", text }, Date.now());
      else Object.assign(hero.items.at(-1)!, { text, rev: ++hero.rev });
    }]));
    goingOn.push([13_000, () => {
      put(hero, step("read", "Read screenshots/small.png", { status: "running", ms: null }), Date.now());
      hero.running!.now = "Reading screenshots/small.png";
    }]);
  }

  const ownTurn = (id: string, ago: number, over: Partial<OwnTurn>): OwnTurn => {
    const at = start - ago;
    return {
      id, kind: "turn", at, ms: 95_000, lenderPeerId: "jonas", lenderName: "Jonas", grantId: state.borrowedGrants[0]?.ticket.grantId ?? "", tool: "Jonas's Claude Code", project: "trail-map", model: "Opus",
      usd: 0.7, tokens: 210_000, end: "done", why: null, error: null, times: 1,
      steps: [
        { what: "connect", at: at - 6000, ms: 640, ok: true, detail: "directly" },
        { what: "answer", at: at - 5200, ms: 210, ok: true, detail: null },
        { what: "sendProject", at: at - 3000, ms: 2100, ok: true, detail: null },
        { what: "bringBack", at: at + 95_000, ms: 1300, ok: true, detail: null },
      ],
      ...over,
    };
  };
  const own: OwnTurn[] = state.borrowedGrants.length
    ? [
        ownTurn("own-1", 35 * MIN, {}),
        ownTurn("own-2", 80 * MIN, { usd: 1.32, ms: 212_000, end: "failed", why: "notSentBack", error: "The connection broke while the changes were being sent back.", steps: [{ what: "sendProject", at: start - 80 * MIN, ms: 1800, ok: true, detail: null }, { what: "bringBack", at: start - 76 * MIN, ms: 900, ok: false, detail: "The connection broke while the changes were being sent back." }] }),
        ownTurn("own-3", 26 * 60 * MIN, { lenderPeerId: "maya", lenderName: "Maya", tool: "Maya's Claude Code", grantId: state.borrowedGrants[1]?.ticket.grantId ?? "", usd: null, tokens: null, model: null, ms: 41_000, steps: [] }),
        ownTurn("own-4", 27 * 60 * MIN, { kind: "open", lenderPeerId: "maya", lenderName: "Maya", tool: "Maya's Claude Code", grantId: state.borrowedGrants[1]?.ticket.grantId ?? "", usd: null, tokens: null, project: null, ms: 15_000, end: "failed", why: "connection", times: 3, error: "Can't reach Maya's computer. Maya needs to have it on, with TokenShare running.", steps: [{ what: "connect", at: start - 27 * 60 * MIN, ms: 15_000, ok: false, detail: null }] }),
      ]
    : [];

  const summary = ({ about, running }: Chat): ChatSummary => ({ ...about, turns: about.turns + (running ? 1 : 0), usd: about.usd + (running?.usd ?? 0), running });
  const finish = (one: Chat) => {
    const { at, usd } = one.running!;
    for (const item of one.items) if (item.kind === "step" && item.status === "running") Object.assign(item, { status: "failed", ms: Date.now() - item.at, rev: ++one.rev });
    put(one, { kind: "ended", end: "stopped", why: "stoppedByYou", usd, ms: Date.now() - at }, Date.now());
    one.about.usd += usd;
    one.about.turns += 1;
    one.about.updatedAt = Date.now();
    one.running = null;
    goingOn.length = 0;
  };

  return {
    tick() {
      while (goingOn.length && Date.now() - start > goingOn[0][0]) goingOn.shift()![1]();
      if (hero?.running) hero.running.usd = 4.84 + (Date.now() - start) / 90_000;
    },
    running(): RunningTurn[] {
      const turns: RunningTurn[] = [];
      if (hero?.running) {
        const { turnId, at, usd, now } = hero.running;
        turns.push({ id: turnId, at, who: "maya", name: "Maya", grantId: "grant-maya", tool: "Claude Code", project: "corner-bakery", usd, chatId: hero.about.id, now, stopping: false, warnings });
      }
      if (jonas) turns.push({ ...jonas, at: start - 90_000, who: "jonas", name: "Jonas", grantId: "direct-maya-jonas-tom-opencode", tool: "OpenCode", project: "trail-map", chatId: null, now: null, warnings: [] });
      return turns;
    },
    list: () => chats.map(summary).sort((a, b) => b.updatedAt - a.updatedAt),
    read(id: string, epoch: string | null, since: number): ChatPage {
      this.tick();
      const found = chats.find((one) => one.about.id === id);
      if (!found) throw new Error("That chat isn't kept any more.");
      return { chat: summary(found), epoch: "sample", rev: found.rev, items: found.items.filter((item) => epoch !== "sample" || item.rev > since) };
    },
    picture: (id: string) => (PICTURES[id] ? { type: "image/svg+xml", data: btoa(PICTURES[id]) } : null),
    stop(turnId: string): boolean {
      if (turnId === "turn-maya" && hero?.running) finish(hero);
      else if (jonas && turnId === jonas.id) jonas.stopping = true;
      else return false;
      return true;
    },
    dismiss(_turnId: string, kind: string) {
      warnings = warnings.filter((one) => one.kind !== kind);
    },
    choice: (lender: string): ChatSharing["share"] => choices.get(lender) ?? null,
    choose(lender: string, share: boolean) {
      choices.set(lender, share);
    },
    own({ grantId, wasted, skip, limit }: { grantId: string | null; wasted: boolean; skip: number; limit: number }): OwnTurnPage {
      const all = own.filter((one) => grantId === null || one.grantId === grantId);
      const bad = all.filter((one) => one.end === "failed" || one.end === "stopped");
      return { turns: (wasted ? bad : all).slice(skip, skip + limit), all: all.length, failed: bad.length, usd: all.reduce((sum, one) => sum + (one.usd ?? 0), 0) };
    },
  };
}
