// The Desk's Settings (docs/desk.md → Settings): the work/CONFIG.md keys the page shows, with their kinds,
// limits and defaults as CLAUDE.md → Runtime configuration states them. The page's owner — the operator —
// changes the ones marked changeable; a key outside this table, or a command the agent would run, is never
// written from the page: those change in the direct session.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Kind = "switch" | "enum" | "int" | "int_off" | "text" | "fixed";
export interface KeyDef {
  readonly type: Kind;
  readonly label: string;
  readonly about?: string;
  readonly def: string;
  readonly values?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly re?: RegExp;
}

const SW = { type: "switch", values: ["enabled", "disabled"] } as const;
export const KEYS: Readonly<Record<string, KeyDef>> = {
  // how the runs work
  slots: {
    type: "int",
    min: 1,
    max: 8,
    def: "3",
    label: "Slots",
    about: "How many runs work at once, each in its own worktree.",
  },
  slots_closed: {
    type: "text",
    re: /^[0-9 ]{0,40}$/,
    def: "",
    label: "Closed slots",
    about: "Slot numbers, by spaces, that finish what they hold and take nothing new.",
  },
  babysit_max_hours: {
    type: "int",
    min: 1,
    max: 24,
    def: "4",
    label: "Longest wait in a turn",
    about: "Hours a run may wait for a review in its own turn before it parks.",
  },
  stuck_after_min: {
    type: "int",
    min: 30,
    max: 600,
    def: "120",
    label: "Silent after",
    about: "Minutes: every slot held and a run silent this long lets a diagnostic run through.",
  },
  prune_below_gb: {
    type: "int",
    min: 5,
    max: 500,
    def: "20",
    label: "Prune below",
    about: "GiB free: below it, free slots' rebuildable output is deleted (when prune names what).",
  },
  // the Desk's own
  desk_grill: {
    ...SW,
    def: "enabled",
    label: "Grill every request",
    about: "A new request is grilled before it is built, unless the person who asks unticks it.",
  },
  desk_plan_approval: {
    type: "enum",
    values: ["pm", "architect", "any"],
    def: "any",
    label: "Who approves a plan",
    about: "The product manager, the architect, or either of them — or a developer, with any.",
  },
  desk_adr: {
    type: "enum",
    values: ["propose", "off"],
    def: "propose",
    label: "Architecture decisions",
    about:
      "A decision that changes the architecture is drafted as an ADR in the repository's format, for an architect to accept.",
  },
  // Slack
  slack_handoff: {
    type: "enum",
    values: ["anyone", "people", "off"],
    def: "anyone",
    label: "Who hands off in Slack",
    about: "Who in the channel may file an issue or hand one off: anyone (agents too), people only, or nobody.",
  },
  slack_automerge: {
    type: "text",
    re: /^(off|people|[A-Z0-9 ,]{1,300})$/,
    def: "off",
    label: "Who may ask for auto-merge",
    about: "off, people, or Slack user ids by commas.",
  },
  // shown, not changed here: commands the agent runs, the platform's schedules, the labels GitHub knows
  mode: { type: "fixed", def: "interactive", label: "Mode" },
  schedules: { type: "fixed", def: "tick audit", label: "Schedules" },
  verify: { type: "fixed", def: "", label: "Checks in a slot" },
  exclusive: { type: "fixed", def: "", label: "What the slots share" },
  verify_exclusive: { type: "fixed", def: "", label: "The check on it" },
  verify_environment: { type: "fixed", def: "", label: "The check in an Environment" },
  demo_environment: { type: "fixed", def: "", label: "The demo install" },
  verify_required_paths: { type: "fixed", def: "", label: "Paths that need the check" },
  environments_max: { type: "fixed", def: "5", label: "Environments at most" },
  label_handoff: { type: "fixed", def: "agent/implement", label: "Hand-off" },
  label_claimed: { type: "fixed", def: "agent/in-progress", label: "Claimed" },
  label_needs_info: { type: "fixed", def: "agent/needs-info", label: "Needs info" },
  label_failed: { type: "fixed", def: "", label: "Given up" },
  label_review: { type: "fixed", def: "", label: "Asks for review" },
  label_ui_review: { type: "fixed", def: "", label: "Reviewed in its Environment" },
  slack_channel: { type: "fixed", def: "", label: "Slack channel" },
  repos_also: { type: "fixed", def: "", label: "Other repositories" },
};

/** What the developer does, grouped: each has the settings that open under it. */
export const FEATURES = [
  {
    id: "runs",
    group: "runs",
    title: "Runs and slots",
    about: "How many changes are built at once, and when a run counts as stuck.",
    keys: ["slots", "slots_closed", "babysit_max_hours", "stuck_after_min", "prune_below_gb"],
  },
  {
    id: "requests",
    group: "desk",
    title: "Requests on the Desk",
    about: "How a request is taken: the grill, who approves the plan, and what becomes an ADR.",
    keys: ["desk_grill", "desk_plan_approval", "desk_adr"],
  },
  {
    id: "slack",
    group: "slack",
    title: "Slack",
    about: "Who may hand work off in the channel, and who may ask for auto-merge.",
    keys: ["slack_handoff", "slack_automerge"],
  },
] as const;
export const FIXED_GROUPS: readonly (readonly [string, readonly string[], string])[] = [
  [
    "How it works",
    ["mode", "schedules", "repos_also", "environments_max"],
    "The platform's schedules follow these: the operator changes them in the chat with the developer.",
  ],
  [
    "Checks",
    ["verify", "exclusive", "verify_exclusive", "verify_environment", "demo_environment", "verify_required_paths"],
    "Commands the developer runs: changed only in the chat, never from a page.",
  ],
  [
    "Labels",
    [
      "label_handoff",
      "label_claimed",
      "label_needs_info",
      "label_failed",
      "label_review",
      "label_ui_review",
      "slack_channel",
    ],
    "People and the developer use these on GitHub and in Slack.",
  ],
];

const bullet = (k: string) => new RegExp(`^- ${k}:[ \\t]*(.*)$`, "m");
function bulletValue(text: string, k: string): string | null {
  const m = bullet(k).exec(text);
  if (!m) return null;
  return (m[1] ?? "")
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^(['"`])(.*)\1$/, "$2");
}

/** null when the value fits the key, else why not. */
export function check(key: string, value: string): string | null {
  const d = KEYS[key];
  const v = String(value ?? "").trim();
  if (!d || d.type === "fixed") return "This setting is not changed on the Desk.";
  if (d.type === "switch" || d.type === "enum")
    return d.values?.includes(v) ? null : `Choose one of: ${d.values?.join(", ")}.`;
  if (d.type === "int" || d.type === "int_off")
    return (d.type === "int_off" && v === "off") || (/^\d{1,5}$/.test(v) && +v >= (d.min ?? 0) && +v <= (d.max ?? 0))
      ? null
      : `Write a number from ${d.min} to ${d.max}${d.type === "int_off" ? ", or off" : ""}.`;
  return d.re?.test(v) ? null : "This value has letters the setting does not take.";
}

export function settingsOf(work: string) {
  let text = "";
  try {
    text = readFileSync(join(work, "CONFIG.md"), "utf8");
  } catch {
    // no CONFIG.md: the defaults
  }
  const keys = Object.fromEntries(
    Object.entries(KEYS).map(([k, d]) => {
      const raw = bulletValue(text, k);
      const v = raw ?? d.def;
      const ok = raw === null || d.type === "fixed" || check(k, v) === null;
      const { re: _re, ...shown } = d;
      return [k, { ...shown, value: ok ? v : d.def, raw, invalid: !ok }];
    }),
  );
  return { keys, features: FEATURES, fixed: FIXED_GROUPS };
}

/** Writes one bullet: in place when the key has one, else after the file's first block of bullets. */
export function setValue(work: string, key: string, value: string): { key: string; old: string | null; value: string } {
  const why = check(key, value);
  if (why) throw new Error(why);
  const f = join(work, "CONFIG.md");
  let text = "";
  try {
    text = readFileSync(f, "utf8");
  } catch {
    text = "# Software developer configuration\n";
  }
  const v = String(value).trim();
  const old = bulletValue(text, key);
  const line = `- ${key}: ${v}`;
  let out: string;
  if (bullet(key).test(text)) out = text.replace(bullet(key), () => line);
  else {
    const ls = text.split("\n");
    let at = -1;
    for (let k = 0; k < ls.length; k++) {
      if (/^- [a-z_]+:/.test(ls[k] ?? "")) at = k;
      else if (at >= 0 && /^## /.test(ls[k] ?? "")) break;
    }
    ls.splice(at >= 0 ? at + 1 : ls.length, 0, line);
    out = ls.join("\n");
  }
  writeFileSync(`${f}.tmp`, out);
  renameSync(`${f}.tmp`, f);
  return { key, old, value: v };
}
