#!/usr/bin/env node
// Development only: the Desk with a made-up instance behind it, so the page can be opened in a local
// browser (docs/desk.md → Development). Nothing here is part of a deployment.
//
//   node app/desk/dev/harness.mjs [port]           # http://localhost:5720/
//   open "http://localhost:5720/?as=pat@example.com&role=viewer"   (a viewer)
//
// It seeds a sandboxed $HOME — CONFIG.md, items, locks, TICK.log, PHASES.log and the Desk's own records,
// screenshots included — and serves the real Desk server (app/src/developer/desk.ts) with fakes for GitHub
// and the platform runtime, behind a stand-in for the platform's relay. sendPrompt only logs; a job is
// answered as the agent would: `HOME=<the printed home> bin/sd desk-agent done J-1 <file>`.
import { createServer, request } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, crc32 } from "node:zlib";
import { Desk, deskHandler } from "../../src/developer/desk.ts";

const port = Number(process.argv[2] || 5720);
const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = join(HERE, "..", "page.html");
const home = mkdtempSync(join(tmpdir(), "sd-desk-"));
const work = join(home, "work");
const now = Date.now();
const at = (min) => new Date(now - min * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
const put = (rel, text) => { mkdirSync(dirname(join(home, rel)), { recursive: true }); writeFileSync(join(home, rel), text); };
const kvFile = (title, o) => `# ${title}\n\n${Object.entries(o).map(([k, v]) => `- ${k}: ${v}\n`).join("")}`;

// ---------------------------------------------------------------- the instance
put("work/CONFIG.md", `Set up during onboarding.

- repo: acme/shop
- author: dev-bot
- operator: Jana
- app_url: https://platform.example.com
- mode: autonomous
- label_handoff: agent/implement
- label_claimed: agent/in-progress
- label_needs_info: agent/needs-info
- label_failed: agent/failed
- label_ui_review: ui-review
- verify: npm run check
- exclusive: the shared staging database
- verify_exclusive: npm run e2e
- demo_environment: make demo ENV={environment}
- environments_max: 4
- slots: 3
- stuck_after_min: 120
`);
put("VERSION", "6.20.0\n");
const lock = (name, o) => put(`locks/${name}/owner`, kvFile("owner", { boot: "boot-1", ...o }));
const item = (n, o) => put(`work/items/${n}.md`, kvFile(n, { item: n, ...o }));
// two runs work now, side by side
lock("item-142", { session: "sess-a", since: at(41), item: "142", slot: "1", phase: "unit tests", phase_at: at(6) });
lock("slot-1", { session: "sess-a", since: at(41), item: "142", slot: "1", phase: "unit tests", phase_at: at(6) });
item("142", { state: "working", session: "sess-a", branch: "feat/142-order-count", slot: "1", seen_at: at(41) });
lock("item-138", { session: "sess-b", since: at(73), item: "138", slot: "2", phase: "verify_exclusive", phase_at: at(11) });
lock("slot-2", { session: "sess-b", since: at(73), item: "138", slot: "2", phase: "verify_exclusive", phase_at: at(11) });
lock("exclusive", { session: "sess-b", since: at(11), item: "138", slot: "2", phase: "verify_exclusive", phase_at: at(11) });
item("138", { state: "working", session: "sess-b", branch: "feat/138-invoice-export", slot: "2", seen_at: at(73) });
// parked: the precheck watches them for a review, a comment, a red check or the merge
lock("item-131", { session: "sess-c", since: at(300), item: "131", slot: "-", phase: "parked: in-review", phase_at: at(95), parked_at: at(95), watched: "precheck" });
item("131", { state: "in-review", session: "sess-c", branch: "fix/131-date-picker", slot: "3", seen_at: at(300) });
lock("item-127", { session: "sess-d", since: at(1500), item: "127", slot: "-", phase: "parked: awaiting-merge", phase_at: at(200), parked_at: at(200), watched: "precheck" });
item("127", { state: "awaiting-merge", session: "sess-d", branch: "feat/127-dark-settings", slot: "1", seen_at: at(1500) });
// held back by the required check, and one waiting for an Environment
item("120", { state: "blocked", session: "sess-e", branch: "feat/120-coupon-codes", slot: "2", seen_at: at(400), checked: "verify_exclusive fail 3f9c2ab the coupon migration leaves a duplicate index" });
item("118", { state: "waiting-env", session: "sess-f", branch: "feat/118-order-timeline", slot: "3", seen_at: at(30) });
item("133", { state: "needs-info", session: "sess-g", branch: "", slot: "", seen_at: at(900) });

const phases = [
  [41, "142", "1", "sess-a", "reading the issue and the code"], [33, "142", "1", "sess-a", "writing the change"], [14, "142", "1", "sess-a", "verify"], [6, "142", "1", "sess-a", "unit tests"],
  [73, "138", "2", "sess-b", "reading the issue and the code"], [62, "138", "2", "sess-b", "writing the change"], [31, "138", "2", "sess-b", "verify"], [22, "138", "2", "sess-b", "fixing a failing test"], [11, "138", "2", "sess-b", "verify_exclusive"],
  [300, "131", "3", "sess-c", "reading the issue and the code"], [281, "131", "3", "sess-c", "writing the change"], [250, "131", "3", "sess-c", "verify"], [232, "131", "3", "sess-c", "demo_environment"], [214, "131", "3", "sess-c", "screenshots"], [205, "131", "3", "sess-c", "parked: in-review"],
  [160, "131", "3", "sess-c", "woken: a review comment"], [150, "131", "3", "sess-c", "answering the review"], [120, "131", "3", "sess-c", "demo_environment"], [104, "131", "3", "sess-c", "screenshots"],
  [1500, "127", "1", "sess-d", "writing the change"], [1430, "127", "1", "sess-d", "verify"], [1400, "127", "1", "sess-d", "demo_environment"], [1390, "127", "1", "sess-d", "screenshots"],
  [400, "120", "2", "sess-e", "writing the change"], [385, "120", "2", "sess-e", "verify_exclusive"],
];
put("work/PHASES.log", phases.sort((a, b) => b[0] - a[0]).map(([m, i, s, ss, t]) => `${at(m)} issue=${i} slot=${s} session=${ss} ${t}`).join("\n") + "\n");
const tick = [
  [1380, "pr-opened", "sess-d", "127", "1", "#135", 120], [1300, "resumed", "sess-x", "124", "-", "#130", 0], [1290, "released", "sess-x", "124", "-", "#130", 10],
  [900, "needs-info", "sess-g", "133", "2", "-", 25], [700, "released", "sess-y", "126", "-", "#132", 6], [380, "blocked", "sess-e", "120", "2", "#129", 20],
  [205, "parked", "sess-c", "131", "3", "#140", 95], [150, "resumed", "sess-c", "131", "-", "#140", 0], [100, "pr-updated", "sess-c", "131", "3", "#140", 50],
  [95, "parked", "sess-c", "131", "3", "#140", 5], [30, "waiting-env", "sess-f", "118", "3", "-", 12], [20, "nothing", "sess-h", "-", "-", "-", 1],
];
put("work/TICK.log", tick.sort((a, b) => b[0] - a[0]).map(([m, o, s, i, sl, pr, mn]) => `${at(m)} ${o} session=${s} issue=${i} slot=${sl} pr=${pr} minutes=${mn}`).join("\n") + "\n");

// ---------------------------------------------------------------- the Desk's own records
const OP = "jana@example.com", PAT = "pat@example.com", MIRA = "mira@example.com", TOM = "tom@example.com";
put("work/desk/PEOPLE.md", `# People on the Desk\n\n| email | role | name |\n| --- | --- | --- |\n| ${MIRA} | architect | Mira Horáková |\n| ${PAT} | pm | Pat Novák |\n| ${TOM} | developer | Tomáš Dvořák |\n`);
const base = { vision: "", where: "", goal: "", steps: "", issue: null, grill: true, screens: [], research: null, questions: [], decisions: [], plan: null, approved: null, issues: [], note: "", thread: [], origin: { channel: "desk", url: "", reporter: "" } };
const R = (r) => put(`work/desk/requests/${r.id}.json`, JSON.stringify({ ...base, ...r }, null, 1));
const research = (o) => ({ verdict: "clear", summary: "", keywords: [], issues: [], where: [], history: [], in_flight: [], deliberate: { verdict: "", evidence: [] }, who: [], decisions: [], conflicts: [], ...o });
const gh = (k, n) => `https://github.com/acme/shop/${k}/${n}`;
const D = (d) => ({ why: "", concepts: [], kind: "product", status: "active", adr: null, requests: [], origin: { kind: "grill", label: "", url: "" }, ...d });
put("work/desk/decisions.json", JSON.stringify([
  D({ id: "D-1", at: at(60 * 24 * 40), text: "Checkout keeps three steps.", why: "Every extra step lost 4 % of orders in the spring test.", concepts: ["checkout"], by: OP, role: "operator", origin: { kind: "desk", label: "Added on the Desk", url: "" } }),
  D({ id: "D-2", at: at(405), text: "The month end is computed in the user's time zone; storage stays UTC.", concepts: ["dates", "time zones"], by: OP, role: "operator", origin: { kind: "grill", label: "The grill of R-1", url: "", request: "R-1" }, requests: ["R-1"] }),
  D({ id: "D-3", at: at(404), text: "Fix the shared picker and the invoice form's copy in the same change.", concepts: ["dates", "date picker"], by: OP, role: "operator", origin: { kind: "grill", label: "The grill of R-1", url: "", request: "R-1" }, requests: ["R-1"] }),
  D({ id: "D-4", at: at(100), text: "The card shows completed orders; the tooltip adds the cancelled ones.", concepts: ["customer card", "orders"], by: PAT, role: "pm", origin: { kind: "grill", label: "The grill of R-2", url: "", request: "R-2" }, requests: ["R-2"] }),
  D({ id: "D-5", at: at(99), text: "The card reads ordersCount the list already loads: no new API call.", why: "The list endpoint returns it since #77; a call per card would add 40 requests a page.", concepts: ["customer card", "api"], kind: "architecture", by: MIRA, role: "architect", origin: { kind: "grill", label: "The grill of R-2", url: "", request: "R-2" }, requests: ["R-2"], adr: { state: "proposed", path: "docs/adrs/DRAFT-card-counts-from-list.md", url: "", at: at(40) } }),
  D({ id: "D-6", at: at(40), text: "Several delivery addresses per customer, managed on the account page.", why: "Agreed with Mira in Slack: checkout keeps its three steps (D-1).", concepts: ["addresses", "checkout"], by: OP, role: "operator", origin: { kind: "grill", label: "The grill of R-3", url: "", request: "R-3" }, requests: ["R-3"] }),
  D({ id: "D-7", at: at(60 * 24 * 90), text: "One delivery address keeps checkout simple.", concepts: ["addresses"], by: "agent", by_name: "Mira Horáková", origin: { kind: "issue", label: "#97, closed as not planned", url: gh("issues", 97) }, status: "revoked", revoked: { by: OP, at: at(40), reason: "Replaced: several addresses, managed outside checkout.", replaced_by: "D-6" } }),
  D({ id: "D-8", at: at(150), text: "Routes move to /customers; /clients redirects with 301.", concepts: ["routes", "naming"], kind: "architecture", by: MIRA, role: "architect", origin: { kind: "grill", label: "The grill of R-4", url: "", request: "R-4" }, requests: ["R-4"], adr: { state: "accepted", path: "docs/adrs/004-customers-routes.md", url: gh("blob/main/docs/adrs", "004-customers-routes.md"), at: at(120) } }),
], null, 1));
R({ id: "R-1", utc: at(420), updated: at(300), type: "bug", by: OP, role: "operator", issue: 131, title: "The date picker skips the last day of the month", problem: "In the order filter, picking the 31st jumps to the 1st of the next month. It happens in every month with 31 days.", goal: "The list ends on the 31st.", steps: "1. Open Orders\n2. Open the date filter\n3. Pick 31 March", where: "Orders → date filter", stage: "building", issues: [131], grill: true,
  research: research({ verdict: "clear", keywords: ["date picker", "end of month", "31st"], issues: [{ n: 131, title: "Date picker skips the 31st", state: "open", url: gh("issues", 131), how: "the report itself" }, { n: 88, title: "Invoice date jumps a day", state: "closed", url: gh("issues", 88), how: "same symptom in the invoice form, fixed there" }],
    where: [{ path: "src/ui/DatePicker.tsx", why: "the shared picker" }, { path: "src/lib/dates.ts", why: "endOfMonth" }], history: [{ ref: "#61", url: gh("pull", 61), author: "mira", date: "2026-03-02", what: "a shared picker", kind: "added" }, { ref: "#102", url: gh("pull", 102), author: "tom", date: "2026-08-19", what: "time zones: moved the month end to UTC midnight", kind: "last changed" }],
    deliberate: { verdict: "bug", evidence: [{ text: "#102 meant to fix time zones; nothing asserts the month end", url: gh("pull", 102) }] }, who: [{ login: "tom", why: "changed it last" }], at: at(415) }),
  questions: [{ id: "Q1", utc: at(410), q: "Should the fix also cover the invoice form, which uses its own copy of the picker?", why: "The invoice form has its own copy since #88.", options: ["Both", "Only the shared picker"], recommended: "Both", answer: { text: "Both", by: OP, role: "operator", utc: at(405) } }],
  decisions: ["D-2", "D-3"], plan: { utc: at(398), summary: "One pull request: it is small.", issues: [{ title: "Fix: the date picker skips the last day of the month", body: "Use the existing issue #131." }] }, approved: { by: PAT, role: "pm", utc: at(395) } });
R({ id: "R-2", utc: at(120), updated: at(45), type: "idea", by: PAT, role: "pm", title: "Show the order count on the customer card", problem: "Support asks every customer's order count on the phone. Show it on the customer card, without opening the orders.", vision: "A small number next to the name, like on the orders list.", where: "Customers → the customer card", stage: "building", issues: [142],
  origin: { channel: "slack", url: "https://acme.slack.com/archives/C01/p1700000000", reporter: "Pat Novák", chat: "C01", thread_ts: "1700000000.0001" },
  research: research({ verdict: "clear", keywords: ["order count", "customer card", "orders total"], where: [{ path: "src/customers/CustomerCard.tsx", why: "the card" }, { path: "src/api/customers.ts", why: "ordersCount, since #77" }], history: [{ ref: "#40", url: gh("pull", 40), author: "mira", date: "2026-01-12", what: "the card, with no counts: the API had none then", kind: "added" }], in_flight: [{ ref: "#138", url: gh("issues", 138), title: "Bulk export of invoices", author: "dev-bot", how: "the invoices list, not the card" }], deliberate: { verdict: "bug", evidence: [{ text: "#40 left counts out only because the API had none", url: gh("pull", 40) }] }, at: at(115) }),
  questions: [{ id: "Q1", utc: at(110), q: "Count every order, or only the completed ones?", why: "Cancelled ones are a third of all orders for some customers.", options: ["Completed only", "Every order", "Both, completed first"], recommended: "Completed only", answer: { text: "Completed only, with the cancelled count in the tooltip", by: PAT, role: "pm", utc: at(100) } }],
  decisions: ["D-4", "D-5"], plan: { utc: at(98), summary: "One issue.", issues: [{ title: "Show the order count on the customer card", body: "The card shows the completed orders' count; its tooltip the cancelled ones.\n\nDecisions: D-4, D-5" }] }, approved: { by: MIRA, role: "architect", utc: at(96) },
  thread: [{ id: "M-1", utc: at(125), by: "Pat Novák", via: "slack", kind: "comment", text: "Support asks for this every day — can the developer add the order count to the customer card?", ts: "1700000000.0001", url: "https://acme.slack.com/archives/C01/p1700000000" },
    { id: "M-2", utc: at(123), by: "Tomáš Dvořák", via: "slack", kind: "comment", text: "The list already loads ordersCount, so it should be cheap.", ts: "1700000100.0002" },
    { id: "M-3", utc: at(90), by: MIRA, role: "architect", via: "desk", kind: "question", text: "Does the tooltip need the cancelled count from a second request?" },
    { id: "M-4", utc: at(88), by: "agent", via: "agent", kind: "answer", text: "No: the list's response carries both counts (`ordersCount`, `cancelledCount`) since #77, so the card reads them as they are (D-5)." }] });
R({ id: "R-3", utc: at(70), updated: at(8), type: "idea", by: OP, role: "operator", title: "Let customers save several delivery addresses", problem: "Customers who ship to their office and home retype the address every time. Let them save several and pick one at checkout.", vision: "A list on the account page; checkout shows a picker with the last used one first.", where: "Checkout → address step; the account page", stage: "grill",
  research: research({ verdict: "deliberate", summary: "Today's single address is a decision: **#97** was closed as not planned to keep checkout short. Reversing it needs its author's yes.", keywords: ["address", "delivery", "saved addresses"], issues: [{ n: 97, title: "Save several addresses", state: "closed · not planned", url: gh("issues", 97), how: "the same ask, declined in May" }],
    where: [{ path: "src/checkout/AddressStep.tsx", why: "the address step" }, { path: "db/schema/customers.sql", why: "one address column" }], history: [{ ref: "#12", url: gh("pull", 12), author: "mira", date: "2025-11-04", what: "one-address checkout", kind: "added" }],
    deliberate: { verdict: "deliberate", evidence: [{ text: "#97: “one address keeps checkout simple” — @mira", url: gh("issues", 97) }] }, who: [{ login: "mira", why: "decided #97" }], decisions: ["D-1"], conflicts: [{ decision: "D-7", why: "This request reverses it: several addresses instead of one." }], at: at(65) }),
  questions: [{ id: "Q1", utc: at(60), q: "#97 decided on one address to keep checkout simple. Reverse it?", why: "@mira closed #97 as not planned in May.", options: ["Reverse it — talked to Mira", "Keep one address"], recommended: "Reverse it only with Mira's yes", answer: { text: "Reverse it — Mira agreed, as long as checkout keeps its three steps.", by: OP, role: "operator", utc: at(40) } },
    { id: "Q2", utc: at(8), q: "Where does a customer manage the saved addresses?", why: "Checkout keeps three steps (D-1). Managing them in checkout adds a step; the account page has room.", options: ["On the account page", "In checkout", "Both"], recommended: "On the account page, and checkout only picks one", answer: null }],
  decisions: ["D-6"],
  thread: [{ id: "M-5", utc: at(55), by: MIRA, role: "architect", via: "desk", kind: "concern", text: "Fine by me, as long as the address step does not grow. Keep the picker one control." }, { id: "M-6", utc: at(50), by: "agent", via: "agent", kind: "answer", text: "Noted: the plan keeps the step to one picker; adding and editing addresses lives on the account page (Q2 asks where exactly)." }] });
R({ id: "R-4", utc: at(200), updated: at(25), type: "idea", by: PAT, role: "pm", title: "Rename 'Clients' to 'Customers' across the admin", problem: "The admin says Clients in the menu and Customers on the pages. Use Customers everywhere.", stage: "plan",
  research: research({ verdict: "clear", keywords: ["clients", "customers", "rename"], issues: [{ n: 66, title: "Say Customers in the e-mails", state: "open", url: gh("issues", 66), how: "the same word, in the e-mails" }], where: [{ path: "src/i18n/en.json", why: "41 strings" }, { path: "src/routes.ts", why: "3 routes under /clients" }], deliberate: { verdict: "bug", evidence: [{ text: "two words came in with two features; no discussion of either", url: "" }] }, at: at(195) }),
  questions: [{ id: "Q1", utc: at(190), q: "Rename the routes too, from /clients to /customers?", why: "Bookmarks and links in old e-mails use /clients.", options: ["Rename, with redirects", "Only the words"], recommended: "Rename, with redirects", answer: { text: "Rename, with redirects", by: MIRA, role: "architect", utc: at(150) } }],
  decisions: ["D-8"], plan: { utc: at(25), summary: "Two pull requests, so the redirects land before the words change.", issues: [{ title: "Redirect /clients to /customers", body: "Add 301 redirects from every /clients route to /customers.\n\n- keep the query string\n- a test per route" }, { title: "Say Customers everywhere in the admin", body: "Replace Clients with Customers in the 41 strings of `en.json`, and the route names.\n\nPart of R-4. Depends on the redirects." }] } });
R({ id: "R-5", utc: at(3), updated: at(3), type: "bug", by: TOM, role: "developer", issue: 147, title: "Export fails for more than 10 000 orders", problem: "The CSV export times out for shops with more than 10 000 orders.", stage: "new", issues: [147], grill: false });
put("work/desk/seq.json", JSON.stringify({ R: 5, J: 3, A: 1, D: 8, M: 6 }));
put("work/desk/jobs.json", JSON.stringify([
  { id: "J-3", utc: at(3), command: "develop R-5", label: "Develop R-5", item: "R-5", by: TOM, role: "developer", state: "started", started: at(2) },
  { id: "J-2", utc: at(96), command: "file the plan of R-2", label: "Approve and file 1 issue", item: "R-2", by: MIRA, role: "architect", state: "done", started: at(95), finished: at(93), text: "Filed #142 with the decisions and the hand-off label. The next run picks it up within ten minutes." },
  { id: "J-1", utc: at(395), command: "file the plan of R-1", label: "Approve and file 1 issue", item: "R-1", by: PAT, role: "pm", state: "done", started: at(394), finished: at(392), text: "#131 already carries the report: the decisions are a comment on it, and it has the hand-off label." },
]));
// the repository's own ADRs, in its checkout
put("work/shop/docs/adrs/001-postgres.md", "---\nid: 001\ntitle: PostgreSQL for every service\nstatus: accepted\nsubsystem: data\nsummary: One PostgreSQL cluster serves every service; no second store without an ADR.\n---\n# ADR-001\n");
put("work/shop/docs/adrs/002-react-admin.md", "---\nid: 002\ntitle: The admin is a React app served by the API\nstatus: accepted\nsubsystem: admin\nsummary: The admin ships as static React built into the API image.\n---\n");
put("work/shop/docs/adrs/003-utc-storage.md", "---\nid: 003\ntitle: Store every time in UTC\nstatus: accepted\nsubsystem: data\nsummary: The database keeps UTC; the UI converts to the user's zone.\n---\n");
put("work/shop/docs/adrs/004-customers-routes.md", "---\nid: 004\ntitle: Admin routes say customers\nstatus: accepted\nsubsystem: admin\nsupersedes: \nsummary: /clients routes move to /customers with permanent redirects.\n---\n");
put("work/shop/docs/adrs/DRAFT-card-counts-from-list.md", "---\ntitle: Cards read counts from the list response\nstatus: proposed\nsubsystem: api\nsummary: A card shows counts the list already returns, never a call of its own.\n---\n");

// screenshots: a made-up app, drawn as a PNG, its change in the product's colour
function png(w, h, draw) {
  const px = Buffer.alloc(w * h * 3, 255);
  const rect = (x, y, rw, rh, [r, g, b]) => { for (let j = Math.max(0, y); j < Math.min(h, y + rh); j++) for (let i = Math.max(0, x); i < Math.min(w, x + rw); i++) { const k = (j * w + i) * 3; px[k] = r; px[k + 1] = g; px[k + 2] = b; } };
  draw(rect);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let j = 0; j < h; j++) px.copy(raw, j * (w * 3 + 1) + 1, j * w * 3, (j + 1) * w * 3);
  const chunk = (type, data) => { const t = Buffer.from(type), len = Buffer.alloc(4), crc = Buffer.alloc(4); len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0); return Buffer.concat([len, t, data, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const app = (dark, extra) => (rect) => {
  const bg = dark ? [30, 32, 36] : [246, 247, 249], panel = dark ? [44, 47, 54] : [255, 255, 255], line = dark ? [70, 74, 84] : [222, 225, 230], ink = dark ? [200, 204, 212] : [70, 76, 88];
  rect(0, 0, 800, 500, bg); rect(0, 0, 800, 44, dark ? [20, 22, 26] : [33, 41, 60]); rect(16, 15, 90, 14, [120, 160, 230]);
  rect(0, 44, 170, 456, dark ? [36, 38, 44] : [236, 239, 244]); for (let k = 0; k < 6; k++) rect(18, 70 + k * 34, 110 - (k % 3) * 18, 10, ink);
  extra(rect, { panel, line, ink });
};
const shots = {
  131: [["The filter on 31 March: the 31st stays selected", app(false, (rect, c) => { rect(200, 70, 560, 380, c.panel); rect(220, 90, 220, 12, c.ink); for (let r = 0; r < 5; r++) for (let d = 0; d < 7; d++) rect(230 + d * 64, 130 + r * 52, 50, 38, r === 4 && d === 2 ? [29, 100, 200] : c.line); })],
    ["Picked the 31st in UTC−5: the list ends on the 31st", app(false, (rect, c) => { rect(200, 70, 560, 380, c.panel); for (let k = 0; k < 7; k++) { rect(220, 96 + k * 46, 520, 34, k === 6 ? [214, 230, 252] : c.line); rect(232, 108 + k * 46, 160, 10, c.ink); } })],
    ["The invoice form's picker, fixed the same way", app(false, (rect, c) => { rect(200, 70, 560, 380, c.panel); rect(220, 100, 240, 30, c.line); rect(480, 100, 240, 30, [29, 100, 200]); for (let k = 0; k < 4; k++) rect(220, 160 + k * 60, 500, 40, c.line); })]],
  127: [["The settings page in dark mode", app(true, (rect, c) => { rect(200, 70, 560, 380, c.panel); for (let k = 0; k < 5; k++) { rect(224, 100 + k * 64, 200, 12, c.ink); rect(640, 96 + k * 64, 80, 22, k === 0 ? [143, 182, 255] : c.line); } })],
    ["The switch in the header follows the system", app(true, (rect, c) => { rect(200, 70, 560, 380, c.panel); rect(660, 10, 60, 24, [143, 182, 255]); for (let k = 0; k < 3; k++) rect(224, 110 + k * 90, 480, 60, c.line); })]],
  120: [["The coupon field at checkout", app(false, (rect, c) => { rect(200, 70, 560, 380, c.panel); rect(230, 120, 300, 36, c.line); rect(550, 120, 120, 36, [29, 100, 200]); rect(230, 190, 440, 120, c.line); })]],
};
const shotsDir = join(home, "shots-src");
mkdirSync(shotsDir, { recursive: true });
for (const [n, list] of Object.entries(shots)) {
  const meta = { shots: [], steps: "" };
  list.forEach(([caption, draw], k) => {
    const file = `${String(k + 1).padStart(2, "0")}-screen-${k + 1}.png`;
    put(`work/desk/shots/issue-${n}/${file}`, "");
    writeFileSync(join(work, "desk", "shots", `issue-${n}`, file), png(800, 500, draw));
    meta.shots.push({ file, caption, utc: at(n === "131" ? 104 - k : n === "127" ? 1390 - k : 384) });
  });
  if (n === "131") meta.steps = "1. Sign in as `demo@shop.test` (the password is on the sign-in page).\n2. Open **Orders**, then the date filter.\n3. Pick 31 March: the list ends on the 31st.\n4. Open **Invoices → New** and pick the 31st there too.";
  if (n === "127") meta.steps = "1. Sign in as `demo@shop.test`.\n2. Open **Settings** and switch **Appearance** to Dark.";
  put(`work/desk/shots/issue-${n}/meta.json`, JSON.stringify(meta, null, 1));
}

// ---------------------------------------------------------------- GitHub and the runtime, made up
const ck = (state) => ({ nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: state === "failed" ? [{ name: "test", conclusion: "SUCCESS" }, { name: "e2e", conclusion: "FAILURE" }] : state === "running" ? [{ name: "test", conclusion: "SUCCESS" }, { name: "e2e", status: "IN_PROGRESS" }] : [{ name: "lint", conclusion: "SUCCESS" }, { name: "test", conclusion: "SUCCESS" }, { name: "e2e", conclusion: "SUCCESS" }] } } } }] });
const files = (list) => ({ nodes: list.map(([path, additions, deletions]) => ({ path, additions, deletions })) });
const pr = (number, title, issue, o) => ({ number, title, url: `https://github.com/acme/shop/pull/${number}`, isDraft: false, body: `Requested by Jana on the Desk — implemented by Software Developer, Jana's agent\n\nFixes #${issue}\n\nWritten by this agent — https://platform.example.com/s/x`, reviewDecision: "REVIEW_REQUIRED", mergeable: "MERGEABLE", headRefName: "", baseRefName: "main", updatedAt: at(90), createdAt: at(200), repository: { nameWithOwner: "acme/shop" }, latestReviews: { nodes: [] }, comments: { totalCount: 0, nodes: [] }, commits: ck("passed"), ...o });
const graphql = {
  rateLimit: { remaining: 4870, limit: 5000, resetAt: at(-40) },
  open: { nodes: [
    pr(140, "Fix: the date picker skips the last day of the month", 131, { headRefName: "fix/131-date-picker", createdAt: at(214), additions: 64, deletions: 18, changedFiles: 5, files: files([["src/lib/dates.ts", 22, 9], ["src/ui/DatePicker.tsx", 8, 5], ["src/invoices/InvoiceDate.tsx", 6, 4], ["src/lib/dates.test.ts", 26, 0], ["CHANGELOG.md", 2, 0]]),
      latestReviews: { nodes: [{ author: { login: "tom" }, state: "COMMENTED", submittedAt: at(160) }] }, comments: { totalCount: 2, nodes: [{ author: { __typename: "User", login: "tom" }, authorAssociation: "MEMBER", body: "Does the invoice form get it too?", updatedAt: at(160) }] },
      body: "Requested by Jana on the Desk — implemented by Software Developer, Jana's agent\n\nFixes #131\n\n## Demo\n\nEnvironment: https://issue-131.env.example.com\n\n1. Sign in as `demo@shop.test`.\n2. Open **Orders**, then the date filter, and pick 31 March.\n\nWritten by this agent — https://platform.example.com/s/x" }),
    pr(135, "Dark mode for the settings page", 127, { headRefName: "feat/127-dark-settings", reviewDecision: "APPROVED", createdAt: at(1380), additions: 212, deletions: 40, changedFiles: 9, files: files([["src/settings/SettingsPage.tsx", 40, 22], ["src/theme/tokens.css", 88, 4], ["src/theme/useTheme.ts", 31, 0], ["src/settings/Appearance.tsx", 45, 0], ["src/theme/tokens.test.ts", 8, 14]]),
      latestReviews: { nodes: [{ author: { login: "mira" }, state: "APPROVED", submittedAt: at(210) }, { author: { login: "tom" }, state: "APPROVED", submittedAt: at(205) }] } }),
    pr(129, "Coupon codes at checkout", 120, { body: "Requested by Lucie in [Slack](https://acme.slack.com/archives/C01/p1) — implemented by Software Developer, Jana's agent\n\nFixes #120", headRefName: "feat/120-coupon-codes", isDraft: true, mergeable: "CONFLICTING", createdAt: at(384), commits: ck("failed"), additions: 330, deletions: 12, changedFiles: 11, files: files([["db/migrations/0042_coupons.sql", 40, 0], ["src/checkout/Coupon.tsx", 120, 0], ["src/api/coupons.ts", 98, 2], ["src/checkout/Total.tsx", 22, 10]]) }),
  ] },
  merged: { nodes: [{ number: 132, title: "Fix: the cart total rounds the tax twice", url: "https://github.com/acme/shop/pull/132", mergedAt: at(700), body: "Requested by @karel on GitHub — implemented by Software Developer, Jana's agent", repository: { nameWithOwner: "acme/shop" } }, { number: 130, title: "Notes on an order", url: "https://github.com/acme/shop/pull/130", mergedAt: at(1290), body: "Requested by Pat Novák in Slack — implemented by Software Developer, Jana's agent", repository: { nameWithOwner: "acme/shop" } }] },
  repository: {
    handoff: { totalCount: 3, nodes: [{ number: 145, title: "Search: highlight the matched words", url: "https://github.com/acme/shop/issues/145", createdAt: at(50), labels: { nodes: [{ name: "agent/implement" }] }, timelineItems: { nodes: [{ actor: { login: "karel" }, label: { name: "agent/implement" }, createdAt: at(60) }] } }, { number: 146, title: "Rate limit the public API", url: "https://github.com/acme/shop/issues/146", createdAt: at(20), labels: { nodes: [{ name: "agent/implement" }] }, body: "Filed from Slack at the request of Lucie Malá." }, { number: 147, title: "Export fails for more than 10 000 orders", url: "https://github.com/acme/shop/issues/147", createdAt: at(3), labels: { nodes: [{ name: "agent/implement" }] } }] },
    claimed: { totalCount: 6, nodes: [[142, "Show the order count on the customer card"], [138, "Bulk export of invoices to CSV"], [131, "Fix: the date picker skips the last day of the month"], [127, "Dark mode for the settings page"], [120, "Coupon codes at checkout"], [118, "A timeline of each order's events"]].map(([number, title]) => ({ number, title, url: `https://github.com/acme/shop/issues/${number}`, updatedAt: at(30), labels: { nodes: [{ name: "agent/in-progress" }] }, author: { login: number === 138 ? "karel" : "pat-n" }, comments: { nodes: number === 118 ? [{ body: "Handed off from Slack by Lucie Malá." }] : [] } })) },
    info: { totalCount: 1, nodes: [{ number: 133, title: "Import customers from Shopify", url: "https://github.com/acme/shop/issues/133", updatedAt: at(900), labels: { nodes: [{ name: "agent/needs-info" }] }, author: { login: "karel" } }] },
    failed: { totalCount: 0, nodes: [] },
  },
};
const github = { graphql: async () => ({ data: structuredClone(graphql) }), get: async () => undefined, getAll: async () => undefined, getIfChanged: async () => ({ status: 0, etag: "", body: undefined }), prView: async () => undefined, clone: async () => false, as: () => undefined };
const running = new Set(["sess-a", "sess-b"]);
const runtime = {
  liveness: async (id) => (running.has(id) ? "running" : "stopped"), sessionType: async () => "schedule_cron", message: async () => true,
  sessions: async () => [...running].map((id) => ({ id, type: "schedule_cron", running: true, title: id === "sess-a" ? "Implement #142" : "Implement #138" })),
  environments: async () => [
    { name: "issue-131", state: "running", expiresAt: at(-600), createdAt: at(232), endpoints: [{ name: "app", url: "https://issue-131.env.example.com" }] },
    { name: "issue-127", state: "sleeping", expiresAt: at(-300), createdAt: at(1400), endpoints: [{ name: "app", url: "https://issue-127.env.example.com" }] },
    { name: "issue-120", state: "running", expiresAt: at(-200), createdAt: at(386), endpoints: [{ name: "app", url: "https://issue-120.env.example.com" }, { name: "admin", url: "https://issue-120-admin.env.example.com" }] },
  ],
};
const deps = { env: { HOME: home, PATH: process.env.PATH, SD_LOCKS: join(home, "locks"), SD_BOOT_ID: "boot-1" }, clock: { now: () => new Date(), sleep: async () => {} }, runtime, github, io: { out: (s) => console.log(s), err: (s) => console.error(s) }, stdin: () => "" };

// ---------------------------------------------------------------- the relay and the page
const desk = new Desk(deps, { page: readFileSync(PAGE, "utf8") });
const api = deskHandler(desk);
const apiServer = createServer(api).listen(0, "127.0.0.1");
await new Promise((ok) => apiServer.once("listening", ok));
const apiPort = apiServer.address().port;
const shim = `<script>
window.platform = (() => {
  const q = new URLSearchParams(location.search);
  const as = q.get("as") || "owner@example.com", role = q.get("role") || "owner";
  return Object.freeze({
    sendPrompt(p) { console.log("[sendPrompt]", p); },
    async request({ method, path, body, contentType }) {
      const r = await fetch("/relay" + path, { method, body, headers: { "content-type": contentType || "text/plain", "x-as": as, "x-role": role } });
      return { status: r.status, contentType: r.headers.get("content-type"), body: await r.text() };
    },
  });
})();
</script>`;
createServer(async (req, res) => {
  if (req.url.startsWith("/relay/")) {
    const chunks = []; for await (const c of req) chunks.push(c);
    const as = String(req.headers["x-as"] || ""), role = String(req.headers["x-role"] || "viewer");
    const fwd = request({ host: "127.0.0.1", port: apiPort, path: req.url.slice("/relay".length), method: req.method, headers: { "content-type": "application/json", "x-platform-caller-role": role, "x-platform-caller-email": as, "x-platform-caller-sub": `dev-${as}` } }, (r) => { res.writeHead(r.statusCode ?? 500, { "content-type": r.headers["content-type"] || "application/json" }); r.pipe(res); });
    fwd.end(Buffer.concat(chunks));
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(readFileSync(PAGE, "utf8").replace("<head>", `<head>${shim}`));
}).listen(port, "127.0.0.1", () => console.error(`desk harness on http://localhost:${port}/ · HOME=${home}`));
