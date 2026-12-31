// SPDX-License-Identifier: MPL-2.0
import { sql } from "drizzle-orm";

export const dailyReorder = [
  sql`CREATE INDEX cr11_daily ON engram_cooccur_batches(received_at,stream_id,batch_seq)`,
  sql`CREATE TABLE reorder_conflicts (stream_id uuid, batch_seq bigint, PRIMARY KEY(stream_id,batch_seq))`,
  sql`CREATE TABLE reorder_streams (
    stream_id uuid PRIMARY KEY, model text NOT NULL CHECK(length(model)>0),
    hash_params jsonb NOT NULL CHECK(jsonb_typeof(hash_params)='object' AND hash_params<>'{}'),
    mask_pin text NOT NULL CHECK(mask_pin ~ '^[0-9a-f]{64}$'), schema_version text NOT NULL,
    registered_at timestamptz NOT NULL DEFAULT now())`,
  sql`CREATE TABLE reorder_runs (
    run_id uuid PRIMARY KEY, cutoff_bjt timestamptz NOT NULL, identity_spec jsonb NOT NULL,
    state text NOT NULL CHECK(state IN ('running','complete','empty')),
    started_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
    batches bigint NOT NULL DEFAULT 0, frames bigint NOT NULL DEFAULT 0,
    quarantined bigint NOT NULL DEFAULT 0, clipped_positions bigint NOT NULL DEFAULT 0)`,
  sql`CREATE TABLE reorder_applied (stream_id uuid NOT NULL, batch_seq bigint NOT NULL,
    run_id uuid NOT NULL REFERENCES reorder_runs, PRIMARY KEY(stream_id,batch_seq))`,
  sql`CREATE TABLE reorder_alerts (run_id uuid REFERENCES reorder_runs, stream_id uuid,
    batch_seq bigint, reason text NOT NULL, PRIMARY KEY(run_id,stream_id,batch_seq))`,
  sql`CREATE TABLE reorder_watermarks (run_id uuid REFERENCES reorder_runs, stream_id uuid,
    high_seq bigint NOT NULL, missing numeric NOT NULL, PRIMARY KEY(run_id,stream_id))`,
  sql`CREATE TABLE reorder_sessions (stream_id uuid NOT NULL, session_id bigint NOT NULL,
    positions integer NOT NULL CHECK(positions BETWEEN 0 AND 4096), PRIMARY KEY(stream_id,session_id))`,
  sql`CREATE TABLE reorder_shards (run_id uuid NOT NULL REFERENCES reorder_runs,
    day_bjt date NOT NULL, stream_id uuid NOT NULL, batch_seq bigint NOT NULL,
    row_freq jsonb NOT NULL, edge_freq jsonb NOT NULL,
    PRIMARY KEY(stream_id,batch_seq), FOREIGN KEY(stream_id,batch_seq) REFERENCES reorder_applied)`,
  sql`CREATE INDEX reorder_shard_day ON reorder_shards(day_bjt,run_id)`,
  sql`CREATE VIEW reorder_training AS SELECT s.*,r.identity_spec FROM reorder_shards s
    JOIN reorder_runs r USING(run_id) LEFT JOIN reorder_conflicts c USING(stream_id,batch_seq)
    WHERE r.state='complete' AND c.stream_id IS NULL`,
  sql`CREATE FUNCTION reorder_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'immutable reorder record'; END $$`,
  ...["reorder_shards","reorder_applied","reorder_streams"].map(table => sql`CREATE TRIGGER immutable
    BEFORE UPDATE OR DELETE ON ${sql.identifier(table)} FOR EACH ROW EXECUTE FUNCTION reorder_immutable()`),
];
