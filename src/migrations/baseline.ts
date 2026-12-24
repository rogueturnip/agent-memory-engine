/**
 * The baseline schema, rendered for one install.
 *
 * Two things are fixed per install and cannot change without a migration: the
 * embedding dimension (a `vector(N)` column) and the text-search configuration
 * baked into the generated `search_vector` columns. Everything else is
 * identical everywhere, so the package renders SQL rather than shipping one
 * file per combination. A host applies the output through its OWN migration
 * pipeline (for example a custom drizzle-kit migration), so there is
 * never runtime DDL from a request.
 *
 * Isolation lives here and nowhere else:
 *
 * - Every table leads with `tenant_id`; every foreign key carries it, so a row
 *   can only ever point at a row of the same tenant.
 * - Row-level security on every table, FORCED, evaluated against
 *   transaction-local settings the engine writes at the start of each unit of
 *   work. Unset settings read as NULL and match nothing: a forgotten setting
 *   fails CLOSED.
 * - Rows that carry content also carry a visibility (`tenant` / `audience` /
 *   `private`) and the read policy hides what the viewer may not see.
 * - The engine switches to `memory_rls` (no BYPASSRLS) for every transaction.
 *   The host's login role may bypass RLS — many managed Postgres logins do — and that must not
 *   matter.
 */

export interface BaselineOptions {
  /** Embedding dimension, e.g. 1536. Changing it later is a re-embed migration. */
  dimensions: number;
  /** Postgres text-search configuration for the generated BM25 vectors. */
  textSearchConfig?: string;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;

/** The columns every content-bearing row carries, and the rule that keeps them consistent. */
export const VISIBILITY_COLUMNS = `
  visibility text NOT NULL DEFAULT 'tenant',
  audience text,
  owner_user_id text,
  CONSTRAINT visibility_shape CHECK (
    (visibility = 'tenant'   AND audience IS NULL     AND owner_user_id IS NULL) OR
    (visibility = 'audience' AND audience IS NOT NULL AND owner_user_id IS NULL) OR
    (visibility = 'private'  AND audience IS NULL     AND owner_user_id IS NOT NULL)
  )`;

/** Tables whose rows carry their own visibility. */
export const VISIBLE_TABLES = [
  "memory_documents",
  "memory_chunks",
  "memory_units",
  "memory_units_invalidated",
  "memory_observation_history",
  "memory_mental_models",
  "memory_mental_model_history",
  "memory_knowledge_nodes",
  "memory_directives",
] as const;

/** Tables scoped to a tenant but with no per-row visibility. */
export const TENANT_TABLES = [
  "memory_tenant_config",
  "memory_banks",
  "memory_entities",
  "memory_unit_entities",
  "memory_entity_cooccurrences",
  "memory_links",
  "memory_graph_maintenance",
  "memory_entity_maintenance",
  "memory_operations",
  "memory_audit",
] as const;

/** Tables later migrations add (each with per-row visibility). */
export const ADDED_VISIBLE_TABLES = ["memory_supersessions"] as const;

/** Tables later migrations add with tenant isolation only (no row visibility): the chain holds hashes and ids, never words. */
export const ADDED_TENANT_TABLES = ["memory_chain"] as const;

/** Every table in a fully migrated database. `memory_units_invalidated` is kept empty and closed (migration 11). */
export const ALL_TABLES = [...TENANT_TABLES, ...VISIBLE_TABLES, ...ADDED_VISIBLE_TABLES, ...ADDED_TENANT_TABLES] as const;

export function renderBaseline(opts: BaselineOptions): string {
  const dims = opts.dimensions;
  if (!Number.isInteger(dims) || dims < 1 || dims > 16000) {
    throw new Error(`dimensions must be a positive integer ≤ 16000, got ${String(dims)}`);
  }
  const ts = opts.textSearchConfig ?? "english";
  if (!IDENT.test(ts)) throw new Error(`textSearchConfig must be a plain identifier, got ${ts}`);

  const policies = [
    ...TENANT_TABLES.map(
      (t) => `ALTER TABLE memory.${t} ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.${t} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON memory.${t};
CREATE POLICY tenant_isolation ON memory.${t}
  USING (tenant_id = memory.current_tenant())
  WITH CHECK (tenant_id = memory.current_tenant());`,
    ),
    ...VISIBLE_TABLES.map(
      (t) => `ALTER TABLE memory.${t} ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.${t} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_visibility ON memory.${t};
CREATE POLICY tenant_visibility ON memory.${t}
  USING (tenant_id = memory.current_tenant() AND memory.can_see(visibility, audience, owner_user_id))
  WITH CHECK (tenant_id = memory.current_tenant() AND memory.can_see(visibility, audience, owner_user_id));`,
    ),
  ].join("\n\n");

  return `-- memory-engine baseline (dimensions=${dims}, text search=${ts}).
-- Additive and idempotent. Rendered by @rogueturnip/agent-memory-engine renderBaseline().

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gin;

CREATE SCHEMA IF NOT EXISTS memory;

-- The role every engine transaction runs as. NOLOGIN, NO bypass: RLS always applies.
-- Roles are cluster-wide: two databases on one server migrating at once can both find it missing,
-- and the second CREATE then fails. Losing that race means the role exists, which is the goal.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_rls') THEN
    BEGIN
      CREATE ROLE memory_rls NOLOGIN NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL;
    END;
  END IF;
END
$$;
GRANT memory_rls TO CURRENT_USER;

-- ── Session context ────────────────────────────────────────────────────────
-- Set per transaction by the engine with set_config(..., true). Unset reads as
-- NULL and matches nothing.

CREATE OR REPLACE FUNCTION memory.current_tenant() RETURNS text
  LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('memory.tenant_id', true), '') $$;

CREATE OR REPLACE FUNCTION memory.viewer_user_id() RETURNS text
  LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('memory.viewer_user_id', true), '') $$;

CREATE OR REPLACE FUNCTION memory.viewer_audiences() RETURNS text[]
  LANGUAGE sql STABLE AS
$$ SELECT coalesce(string_to_array(nullif(current_setting('memory.viewer_audiences', true), ''), ','), '{}'::text[]) $$;

-- 'system' is for background jobs only (consolidation must read a person's
-- private facts to build that person's private observations). Viewer-facing
-- paths never set it.
CREATE OR REPLACE FUNCTION memory.viewer_is_system() RETURNS boolean
  LANGUAGE sql STABLE AS
$$ SELECT coalesce(current_setting('memory.viewer_mode', true), '') = 'system' $$;

CREATE OR REPLACE FUNCTION memory.can_see(vis text, aud text, owner text) RETURNS boolean
  LANGUAGE sql STABLE AS
$$
  SELECT memory.viewer_is_system()
      OR vis = 'tenant'
      OR (vis = 'audience' AND aud = ANY (memory.viewer_audiences()))
      OR (vis = 'private'  AND owner IS NOT NULL AND owner = memory.viewer_user_id())
$$;

-- ── Tenancy and banks ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS memory.memory_tenant_config (
  tenant_id text PRIMARY KEY,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS memory.memory_banks (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  name text,
  mission text,
  disposition jsonb NOT NULL DEFAULT '{"skepticism":3,"literalism":3,"empathy":3}'::jsonb,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  internal_id uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id),
  UNIQUE (tenant_id, internal_id)
);

-- ── Documents and chunks ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS memory.memory_documents (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  id text NOT NULL,
  original_text text,
  content_hash text,
  retain_params jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  tags text[] NOT NULL DEFAULT '{}',${VISIBILITY_COLUMNS},
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, id),
  FOREIGN KEY (tenant_id, bank_id) REFERENCES memory.memory_banks (tenant_id, bank_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS memory.memory_chunks (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  chunk_id text NOT NULL,
  document_id text NOT NULL,
  chunk_index integer NOT NULL,
  chunk_text text NOT NULL DEFAULT '',
  content_hash text,${VISIBILITY_COLUMNS},
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, chunk_id),
  FOREIGN KEY (tenant_id, bank_id, document_id)
    REFERENCES memory.memory_documents (tenant_id, bank_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_chunks_document ON memory.memory_chunks (tenant_id, bank_id, document_id);

-- ── Memory units ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS memory.memory_units (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  id uuid NOT NULL,
  document_id text,
  chunk_id text,
  text text NOT NULL,
  embedding vector(${dims}),
  context text,
  event_date timestamptz,
  occurred_start timestamptz,
  occurred_end timestamptz,
  mentioned_at timestamptz,
  fact_type text NOT NULL DEFAULT 'world' CHECK (fact_type IN ('world', 'experience', 'observation')),
  tags text[] NOT NULL DEFAULT '{}',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  observation_scopes jsonb,
  consolidated_at timestamptz,
  consolidation_failed_at timestamptz,
  proof_count integer DEFAULT 1,
  source_memory_ids uuid[] DEFAULT '{}',
  text_signals text,
  search_vector tsvector GENERATED ALWAYS AS (
    to_tsvector('${ts}'::regconfig,
      coalesce(text, '') || ' ' || coalesce(context, '') || ' ' || coalesce(text_signals, ''))
  ) STORED,
  attachment_ids text[] NOT NULL DEFAULT '{}',
  edited_at timestamptz,
  produced_by jsonb,
  expires_at timestamptz,${VISIBILITY_COLUMNS},
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, id),
  CONSTRAINT consolidation_exclusive CHECK (consolidated_at IS NULL OR consolidation_failed_at IS NULL),
  FOREIGN KEY (tenant_id, bank_id) REFERENCES memory.memory_banks (tenant_id, bank_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bank_id, document_id)
    REFERENCES memory.memory_documents (tenant_id, bank_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bank_id, chunk_id)
    REFERENCES memory.memory_chunks (tenant_id, bank_id, chunk_id) ON DELETE SET NULL (chunk_id)
);
CREATE INDEX IF NOT EXISTS memory_units_document ON memory.memory_units (tenant_id, bank_id, document_id);
CREATE INDEX IF NOT EXISTS memory_units_chunk ON memory.memory_units (tenant_id, bank_id, chunk_id);
CREATE INDEX IF NOT EXISTS memory_units_event_date ON memory.memory_units (tenant_id, bank_id, event_date DESC);
CREATE INDEX IF NOT EXISTS memory_units_type_event_date ON memory.memory_units (tenant_id, bank_id, fact_type, event_date DESC);
CREATE INDEX IF NOT EXISTS memory_units_occurred_start ON memory.memory_units (tenant_id, bank_id, fact_type, occurred_start) WHERE occurred_start IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_units_occurred_end ON memory.memory_units (tenant_id, bank_id, fact_type, occurred_end) WHERE occurred_end IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_units_mentioned_at ON memory.memory_units (tenant_id, bank_id, fact_type, mentioned_at) WHERE mentioned_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_units_updated_at ON memory.memory_units (tenant_id, bank_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS memory_units_backlog ON memory.memory_units (tenant_id, bank_id, created_at)
  WHERE consolidated_at IS NULL AND fact_type IN ('experience', 'world');
CREATE INDEX IF NOT EXISTS memory_units_failed ON memory.memory_units (tenant_id, bank_id, consolidation_failed_at)
  WHERE consolidation_failed_at IS NOT NULL AND fact_type IN ('experience', 'world');
CREATE INDEX IF NOT EXISTS memory_units_observations ON memory.memory_units (tenant_id, bank_id, fact_type) WHERE fact_type = 'observation';
CREATE INDEX IF NOT EXISTS memory_units_expiry ON memory.memory_units (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_units_owner ON memory.memory_units (tenant_id, bank_id, owner_user_id) WHERE owner_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_units_tags ON memory.memory_units USING gin (tags);
CREATE INDEX IF NOT EXISTS memory_units_search ON memory.memory_units USING gin (search_vector);
CREATE INDEX IF NOT EXISTS memory_units_sources ON memory.memory_units USING gin (source_memory_ids)
  WITH (fastupdate = off) WHERE source_memory_ids IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_units_hnsw_world ON memory.memory_units USING hnsw (embedding vector_cosine_ops) WHERE fact_type = 'world';
CREATE INDEX IF NOT EXISTS memory_units_hnsw_experience ON memory.memory_units USING hnsw (embedding vector_cosine_ops) WHERE fact_type = 'experience';
CREATE INDEX IF NOT EXISTS memory_units_hnsw_observation ON memory.memory_units USING hnsw (embedding vector_cosine_ops) WHERE fact_type = 'observation';

-- Curation archive: identical columns minus embedding and search_vector, plus the snapshot fields.
CREATE TABLE IF NOT EXISTS memory.memory_units_invalidated (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  id uuid NOT NULL,
  document_id text,
  chunk_id text,
  text text NOT NULL,
  context text,
  event_date timestamptz,
  occurred_start timestamptz,
  occurred_end timestamptz,
  mentioned_at timestamptz,
  fact_type text NOT NULL CHECK (fact_type IN ('world', 'experience', 'observation')),
  tags text[] NOT NULL DEFAULT '{}',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  observation_scopes jsonb,
  consolidated_at timestamptz,
  consolidation_failed_at timestamptz,
  proof_count integer DEFAULT 1,
  source_memory_ids uuid[] DEFAULT '{}',
  text_signals text,
  attachment_ids text[] NOT NULL DEFAULT '{}',
  edited_at timestamptz,
  produced_by jsonb,
  expires_at timestamptz,${VISIBILITY_COLUMNS},
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  invalidation_reason text,
  invalidated_at timestamptz DEFAULT now(),
  entity_ids uuid[],
  causal_links jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (tenant_id, bank_id, id),
  FOREIGN KEY (tenant_id, bank_id, document_id)
    REFERENCES memory.memory_documents (tenant_id, bank_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_units_invalidated_at ON memory.memory_units_invalidated (tenant_id, bank_id, invalidated_at);

-- ── Entities and the graph ─────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS memory.memory_entities (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  id uuid NOT NULL,
  canonical_name text NOT NULL,
  entity_kind text NOT NULL DEFAULT 'regular' CHECK (entity_kind IN ('regular', 'label')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  mention_count integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, bank_id, id),
  FOREIGN KEY (tenant_id, bank_id) REFERENCES memory.memory_banks (tenant_id, bank_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS memory_entities_name ON memory.memory_entities (tenant_id, bank_id, lower(canonical_name));
CREATE INDEX IF NOT EXISTS memory_entities_trgm ON memory.memory_entities
  USING gin (tenant_id, bank_id, lower(canonical_name) gin_trgm_ops) WHERE entity_kind <> 'label';

CREATE TABLE IF NOT EXISTS memory.memory_unit_entities (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  unit_id uuid NOT NULL,
  entity_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, bank_id, unit_id, entity_id),
  FOREIGN KEY (tenant_id, bank_id, unit_id) REFERENCES memory.memory_units (tenant_id, bank_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bank_id, entity_id) REFERENCES memory.memory_entities (tenant_id, bank_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_unit_entities_entity ON memory.memory_unit_entities (tenant_id, bank_id, entity_id, unit_id);

CREATE TABLE IF NOT EXISTS memory.memory_entity_cooccurrences (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  entity_id_1 uuid NOT NULL,
  entity_id_2 uuid NOT NULL,
  cooccurrence_count integer NOT NULL DEFAULT 1,
  last_cooccurred timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, entity_id_1, entity_id_2),
  CONSTRAINT cooccurrence_ordered CHECK (entity_id_1 < entity_id_2),
  FOREIGN KEY (tenant_id, bank_id, entity_id_1) REFERENCES memory.memory_entities (tenant_id, bank_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bank_id, entity_id_2) REFERENCES memory.memory_entities (tenant_id, bank_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_cooccurrences_e2 ON memory.memory_entity_cooccurrences (tenant_id, bank_id, entity_id_2);
CREATE INDEX IF NOT EXISTS memory_cooccurrences_count ON memory.memory_entity_cooccurrences (tenant_id, bank_id, cooccurrence_count DESC);

CREATE TABLE IF NOT EXISTS memory.memory_links (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  from_unit_id uuid NOT NULL,
  to_unit_id uuid NOT NULL,
  link_type text NOT NULL CHECK (link_type IN ('temporal', 'semantic', 'causes', 'caused_by', 'enables', 'prevents')),
  weight double precision NOT NULL DEFAULT 1.0 CHECK (weight >= 0.0 AND weight <= 1.0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT no_self_link CHECK (from_unit_id <> to_unit_id),
  FOREIGN KEY (tenant_id, bank_id, from_unit_id) REFERENCES memory.memory_units (tenant_id, bank_id, id)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, bank_id, to_unit_id) REFERENCES memory.memory_units (tenant_id, bank_id, id)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX IF NOT EXISTS memory_links_unique ON memory.memory_links (tenant_id, bank_id, from_unit_id, to_unit_id, link_type);
CREATE INDEX IF NOT EXISTS memory_links_from ON memory.memory_links (tenant_id, bank_id, from_unit_id, link_type, weight DESC);
CREATE INDEX IF NOT EXISTS memory_links_to ON memory.memory_links (tenant_id, bank_id, to_unit_id, link_type, weight DESC);
CREATE INDEX IF NOT EXISTS memory_links_type ON memory.memory_links (tenant_id, bank_id, link_type);

CREATE TABLE IF NOT EXISTS memory.memory_graph_maintenance (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  unit_id uuid NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, unit_id)
);
CREATE INDEX IF NOT EXISTS memory_graph_maintenance_at ON memory.memory_graph_maintenance (tenant_id, bank_id, enqueued_at);

CREATE TABLE IF NOT EXISTS memory.memory_entity_maintenance (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  entity_id uuid NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, entity_id)
);
CREATE INDEX IF NOT EXISTS memory_entity_maintenance_at ON memory.memory_entity_maintenance (tenant_id, bank_id, enqueued_at);

-- ── Thinking layer ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS memory.memory_observation_history (
  id bigint GENERATED BY DEFAULT AS IDENTITY,
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  observation_id uuid NOT NULL,
  content jsonb NOT NULL,
  produced_by jsonb,${VISIBILITY_COLUMNS},
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS memory_observation_history_obs
  ON memory.memory_observation_history (tenant_id, bank_id, observation_id, changed_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS memory.memory_mental_models (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  source_query text,
  content text,
  structured_content jsonb,
  embedding vector(${dims}),
  search_vector tsvector GENERATED ALWAYS AS (
    to_tsvector('${ts}'::regconfig, coalesce(name, '') || ' ' || coalesce(content, ''))
  ) STORED,
  tags text[] NOT NULL DEFAULT '{}',
  max_tokens integer NOT NULL DEFAULT 2048,
  trigger jsonb NOT NULL DEFAULT '{"refresh_after_consolidation": false}'::jsonb,
  reflect_response jsonb,
  last_refreshed_source_query text,
  last_refreshed_at timestamptz NOT NULL DEFAULT now(),
  last_memory_seen_at timestamptz,
  last_refresh_failed_at timestamptz,
  last_full_refreshed_at timestamptz,${VISIBILITY_COLUMNS},
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, id),
  FOREIGN KEY (tenant_id, bank_id) REFERENCES memory.memory_banks (tenant_id, bank_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_mental_models_tags ON memory.memory_mental_models USING gin (tags);
CREATE INDEX IF NOT EXISTS memory_mental_models_search ON memory.memory_mental_models USING gin (search_vector);
CREATE INDEX IF NOT EXISTS memory_mental_models_hnsw ON memory.memory_mental_models USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS memory_mental_models_cron ON memory.memory_mental_models (tenant_id, bank_id)
  WHERE coalesce(trigger ->> 'refresh_cron', '') <> '';
CREATE INDEX IF NOT EXISTS memory_mental_models_full_cron ON memory.memory_mental_models (tenant_id, bank_id)
  WHERE coalesce(trigger ->> 'full_refresh_cron', '') <> '';

CREATE TABLE IF NOT EXISTS memory.memory_mental_model_history (
  id bigint GENERATED BY DEFAULT AS IDENTITY,
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  mental_model_id text NOT NULL,
  content jsonb NOT NULL,
  produced_by jsonb,${VISIBILITY_COLUMNS},
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, bank_id, mental_model_id)
    REFERENCES memory.memory_mental_models (tenant_id, bank_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_mental_model_history_mm
  ON memory.memory_mental_model_history (tenant_id, bank_id, mental_model_id, changed_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS memory.memory_knowledge_nodes (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  id text NOT NULL,
  parent_id text,
  kind text NOT NULL CHECK (kind IN ('folder', 'page')),
  name text NOT NULL,
  mental_model_id text,
  sort_order integer NOT NULL DEFAULT 0,
  managed boolean NOT NULL DEFAULT false,${VISIBILITY_COLUMNS},
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, id),
  CONSTRAINT page_has_model CHECK ((kind = 'page') = (mental_model_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, bank_id) REFERENCES memory.memory_banks (tenant_id, bank_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bank_id, parent_id) REFERENCES memory.memory_knowledge_nodes (tenant_id, bank_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, bank_id, mental_model_id) REFERENCES memory.memory_mental_models (tenant_id, bank_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_knowledge_nodes_parent ON memory.memory_knowledge_nodes (tenant_id, bank_id, parent_id, sort_order);
CREATE UNIQUE INDEX IF NOT EXISTS memory_knowledge_nodes_page_name ON memory.memory_knowledge_nodes
  (tenant_id, bank_id, coalesce(parent_id, ''), lower(name)) WHERE kind = 'page';

CREATE TABLE IF NOT EXISTS memory.memory_directives (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL,
  content text NOT NULL,
  priority integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  tags text[] NOT NULL DEFAULT '{}',${VISIBILITY_COLUMNS},
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_id, id),
  UNIQUE (tenant_id, bank_id, name),
  FOREIGN KEY (tenant_id, bank_id) REFERENCES memory.memory_banks (tenant_id, bank_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_directives_active ON memory.memory_directives (tenant_id, bank_id, is_active);
CREATE INDEX IF NOT EXISTS memory_directives_tags ON memory.memory_directives USING gin (tags);

-- ── Operations and audit ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS memory.memory_operations (
  tenant_id text NOT NULL,
  bank_id text NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled')),
  payload jsonb,
  result_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  parent_id uuid,
  serialization_key text,
  retry_count integer NOT NULL DEFAULT 0,
  next_retry_at timestamptz,
  error_message text,
  claimed_at timestamptz,
  run_token uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (tenant_id, bank_id, id),
  UNIQUE (id),
  FOREIGN KEY (tenant_id, bank_id) REFERENCES memory.memory_banks (tenant_id, bank_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_operations_claim ON memory.memory_operations (tenant_id, bank_id, kind, created_at, id)
  WHERE status = 'pending' AND payload IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_operations_serial ON memory.memory_operations (tenant_id, bank_id, kind, serialization_key)
  WHERE serialization_key IS NOT NULL AND status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS memory_operations_due ON memory.memory_operations (status, next_retry_at);
CREATE INDEX IF NOT EXISTS memory_operations_listing ON memory.memory_operations (tenant_id, bank_id, created_at DESC);
CREATE INDEX IF NOT EXISTS memory_operations_parent ON memory.memory_operations (tenant_id, bank_id, parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_operations_retention ON memory.memory_operations (updated_at, id)
  WHERE status IN ('completed', 'failed', 'cancelled');

CREATE TABLE IF NOT EXISTS memory.memory_audit (
  tenant_id text NOT NULL,
  id uuid NOT NULL,
  action text NOT NULL,
  transport text NOT NULL,
  bank_id text,
  actor_user_id text,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  request jsonb,
  response jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS memory_audit_action ON memory.memory_audit (tenant_id, action, started_at DESC);
CREATE INDEX IF NOT EXISTS memory_audit_bank ON memory.memory_audit (tenant_id, bank_id, started_at DESC);
CREATE INDEX IF NOT EXISTS memory_audit_started ON memory.memory_audit (started_at);

-- ── Row-level security ─────────────────────────────────────────────────────

${policies}

-- ── Cross-tenant lookups (SECURITY DEFINER, narrow by design) ──────────────
-- These run as the migration owner and so see every tenant. Each returns ids
-- only — never content — so the only thing a caller learns is where work is.

-- run(id): the queue message carries only the operation id.
CREATE OR REPLACE FUNCTION memory.operation_scope(op_id uuid)
  RETURNS TABLE (tenant_id text, bank_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = memory, pg_temp AS
$$ SELECT o.tenant_id, o.bank_id FROM memory.memory_operations o WHERE o.id = op_id $$;

-- The queue sweep: due pending work nobody touched for a while (a lost
-- message), and processing work whose lease outlived its ceiling.
CREATE OR REPLACE FUNCTION memory.discover_stranded_operations(grace interval, stale interval, max_rows integer)
  RETURNS TABLE (tenant_id text, bank_id text, id uuid, kind text, status text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = memory, pg_temp AS
$$
  (SELECT o.tenant_id, o.bank_id, o.id, o.kind, o.status FROM memory.memory_operations o
    WHERE o.status = 'pending' AND o.payload IS NOT NULL
      AND (o.next_retry_at IS NULL OR o.next_retry_at <= now())
      AND o.updated_at < now() - grace
    ORDER BY o.created_at LIMIT max_rows)
  UNION ALL
  (SELECT o.tenant_id, o.bank_id, o.id, o.kind, o.status FROM memory.memory_operations o
    WHERE o.status = 'processing' AND o.claimed_at < now() - stale
    ORDER BY o.claimed_at LIMIT max_rows)
$$;

REVOKE ALL ON FUNCTION memory.operation_scope(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION memory.discover_stranded_operations(interval, interval, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.operation_scope(uuid) TO memory_rls;
GRANT EXECUTE ON FUNCTION memory.discover_stranded_operations(interval, interval, integer) TO memory_rls;

-- ── Grants ─────────────────────────────────────────────────────────────────

GRANT USAGE ON SCHEMA memory TO memory_rls;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA memory TO memory_rls;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA memory TO memory_rls;
GRANT EXECUTE ON FUNCTION memory.current_tenant(), memory.viewer_user_id(), memory.viewer_audiences(),
  memory.viewer_is_system(), memory.can_see(text, text, text) TO memory_rls;
`;
}
