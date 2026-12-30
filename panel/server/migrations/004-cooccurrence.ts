// SPDX-License-Identifier: MPL-2.0
import { sql } from "drizzle-orm";

export const cooccurrence = [
  sql`CREATE TABLE engram_cooccur_batches (
    stream_id uuid NOT NULL, batch_seq bigint NOT NULL CHECK (batch_seq >= 0),
    received_at timestamptz NOT NULL DEFAULT now(),
    frames integer NOT NULL, positions integer NOT NULL, cold_rows integer NOT NULL,
    payload bytea NOT NULL, PRIMARY KEY (stream_id, batch_seq)
  )`,
  sql`CREATE VIEW engram_cooccur_totals AS
    SELECT stream_id, count(*) AS batches, sum(frames) AS frames,
      sum(positions) AS positions, sum(cold_rows) AS cold_rows,
      max(batch_seq) AS last_seq, max(received_at) AS last_received
    FROM engram_cooccur_batches GROUP BY stream_id`
];
