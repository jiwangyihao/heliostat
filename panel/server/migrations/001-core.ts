// SPDX-License-Identifier: MPL-2.0
import { sql } from "drizzle-orm";

// One statement per execute: both node-postgres and PGlite use this migration.
export const core = [
  sql`CREATE TABLE panel_samples (
    sampled_at timestamptz NOT NULL, seq bigint GENERATED ALWAYS AS IDENTITY,
    kind text NOT NULL CHECK (kind IN ('runtime', 'experts')),
    payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
    PRIMARY KEY (sampled_at, seq)
  ) PARTITION BY RANGE (sampled_at)`,
  sql`CREATE INDEX ON panel_samples (kind, sampled_at DESC, seq DESC)`,
  sql`CREATE INDEX ON panel_samples USING gin (payload)`,
  sql`CREATE TABLE panel_plugins (
    id text PRIMARY KEY, enabled boolean NOT NULL DEFAULT false,
    version integer NOT NULL DEFAULT 0,
    state jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(state) = 'object')
  )`,
  sql`CREATE INDEX ON panel_plugins USING gin (state)`,
  sql`CREATE TABLE panel_objects (
    sha text PRIMARY KEY CHECK (sha ~ '^[a-f0-9]{64}$'),
    size bigint NOT NULL CHECK (size >= 0), created_at timestamptz NOT NULL DEFAULT now()
  )`,
  sql`CREATE TABLE panel_aliases (
    name text PRIMARY KEY, sha text NOT NULL REFERENCES panel_objects(sha)
  )`,
];

export function monthlyPartition(date: Date) {
  const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  const name = "panel_samples_" + first.toISOString().slice(0, 7).replace("-", "_");
  // DDL cannot use bound parameters. Both bounds are UTC ISO dates generated here.
  return { name, ddl: sql`CREATE TABLE IF NOT EXISTS ${sql.identifier(name)}
    PARTITION OF panel_samples FOR VALUES FROM (${sql.raw(`'${first.toISOString()}'`)})
    TO (${sql.raw(`'${next.toISOString()}'`)})` };
}
