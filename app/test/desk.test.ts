// The Desk: the team's page of the instance. Its server keeps requests, their research, grills, discussions and
// decisions under work/desk/, answers only the platform's relay, accepts only the page's closed set of
// commands, gives each role what it may do, and names who asked for every change.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { requestedByIssue, requestedByPr, Store } from "../src/developer/control-room.ts";
import {
  abilityOf,
  type Caller,
  can,
  Desk,
  deskAgent,
  deskHandler,
  pageCommands,
  readAdrs,
  readPhases,
} from "../src/developer/desk.ts";
import { check, settingsOf, setValue } from "../src/developer/desk-settings.ts";
import { runState } from "../src/developer/run-state.ts";
import { APP, inSandbox, type Sandbox } from "./helpers.ts";

const PAGE = readFileSync(join(APP, "desk", "page.html"), "utf8");
const empty = { totalCount: 0, nodes: [] };
const world = (s: Sandbox) => {
  s.github.graphqlData = {
    rateLimit: { remaining: 4000, limit: 5000, resetAt: "2026-09-24T11:00:00Z" },
    open: { nodes: [] },
    merged: { nodes: [] },
    repository: { handoff: empty, claimed: empty, info: empty, failed: empty },
  };
};
const desk = (s: Sandbox) => new Desk(s.deps(), { store: Store.open(":memory:"), page: PAGE });
const who = (email: string, role: Caller["role"], owner = false): Caller => ({
  id: email,
  email,
  owner,
  role,
  name: email.split("@")[0] ?? "",
});
const pm = who("pat@example.com", "pm");
const arch = who("mira@example.com", "architect");
const dev = who("tom@example.com", "developer");
const viewer = who("guest@example.com", "viewer");
const file = (s: Sandbox, text: string) => {
  const p = join(s.home, `f-${Math.random().toString(36).slice(2)}`);
  writeFileSync(p, text);
  return p;
};

test("the page's commands are a closed set the server reads from the page itself", () => {
  const re = pageCommands(PAGE);
  for (const ok of [
    "develop R-3",
    "go on with R-3",
    "use #12 for R-3",
    "continue the grill of R-3",
    "answer the discussion of R-3",
    "file the plan of R-12",
    "accept the ADR of D-2",
    "implement #45",
    "rebase #9",
  ])
    assert.ok(re.test(ok), ok);
  for (const no of ["merge #9", "develop R-3; rm -rf /", "implement #45 now", "approve #9", "accept D-2"])
    assert.ok(!re.test(no), no);
});

test("each role may what it is for: a viewer comments, a PM decides and approves, an architect accepts ADRs, a developer runs", () => {
  assert.ok(can("viewer", "comment") && !can("viewer", "request") && !can("viewer", "run"));
  assert.ok(
    can("pm", "request") && can("pm", "decide") && can("pm", "approve_plan") && !can("pm", "run") && !can("pm", "adr"),
  );
  assert.ok(
    can("architect", "adr") && can("architect", "run") && can("architect", "env") && !can("architect", "settings"),
  );
  assert.ok(
    can("developer", "run") && can("developer", "request") && !can("developer", "decide") && !can("developer", "stop"),
  );
  assert.ok(can("operator", "settings") && can("operator", "people"));
  assert.ok(
    can("developer", "approve_plan", "any") &&
      !can("developer", "approve_plan", "pm") &&
      can("pm", "approve_plan", "pm") &&
      !can("pm", "approve_plan", "architect"),
  );
  assert.equal(abilityOf("accept the ADR of D-2"), "adr");
  assert.equal(abilityOf("file the plan of R-2"), "approve_plan");
});

test("only the relay reaches the Desk; the owner is the operator, the roster gives a role and a name", () =>
  inSandbox((s) => {
    const d = desk(s);
    assert.throws(() => d.caller({}), /relay/);
    assert.equal(
      d.caller({ "x-platform-caller-role": "owner", "x-platform-caller-email": "Op@Example.com" }).role,
      "operator",
    );
    d.store.setPerson("pat@example.com", "pm", "Pat Novák");
    d.store.setPerson("eve@example.com", "viewer", "");
    const pat = d.caller({ "x-platform-caller-role": "viewer", "x-platform-caller-email": "pat@example.com" });
    assert.equal(pat.role, "pm");
    assert.equal(pat.name, "Pat Novák");
    assert.equal(
      d.caller({ "x-platform-caller-role": "viewer", "x-platform-caller-email": "x.y@example.com" }).name,
      "X Y",
    );
    d.store.setPerson("pat@example.com", null, "");
    assert.equal(
      d.caller({ "x-platform-caller-role": "viewer", "x-platform-caller-email": "pat@example.com" }).role,
      "viewer",
    );
  }));

test("a request takes Design Desk's shape: the asker's own words, a bug's steps, up to two pictures, and its job", () =>
  inSandbox((s) => {
    const d = desk(s);
    assert.throws(() => d.newRequest(viewer, { type: "bug", problem: "The search ignores accents." }), /role/);
    assert.throws(() => d.newRequest(dev, { type: "bug", problem: "short" }), /sentence or two/);
    assert.throws(() => d.newRequest(dev, { type: "idea", issue: "abc" }), /number/);
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
    const r = d.newRequest(pm, {
      type: "bug",
      problem: "The search ignores accents. Searching Dvorak misses Dvořák.",
      goal: "It finds both.",
      steps: "1. Search Dvorak",
      vision: "dropped for a bug",
      images: [{ contentType: "image/png", data: png }],
    });
    assert.deepEqual(r, { id: "R-1", job: "J-1", ping: "do desk job J-1" });
    const saved = d.store.request("R-1");
    assert.equal(saved.title, "The search ignores accents.");
    assert.equal(saved.vision, "", "a bug has no vision");
    assert.equal(saved.steps, "1. Search Dvorak");
    assert.equal(saved.screens[0]?.file, "1.png");
    assert.equal(d.store.file("R-1", "1.png").type, "image/png");
    assert.equal(d.store.jobs()[0]?.command, "develop R-1");
    assert.throws(
      () =>
        d.newRequest(pm, {
          type: "idea",
          problem: "A long enough text here.",
          images: [{ contentType: "image/gif", data: png }],
        }),
      /png, jpeg or webp/,
    );
  }));

test("the research is /develop's step 1: clear goes on to the grill, anything else waits for the person's call", () =>
  inSandbox(async (s) => {
    const d = desk(s);
    d.newRequest(pm, { type: "idea", problem: "Several delivery addresses per customer." });
    const found = {
      verdict: "deliberate",
      summary: "#97 declined it.",
      keywords: ["address"],
      issues: [{ n: 97, title: "Save addresses", state: "closed", url: "https://gh/97", how: "declined" }],
      deliberate: { verdict: "deliberate", evidence: [{ text: "#97", url: "" }] },
      who: [{ login: "mira", why: "decided #97" }],
      conflicts: [{ decision: "D-9", why: "unknown decision" }],
    };
    assert.equal((await s.run(deskAgent, ["research", "R-1", file(s, JSON.stringify(found))])).rc, 0);
    let r = d.store.request("R-1");
    assert.equal(r.stage, "research", "a decision first: the person's call");
    assert.equal(r.research?.issues[0]?.n, 97);
    assert.deepEqual(r.research?.conflicts, [], "only a decision the Desk knows can be gone against");
    const j = d.job(pm, "go on with R-1", "Go on", "R-1");
    assert.equal(j.ping, `do desk job ${j.id}`);
    assert.equal((await s.run(deskAgent, ["stage", "R-1", "grill"])).rc, 0);
    r = d.store.request("R-1");
    assert.equal(r.stage, "grill");
    d.newRequest(pm, { type: "idea", problem: "Another request entirely.", grill: false });
    await s.run(deskAgent, ["research", "R-2", file(s, "plain words: nothing found")]);
    assert.equal(d.store.request("R-2").stage, "plan", "clear, not grilled: straight to the plan");
  }));

test("the grill: one question at a time, a person answers, the decisions it settles become D-records", () =>
  inSandbox(async (s) => {
    const d = desk(s);
    d.newRequest(pm, { type: "idea", problem: "Several delivery addresses per customer." });
    const run = (args: string[]) => s.run(deskAgent, args);
    await run(["research", "R-1", file(s, JSON.stringify({ verdict: "clear" }))]);
    const q = JSON.stringify({
      q: "Where are they managed?",
      why: "Checkout keeps three steps.",
      options: ["Account page", "Checkout"],
      recommended: "Account page",
    });
    assert.equal((await run(["ask", "R-1", file(s, q)])).rc, 0);
    assert.equal((await run(["ask", "R-1", file(s, q)])).rc, 1, "one question at a time");
    assert.throws(() => d.answer(viewer, "R-1", { question: "Q1", text: "x" }), /member/);
    assert.equal(d.answer(dev, "R-1", { question: "Q1", text: "Account page" }).ping.startsWith("do desk job "), true);
    const out = await run([
      "decide",
      "R-1",
      file(
        s,
        JSON.stringify([
          { text: "Addresses live on the account page.", concepts: ["addresses"] },
          { text: "A new address table.", kind: "architecture", concepts: "data, addresses" },
        ]),
      ),
    ]);
    assert.equal(out.out, "D-1 D-2");
    assert.deepEqual(d.store.request("R-1").decisions, ["D-1", "D-2"]);
    assert.equal(d.store.decision("D-2").kind, "architecture");
    assert.equal(d.store.decision("D-1").origin.request, "R-1");
    assert.equal((await run(["adr", "D-2", "proposed", "docs/adrs/DRAFT-addresses.md"])).rc, 0);
    assert.equal(d.store.decision("D-2").adr?.state, "proposed");
    assert.throws(() => d.job(dev, "accept the ADR of D-2", "", "D-2"), /role/);
    assert.equal(d.job(arch, "accept the ADR of D-2", "Accept", "D-2").id.startsWith("J-"), true);
  }));

test("a plan waits for whom Settings names; the press records who approved it before the agent files it", () =>
  inSandbox(async (s) => {
    const d = desk(s);
    d.newRequest(pm, { type: "idea", problem: "Say Customers everywhere in the admin." });
    assert.throws(() => d.job(pm, "file the plan of R-1", "Approve", "R-1"), /no plan/);
    assert.equal(
      (await s.run(deskAgent, ["plan", "R-1", file(s, JSON.stringify({ summary: "x", issues: [] }))])).rc,
      1,
    );
    await s.run(deskAgent, [
      "plan",
      "R-1",
      file(
        s,
        JSON.stringify({
          summary: "Two.",
          issues: [
            { title: "Redirects", body: "301s" },
            { title: "Words", body: "41" },
          ],
        }),
      ),
    ]);
    setValue(s.work, "desk_plan_approval", "architect");
    assert.throws(() => d.job(pm, "file the plan of R-1", "Approve", "R-1"), /role/);
    d.job(arch, "file the plan of R-1", "Approve and file 2 issues", "R-1");
    assert.equal(d.store.request("R-1").approved?.by, "mira@example.com");
    await s.run(deskAgent, ["filed", "R-1", "#51", "52"]);
    assert.deepEqual(d.store.request("R-1").issues, [51, 52]);
    const shown = JSON.parse((await s.run(deskAgent, ["show", "J-2"])).out);
    assert.equal(shown.by, "Mira", "a name, never the email");
    assert.equal(shown.role, "architect");
  }));

test("the discussion: comments stay, a question or a concern is the developer's job, its Slack thread joins once", () =>
  inSandbox(async (s) => {
    const d = desk(s);
    d.newRequest(pm, { type: "idea", problem: "Show the order count on the card." });
    assert.equal(d.message(viewer, "R-1", { kind: "comment", text: "+1 from support" }).job, undefined);
    const q = d.message(arch, "R-1", { kind: "question", text: "A second request for the tooltip?" });
    assert.equal(q.ping, `do desk job ${q.job}`);
    assert.equal(d.store.jobs()[0]?.command, "answer the discussion of R-1");
    assert.throws(() => d.message(dev, "R-1", { kind: "shout", text: "x" }), /comment, a question or a concern/);
    await s.run(deskAgent, ["say", "R-1", file(s, "No: the list carries both counts.")]);
    const thread = JSON.stringify({
      chat: "C01",
      thread_ts: "1700000000.0001",
      url: "https://slack/x",
      messages: [
        { ts: "1700000000.0001", name: "Pat", text: "Can we add it?" },
        { ts: "1700000100.0002", name: "Tom", text: "It is cheap." },
      ],
    });
    assert.equal((await s.run(deskAgent, ["slack", "R-1", file(s, thread)])).out, "2 new");
    assert.equal((await s.run(deskAgent, ["slack", "R-1", file(s, thread)])).out, "0 new", "a message joins once");
    const r = d.store.request("R-1");
    assert.equal(r.origin.thread_ts, "1700000000.0001");
    assert.deepEqual(
      r.thread.map((m) => m.via),
      ["slack", "slack", "desk", "desk", "agent"],
      "in time order: Slack's thread came first",
    );
    const made = (
      await s.run(deskAgent, [
        "new",
        file(
          s,
          JSON.stringify({
            type: "bug",
            problem: "Export fails past 10 000 orders.",
            reporter: "Lucie",
            origin: { channel: "slack", url: "https://slack/y" },
          }),
        ),
      ])
    ).out;
    assert.equal(made, "R-2");
    assert.equal(d.store.request("R-2").origin.channel, "slack");
  }));

test("decisions recorded on the Desk: who may, what it needs, revoked with a reason and restored", () =>
  inSandbox((s) => {
    const d = desk(s);
    assert.throws(() => d.addDecision(dev, { text: "x", concepts: "y" }), /PM, an architect/);
    assert.throws(() => d.addDecision(pm, { text: "Checkout keeps three steps.", concepts: "" }), /about/);
    const dd = d.addDecision(pm, {
      text: "Checkout keeps three steps.",
      concepts: "checkout, Checkout",
      why: "Each step loses orders.",
    });
    assert.deepEqual(dd.concepts, ["checkout"]);
    assert.throws(() => d.revoke(pm, dd.id, { replaced_by: "D-x" }), /like D-4/);
    assert.equal(d.revoke(arch, dd.id, { reason: "We test four steps." }).status, "revoked");
    assert.equal(d.revoke(arch, dd.id, {}, true).status, "active");
  }));

test("Settings write only their own keys, within their limits; the checks' commands never change from the page", () =>
  inSandbox((s) => {
    assert.equal(check("slots", "4"), null);
    assert.match(check("slots", "40") ?? "", /1 to 8/);
    assert.match(check("verify", "rm -rf /") ?? "", /not changed on the Desk/);
    assert.match(check("label_handoff", "x") ?? "", /not changed/);
    setValue(s.work, "slots", "4");
    setValue(s.work, "desk_adr", "off");
    const text = s.read("work/CONFIG.md");
    assert.match(text, /^- slots: 4$/m);
    assert.match(text, /^- desk_adr: off$/m);
    assert.match(text, /^## Bounds/m, "the rest of the file stays");
    const st = settingsOf(s.work);
    assert.equal(st.keys.verify?.value, "make check");
    assert.equal(st.keys.desk_grill?.value, "enabled");
  }));

test("who asked: a pull request's Requested-by line, a Slack hand-off noted on the issue, or who labelled it", () => {
  assert.deepEqual(
    requestedByPr("Requested by Lucie in [Slack](https://x) — implemented by SD, Jana's agent\n\nFixes #1"),
    { who: "Lucie", where: "in Slack" },
  );
  assert.deepEqual(requestedByPr("Requested by @karel on GitHub — implemented by SD"), {
    who: "karel",
    where: "on GitHub",
  });
  assert.equal(requestedByPr("Fixes #1"), null);
  const lab = (login: string) => ({
    timelineItems: { nodes: [{ actor: { login }, label: { name: "agent/implement" } }] },
  });
  assert.deepEqual(
    requestedByIssue(
      { ...lab("karel"), comments: { nodes: [{ body: "Handed off from Slack by Lucie Malá." }] } },
      "agent/implement",
    ),
    { who: "Lucie Malá", where: "in Slack" },
  );
  assert.deepEqual(requestedByIssue({ ...lab("karel") }, "agent/implement"), { who: "karel", where: "on GitHub" });
  assert.deepEqual(
    requestedByIssue(
      { ...lab("karel"), body: "Two fixes.\n\nAsked on the Desk by Pat Novák; approved by Mira on 2026-11-30." },
      "agent/implement",
    ),
    { who: "Pat Novák", where: "on the Desk" },
  );
  assert.deepEqual(requestedByIssue({ author: { login: "pat" } }, "agent/implement"), {
    who: "pat",
    where: "on GitHub",
  });
});

test("the repository's own ADRs are read from its checkout, frontmatter or not", () =>
  inSandbox((s) => {
    s.write(
      "work/widgets/docs/adrs/001-pg.md",
      "---\nid: 001\ntitle: PostgreSQL\nstatus: accepted\nsummary: One store.\n---\n",
    );
    s.write("work/widgets/docs/adrs/002-old.md", "# ADR-002: The old way\n\n**Status:** Deprecated\n");
    s.write("work/widgets/docs/adrs/index.md", "# Index\n");
    const list = readAdrs(join(s.work, "widgets"), "https://github.com/acme/widgets", "main");
    assert.deepEqual(
      list.map((a) => [a.id, a.title, a.status]),
      [
        ["001", "PostgreSQL", "accepted"],
        ["002", "The old way", "deprecated"],
      ],
    );
    assert.equal(list[0]?.url, "https://github.com/acme/widgets/blob/main/docs/adrs/001-pg.md");
  }));

test("screenshots are an Environment's own files, small images only, served back as base64", () =>
  inSandbox(async (s) => {
    const d = desk(s);
    const png = join(s.home, "shot.png");
    writeFileSync(png, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]));
    const r = await s.run(deskAgent, ["shot", "issue-7", png, "The", "count"]);
    assert.equal(r.out, "01-shot.png");
    assert.equal(
      (await s.run(deskAgent, ["shot", "issue-7", join(s.home, "work", "CONFIG.md")])).rc,
      1,
      "not an image",
    );
    assert.equal((await s.run(deskAgent, ["shot", "../x", png])).rc, 1, "not an Environment");
    assert.equal(d.store.file("issue-7", "01-shot.png").type, "image/png");
    assert.throws(() => d.store.file("issue-7", "../../CONFIG.md"), /no such picture/);
    assert.ok(existsSync(join(s.work, "desk", "shots", "issue-7", "01-shot.png")));
  }));

test("run-state's phases land in PHASES.log, and the Desk reads them per issue", () =>
  inSandbox(async (s) => {
    s.lock("item-7", { session: "sess-a", item: "7", since: s.clock.ago(5) });
    s.lock("slot-1", { session: "sess-a", item: "7", slot: "1", since: s.clock.ago(5) });
    assert.equal((await s.run(runState, ["phase", "writing the change"], { CLAUDE_CODE_SESSION_ID: "sess-a" })).rc, 0);
    const log = s.read("work/PHASES.log");
    assert.match(log, / issue=7 slot=1 session=sess-a writing the change\n$/);
    assert.equal(readPhases(log)["7"]?.[0]?.text, "writing the change");
  }));

test("the data names people by name and role, never another person's email; the operator alone sees the roster's emails", () =>
  inSandbox(async (s) => {
    world(s);
    const d = desk(s);
    d.store.setPerson("pat@example.com", "pm", "Pat Novák");
    d.newRequest(pm, { type: "idea", problem: "Several delivery addresses per customer." });
    const server = createServer(deskHandler(d));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const call = (path: string, email: string, role = "viewer", method = "GET", body = "") =>
      new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path,
            method,
            headers: { "x-platform-caller-role": role, "x-platform-caller-email": email },
          },
          (res) => {
            let b = "";
            res.on("data", (c) => {
              b += c;
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(b || "{}") }));
          },
        );
        req.on("error", reject);
        req.end(body);
      });
    try {
      const a = await call("/api/data", "guest@example.com");
      const data = a.body.data as { requests: { by: { name: string; role: string; you: boolean } }[] };
      assert.deepEqual(data.requests[0]?.by, { name: "Pat Novák", role: "pm", you: false });
      assert.ok(!JSON.stringify(a.body).includes("pat@example.com"), "no other person's email");
      assert.equal((await call(`/api/data?have=${String(a.body.hash)}`, "guest@example.com")).body.unchanged, true);
      assert.ok(
        !JSON.stringify((await call("/api/people", "guest@example.com")).body).includes("@"),
        "a viewer sees names only",
      );
      assert.ok(
        JSON.stringify((await call("/api/people", "op@example.com", "owner")).body).includes("pat@example.com"),
      );
      assert.equal(
        (
          await call(
            "/api/people",
            "pat@example.com",
            "viewer",
            "POST",
            JSON.stringify({ email: "x@example.com", role: "pm" }),
          )
        ).status,
        403,
      );
      assert.equal(
        (await call("/api/settings", "pat@example.com", "viewer", "POST", JSON.stringify({ key: "slots", value: "4" })))
          .status,
        403,
      );
      assert.equal(
        (await call("/api/settings", "op@example.com", "owner", "POST", JSON.stringify({ key: "verify", value: "x" })))
          .status,
        400,
      );
      assert.equal(
        (await call("/api/settings", "op@example.com", "owner", "POST", JSON.stringify({ key: "slots", value: "5" })))
          .status,
        200,
      );
      assert.equal((await call("/api/data", "")).status, 403, "the relay named no caller");
      assert.equal((await call("/health", "")).status, 200, "the control room's routes stay");
      assert.ok(
        Array.isArray((await call("/api/history", "guest@example.com")).body.alarms),
        "the alarm history, for anyone",
      );
      assert.equal(
        (await call("/api/refresh", "guest@example.com", "viewer", "POST", "{}")).status,
        403,
        "a viewer cannot spend the rate limit",
      );
      assert.equal((await call("/api/refresh", "pat@example.com", "viewer", "POST", "{}")).body.refreshed, true);
      assert.equal(
        (await call("/api/refresh", "pat@example.com", "viewer", "POST", "{}")).body.refreshed,
        false,
        "at most every 30 s",
      );
      const me = (await call("/api/me", "pat@example.com")).body as { role: string; can: Record<string, boolean> };
      assert.equal(me.role, "pm");
      assert.equal(me.can.decide, true);
      assert.equal(me.can.run, false);
    } finally {
      server.close();
    }
  }));
