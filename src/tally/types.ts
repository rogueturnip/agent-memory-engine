/**
 * One countable thing a fact records: something the person bought, attended, visited, read,
 * made or did. `kind` is the general category ("purchase", "workshop", "trip"), `item` the
 * thing itself ("Casper mattress"). `amount` with its `unit` is what it cost or took (money
 * as a currency code, time as hours or days); `quantity` is how many, when more than one.
 */
export interface Tally {
  kind: string;
  item: string;
  status: TallyStatus;
  amount: number | null;
  unit: string | null;
  quantity: number | null;
}

/** `done`: it happened (bought, went, finished). `planned`: not yet. `cancelled`: called off. */
export type TallyStatus = "done" | "planned" | "cancelled";

const STATUSES: readonly TallyStatus[] = ["done", "planned", "cancelled"];

const text = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t && t.toLowerCase() !== "n/a" ? [...t].slice(0, max).join("") : null;
};

/** A number as models write one: 600, "600", "$1,250.50". Null for anything else. */
function number(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const n = Number(v.replace(/[$€£¥,\s]/g, ""));
  return v.trim() && Number.isFinite(n) ? n : null;
}

/**
 * A model's `tally` object, checked: null unless it names both a kind and an item. A status
 * the model did not give, or gave wrongly, is `done`: a fact records what was said to happen.
 */
export function parseTally(v: unknown): Tally | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const kind = text(o["kind"], 40)?.toLowerCase() ?? null;
  const item = text(o["item"], 120);
  if (!kind || !item) return null;
  const status = STATUSES.find((s) => s === text(o["status"], 12)?.toLowerCase()) ?? "done";
  const amount = number(o["amount"]);
  const quantity = number(o["quantity"]);
  return {
    kind,
    item,
    status,
    amount,
    unit: amount === null ? null : (text(o["unit"], 16) ?? null),
    quantity: quantity !== null && quantity > 0 ? quantity : null,
  };
}
