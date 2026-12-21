import { invalidInput } from "../errors";

/**
 * Secret/PII screening for retain (spec/retain.md §14). Runs per item before
 * extraction (§3 step 3): a bank's policy decides whether a detected secret is
 * let through, redacted in place, or blocks the item.
 *
 * Every pattern here is built from the issuing vendor's own published token
 * format. Patterns are anchored on explicit ASCII token boundaries — "not
 * preceded/followed by [A-Za-z0-9_]" — so a key glued to CJK text, or after a
 * `-` or `:`, is still found; patterns are listed specific-before-generic so an
 * `sk-ant-…` is an Anthropic key, never a legacy OpenAI one. Matches never
 * overlap: the first (most specific) claim on a span wins.
 *
 * The raw value never leaves `screen`: hits carry a fingerprint, and the text
 * is returned unredacted only when the decision is `allow`.
 */

export type DefenseAction = "allow" | "redact" | "block";

export interface DefensePolicy {
  enabled: boolean;
  rules: { on: string; action: DefenseAction }[];
}

export interface SensitiveMatch {
  category: string;
  start: number;
  end: number;
}

export interface ScreenHit {
  category: string;
  preview: string;
}

export interface ScreenResult {
  action: DefenseAction;
  text: string;
  hits: ScreenHit[];
}

/** The built-in detector: a rule `on` this name applies to every category. */
const SENSITIVE_DATA = "sensitive_data";

export const DEFAULT_DEFENSE_POLICY: DefensePolicy = { enabled: false, rules: [] };

// ── Patterns ────────────────────────────────────────────────────────────────

/** Not preceded by an ASCII token character. CJK, punctuation and whitespace all count as a boundary. */
const B = "(?<![A-Za-z0-9_])";
/** Not followed by an ASCII token character. */
const E = "(?![A-Za-z0-9_])";
/** End boundary for token bodies that may themselves contain `-`. */
const ED = "(?![A-Za-z0-9_-])";
/** `key = "value"` / `"key": "value"` assignment lead-in, used where a vendor's secret has no prefix of its own. */
const ASSIGN = `["']?\\s*[:=]\\s*["']?`;

interface Detector {
  category: string;
  re: RegExp;
}

const d = (category: string, source: string, flags = ""): Detector => ({ category, re: new RegExp(source, `g${flags}`) });

/** Ordered specific → generic. Card and SSN detection need validation beyond a regex and run after these. */
const DETECTORS: Detector[] = [
  // Credentials whose span swallows anything inside them go first.
  d("private_key", `-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY-----|$)`),
  d("postgres_url", `${B}postgres(?:ql)?://[^\\s:/@]+:[^\\s@]+@[^\\s/?#'"<>]+(?:[/?#][^\\s'"<>]*)?`),
  d("mysql_url", `${B}mysql(?:x)?://[^\\s:/@]+:[^\\s@]+@[^\\s/?#'"<>]+(?:[/?#][^\\s'"<>]*)?`),
  d("mongodb_url", `${B}mongodb(?:\\+srv)?://[^\\s:/@]+:[^\\s@]+@[^\\s/?#'"<>]+(?:[/?#][^\\s'"<>]*)?`),
  d("slack_webhook", `${B}https://hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9_/-]+`),

  // AI providers.
  d("anthropic_api_key", `${B}sk-ant-(?:api|admin|oat)\\d{2}-[A-Za-z0-9_-]{32,}${ED}`),
  d("openai_api_key", `${B}sk-(?:proj|admin|svcacct)-[A-Za-z0-9_-]{32,}${ED}`),
  d("openai_api_key", `${B}sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}${E}`),
  d("openai_api_key", `${B}sk-[A-Za-z0-9]{48}${E}`),
  d("google_api_key", `${B}AIza[A-Za-z0-9_-]{35}${ED}`),
  d("google_oauth_token", `${B}ya29\\.[A-Za-z0-9_-]{20,}${ED}`),
  d("google_oauth_token", `${B}1//0[A-Za-z0-9_-]{30,}${ED}`),
  d("google_oauth_token", `${B}GOCSPX-[A-Za-z0-9_-]{28}${ED}`),
  d("xai_api_key", `${B}xai-[A-Za-z0-9]{50,}${E}`),
  d("groq_api_key", `${B}gsk_[A-Za-z0-9]{48,}${E}`),
  d("huggingface_token", `${B}(?:hf_|api_org_)[A-Za-z0-9]{30,}${E}`),
  d("replicate_api_token", `${B}r8_[A-Za-z0-9]{37}${E}`),
  d("perplexity_api_key", `${B}pplx-[A-Za-z0-9]{48}${E}`),
  d("databricks_token", `${B}dapi[a-f0-9]{32}(?:-\\d)?${E}`),

  // Cloud.
  d("aws_access_key_id", `${B}(?:AKIA|ASIA)[A-Z2-7]{16}${E}`),
  d("aws_session_token", `(?<=(?:aws_?)?session_?token${ASSIGN})[A-Za-z0-9/+=]{100,}`, "i"),
  d("aws_secret_access_key", `(?<=(?:aws_?)?secret_?access_?key${ASSIGN})[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])`, "i"),
  d("digitalocean_token", `${B}do[opr]_v1_[a-f0-9]{64}${E}`),

  // Source control / registries.
  d("github_token", `${B}github_pat_[A-Za-z0-9_]{60,}${E}`),
  d("github_token", `${B}gh[pousr]_[A-Za-z0-9]{36,251}${E}`),
  d("gitlab_pat", `${B}glpat-[A-Za-z0-9_-]{20,}${ED}`),
  d("npm_token", `${B}npm_[A-Za-z0-9]{36}${E}`),
  d("pypi_token", `${B}pypi-[A-Za-z0-9_-]{50,}${ED}`),

  // Payments / commerce.
  d("stripe_secret_key", `${B}sk_(?:live|test)_[A-Za-z0-9]{20,}${E}`),
  d("stripe_restricted_key", `${B}rk_(?:live|test)_[A-Za-z0-9]{20,}${E}`),
  d("square_token", `${B}(?:sq0atp-[A-Za-z0-9_-]{22}|sq0csp-[A-Za-z0-9_-]{43})${ED}`),
  d("square_token", `${B}EAAA[A-Za-z0-9_-]{60}${ED}`),
  d("braintree_access_token", `${B}access_token\\$(?:production|sandbox)\\$[a-z0-9]{16}\\$[a-f0-9]{32}${E}`),
  d("shopify_token", `${B}shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}${E}`),

  // Messaging / email.
  d("slack_token", `${B}(?:xox[abeoprs]|xoxe\\.xox[bp])-[A-Za-z0-9-]{10,}${ED}`),
  d("slack_token", `${B}xapp-\\d-[A-Za-z0-9-]{10,}${ED}`),
  d("twilio_api_key", `${B}SK[0-9a-f]{32}${E}`),
  d("twilio_account_sid", `${B}AC[0-9a-f]{32}${E}`),
  d("sendgrid_api_key", `${B}SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}${ED}`),
  d("mailgun_api_key", `${B}key-[0-9a-z]{32}${E}`),
  d("mailgun_api_key", `${B}[0-9a-f]{32}-[0-9a-f]{8}-[0-9a-f]{8}${ED}`),
  d("discord_bot_token", `${B}[MNO][A-Za-z0-9_-]{23,25}\\.[A-Za-z0-9_-]{6}\\.[A-Za-z0-9_-]{27,38}${ED}`),
  d("telegram_bot_token", `(?<![A-Za-z0-9_:])\\d{5,12}:[A-Za-z0-9_-]{35}${ED}`),

  // Generic credential shapes last.
  d("jwt", `${B}eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}${ED}`),
];

/** Every category the detector can report — the valid non-detector values for a rule's `on`. */
export const SENSITIVE_CATEGORIES: readonly string[] = [
  ...new Set([...DETECTORS.map((x) => x.category), "us_ssn", "payment_card"]),
];

// ── PII: SSN and payment cards ──────────────────────────────────────────────

/**
 * US SSN `AAA-GG-SSSS` (dashes or spaces, consistently). SSA never issues area
 * 000, 666 or 900–999, group 00, or serial 0000.
 */
const SSN_RE = /(?<![A-Za-z0-9_.-])(\d{3})([- ])(\d{2})\2(\d{4})(?![A-Za-z0-9_-]|\.\d)/g;

function validSsn(area: string, group: string, serial: string): boolean {
  return area !== "000" && area !== "666" && area[0] !== "9" && group !== "00" && serial !== "0000";
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** A maximal run of digit groups joined by single spaces or dashes. */
const DIGIT_RUN_RE = /\d+(?:[ -]\d+)*/g;

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

const isDigit = (ch: string | undefined) => ch !== undefined && ch >= "0" && ch <= "9";
const isTokenChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z_]/.test(ch);

/**
 * Card candidates: 13–16 digits in contiguous groups of a separated run. A run
 * glued to letters, part of a decimal, or a single unseparated group longer
 * than 16 digits is not a card. A window must be Luhn-valid, not one repeated
 * digit, and must not overlap a UUID.
 */
function scanCards(text: string, taken: SensitiveMatch[]): SensitiveMatch[] {
  const uuids = [...text.matchAll(UUID_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  const out: SensitiveMatch[] = [];
  for (const m of text.matchAll(DIGIT_RUN_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    const before = text[start - 1];
    const after = text[end];
    if (isTokenChar(before) || isTokenChar(after)) continue;
    if ((before === "." || before === ",") && isDigit(text[start - 2])) continue;
    if ((after === "." || after === ",") && isDigit(text[end + 1])) continue;

    const groups: { start: number; end: number }[] = [];
    for (const g of m[0].matchAll(/\d+/g)) groups.push({ start: start + g.index, end: start + g.index + g[0].length });

    let i = 0;
    while (i < groups.length) {
      let found = -1;
      let digits = 0;
      const windows: { j: number; digits: string }[] = [];
      for (let j = i; j < groups.length; j++) {
        digits += groups[j]!.end - groups[j]!.start;
        if (digits > 16) break;
        if (digits >= 13) {
          windows.push({ j, digits: groups.slice(i, j + 1).map((g) => text.slice(g.start, g.end)).join("") });
        }
      }
      // Longest valid window wins.
      for (const w of windows.reverse()) {
        const span = { start: groups[i]!.start, end: groups[w.j]!.end };
        if (/^(\d)\1*$/.test(w.digits)) continue;
        if (!luhnValid(w.digits)) continue;
        if (uuids.some((u) => overlaps(u, span))) continue;
        if (taken.some((t) => overlaps(t, span))) continue;
        out.push({ category: "payment_card", ...span });
        found = w.j;
        break;
      }
      i = found >= 0 ? found + 1 : i + 1;
    }
  }
  return out;
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  a.start < b.end && b.start < a.end;

/**
 * Find every sensitive span in `text`. Results are non-overlapping and sorted
 * by position; on a conflict the earlier (more specific) detector keeps the span.
 */
export function scanSensitive(text: string): SensitiveMatch[] {
  const taken: SensitiveMatch[] = [];
  const claim = (m: SensitiveMatch) => {
    if (m.end > m.start && !taken.some((t) => overlaps(t, m))) taken.push(m);
  };
  for (const det of DETECTORS) {
    for (const m of text.matchAll(det.re)) claim({ category: det.category, start: m.index, end: m.index + m[0].length });
  }
  for (const m of text.matchAll(SSN_RE)) {
    if (validSsn(m[1]!, m[3]!, m[4]!)) claim({ category: "us_ssn", start: m.index, end: m.index + m[0].length });
  }
  for (const m of scanCards(text, taken)) claim(m);
  return taken.sort((a, b) => a.start - b.start);
}

// ── Fingerprints ────────────────────────────────────────────────────────────

const FIXED_MASK = "***";

/** < 6 chars → fixed mask; 6–15 → first2...last2; > 15 → first4...last4. Never the whole value. */
export function fingerprint(value: string): string {
  if (value.length < 6) return FIXED_MASK;
  if (value.length <= 15) return `${value.slice(0, 2)}...${value.slice(-2)}`;
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

// ── Policy ──────────────────────────────────────────────────────────────────

const ACTIONS: readonly DefenseAction[] = ["allow", "redact", "block"];
const SEVERITY: Record<DefenseAction, number> = { allow: 0, redact: 1, block: 2 };
const strictest = (a: DefenseAction, b: DefenseAction): DefenseAction => (SEVERITY[b] > SEVERITY[a] ? b : a);

/**
 * Validate a stored policy. Missing → the default (disabled). Anything
 * malformed throws — the caller fails the retain rather than skipping the
 * screen (fail closed). A rule's `on` is the built-in detector
 * `sensitive_data` or one of its categories; an unknown name is an error,
 * because a typo'd rule that silently matches nothing reads as protection.
 */
export function parseDefensePolicy(input: unknown): DefensePolicy {
  if (input === null || input === undefined) return { enabled: false, rules: [] };
  if (typeof input !== "object" || Array.isArray(input)) throw invalidInput("defense policy must be an object");
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== "enabled" && key !== "rules") throw invalidInput(`defense policy: unknown key "${key}"`);
  }
  const enabled = raw.enabled ?? false;
  if (typeof enabled !== "boolean") throw invalidInput("defense policy: enabled must be a boolean");
  const rulesIn = raw.rules ?? [];
  if (!Array.isArray(rulesIn)) throw invalidInput("defense policy: rules must be an array");
  const rules = rulesIn.map((r: unknown, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) throw invalidInput(`defense policy: rule ${i} must be an object`);
    const { on, action } = r as Record<string, unknown>;
    if (typeof on !== "string" || on.trim() === "") throw invalidInput(`defense policy: rule ${i} needs a non-empty "on"`);
    if (on !== SENSITIVE_DATA && !SENSITIVE_CATEGORIES.includes(on)) {
      throw invalidInput(`defense policy: rule ${i} has unknown detector "${on}"`);
    }
    if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
      throw invalidInput(`defense policy: rule ${i} has unknown action "${String(action)}"`);
    }
    return { on, action: action as DefenseAction };
  });
  return { enabled, rules };
}

/**
 * The action for one category: rules naming the category take precedence over
 * the `sensitive_data` catch-all; within a level the strictest rule wins.
 * `undefined` when no rule applies.
 */
function actionFor(category: string, policy: DefensePolicy): DefenseAction | undefined {
  const pick = (on: string) =>
    policy.rules.filter((r) => r.on === on).reduce<DefenseAction | undefined>((acc, r) => (acc ? strictest(acc, r.action) : r.action), undefined);
  return pick(category) ?? pick(SENSITIVE_DATA);
}

/**
 * Screen one item. `allow` returns the text unchanged; `redact` replaces each
 * redacted span with `[REDACTED:<category>]`; `block` also returns the redacted
 * text (so a caller that logs it leaks nothing) — the caller drops the item.
 */
export function screen(text: string, policy: DefensePolicy): ScreenResult {
  if (!policy.enabled || policy.rules.length === 0) return { action: "allow", text, hits: [] };
  const matches = scanSensitive(text);
  let action: DefenseAction = "allow";
  const hits: ScreenHit[] = [];
  const toRedact: SensitiveMatch[] = [];
  for (const m of matches) {
    const a = actionFor(m.category, policy);
    if (a === undefined) continue;
    hits.push({ category: m.category, preview: fingerprint(text.slice(m.start, m.end)) });
    action = strictest(action, a);
    if (a !== "allow") toRedact.push(m);
  }
  if (action === "allow") return { action, text, hits };
  let out = "";
  let at = 0;
  for (const m of toRedact) {
    out += `${text.slice(at, m.start)}[REDACTED:${m.category}]`;
    at = m.end;
  }
  out += text.slice(at);
  return { action, text: out, hits };
}
