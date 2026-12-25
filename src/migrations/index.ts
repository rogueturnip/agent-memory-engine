import { renderAdminOverview } from "./admin-overview";
import { renderBaseline, type BaselineOptions } from "./baseline";
import { renderConsolidation } from "./consolidation";
import { renderMentalModelCron } from "./mental-models";
import { renderLinksPrimaryKey } from "./links-primary-key";
import { renderMillisecondTimestamps } from "./millisecond-timestamps";
import { renderDocumentOrigin } from "./document-origin";
import { renderTemporalNeighbourIndex } from "./temporal-neighbour-index";
import { renderPersonRights } from "./person-rights";
import { renderTally } from "./tally";
import { renderAppendOnlyFacts } from "./append-only-facts";
import { renderIntegrityChain } from "./integrity-chain";
import { renderSupersessionSaidAt } from "./supersession-said-at";
import { renderSupersessionUpdates } from "./supersession-updates";
import { renderFactInferred } from "./fact-inferred";

export { renderBaseline, ALL_TABLES, TENANT_TABLES, VISIBLE_TABLES, ADDED_VISIBLE_TABLES, type BaselineOptions } from "./baseline";
export { renderAdminOverview } from "./admin-overview";
export { renderPersonRights } from "./person-rights";
export { renderConsolidation } from "./consolidation";
export { renderMentalModelCron } from "./mental-models";
export { renderLinksPrimaryKey } from "./links-primary-key";
export { renderMillisecondTimestamps } from "./millisecond-timestamps";
export { renderDocumentOrigin } from "./document-origin";
export { renderTemporalNeighbourIndex } from "./temporal-neighbour-index";
export { renderTally } from "./tally";
export { renderAppendOnlyFacts } from "./append-only-facts";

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
  { id: "0008_document_origin", render: () => renderDocumentOrigin() },
  { id: "0009_temporal_neighbour_index", render: () => renderTemporalNeighbourIndex() },
  { id: "0010_tally", render: () => renderTally() },
  { id: "0011_append_only_facts", render: () => renderAppendOnlyFacts() },
  { id: "0012_integrity_chain", render: () => renderIntegrityChain() },
  { id: "0013_supersession_said_at", render: () => renderSupersessionSaidAt() },
  { id: "0014_supersession_updates", render: () => renderSupersessionUpdates() },
  { id: "0015_fact_inferred", render: () => renderFactInferred() },
];

/** All migrations in order, as one script — what an empty database needs. */
export function renderAll(opts: BaselineOptions): string {
  return MIGRATIONS.map((m) => m.render(opts)).join("\n\n");
}
