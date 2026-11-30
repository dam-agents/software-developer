// desk — the Desk: the team's page of this agent (docs/desk.md). One published
// interactive artifact shows what the system does now — the slots, the runs
// and what each waits for, who asked for each, the Environments with their
// screenshots — and the requests people give it, each taken the /develop way:
// research, a grilling of the plan, the decisions (an ADR where one changes the
// architecture), the issue, the implementation, the pull request, the merge.
//
// It is the control room's server too: one daemon on 127.0.0.1:5555 answers
// the control room's routes (GET /state, POST /refresh /ack /sweep, GET
// /history) and the Desk's, under /api/:
//
//   GET  /api/me                                  who looks, their role and what they may do
//   GET  /api/data?have=<hash>                    the control room's snapshot, the Desk's records, the ADRs
//   POST /api/requests {type, problem, …}         a new request R-<n>, and its job `develop R-<n>`
//   POST /api/requests/R-<n>/answer {question, text}    the grill's answer; job `continue the grill of R-<n>`
//   POST /api/requests/R-<n>/messages {kind, text}      the discussion; a question or a concern is a job
//   POST /api/decisions {text, why, concepts, kind}     a decision recorded on the Desk
//   POST /api/decisions/D-<n>/revoke {reason, replaced_by} · /restore
//   POST /api/jobs {command, label, item}         a button: work for the agent, J-<n>, from the page's closed set
//   GET  /api/jobs · GET /api/asks · POST /api/asks {text, context}
//   GET  /api/notifications · POST /api/notifications/read {id} · POST /api/notifications/seen
//   GET  /api/files/<issue-n|R-n>/<file>          a screenshot, base64
//   GET  /api/people · POST /api/people {email, role|null, name}   the roster (the operator's)
//   POST /api/settings {key, value}               one CONFIG.md setting (the operator's)
//   GET  /api/history                             when each alarm was first and last seen, acknowledged; the actions taken
//   POST /api/refresh                             GitHub read again now, at most every 30 s
//   POST /api/sweep · POST /api/ack               the control room's own, for the operator
//
// Only the platform's relay reaches it: the relay sets x-platform-caller-role,
// -email and -sub on every request, which the page cannot forge. Nothing a
// page sends is executed here: a job is stored as data, and the page sends the
// agent one line naming it ("do desk job J-<n>"). The agent reads the job with
// `sd desk-agent show J-<n>` and answers through the same command. It writes
// only work/desk/, and the CONFIG.md bullets the operator sets on Settings.

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, join, relative } from "node:path";
import type { Command, Deps } from "../factory/context.ts";
import { readText } from "../factory/kv.ts";
import { iso } from "../factory/time.ts";
import { ControlRoom, PORT, handler as roomHandler, type Store } from "./control-room.ts";
import { settingsOf, setValue } from "./desk-settings.ts";
import { Kit } from "./kit.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const cut = (v: unknown, n: number): string => str(v).trim().slice(0, n);

/** The roles a person on the roster can have; the page's owner is the operator, who may everything. */
export const ROLES = ["pm", "architect", "developer", "viewer"] as const;
export type Role = "operator" | (typeof ROLES)[number];
export type Ability =
  | "comment"
  | "request"
  | "answer"
  | "approve_plan"
  | "run"
  | "decide"
  | "adr"
  | "stop"
  | "env"
  | "settings"
  | "people";

/** What a role may do. Who approves a plan follows `desk_plan_approval`. */
export function can(role: Role, a: Ability, planApproval = "any"): boolean {
  if (role === "operator") return true;
  const member = role !== "viewer";
  switch (a) {
    case "comment":
      return true;
    case "request":
    case "answer":
      return member;
    case "approve_plan":
      return planApproval === "pm" ? role === "pm" : planApproval === "architect" ? role === "architect" : member;
    case "run":
      return role === "developer" || role === "architect";
    case "decide":
    case "stop":
      return role === "pm" || role === "architect";
    case "adr":
    case "env":
      return role === "architect";
    default:
      return false;
  }
}

const MAX_BODY = 2 * 1024 * 1024;
const MAX_SHOT = 700 * 1024;
const SHOT_RE = /^[A-Za-z0-9][\w.-]{0,80}\.(png|jpe?g|webp)$/i;

/** A request's way, as /develop takes a change: research, the grill, the plan, filed, then the tick builds it. */
export const STAGES = ["new", "research", "grill", "plan", "filed", "building", "done", "stopped"] as const;
export type Stage = (typeof STAGES)[number];
/** What the research found (/develop → 1f): clear to go, or what the person decides first. */
export const VERDICTS = ["clear", "duplicate", "deliberate", "collision", "unclear"] as const;

/** Commands a person may give the agent from the page; the page's CMD_RE is the same set, read from the page. */
export function pageCommands(page: string): RegExp {
  const m = /const CMD_RE = (\/\^.*\$\/);/.exec(page);
  if (!m?.[1]) throw new Error("page.html: no CMD_RE");
  return new RegExp(m[1].slice(1, -1));
}

/** The ability a command needs. */
export function abilityOf(command: string): Ability {
  if (/^file the plan of /.test(command)) return "approve_plan";
  if (/^stop R-/.test(command)) return "stop";
  if (/^(develop|go on with|continue the grill of|answer the discussion of) R-|^use #\d+ for R-/.test(command))
    return "request";
  if (/^(accept|reject) the ADR of D-/.test(command)) return "adr";
  if (/^delete the environment of /.test(command)) return "env";
  return "run";
}

/** Who calls: the relay's headers, never the body. */
export interface Caller {
  readonly id: string;
  readonly email: string;
  readonly owner: boolean;
  readonly role: Role;
  readonly name: string;
}

export class Said extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Job {
  id: string;
  utc: string;
  command: string;
  label: string;
  item: string;
  by: string;
  role: Role;
  state: "queued" | "started" | "done" | "failed";
  started?: string;
  finished?: string;
  text?: string;
}

export interface Ask {
  id: string;
  utc: string;
  by: string;
  text: string;
  context: Json;
  answer: { text: string; utc: string } | null;
}

export interface Question {
  id: string;
  utc: string;
  q: string;
  why: string;
  options: string[];
  recommended: string;
  answer: { text: string; by: string; role?: Role; utc: string } | null;
}

/** One message of a request's discussion: on the Desk, from its Slack thread, or the developer's. */
export interface Message {
  id: string;
  utc: string;
  by: string;
  role?: Role;
  via: "desk" | "slack" | "agent";
  kind: "comment" | "question" | "concern" | "answer";
  text: string;
  url?: string;
  ts?: string;
}

/** What the developer found about a request before anything changes (/develop → 1). */
export interface Research {
  verdict: (typeof VERDICTS)[number];
  summary: string;
  keywords: string[];
  issues: { n: number; title: string; state: string; url: string; how: string }[];
  where: { path: string; why: string }[];
  history: { ref: string; url: string; author: string; date: string; what: string; kind: string }[];
  in_flight: { ref: string; url: string; title: string; author: string; how: string }[];
  deliberate: { verdict: "deliberate" | "bug" | "unclear" | ""; evidence: { text: string; url: string }[] };
  who: { login: string; why: string }[];
  decisions: string[];
  conflicts: { decision: string; why: string }[];
  at: string;
}

export interface Request {
  id: string;
  utc: string;
  updated: string;
  type: "idea" | "bug";
  by: string;
  role: Role;
  by_name?: string;
  title: string;
  problem: string;
  vision: string;
  where: string;
  goal: string;
  steps: string;
  issue: number | null;
  grill: boolean;
  screens: { file: string; caption: string }[];
  origin: {
    channel: "desk" | "slack" | "github" | "chat";
    url: string;
    reporter: string;
    chat?: string;
    thread_ts?: string;
  };
  stage: Stage;
  research: Research | null;
  questions: Question[];
  decisions: string[];
  plan: { utc: string; summary: string; issues: { title: string; body: string }[] } | null;
  approved: { by: string; role?: Role; utc: string } | null;
  issues: number[];
  note: string;
  thread: Message[];
}

/** A decision the team made: in force or revoked, a product's or the architecture's — the latter with its ADR. */
export interface Decision {
  id: string;
  at: string;
  text: string;
  why: string;
  concepts: string[];
  kind: "product" | "architecture";
  by: string;
  role?: Role;
  by_name?: string;
  origin: { kind: "grill" | "desk" | "slack" | "pr" | "issue" | "chat"; label: string; url: string; request?: string };
  status: "active" | "revoked";
  adr: { state: "proposed" | "accepted" | "rejected"; path: string; url: string; at: string } | null;
  revoked?: { by: string; at: string; reason: string; replaced_by: string };
  requests: string[];
}

/** Everything the Desk keeps, under work/desk/: small JSON files, each rewritten whole. */
export class DeskStore {
  readonly dir: string;

  constructor(work: string) {
    this.dir = join(work, "desk");
  }

  path(...p: string[]): string {
    return join(this.dir, ...p);
  }

  private readJson<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(this.path(file), "utf8")) as T;
    } catch {
      return fallback;
    }
  }

  private writeJson(file: string, value: unknown): void {
    const p = this.path(file);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(`${p}.tmp`, `${JSON.stringify(value, null, 1)}\n`);
    renameSync(`${p}.tmp`, p);
  }

  /** The next number of a kind, never reused. */
  next(kind: "J" | "A" | "R" | "D" | "M"): string {
    const seq = this.readJson<Record<string, number>>("seq.json", {});
    const n = (seq[kind] ?? 0) + 1;
    seq[kind] = n;
    this.writeJson("seq.json", seq);
    return `${kind}-${n}`;
  }

  jobs(): Job[] {
    return this.readJson<Job[]>("jobs.json", []);
  }

  addJob(j: Omit<Job, "id" | "state">): Job {
    const job: Job = { ...j, id: this.next("J"), state: "queued" };
    this.writeJson("jobs.json", [job, ...this.jobs()].slice(0, 500));
    return job;
  }

  setJob(id: string, patch: Partial<Job>): Job {
    const list = this.jobs();
    const j = list.find((x) => x.id === id);
    if (!j) throw new Said(404, `no job ${id}`);
    Object.assign(j, patch);
    this.writeJson("jobs.json", list);
    return j;
  }

  asks(): Ask[] {
    return this.readJson<Ask[]>("asks.json", []);
  }

  addAsk(by: string, text: string, context: Json, utc: string): Ask {
    const a: Ask = { id: this.next("A"), utc, by, text, context, answer: null };
    this.writeJson("asks.json", [...this.asks(), a].slice(-1000));
    return a;
  }

  answerAsk(id: string, text: string, utc: string): Ask {
    const list = this.asks();
    const a = list.find((x) => x.id === id);
    if (!a) throw new Said(404, `no question ${id}`);
    a.answer = { text, utc };
    this.writeJson("asks.json", list);
    return a;
  }

  requests(): Request[] {
    let files: string[] = [];
    try {
      files = readdirSync(this.path("requests")).filter((f) => /^R-\d+\.json$/.test(f));
    } catch {
      return [];
    }
    return files
      .map((f) => this.readJson<Request | null>(join("requests", f), null))
      .filter((r): r is Request => r !== null)
      .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
  }

  request(id: string): Request {
    if (!/^R-\d{1,6}$/.test(id)) throw new Said(400, `not a request: ${id}`);
    const r = this.readJson<Request | null>(join("requests", `${id}.json`), null);
    if (!r) throw new Said(404, `no request ${id}`);
    return r;
  }

  saveRequest(r: Request): void {
    this.writeJson(join("requests", `${r.id}.json`), r);
  }

  decisions(): Decision[] {
    return this.readJson<Decision[]>("decisions.json", []);
  }

  decision(id: string): Decision {
    const d = this.decisions().find((x) => x.id === id);
    if (!d) throw new Said(404, `no decision ${id}`);
    return d;
  }

  addDecision(d: Omit<Decision, "id">): Decision {
    const rec: Decision = { ...d, id: this.next("D") };
    this.writeJson("decisions.json", [...this.decisions(), rec]);
    return rec;
  }

  setDecision(id: string, patch: (d: Decision) => void): Decision {
    const list = this.decisions();
    const d = list.find((x) => x.id === id);
    if (!d) throw new Said(404, `no decision ${id}`);
    patch(d);
    this.writeJson("decisions.json", list);
    return d;
  }

  /** The roster: a `| email | role | name |` table in PEOPLE.md; roles outside ROLES read as viewer. */
  people(): { email: string; role: Role; name: string }[] {
    const out: { email: string; role: Role; name: string }[] = [];
    for (const line of readText(this.path("PEOPLE.md")).split("\n")) {
      const m = /^\|\s*([^|\s]+@[^|\s]+)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|/.exec(line);
      if (!m?.[1]) continue;
      const role = (m[2] ?? "").toLowerCase().replace(/\s+/g, "-");
      out.push({
        email: m[1].toLowerCase(),
        role: (ROLES as readonly string[]).includes(role) ? (role as Role) : "viewer",
        name: (m[3] ?? "").trim(),
      });
    }
    return out;
  }

  setPerson(email: string, role: Role | null, name: string): { email: string; role: Role; name: string }[] {
    const list = this.people().filter((p) => p.email !== email);
    if (role && role !== "operator") list.push({ email, role, name });
    list.sort((a, b) => a.email.localeCompare(b.email));
    const text = `# People on the Desk\n\nThe operator gives each person a role on the Desk's People page. Anyone else the page is shared with is a viewer.\n\n| email | role | name |\n| --- | --- | --- |\n${list.map((p) => `| ${p.email} | ${p.role} | ${p.name.replace(/\|/g, "/")} |`).join("\n")}\n`;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(`${this.path("PEOPLE.md")}.tmp`, text);
    renameSync(`${this.path("PEOPLE.md")}.tmp`, this.path("PEOPLE.md"));
    return list;
  }

  /** The notifications a caller has read. */
  readMarks(who: string): Set<string> {
    return new Set(this.readJson<Record<string, string[]>>("notes.json", {})[who] ?? []);
  }

  markRead(who: string, ids: readonly string[]): void {
    const all = this.readJson<Record<string, string[]>>("notes.json", {});
    all[who] = [...new Set([...(all[who] ?? []), ...ids])].slice(-2000);
    this.writeJson("notes.json", all);
  }

  /** Each Environment's screenshots: issue-<n> → its meta, newest last. */
  shots(): Record<string, Json> {
    const out: Record<string, Json> = {};
    let dirs: string[] = [];
    try {
      dirs = readdirSync(this.path("shots")).filter((d) => /^issue-\d+$/.test(d));
    } catch {
      return out;
    }
    for (const d of dirs) out[d] = this.readJson<Json>(join("shots", d, "meta.json"), { shots: [], steps: "" });
    return out;
  }

  addShot(env: string, file: string, caption: string, utc: string): string {
    if (!/^issue-\d+$/.test(env)) throw new Said(400, `not an issue's Environment: ${env}`);
    if (!SHOT_RE.test(basename(file))) throw new Said(400, "a screenshot is a .png, .jpg or .webp file");
    if (statSync(file).size > MAX_SHOT) throw new Said(400, `a screenshot is at most ${MAX_SHOT / 1024} KiB`);
    const meta = this.readJson<Json>(join("shots", env, "meta.json"), { shots: [], steps: "" });
    const shots = arr(meta.shots).map(obj);
    const name = `${String(shots.length + 1).padStart(2, "0")}-${basename(file)}`;
    mkdirSync(this.path("shots", env), { recursive: true });
    copyFileSync(file, this.path("shots", env, name));
    shots.push({ file: name, caption, utc });
    this.writeJson(join("shots", env, "meta.json"), { ...meta, shots: shots.slice(-24) });
    return name;
  }

  setSteps(env: string, text: string, utc: string): void {
    if (!/^issue-\d+$/.test(env)) throw new Said(400, `not an issue's Environment: ${env}`);
    const meta = this.readJson<Json>(join("shots", env, "meta.json"), { shots: [] });
    this.writeJson(join("shots", env, "meta.json"), { ...meta, steps: text.slice(0, 4000), steps_utc: utc });
  }

  /** A picture, base64, for the page: an Environment's screenshot or a request's own, nothing else. */
  file(scope: string, file: string): { type: string; data: string } {
    if (!SHOT_RE.test(file)) throw new Said(400, "no such picture");
    const p = /^issue-\d+$/.test(scope)
      ? this.path("shots", scope, file)
      : /^R-\d+$/.test(scope)
        ? this.path("requests", scope, file)
        : "";
    if (!p || !existsSync(p)) throw new Said(404, "no such picture");
    const ext = file.split(".").pop()?.toLowerCase() ?? "png";
    return {
      type: ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`,
      data: readFileSync(p).toString("base64"),
    };
  }
}

/** The phases each item went through, from work/PHASES.log (run-state.sh phase appends it). */
export function readPhases(text: string, max = 3000): Record<string, { at: string; text: string; slot: string }[]> {
  const out: Record<string, { at: string; text: string; slot: string }[]> = {};
  for (const line of text
    .split("\n")
    .filter((l) => l.trim())
    .slice(-max)) {
    const m = /^(\S+) issue=(\S+) slot=(\S+) (?:session=\S+ )?(.*)$/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    const list = out[m[2]] ?? [];
    list.push({ at: m[1], slot: m[3] ?? "", text: m[4] ?? "" });
    out[m[2]] = list.slice(-60);
  }
  return out;
}

/** The repository's own ADRs, from their frontmatter: what the architecture already decided. */
export function readAdrs(checkout: string, repoUrl: string, branch: string): Json[] {
  const dirs = [
    "docs/adrs",
    "docs/adr",
    "docs/decisions",
    "docs/architecture/decisions",
    "adr",
    "adrs",
    "doc/adr",
    "decisions",
  ];
  const out: Json[] = [];
  for (const d of dirs) {
    let files: string[] = [];
    try {
      files = readdirSync(join(checkout, d)).filter(
        (f) => f.endsWith(".md") && !/^(index|readme|template|adr-template)\.md$/i.test(f),
      );
    } catch {
      continue;
    }
    for (const f of files.sort()) {
      const text = readText(join(checkout, d, f)).slice(0, 12000);
      const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
      const key = (k: string) =>
        new RegExp(`^${k}:\\s*(.*)$`, "m")
          .exec(fm)?.[1]
          ?.trim()
          .replace(/^["']|["']$/g, "") ?? "";
      const title = key("title") || /^#\s+(.*)$/m.exec(text)?.[1]?.replace(/^ADR[- ]?\d+:\s*/i, "") || f;
      const status = (
        key("status") ||
        /^\*\*Status:\*\*\s*(\w+)/m.exec(text)?.[1] ||
        /^Status:\s*(\w+)/im.exec(text)?.[1] ||
        ""
      ).toLowerCase();
      const path = relative(checkout, join(checkout, d, f));
      out.push({
        id: key("id") || /^(\d+)/.exec(f)?.[1] || (f.startsWith("DRAFT") ? "draft" : ""),
        title: title.slice(0, 200),
        status: status || (f.startsWith("DRAFT") ? "proposed" : ""),
        summary: key("summary").slice(0, 400),
        subsystem: key("subsystem"),
        supersedes: key("supersedes"),
        path,
        url: repoUrl ? `${repoUrl}/blob/${branch}/${path}` : "",
      });
    }
    if (out.length) break;
  }
  return out.slice(0, 300);
}

/** The Desk: the control room's picture, the Desk's records, the callers. */
export class Desk {
  readonly deps: Deps;
  readonly room: ControlRoom;
  readonly store: DeskStore;
  readonly cmd: RegExp;
  readonly work: string;
  private refreshedAt = 0;

  constructor(deps: Deps, opts: { store?: Store; page?: string } = {}) {
    this.deps = deps;
    this.room = new ControlRoom(deps, opts.store);
    this.work = new Kit(deps).work;
    this.store = new DeskStore(this.work);
    this.cmd = pageCommands(opts.page ?? readFileSync(new URL("../../desk/page.html", import.meta.url), "utf8"));
  }

  private now(): string {
    return iso(this.deps.clock.now());
  }

  planApproval(): string {
    return String(settingsOf(this.work).keys.desk_plan_approval?.value ?? "any");
  }

  caller(h: IncomingMessage["headers"]): Caller {
    const role = str(h["x-platform-caller-role"]);
    const email = str(h["x-platform-caller-email"]).toLowerCase();
    const sub = str(h["x-platform-caller-sub"]);
    if (role !== "owner" && role !== "viewer") throw new Said(403, "only the platform's relay reaches the Desk");
    const id = email || sub;
    if (!id) throw new Said(403, "the relay named no caller");
    const p = this.store.people().find((x) => x.email === email);
    const owner = role === "owner";
    return { id, email, owner, role: owner ? "operator" : (p?.role ?? "viewer"), name: p?.name || nameOf(email) };
  }

  /** A person as the page names them: their roster name, else their email's first part; their role. */
  who(id: string, role?: Role, name?: string): { name: string; role: Role | "agent" | "slack" | "" } {
    if (id === "agent") return { name: "Software Developer", role: "agent" };
    const p = this.store.people().find((x) => x.email === id);
    return { name: p?.name || name || nameOf(id), role: p?.role ?? role ?? "" };
  }

  me(c: Caller): Json {
    const kit = new Kit(this.deps);
    const plan = this.planApproval();
    const abilities = [
      "comment",
      "request",
      "answer",
      "approve_plan",
      "run",
      "decide",
      "adr",
      "stop",
      "env",
      "settings",
      "people",
    ] as const;
    return {
      email: c.email,
      name: c.name,
      role: c.role,
      owner: c.owner,
      can: Object.fromEntries(abilities.map((a) => [a, can(c.role, a, plan)])),
      roles: Object.fromEntries(
        ["operator", ...ROLES].map((r) => [r, Object.fromEntries(abilities.map((a) => [a, can(r as Role, a, plan)]))]),
      ),
      repo: kit.repo,
      link: readText(join(this.store.dir, "artifact.url")).trim(),
    };
  }

  /** May this caller give this command? */
  may(role: Role, command: string): boolean {
    return this.cmd.test(command) && can(role, abilityOf(command), this.planApproval());
  }

  /** Requests and decisions as one caller sees them: names and roles, never another person's email. */
  view(c: Caller): { requests: Json[]; decisions: Json[] } {
    const who = (id: string, role?: Role, name?: string) => ({ ...this.who(id, role, name), you: id === c.id });
    return {
      requests: this.store.requests().map((r) => ({
        ...r,
        by: who(r.by, r.role, r.by_name),
        questions: r.questions.map((q) =>
          q.answer ? { ...q, answer: { ...q.answer, by: who(q.answer.by, q.answer.role) } } : q,
        ),
        approved: r.approved ? { ...r.approved, by: who(r.approved.by, r.approved.role) } : null,
        thread: r.thread.map((m) => ({
          ...m,
          by: m.via === "desk" || m.via === "agent" ? who(m.by, m.role) : { name: m.by, role: "slack", you: false },
        })),
      })),
      decisions: this.store.decisions().map((d) => ({
        ...d,
        by: who(d.by, d.role, d.by_name),
        revoked: d.revoked ? { ...d.revoked, by: who(d.revoked.by) } : undefined,
      })),
    };
  }

  /** The whole picture for the page. */
  async data(force = false): Promise<Json> {
    const kit = new Kit(this.deps);
    const snap = await this.room.snapshot(force);
    const repoUrl = kit.repo ? `https://${kit.host}/${kit.slug}` : "";
    return {
      ...snap,
      repo_url: repoUrl,
      shots: this.store.shots(),
      phases: readPhases(readText(join(kit.work, "PHASES.log"))),
      adrs: readAdrs(kit.checkout, repoUrl, kit.defaultBranch || "main"),
      settings: settingsOf(kit.work),
      labels: { handoff: kit.labelHandoff, claimed: kit.labelClaimed, needs_info: kit.labelNeedsInfo },
    };
  }

  /** GitHub read again now, for a member; at most every 30 s, so a page cannot spend the rate limit. */
  async refresh(c: Caller): Promise<{ refreshed: boolean }> {
    if (c.role === "viewer") throw new Said(403, "only a member of the team reads GitHub again");
    const now = this.deps.clock.now().getTime();
    if (now - this.refreshedAt < 30_000) return { refreshed: false };
    this.refreshedAt = now;
    await this.room.snapshot(true);
    return { refreshed: true };
  }

  job(c: Caller, command: string, label: string, item: string): { id: string; ping: string } {
    if (!this.cmd.test(command)) throw new Said(400, "this is not a command of the page");
    const rid = /R-\d+/.exec(command)?.[0];
    const asker = rid && /^stop /.test(command) && this.store.request(rid).by === c.id;
    if (!asker && !this.may(c.role, command))
      throw new Said(
        403,
        c.role === "viewer"
          ? "you can read the Desk, ask and comment; the operator gives you a role to do more"
          : "your role does not do this",
      );
    // approving a plan is the press itself: who approved it is on the request before the agent files it
    const plan = /^file the plan of (R-\d+)$/.exec(command);
    if (plan?.[1]) {
      const r = this.store.request(plan[1]);
      if (r.stage !== "plan" || !r.plan) throw new Said(409, `${plan[1]} has no plan waiting for approval`);
      r.approved = { by: c.id, role: c.role, utc: this.now() };
      r.updated = this.now();
      this.store.saveRequest(r);
    }
    const j = this.store.addJob({
      utc: this.now(),
      command,
      label: label.slice(0, 120),
      item: item.slice(0, 40),
      by: c.id,
      role: c.role,
    });
    return { id: j.id, ping: `do desk job ${j.id}` };
  }

  newRequest(c: Caller, body: Json): { id: string; job: string; ping: string } {
    if (!can(c.role, "request"))
      throw new Said(403, "you can read the Desk, ask and comment; the operator gives you a role to ask for changes");
    const type = str(body.type) === "bug" ? "bug" : "idea";
    const issueRaw = String(body.issue ?? "")
      .trim()
      .replace(/^#/, "")
      .replace(/^.*\/issues\//, "");
    const issue = issueRaw === "" ? null : /^\d{1,7}$/.test(issueRaw) ? Number(issueRaw) : Number.NaN;
    if (Number.isNaN(issue)) throw new Said(400, "an issue is its number, like 123, or its link");
    const problem = cut(body.problem, 4000);
    if (issue === null && problem.length < 10)
      throw new Said(400, "say in a sentence or two what should change, or give its issue");
    const images = arr(body.images).slice(0, 2).map(obj);
    const now = this.now();
    const id = this.store.next("R");
    const screens: Request["screens"] = [];
    images.forEach((im, k) => {
      const ct = str(im.contentType);
      if (!/^image\/(png|jpeg|webp)$/.test(ct)) throw new Said(400, "a picture is a png, jpeg or webp");
      const buf = Buffer.from(str(im.data), "base64");
      if (!buf.length || buf.length > MAX_SHOT) throw new Said(400, `a picture is at most ${MAX_SHOT / 1024} KiB`);
      const file = `${k + 1}.${ct === "image/jpeg" ? "jpg" : ct.slice(6)}`;
      mkdirSync(this.store.path("requests", id), { recursive: true });
      writeFileSync(this.store.path("requests", id, file), buf);
      screens.push({ file, caption: cut(im.caption, 200) });
    });
    const r: Request = {
      id,
      utc: now,
      updated: now,
      type,
      by: c.id,
      role: c.role,
      title: titleOf(cut(body.title, 200), problem) || (issue !== null ? `Issue #${issue}` : "A request"),
      problem,
      vision: type === "bug" ? "" : cut(body.vision, 4000),
      where: cut(body.where, 500),
      goal: cut(body.goal, 4000),
      steps: type === "bug" ? cut(body.steps, 4000) : "",
      issue,
      grill: body.grill !== false,
      screens,
      origin: { channel: "desk", url: "", reporter: c.name },
      stage: "new",
      research: null,
      questions: [],
      decisions: [],
      plan: null,
      approved: null,
      issues: issue !== null ? [issue] : [],
      note: "",
      thread: [],
    };
    this.store.saveRequest(r);
    const j = this.store.addJob({
      utc: now,
      command: `develop ${r.id}`,
      label: `Develop ${r.id}`,
      item: r.id,
      by: c.id,
      role: c.role,
    });
    return { id: r.id, job: j.id, ping: `do desk job ${j.id}` };
  }

  answer(c: Caller, id: string, body: Json): { job: string; ping: string } {
    const r = this.store.request(id);
    if (!can(c.role, "answer") && r.by !== c.id) throw new Said(403, "only a member of the team answers the grill");
    if (r.stage !== "grill") throw new Said(409, `${id} is not being grilled now`);
    const q = r.questions.find((x) => x.id === str(body.question));
    if (!q) throw new Said(404, "no such question");
    if (q.answer) throw new Said(409, "that question is answered already");
    const text = cut(body.text, 4000);
    if (!text) throw new Said(400, "write an answer, or pick one of the options");
    const now = this.now();
    q.answer = { text, by: c.id, role: c.role, utc: now };
    r.updated = now;
    this.store.saveRequest(r);
    const j = this.store.addJob({
      utc: now,
      command: `continue the grill of ${id}`,
      label: `Answer to ${q.id}`,
      item: id,
      by: c.id,
      role: c.role,
    });
    return { job: j.id, ping: `do desk job ${j.id}` };
  }

  /** A message in a request's discussion. A question or a concern is the developer's to answer: a job. */
  message(c: Caller, id: string, body: Json): { id: string; job?: string; ping?: string } {
    if (!can(c.role, "comment")) throw new Said(403, "you cannot write here");
    const r = this.store.request(id);
    const kind = str(body.kind);
    if (kind !== "comment" && kind !== "question" && kind !== "concern")
      throw new Said(400, "a message is a comment, a question or a concern");
    const text = cut(body.text, 4000);
    if (!text) throw new Said(400, "write something");
    const now = this.now();
    const m: Message = { id: this.store.next("M"), utc: now, by: c.id, role: c.role, via: "desk", kind, text };
    r.thread.push(m);
    r.updated = now;
    this.store.saveRequest(r);
    if (kind === "comment") return { id: m.id };
    const j = this.store.addJob({
      utc: now,
      command: `answer the discussion of ${id}`,
      label: `Answer ${m.id}`,
      item: id,
      by: c.id,
      role: c.role,
    });
    return { id: m.id, job: j.id, ping: `do desk job ${j.id}` };
  }

  addDecision(c: Caller, body: Json): Decision {
    if (!can(c.role, "decide")) throw new Said(403, "a PM, an architect or the operator records decisions");
    const text = cut(body.text, 600);
    const concepts = conceptsOf(body.concepts);
    if (!text) throw new Said(400, "say what was decided");
    if (!concepts.length) throw new Said(400, "say what it is about, in a few words");
    const kind = str(body.kind) === "architecture" ? "architecture" : "product";
    return this.store.addDecision({
      at: this.now(),
      text,
      why: cut(body.why, 1500),
      concepts,
      kind,
      by: c.id,
      role: c.role,
      origin: { kind: "desk", label: "Added on the Desk", url: "" },
      status: "active",
      adr: null,
      requests: [],
    });
  }

  revoke(c: Caller, id: string, body: Json, restore = false): Decision {
    if (!can(c.role, "decide")) throw new Said(403, "a PM, an architect or the operator revokes decisions");
    return this.store.setDecision(id, (d) => {
      if (restore) {
        d.status = "active";
        delete d.revoked;
        return;
      }
      if (d.status === "revoked") throw new Said(409, `${id} is revoked already`);
      const by = str(body.replaced_by);
      if (by && !/^D-\d+$/.test(by)) throw new Said(400, "a decision replaces it, like D-4");
      d.status = "revoked";
      d.revoked = { by: c.id, at: this.now(), reason: cut(body.reason, 600), replaced_by: by };
    });
  }

  /** The caller's notifications: their jobs, their questions' answers, a grill, a plan, a discussion, an ADR waiting for them. */
  notes(c: Caller): { notifications: Json[]; unread_mine: number } {
    const read = this.store.readMarks(c.id);
    const plan = this.planApproval();
    const out: Json[] = [];
    const month = Date.parse(this.now()) - 30 * 864e5;
    for (const j of this.store.jobs())
      if ((j.state === "done" || j.state === "failed") && j.finished && Date.parse(j.finished) > month)
        out.push({
          id: `job:${j.id}`,
          kind: j.state,
          utc: j.finished,
          title: `${j.label || j.command} — ${j.state === "done" ? "done" : "did not work"}`,
          text: j.text ?? "",
          item: j.item,
          mine: j.by === c.id,
          who: this.who(j.by, j.role).name,
        });
    for (const a of this.store.asks())
      if (a.by === c.id && a.answer)
        out.push({
          id: `ask:${a.id}`,
          kind: "answer",
          utc: a.answer.utc,
          title: "Your question is answered",
          quote: a.text.slice(0, 140),
          item: str(a.context.item),
          mine: true,
        });
    for (const r of this.store.requests()) {
      const open = r.questions.find((q) => !q.answer);
      if (r.stage === "grill" && open)
        out.push({
          id: `grill:${r.id}:${open.id}`,
          kind: "question",
          utc: open.utc,
          title: `${r.id} asks a question`,
          quote: open.q.slice(0, 140),
          item: r.id,
          mine: r.by === c.id,
          who: "Software Developer",
        });
      if (r.stage === "plan" && r.plan && !r.approved)
        out.push({
          id: `plan:${r.id}:${r.plan.utc}`,
          kind: "plan",
          utc: r.plan.utc,
          title: `${r.id}: the plan waits for approval`,
          text: r.plan.summary.slice(0, 140),
          item: r.id,
          mine: r.by === c.id || (c.role !== "operator" && can(c.role, "approve_plan", plan)),
          who: "Software Developer",
        });
      if (r.research && r.research.verdict !== "clear" && r.stage === "research")
        out.push({
          id: `research:${r.id}:${r.research.at}`,
          kind: "question",
          utc: r.research.at,
          title: `${r.id}: decide how to go on`,
          text: r.research.summary.slice(0, 140),
          item: r.id,
          mine: r.by === c.id,
          who: "Software Developer",
        });
      for (const m of r.thread.filter((x) => x.via === "agent"))
        out.push({
          id: `msg:${r.id}:${m.id}`,
          kind: "answer",
          utc: m.utc,
          title: `${r.id}: the developer answered`,
          quote: m.text.slice(0, 140),
          item: r.id,
          mine: r.by === c.id || r.thread.some((x) => x.by === c.id),
          who: "Software Developer",
        });
    }
    for (const d of this.store.decisions())
      if (d.adr?.state === "proposed")
        out.push({
          id: `adr:${d.id}:${d.adr.at}`,
          kind: "plan",
          utc: d.adr.at,
          title: `${d.id}: an ADR waits for an architect`,
          text: d.text.slice(0, 140),
          item: d.id,
          mine: c.role === "architect",
          who: "Software Developer",
        });
    const list = out
      .filter((x) => Date.parse(str(x.utc)) > month)
      .sort((a, b) => str(b.utc).localeCompare(str(a.utc)))
      .slice(0, 80)
      .map((x): Json => ({ ...x, unread: !read.has(str(x.id)) }));
    return { notifications: list, unread_mine: list.filter((x) => x.mine && x.unread).length };
  }

  jobsFor(c: Caller): Json[] {
    return this.store
      .jobs()
      .slice(0, 60)
      .map(({ by, ...j }) => ({ ...j, mine: by === c.id, by: by === c.id ? "you" : this.who(by, j.role).name }));
  }

  peopleFor(c: Caller): Json {
    const list = this.store.people();
    return {
      people: list.map((p) => ({
        ...(c.role === "operator" ? { email: p.email } : {}),
        name: p.name || nameOf(p.email),
        role: p.role,
        you: p.email === c.email,
      })),
      roles: ["operator", ...ROLES],
    };
  }
}

/** A name from an email: its first part, words capitalised — what the page shows when the roster has none. */
export function nameOf(email: string): string {
  const local = email.split("@")[0] ?? "";
  return local ? local.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "Someone";
}

/** A request's title: the one given, else the problem's first sentence, at most 90 characters. */
function titleOf(title: string, problem: string): string {
  if (title) return title;
  const first = (problem.split(/(?<=[.!?])\s|\n/)[0] ?? "").trim();
  return first.length > 90 ? `${first.slice(0, 88)}…` : first;
}

function conceptsOf(v: unknown): string[] {
  const list = Array.isArray(v) ? v.map(String) : str(v).split(",");
  return [
    ...new Set(
      list
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean)
        .map((x) => x.slice(0, 40)),
    ),
  ].slice(0, 10);
}

async function readBody(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    n += c.length;
    if (n > MAX_BODY) throw new Said(413, "too much at once");
    chunks.push(c);
  }
  if (!n) return {};
  try {
    return obj(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw new Said(400, "the body is not JSON");
  }
}

function send(res: ServerResponse, code: number, value: unknown): void {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

/** The Desk's routes, and the control room's beside them. */
export function deskHandler(desk: Desk) {
  const room = roomHandler(desk.room);
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = URL.canParse(req.url ?? "/", "http://x") ? new URL(req.url ?? "/", "http://x") : null;
    const path = url?.pathname ?? "";
    if (!path.startsWith("/api/")) return room(req, res);
    try {
      const c = desk.caller(req.headers);
      const get = req.method === "GET";
      if (get && path === "/api/me") return send(res, 200, desk.me(c));
      if (get && path === "/api/data") {
        const data: Json = { ...(await desk.data()), ...desk.view(c) };
        const { generated_at: _g, ...rest } = data;
        const hash = createHash("sha1").update(JSON.stringify(rest)).digest("hex").slice(0, 16);
        if (url?.searchParams.get("have") === hash) return send(res, 200, { unchanged: true, hash });
        return send(res, 200, { hash, data });
      }
      if (get && path === "/api/jobs") return send(res, 200, { jobs: desk.jobsFor(c) });
      if (get && path === "/api/asks")
        return send(res, 200, {
          asks: desk.store
            .asks()
            .filter((a) => a.by === c.id)
            .slice(-100)
            .map(({ by: _b, ...a }) => a),
        });
      if (get && path === "/api/notifications") return send(res, 200, desk.notes(c));
      if (get && path === "/api/people") return send(res, 200, desk.peopleFor(c));
      if (get && path === "/api/history") return send(res, 200, desk.room.history());
      const file = /^\/api\/files\/(issue-\d+|R-\d+)\/([^/]+)$/.exec(path);
      if (get && file?.[1] && file[2]) return send(res, 200, desk.store.file(file[1], decodeURIComponent(file[2])));
      if (req.method !== "POST") throw new Said(404, "not found");
      const body = await readBody(req);
      if (path === "/api/requests") return send(res, 200, desk.newRequest(c, body));
      if (path === "/api/refresh") return send(res, 200, await desk.refresh(c));
      const rq = /^\/api\/requests\/(R-\d{1,6})\/(answer|messages)$/.exec(path);
      if (rq?.[1])
        return send(res, 200, rq[2] === "answer" ? desk.answer(c, rq[1], body) : desk.message(c, rq[1], body));
      if (path === "/api/decisions") return send(res, 200, desk.addDecision(c, body));
      const dc = /^\/api\/decisions\/(D-\d{1,6})\/(revoke|restore)$/.exec(path);
      if (dc?.[1]) return send(res, 200, desk.revoke(c, dc[1], body, dc[2] === "restore"));
      if (path === "/api/jobs") return send(res, 200, desk.job(c, str(body.command), str(body.label), str(body.item)));
      if (path === "/api/asks") {
        const text = cut(body.text, 2000);
        if (!text) throw new Said(400, "write a question");
        const a = desk.store.addAsk(c.id, text, obj(body.context), iso(desk.deps.clock.now()));
        return send(res, 200, { id: a.id, ping: `answer desk question ${a.id}` });
      }
      if (path === "/api/notifications/read") {
        desk.store.markRead(c.id, [str(body.id)].filter(Boolean));
        return send(res, 200, { ok: true });
      }
      if (path === "/api/notifications/seen") {
        desk.store.markRead(
          c.id,
          desk.notes(c).notifications.map((x) => str(x.id)),
        );
        return send(res, 200, { ok: true });
      }
      if (path === "/api/people") {
        if (!can(c.role, "people")) throw new Said(403, "only the operator gives roles");
        const email = cut(body.email, 200).toLowerCase();
        if (!/^[^\s@|]+@[^\s@|]+\.[^\s@|]+$/.test(email))
          throw new Said(400, "write an email address, like pat@example.com");
        const role = body.role === null ? null : str(body.role);
        if (role !== null && !(ROLES as readonly string[]).includes(role))
          throw new Said(400, `a role is one of: ${ROLES.join(", ")}`);
        desk.store.setPerson(email, role as Role | null, cut(body.name, 80).replace(/[|\n]/g, " "));
        return send(res, 200, desk.peopleFor(c));
      }
      if (path === "/api/settings") {
        if (!can(c.role, "settings"))
          throw new Said(403, "only the operator, the owner of this page, changes settings");
        try {
          const r = setValue(desk.work, str(body.key), str(body.value));
          desk.deps.io.err(`desk_setting ${r.key}: ${r.old ?? "(default)"} -> ${r.value}`);
          return send(res, 200, r);
        } catch (e) {
          throw new Said(400, e instanceof Error ? e.message : String(e));
        }
      }
      if (path === "/api/sweep" || path === "/api/ack") {
        if (c.role !== "operator") throw new Said(403, "only the operator does this");
        if (path === "/api/sweep") return send(res, 200, await desk.room.sweep());
        const keys = arr(body.keys).filter((k): k is string => typeof k === "string");
        return send(res, 200, { acked: desk.room.ack(keys) });
      }
      throw new Said(404, "not found");
    } catch (e) {
      if (e instanceof Said) return send(res, e.status, { error: e.message });
      return send(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  };
}

/** `sd desk [--once]`: serve the Desk and the control room on 127.0.0.1:5555, or print the Desk's data once. */
export const desk: Command = async (deps, args) => {
  const d = new Desk(deps);
  if (args[0] === "--once") {
    deps.io.out(JSON.stringify(await d.data(true), null, 1));
    return 0;
  }
  if (args.length > 0) {
    deps.io.err("usage: desk [--once]");
    return 2;
  }
  const port = Number(deps.env.SD_DESK_PORT || deps.env.SD_CONTROL_ROOM_PORT || PORT);
  const server = createServer(deskHandler(d));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  deps.io.err(`desk: listening on 127.0.0.1:${port}`);
  await new Promise(() => {});
  return 0;
};

const AGENT_USAGE = `usage: desk-agent <verb> …
  show J-<n>                 the job: its command, item, who pressed (name, role), may, the request or decision it names
  start J-<n> · done J-<n> <file> · fail J-<n> <file>
  request R-<n>              the request, as JSON
  new <file>                 a request from Slack or GitHub: JSON {type, problem, title?, issue?, reporter, origin: {channel, url, chat?, thread_ts?}}
  title R-<n> <words…>       its title, in a few plain words
  research R-<n> <file>      what /develop step 1 found: JSON {verdict, summary, keywords, issues, where, history, in_flight, deliberate, who, decisions, conflicts}
  ask R-<n> <file>           the next grill question: JSON {q, why, options, recommended}
  decide R-<n> <file>        decisions it settled: JSON [{text, why, concepts, kind: product|architecture}], or one a line
  plan R-<n> <file>          the breakdown for approval: JSON {summary, issues: [{title, body}]}
  filed R-<n> <issue>…       the issues filed for it, with the hand-off label
  stage R-<n> research|grill|building|done|stopped [file]
  say R-<n> <file>           the developer's message in its discussion
  slack R-<n> <file>         its Slack thread: JSON {chat?, thread_ts?, url?, messages: [{ts, name, text, url?}]}
  decision <file>            a decision made elsewhere: JSON {text, why, concepts, kind, by_name, origin: {kind, label, url}}
  adr D-<n> proposed|accepted|rejected <path> [url]
  shot issue-<n> <image> [caption…] · steps issue-<n> <file>
  question A-<n> · answer A-<n> <file>`;

/** `sd desk-agent <verb>`: the agent's side of the Desk (docs/desk.md → Requests, Jobs and questions). */
export const deskAgent: Command = async (deps, args) => {
  const kit = new Kit(deps);
  const store = new DeskStore(kit.work);
  const now = iso(deps.clock.now());
  const [verb = "", id = "", ...rest] = args;
  const text = (f: string | undefined) => {
    if (!f) throw new Said(2, AGENT_USAGE);
    return readFileSync(f, "utf8").trim();
  };
  const json = (f: string | undefined): unknown => {
    const t = text(f);
    try {
      return JSON.parse(t);
    } catch {
      throw new Said(1, `${f}: not JSON`);
    }
  };
  const save = (r: Request, stage?: Stage) => {
    if (stage) r.stage = stage;
    r.updated = now;
    store.saveRequest(r);
  };
  const decisionOf = (o: Json, origin: Decision["origin"], requests: string[]): Omit<Decision, "id"> => {
    const t = cut(o.text, 600);
    if (!t) throw new Said(1, "a decision needs text");
    return {
      at: now,
      text: t,
      why: cut(o.why, 1500),
      concepts: conceptsOf(o.concepts).length ? conceptsOf(o.concepts) : ["request"],
      kind: str(o.kind) === "architecture" ? "architecture" : "product",
      by: str(o.by) || "agent",
      by_name: cut(o.by_name, 80) || undefined,
      origin,
      status: "active",
      adr: null,
      requests,
    } as Omit<Decision, "id">;
  };
  try {
    switch (verb) {
      case "show": {
        const j = store.jobs().find((x) => x.id === id);
        if (!j) throw new Said(1, `no job ${id}`);
        const d = new Desk(deps);
        const about: Json = {};
        const rid = /R-\d+/.exec(j.command)?.[0];
        if (rid) about.request = store.request(rid);
        const did = /D-\d+/.exec(j.command)?.[0];
        if (did) about.decision = store.decision(did);
        const who = d.who(j.by, j.role);
        deps.io.out(
          JSON.stringify(
            {
              id: j.id,
              command: j.command,
              label: j.label,
              item: j.item,
              by: who.name,
              role: j.role,
              state: j.state,
              may: d.may(j.role, j.command),
              ...about,
            },
            null,
            1,
          ),
        );
        return 0;
      }
      case "start":
        store.setJob(id, { state: "started", started: now });
        return 0;
      case "done":
      case "fail":
        store.setJob(id, {
          state: verb === "done" ? "done" : "failed",
          finished: now,
          text: text(rest[0]).slice(0, 1200),
        });
        return 0;
      case "request":
        deps.io.out(JSON.stringify(store.request(id), null, 1));
        return 0;
      case "new": {
        const o = obj(json(id));
        const og = obj(o.origin);
        const channel = ["slack", "github", "chat"].includes(str(og.channel))
          ? (str(og.channel) as Request["origin"]["channel"])
          : "chat";
        const problem = cut(o.problem, 4000);
        const issue = /^\d{1,7}$/.test(String(o.issue ?? "")) ? Number(o.issue) : null;
        if (!problem && issue === null) throw new Said(1, "a request needs a problem or an issue");
        const rid = store.next("R");
        store.saveRequest({
          id: rid,
          utc: now,
          updated: now,
          type: str(o.type) === "bug" ? "bug" : "idea",
          by: "agent",
          role: "viewer",
          by_name: cut(o.reporter, 80) || "Someone",
          title: titleOf(cut(o.title, 200), problem) || `Issue #${issue}`,
          problem,
          vision: cut(o.vision, 4000),
          where: cut(o.where, 500),
          goal: cut(o.goal, 4000),
          steps: cut(o.steps, 4000),
          issue,
          grill: o.grill !== false,
          screens: [],
          origin: {
            channel,
            url: cut(og.url, 500),
            reporter: cut(o.reporter, 80),
            chat: cut(og.chat, 40) || undefined,
            thread_ts: cut(og.thread_ts, 40) || undefined,
          } as Request["origin"],
          stage: "new",
          research: null,
          questions: [],
          decisions: [],
          plan: null,
          approved: null,
          issues: issue !== null ? [issue] : [],
          note: "",
          thread: [],
        });
        deps.io.out(rid);
        return 0;
      }
      case "title": {
        const r = store.request(id);
        const words = rest.join(" ").replace(/\s+/g, " ").trim();
        if (!words) throw new Said(2, AGENT_USAGE);
        r.title = words.slice(0, 140);
        save(r);
        return 0;
      }
      case "research": {
        const r = store.request(id);
        const raw = text(rest[0]);
        let o: Json;
        try {
          o = obj(JSON.parse(raw));
        } catch {
          o = { verdict: "clear", summary: raw };
        }
        const verdict = (VERDICTS as readonly string[]).includes(str(o.verdict))
          ? (str(o.verdict) as Research["verdict"])
          : "unclear";
        const list = (k: string, n = 20) => arr(o[k]).slice(0, n).map(obj);
        const known = new Set(store.decisions().map((d) => d.id));
        const dl = obj(o.deliberate);
        r.research = {
          verdict,
          summary: cut(o.summary, 4000),
          keywords: arr(o.keywords).map(String).slice(0, 12),
          issues: list("issues").map((x) => ({
            n: Number(x.n) || 0,
            title: cut(x.title, 200),
            state: cut(x.state, 30),
            url: cut(x.url, 400),
            how: cut(x.how, 300),
          })),
          where: list("where").map((x) => ({ path: cut(x.path, 300), why: cut(x.why, 300) })),
          history: list("history").map((x) => ({
            ref: cut(x.ref, 40),
            url: cut(x.url, 400),
            author: cut(x.author, 60),
            date: cut(x.date, 20),
            what: cut(x.what, 400),
            kind: cut(x.kind, 20),
          })),
          in_flight: list("in_flight").map((x) => ({
            ref: cut(x.ref, 40),
            url: cut(x.url, 400),
            title: cut(x.title, 200),
            author: cut(x.author, 60),
            how: cut(x.how, 300),
          })),
          deliberate: {
            verdict: ["deliberate", "bug", "unclear"].includes(str(dl.verdict))
              ? (str(dl.verdict) as Research["deliberate"]["verdict"])
              : "",
            evidence: arr(dl.evidence)
              .slice(0, 10)
              .map(obj)
              .map((x) => ({ text: cut(x.text, 400), url: cut(x.url, 400) })),
          },
          who: list("who", 10).map((x) => ({ login: cut(x.login, 60), why: cut(x.why, 300) })),
          decisions: arr(o.decisions)
            .map(String)
            .filter((x) => known.has(x)),
          conflicts: list("conflicts", 10)
            .map((x) => ({ decision: str(x.decision), why: cut(x.why, 600) }))
            .filter((x) => known.has(x.decision)),
          at: now,
        };
        // clear: on to the grill, or straight to the plan; anything else waits for the person to decide (/develop → 1f)
        save(r, verdict !== "clear" ? "research" : r.grill ? "grill" : "plan");
        return 0;
      }
      case "ask": {
        const r = store.request(id);
        if (r.questions.some((q) => !q.answer)) throw new Said(1, `${id}: the last question waits for its answer`);
        const q = obj(json(rest[0]));
        if (!str(q.q)) throw new Said(1, "a question needs q");
        r.questions.push({
          id: `Q${r.questions.length + 1}`,
          utc: now,
          q: cut(q.q, 2000),
          why: cut(q.why, 2000),
          options: arr(q.options).map(String).slice(0, 6),
          recommended: cut(q.recommended, 1000),
          answer: null,
        });
        save(r, "grill");
        return 0;
      }
      case "decide": {
        const r = store.request(id);
        const raw = text(rest[0]);
        let items: Json[];
        try {
          items = arr(JSON.parse(raw)).map(obj);
        } catch {
          items = raw
            .split("\n")
            .map((l) => l.replace(/^[-*]\s*/, "").trim())
            .filter(Boolean)
            .map((t) => ({ text: t }));
        }
        const ids = items.map(
          (o) =>
            store.addDecision(
              decisionOf(o, { kind: "grill", label: `The grill of ${r.id}`, url: "", request: r.id }, [r.id]),
            ).id,
        );
        const fresh = store.request(id);
        fresh.decisions = [...new Set([...fresh.decisions, ...ids])];
        save(fresh);
        deps.io.out(ids.join(" "));
        return 0;
      }
      case "decision": {
        const o = obj(json(id));
        const og = obj(o.origin);
        const kind = ["slack", "pr", "issue", "chat", "desk", "grill"].includes(str(og.kind))
          ? (str(og.kind) as Decision["origin"]["kind"])
          : "chat";
        deps.io.out(
          store.addDecision(decisionOf(o, { kind, label: cut(og.label, 120), url: cut(og.url, 400) }, [])).id,
        );
        return 0;
      }
      case "adr": {
        const st = rest[0];
        if (st !== "proposed" && st !== "accepted" && st !== "rejected") throw new Said(2, AGENT_USAGE);
        store.setDecision(id, (d) => {
          d.kind = "architecture";
          d.adr = { state: st, path: cut(rest[1], 300), url: cut(rest[2], 400), at: now };
        });
        return 0;
      }
      case "plan": {
        const r = store.request(id);
        const p = obj(json(rest[0]));
        const issues = arr(p.issues)
          .map(obj)
          .map((i) => ({ title: cut(i.title, 200), body: cut(i.body, 8000) }));
        if (!issues.length || issues.some((i) => !i.title)) throw new Said(1, "a plan needs issues, each with a title");
        r.plan = { utc: now, summary: cut(p.summary, 4000), issues };
        r.approved = null;
        save(r, "plan");
        return 0;
      }
      case "filed": {
        const r = store.request(id);
        const ns = rest
          .map((x) => x.replace(/^#/, ""))
          .filter((x) => /^\d{1,7}$/.test(x))
          .map(Number);
        if (!ns.length) throw new Said(2, AGENT_USAGE);
        r.issues = [...new Set([...r.issues, ...ns])];
        save(r, "filed");
        return 0;
      }
      case "stage": {
        const r = store.request(id);
        const st = rest[0] as Stage;
        if (!["research", "grill", "building", "done", "stopped"].includes(st)) throw new Said(2, AGENT_USAGE);
        if (rest[1]) r.note = text(rest[1]).slice(0, 2000);
        save(r, st);
        return 0;
      }
      case "say": {
        const r = store.request(id);
        r.thread.push({
          id: store.next("M"),
          utc: now,
          by: "agent",
          via: "agent",
          kind: "answer",
          text: text(rest[0]).slice(0, 6000),
        });
        save(r);
        return 0;
      }
      case "slack": {
        const o = obj(json(rest[0]));
        const r = store.request(id);
        if (str(o.chat)) r.origin.chat = cut(o.chat, 40);
        if (str(o.thread_ts)) r.origin.thread_ts = cut(o.thread_ts, 40);
        if (str(o.url) && !r.origin.url) r.origin.url = cut(o.url, 500);
        const seen = new Set(r.thread.map((m) => m.ts).filter(Boolean));
        let added = 0;
        for (const m of arr(o.messages).map(obj)) {
          const ts = cut(m.ts, 40);
          if (!ts || seen.has(ts)) continue;
          const sec = Number(ts.split(".")[0]);
          r.thread.push({
            id: store.next("M"),
            utc: Number.isFinite(sec) && sec > 0 ? iso(new Date(sec * 1000)) : now,
            by: cut(m.name, 80) || "Someone",
            via: "slack",
            kind: "comment",
            text: cut(m.text, 4000),
            url: cut(m.url, 500) || undefined,
            ts,
          } as Message);
          seen.add(ts);
          added++;
        }
        r.thread.sort((a, b) => a.utc.localeCompare(b.utc));
        save(r);
        deps.io.out(`${added} new`);
        return 0;
      }
      case "shot":
        deps.io.out(store.addShot(id, rest[0] ?? "", rest.slice(1).join(" ").slice(0, 300), now));
        return 0;
      case "steps":
        store.setSteps(id, text(rest[0]), now);
        return 0;
      case "question": {
        const a = store.asks().find((x) => x.id === id);
        if (!a) throw new Said(1, `no question ${id}`);
        deps.io.out(
          JSON.stringify({ id: a.id, text: a.text, context: a.context, answered: a.answer !== null }, null, 1),
        );
        return 0;
      }
      case "answer":
        store.answerAsk(id, text(rest[0]).slice(0, 6000), now);
        return 0;
      default:
        deps.io.err(AGENT_USAGE);
        return 2;
    }
  } catch (e) {
    if (e instanceof Said) {
      deps.io.err(e.message);
      return e.status === 2 ? 2 : 1;
    }
    throw e;
  }
};
