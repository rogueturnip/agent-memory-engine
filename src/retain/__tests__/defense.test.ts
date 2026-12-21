import { describe, expect, it } from "vitest";
import { MemoryError } from "../../errors";
import {
  DEFAULT_DEFENSE_POLICY,
  fingerprint,
  luhnValid,
  parseDefensePolicy,
  scanSensitive,
  screen,
  SENSITIVE_CATEGORIES,
  type DefensePolicy,
} from "../defense";

/*
 * Every token below is FAKE: a vendor prefix (split by concatenation so no
 * source line carries a scanner-shaped literal) followed by a repeating
 * sequence of the right alphabet and length. None is or ever was a credential.
 */
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const HEX = "0123456789abcdef";
const UPPER32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const B64 = ALNUM + "/+";
const seq = (len: number, alphabet = ALNUM) => Array.from({ length: len }, (_, i) => alphabet[i % alphabet.length]).join("");
const j = (...parts: string[]) => parts.join("");

/** category → a fake token in that vendor's published shape. */
const POSITIVE: [string, string][] = [
  ["anthropic_api_key", j("sk-", "ant-", "api03-", seq(93, ALNUM + "-_"), "AA")],
  ["anthropic_api_key", j("sk-", "ant-", "admin01-", seq(60))],
  ["openai_api_key", j("sk-", "proj-", seq(64, ALNUM + "_-"))],
  ["openai_api_key", j("sk-", "admin-", seq(48))],
  ["openai_api_key", j("sk-", seq(20), "T3Blbk", "FJ", seq(20))],
  ["openai_api_key", j("sk-", seq(48))],
  ["google_api_key", j("AI", "za", seq(35))],
  ["google_oauth_token", j("ya", "29.", seq(60))],
  ["google_oauth_token", j("GOC", "SPX-", seq(28))],
  ["xai_api_key", j("xa", "i-", seq(80))],
  ["groq_api_key", j("gs", "k_", seq(52))],
  ["huggingface_token", j("h", "f_", seq(34))],
  ["replicate_api_token", j("r", "8_", seq(37))],
  ["perplexity_api_key", j("pp", "lx-", seq(48))],
  ["databricks_token", j("da", "pi", seq(32, HEX))],
  ["aws_access_key_id", j("AK", "IA", seq(16, UPPER32))],
  ["aws_access_key_id", j("AS", "IA", seq(16, UPPER32))],
  ["digitalocean_token", j("do", "p_v1_", seq(64, HEX))],
  ["github_token", j("gh", "p_", seq(36))],
  ["github_token", j("gh", "o_", seq(36))],
  ["github_token", j("gh", "s_", seq(36))],
  ["github_token", j("gh", "u_", seq(36))],
  ["github_token", j("gh", "r_", seq(36))],
  ["github_token", j("github", "_pat_", seq(22), "_", seq(59))],
  ["gitlab_pat", j("gl", "pat-", seq(20))],
  ["npm_token", j("np", "m_", seq(36))],
  ["pypi_token", j("py", "pi-", "AgEIcHlwaS5vcmc", seq(60))],
  ["stripe_secret_key", j("sk", "_live_", seq(24))],
  ["stripe_secret_key", j("sk", "_test_", seq(99))],
  ["stripe_restricted_key", j("rk", "_live_", seq(24))],
  ["square_token", j("EA", "AA", seq(60))],
  ["square_token", j("sq0", "atp-", seq(22))],
  ["braintree_access_token", j("access_token$", "production$", seq(16, "abcdefghij0123456789"), "$", seq(32, HEX))],
  ["shopify_token", j("sh", "pat_", seq(32, HEX))],
  ["slack_token", j("xo", "xb-", "1234567890-1234567890-", seq(24))],
  ["slack_token", j("xa", "pp-1-", "A0123456789-0123456789-", seq(64, HEX))],
  ["slack_webhook", j("https://hooks.", "slack.com/services/", "T00000000/B00000000/", seq(24))],
  ["twilio_api_key", j("S", "K", seq(32, HEX))],
  ["twilio_account_sid", j("A", "C", seq(32, HEX))],
  ["sendgrid_api_key", j("S", "G.", seq(22), ".", seq(43))],
  ["mailgun_api_key", j("ke", "y-", seq(32, "abcdefghijklmnopqrstuvwxyz0123456789"))],
  ["mailgun_api_key", j(seq(32, HEX), "-", seq(8, HEX), "-", seq(8, HEX))],
  ["discord_bot_token", j("M", seq(23), ".", seq(6), ".", seq(27))],
  ["telegram_bot_token", j("123456789", ":", seq(35, ALNUM + "-_"))],
  ["postgres_url", j("postgres", "ql://app_user:", "not-a-real-pass", "@db.example.test:5432/app?sslmode=require")],
  ["mysql_url", j("mysql", "://root:", "fakepass", "@127.0.0.1:3306/shop")],
  ["mongodb_url", j("mongodb", "+srv://admin:", "fakepass", "@cluster0.example.test/db")],
  ["private_key", j("-----BEGIN ", "RSA PRIVATE KEY-----\n", seq(64, B64), "\n-----END ", "RSA PRIVATE KEY-----")],
  ["jwt", j("ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiIxMjM0NTY3ODkwIn0", ".", seq(43, ALNUM + "-_"))],
  ["us_ssn", "123-45-6789"],
  ["payment_card", "4111 1111 1111 1111"],
];

/** Near misses: right vendor, wrong shape. */
const NEGATIVE: [string, string][] = [
  ["github_token", j("gh", "p_", seq(20))],
  ["github_token", j("gh", "x_", seq(36))],
  ["google_api_key", j("AI", "za", seq(20))],
  ["aws_access_key_id", j("AK", "IA", seq(16, "abcdefghijklmnop"))],
  ["aws_access_key_id", j("AI", "DA", seq(16, UPPER32))],
  ["stripe_secret_key", j("pk", "_live_", seq(24))],
  ["stripe_secret_key", j("sk", "_prod_", seq(24))],
  ["openai_api_key", j("sk-", seq(20))],
  ["twilio_account_sid", j("A", "C", seq(31, HEX))],
  ["slack_token", j("xo", "xz-", seq(24))],
  ["npm_token", j("np", "m_", seq(10))],
  ["huggingface_token", j("h", "f_", seq(10))],
  ["postgres_url", "postgres://db.example.test:5432/app"],
  ["postgres_url", "postgres://user:@db.example.test/app"],
  ["private_key", "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----"],
  ["jwt", "eyJ.only.short"],
  ["telegram_bot_token", j("12:30", seq(35))],
];

const cats = (text: string) => scanSensitive(text).map((m) => m.category);
const on = (action: DefensePolicy["rules"][number]["action"], target = "sensitive_data"): DefensePolicy => ({
  enabled: true,
  rules: [{ on: target, action }],
});

describe("scanSensitive — positive fixture per category", () => {
  it.each(POSITIVE)("%s: %s", (category, token) => {
    const text = `before ${token} after`;
    const hits = scanSensitive(text);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toEqual({ category, start: 7, end: 7 + token.length });
  });

  it("covers every reported category with at least one positive fixture", () => {
    const covered = new Set(POSITIVE.map(([c]) => c));
    for (const c of SENSITIVE_CATEGORIES) {
      if (c === "aws_session_token" || c === "aws_secret_access_key") continue; // assignment-context fixtures below
      expect(covered, c).toContain(c);
    }
  });

  it("AWS secret keys and session tokens are found by their assignment context", () => {
    const secret = seq(40, B64);
    const session = seq(160, B64 + "=");
    expect(cats(`aws_secret_access_key = ${secret}`)).toEqual(["aws_secret_access_key"]);
    expect(cats(`"SecretAccessKey": "${secret}"`)).toEqual(["aws_secret_access_key"]);
    expect(cats(`AWS_SESSION_TOKEN=${session}`)).toEqual(["aws_session_token"]);
    const [hit] = scanSensitive(`aws_secret_access_key = ${secret}`);
    expect(hit!.end - hit!.start).toBe(40); // only the value, not the key name
  });

  it("a PEM key without its END line is still matched to the end of the text (fail closed)", () => {
    const text = j("cfg:\n-----BEGIN ", "OPENSSH PRIVATE KEY-----\n", seq(70, B64));
    expect(scanSensitive(text)).toEqual([{ category: "private_key", start: 5, end: text.length }]);
  });
});

describe("scanSensitive — negatives", () => {
  it.each(NEGATIVE)("not a %s: %s", (category, text) => {
    expect(cats(`x ${text} y`)).not.toContain(category);
  });

  it("an AWS-shaped 40-char string with no assignment context is not a secret key", () => {
    expect(cats(`hash ${seq(40, B64)} end`)).not.toContain("aws_secret_access_key");
  });

  it("plain prose has no hits", () => {
    expect(scanSensitive("The board meets on 2026-10-26 at 7:30pm in room 12; dues are $1,250.00.")).toEqual([]);
  });

  it("a token embedded in a longer ASCII identifier is not matched", () => {
    expect(scanSensitive(j("myghp_", seq(36)))).toEqual([]);
  });
});

describe("scanSensitive — ordering and overlap", () => {
  it("an Anthropic key is never reported as an OpenAI key (specific before generic)", () => {
    expect(cats(j("sk-", "ant-", "api03-", seq(93)))).toEqual(["anthropic_api_key"]);
  });

  it("a JWT inside a Postgres URL password is claimed once, by the URL", () => {
    const jwt = j("ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiIxIn0", ".", seq(20));
    expect(cats(j("postgres", "://u:", jwt, "@h.example.test/db"))).toEqual(["postgres_url"]);
  });

  it("adjacent matches separated only by punctuation are both found, non-overlapping and sorted", () => {
    const a = j("gh", "p_", seq(36));
    const b = j("np", "m_", seq(36));
    const hits = scanSensitive(`${b},${a}`);
    expect(hits.map((h) => h.category)).toEqual(["npm_token", "github_token"]);
    expect(hits[0]!.end).toBeLessThanOrEqual(hits[1]!.start);
  });

  it("results never overlap", () => {
    const text = POSITIVE.map(([, t]) => t).join(" | ");
    const hits = scanSensitive(text);
    for (let i = 1; i < hits.length; i++) expect(hits[i]!.start).toBeGreaterThanOrEqual(hits[i - 1]!.end);
    expect(hits.length).toBe(POSITIVE.length);
  });
});

describe("scanSensitive — CJK adjacency", () => {
  it.each([
    ["github_token", j("gh", "p_", seq(36))],
    ["aws_access_key_id", j("AK", "IA", seq(16, UPPER32))],
    ["stripe_secret_key", j("sk", "_live_", seq(24))],
    ["us_ssn", "123-45-6789"],
    ["payment_card", "4111111111111111"],
  ])("%s glued to CJK text on both sides is still found", (category, token) => {
    const text = `密钥${token}は秘密です`;
    expect(scanSensitive(text)).toEqual([{ category, start: 2, end: 2 + token.length }]);
  });
});

describe("US SSN", () => {
  it.each(["123-45-6789", "123 45 6789", "899-99-9999", "001-01-0001"])("accepts %s", (ssn) => {
    expect(cats(`ssn ${ssn}.`)).toEqual(["us_ssn"]);
  });
  it.each([
    ["area 000", "000-12-3456"],
    ["area 666", "666-12-3456"],
    ["area 9xx", "912-34-5678"],
    ["group 00", "123-00-4567"],
    ["serial 0000", "123-45-0000"],
    ["mixed separators", "123-45 6789"],
    ["longer digit run", "1123-45-6789"],
    ["phone-like tail", "123-45-6789-1"],
  ])("rejects %s", (_, ssn) => {
    expect(cats(`x ${ssn} y`)).not.toContain("us_ssn");
  });
});

describe("payment cards", () => {
  it("luhnValid", () => {
    expect(luhnValid("4111111111111111")).toBe(true);
    expect(luhnValid("4111111111111112")).toBe(false);
    expect(luhnValid("378282246310005")).toBe(true);
    expect(luhnValid("79927398713")).toBe(true);
    expect(luhnValid("79927398710")).toBe(false);
  });

  it.each([
    ["16 digits plain", "4111111111111111"],
    ["16 digits spaced", "5555 5555 5555 4444"],
    ["16 digits dashed", "5555-5555-5555-4444"],
    ["15 digit Amex grouping", "3782 822463 10005"],
    ["13 digits", "4222222222222"],
  ])("finds %s", (_, card) => {
    const text = `card: ${card} exp 12/29`;
    expect(scanSensitive(text)).toEqual([{ category: "payment_card", start: 6, end: 6 + card.length }]);
  });

  it.each([
    ["Luhn-invalid", "4111 1111 1111 1112"],
    ["single repeated digit (Luhn-valid)", "0000 0000 0000 0000"],
    ["too short (12)", "411111111111"],
    ["part of a longer digit run", "41111111111111110"],
    ["part of a longer digit run (prefix)", "94111111111111111"],
    ["decimal fraction", "0.4111111111111111"],
    ["decimal integer part", "4111111111111111.25"],
    ["glued to letters", "id4111111111111111"],
    ["digits-only UUID", "41111111-1111-1111-1111-111111111111"],
  ])("ignores %s", (_, text) => {
    expect(cats(`x ${text} y`)).not.toContain("payment_card");
  });

  it("ignores a Luhn-valid digit window that sits inside a UUID", () => {
    // Last two UUID groups form "4111" + "111111111111" = a Luhn-valid 16-digit run.
    const uuid = "abcdef01-2345-6789-4111-111111111111";
    expect(cats(`row ${uuid}`)).toEqual([]);
  });

  it("a card followed by a separated year is still found", () => {
    expect(scanSensitive("4111111111111111 2029")).toEqual([{ category: "payment_card", start: 0, end: 16 }]);
  });
});

describe("fingerprint", () => {
  it("< 6 → fixed mask, independent of length", () => {
    expect(fingerprint("a")).toBe(fingerprint("abcde"));
    expect(fingerprint("abcde")).not.toContain("a");
  });
  it("6–15 → first2...last2", () => {
    expect(fingerprint("abcdef")).toBe("ab...ef");
    expect(fingerprint("abcdefghijklmno")).toBe("ab...no");
  });
  it("> 15 → first4...last4", () => {
    expect(fingerprint("abcdefghijklmnop")).toBe("abcd...mnop");
  });
});

describe("parseDefensePolicy", () => {
  it("defaults to disabled with no rules", () => {
    expect(parseDefensePolicy(undefined)).toEqual(DEFAULT_DEFENSE_POLICY);
    expect(parseDefensePolicy(null)).toEqual({ enabled: false, rules: [] });
    expect(parseDefensePolicy({})).toEqual({ enabled: false, rules: [] });
  });

  it("accepts the built-in detector and specific categories", () => {
    const p = { enabled: true, rules: [{ on: "sensitive_data", action: "redact" }, { on: "twilio_account_sid", action: "allow" }] };
    expect(parseDefensePolicy(p)).toEqual(p);
  });

  it.each([
    ["unknown action", { enabled: true, rules: [{ on: "sensitive_data", action: "quarantine" }] }],
    ["missing action", { enabled: true, rules: [{ on: "sensitive_data" }] }],
    ["empty on", { enabled: true, rules: [{ on: "", action: "block" }] }],
    ["blank on", { enabled: true, rules: [{ on: "  ", action: "block" }] }],
    ["unknown detector", { enabled: true, rules: [{ on: "sensitive_dat", action: "block" }] }],
    ["non-boolean enabled", { enabled: "yes", rules: [] }],
    ["rules not an array", { enabled: true, rules: {} }],
    ["rule not an object", { enabled: true, rules: ["block"] }],
    ["unknown key", { enabled: true, rules: [], mode: "strict" }],
    ["not an object", "redact"],
  ])("rejects %s", (_, input) => {
    expect(() => parseDefensePolicy(input)).toThrow(MemoryError);
    try {
      parseDefensePolicy(input);
    } catch (e) {
      expect((e as MemoryError).code).toBe("INVALID_INPUT");
    }
  });
});

describe("screen", () => {
  const gh = j("gh", "p_", seq(36));
  const text = `token ${gh} and ssn 123-45-6789 done`;

  it("disabled policy allows without scanning", () => {
    expect(screen(text, DEFAULT_DEFENSE_POLICY)).toEqual({ action: "allow", text, hits: [] });
    expect(screen(text, { enabled: true, rules: [] })).toEqual({ action: "allow", text, hits: [] });
  });

  it("redact replaces each match with [REDACTED:<category>]", () => {
    const r = screen(text, on("redact"));
    expect(r.action).toBe("redact");
    expect(r.text).toBe("token [REDACTED:github_token] and ssn [REDACTED:us_ssn] done");
    expect(r.hits).toEqual([
      { category: "github_token", preview: `${gh.slice(0, 4)}...${gh.slice(-4)}` },
      { category: "us_ssn", preview: "12...89" },
    ]);
  });

  it("block returns block, and the returned text is redacted too", () => {
    const r = screen(text, on("block"));
    expect(r.action).toBe("block");
    expect(r.text).not.toContain(gh);
    expect(r.text).not.toContain("123-45-6789");
  });

  it("allow returns the text unchanged with fingerprinted hits", () => {
    const r = screen(text, on("allow"));
    expect(r).toEqual({ action: "allow", text, hits: expect.any(Array) as unknown });
    expect(r.hits.map((h) => h.category)).toEqual(["github_token", "us_ssn"]);
  });

  it("clean text is allowed with no hits", () => {
    expect(screen("nothing to see", on("block"))).toEqual({ action: "allow", text: "nothing to see", hits: [] });
  });

  it("a category rule overrides the sensitive_data catch-all; the strictest hit decides", () => {
    const p: DefensePolicy = { enabled: true, rules: [{ on: "sensitive_data", action: "redact" }, { on: "us_ssn", action: "block" }] };
    expect(screen(text, p).action).toBe("block");
    const allowSsn: DefensePolicy = { enabled: true, rules: [{ on: "sensitive_data", action: "redact" }, { on: "us_ssn", action: "allow" }] };
    const r = screen(text, allowSsn);
    expect(r.action).toBe("redact");
    expect(r.text).toBe("token [REDACTED:github_token] and ssn 123-45-6789 done");
  });

  it("only categories some rule names are acted on", () => {
    const r = screen(text, on("block", "us_ssn"));
    expect(r.action).toBe("block");
    expect(r.hits).toEqual([{ category: "us_ssn", preview: "12...89" }]);
  });

  it("no hit preview ever contains the full secret, and non-allow text never does", () => {
    for (const [, token] of POSITIVE) {
      for (const action of ["allow", "redact", "block"] as const) {
        const r = screen(`x ${token} y`, on(action));
        expect(r.hits).toHaveLength(1);
        for (const h of r.hits) {
          expect(h.preview).not.toContain(token);
          expect(h.preview.length).toBeLessThan(token.length);
          expect(JSON.stringify(h)).not.toContain(token);
        }
        if (action !== "allow") expect(r.text).not.toContain(token);
      }
    }
  });
});
