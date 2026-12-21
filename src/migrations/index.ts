import { renderAdminOverview } from "./admin-overview";
import { renderBaseline, type BaselineOptions } from "./baseline";
import { renderConsolidation } from "./consolidation";
import { renderMentalModelCron } from "./mental-models";
import { renderLinksPrimaryKey } from "./links-primary-key";
import { renderMillisecondTimestamps } from "./millisecond-timestamps";
import { renderPersonRights } from "./person-rights";

export { renderBaseline, ALL_TABLES, TENANT_TABLES, VISIBLE_TABLES, type BaselineOptions } from "./baseline";
export { renderAdminOverview } from "./admin-overview";
export { renderPersonRights } from "./person-rights";
export { renderConsolidation } from "./consolidation";
export { renderMentalModelCron } from "./mental-models";
export { renderLinksPrimaryKey } from "./links-primary-key";
export { renderMillisecondTimestamps } from "./millisecond-timestamps";

/**
 * Every schema change, in order. A host applies each one exactly once through
 * its own migration pipeline (for example one custom migration per
 * entry, each pinned by a drift test). Entries are append-only and each is
 * idempotent; never edit one that has shipped — add the next.
 */
export const MIGRATIONS: readonly { id: string; render(opts: BaselineOptions): string }[] = [
  { id: "0001_baseline", render: (opts) => renderBaseline(opts) },
  { id: "0002_admin_overview", render: () => renderAdminOverview() },
  { id: "0003_person_rights", render: () => renderPersonRights() },
  { id: "0004_consolidation", render: () => renderConsolidation() },
  { id: "0005_mental_model_cron", render: () => renderMentalModelCron() },
  { id: "0006_links_primary_key", render: () => renderLinksPrimaryKey() },
  { id: "0007_millisecond_timestamps", render: () => renderMillisecondTimestamps() },
];

/** All migrations in order, as one script — what an empty database needs. */
export function renderAll(opts: BaselineOptions): string {
  return MIGRATIONS.map((m) => m.render(opts)).join("\n\n");
}
