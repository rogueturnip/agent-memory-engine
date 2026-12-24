import { z } from "zod";
import { mergeOverrides, parseOverrides, type ConfigOverrides } from "./config";
import type { Tx } from "./db";
import { invalidInput, notFound } from "./errors";
import type { MemoryScope } from "./scope";

/** Three reasoning traits, each 1–5; 3 is neutral. */
const dispositionSchema = z.object({
  skepticism: z.number().int().min(1).max(5),
  literalism: z.number().int().min(1).max(5),
  empathy: z.number().int().min(1).max(5),
});
export type Disposition = z.infer<typeof dispositionSchema>;

export interface Bank {
  tenantId: string;
  bankId: string;
  name: string | null;
  mission: string | null;
  disposition: Disposition;
  config: ConfigOverrides;
  createdAt: Date;
  updatedAt: Date;
}

interface BankRow {
  tenant_id: string;
  bank_id: string;
  name: string | null;
  mission: string | null;
  disposition: unknown;
  config: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLS = "tenant_id, bank_id, name, mission, disposition, config, created_at, updated_at";

function toBank(r: BankRow): Bank {
  return {
    tenantId: r.tenant_id,
    bankId: r.bank_id,
    name: r.name,
    mission: r.mission,
    disposition: dispositionSchema.parse(r.disposition),
    config: parseOverrides(r.config, "bank"),
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
  };
}

/** Create the bank if it does not exist. Idempotent; never changes an existing bank. */
export async function ensureBank(tx: Tx, scope: MemoryScope, init: { name?: string } = {}): Promise<Bank> {
  await tx.query(
    `INSERT INTO memory.memory_banks (tenant_id, bank_id, name) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, bank_id) DO NOTHING`,
    [scope.tenantId, scope.bankId, init.name ?? null],
  );
  const bank = await getBank(tx, scope);
  if (!bank) throw notFound(`bank ${scope.bankId} could not be created`);
  return bank;
}

export async function getBank(tx: Tx, scope: MemoryScope): Promise<Bank | null> {
  const { rows } = await tx.query<BankRow>(
    `SELECT ${COLS} FROM memory.memory_banks WHERE tenant_id = $1 AND bank_id = $2`,
    [scope.tenantId, scope.bankId],
  );
  return rows[0] ? toBank(rows[0]) : null;
}

export interface BankPatch {
  name?: string | null;
  mission?: string | null;
  disposition?: Partial<Disposition>;
  /** Merged into stored overrides; a `null` value removes that override. */
  config?: Record<string, unknown>;
}

export async function updateBank(tx: Tx, scope: MemoryScope, patch: BankPatch): Promise<Bank> {
  const { rows } = await tx.query<BankRow>(
    `SELECT ${COLS} FROM memory.memory_banks WHERE tenant_id = $1 AND bank_id = $2 FOR UPDATE`,
    [scope.tenantId, scope.bankId],
  );
  const current = rows[0] ? toBank(rows[0]) : null;
  if (!current) throw notFound(`bank ${scope.bankId} not found`);

  const disposition = dispositionSchema.parse({ ...current.disposition, ...patch.disposition });
  const config = patch.config ? mergeOverrides(current.config, parseOverrides(patch.config, "bank")) : current.config;
  if (patch.mission !== undefined && patch.mission !== null && patch.mission.length > 4000) {
    throw invalidInput("mission must be at most 4000 characters");
  }

  const { rows: updated } = await tx.query<BankRow>(
    `UPDATE memory.memory_banks
        SET name = $3, mission = $4, disposition = $5, config = $6, updated_at = now()
      WHERE tenant_id = $1 AND bank_id = $2
      RETURNING ${COLS}`,
    [
      scope.tenantId,
      scope.bankId,
      patch.name === undefined ? current.name : patch.name,
      patch.mission === undefined ? current.mission : patch.mission,
      JSON.stringify(disposition),
      JSON.stringify(config),
    ],
  );
  return toBank(updated[0]!);
}

/**
 * Tables keyed by bank with no foreign key to cascade through. Observation
 * history holds memory TEXT, so leaving it behind would keep a deleted bank's
 * content around.
 */
const UNCASCADED = ["memory_observation_history", "memory_graph_maintenance", "memory_entity_maintenance"] as const;

/** Delete the bank and everything in it. Run it in a forgetting transaction (`withScope`'s `forget: "bank"`): it deletes facts. */
export async function deleteBank(tx: Tx, scope: MemoryScope): Promise<boolean> {
  for (const table of UNCASCADED) {
    await tx.query(`DELETE FROM memory.${table} WHERE tenant_id = $1 AND bank_id = $2`, [scope.tenantId, scope.bankId]);
  }
  const { rows } = await tx.query<{ bank_id: string }>(
    `DELETE FROM memory.memory_banks WHERE tenant_id = $1 AND bank_id = $2 RETURNING bank_id`,
    [scope.tenantId, scope.bankId],
  );
  return rows.length > 0;
}

export async function getTenantOverrides(tx: Tx, tenantId: string): Promise<ConfigOverrides> {
  const { rows } = await tx.query<{ config: unknown }>(
    `SELECT config FROM memory.memory_tenant_config WHERE tenant_id = $1`,
    [tenantId],
  );
  return parseOverrides(rows[0]?.config ?? {}, "tenant");
}

export async function setTenantOverrides(tx: Tx, tenantId: string, patch: Record<string, unknown>): Promise<ConfigOverrides> {
  const merged = mergeOverrides(await getTenantOverrides(tx, tenantId), parseOverrides(patch, "tenant"));
  await tx.query(
    `INSERT INTO memory.memory_tenant_config (tenant_id, config) VALUES ($1, $2)
     ON CONFLICT (tenant_id) DO UPDATE SET config = EXCLUDED.config, updated_at = now()`,
    [tenantId, JSON.stringify(merged)],
  );
  return merged;
}
