// SPDX-License-Identifier: MPL-2.0
import { sql } from "drizzle-orm";

export const usage = [
  sql`CREATE TABLE usage_coverage AS SELECT (extract(epoch FROM now())*1000)::bigint AS started`,
  // Revocation deletes api_keys. Keep its numeric identity, never a credential or request body.
  sql`CREATE TABLE usage_events (
    owner integer NOT NULL REFERENCES users(id), key_id integer,
    channel text NOT NULL CHECK (channel IN ('web', 'api')),
    model text NOT NULL, ok boolean NOT NULL,
    input bigint CHECK (input >= 0), output bigint CHECK (output >= 0),
    reasoning bigint CHECK (reasoning >= 0), cached bigint CHECK (cached >= 0),
    duration_ms bigint NOT NULL CHECK (duration_ms >= 0),
    at_ms bigint NOT NULL CHECK (at_ms >= 0)
  )`,
  sql`CREATE INDEX ON usage_events (owner, at_ms DESC)`,
  sql`CREATE INDEX ON usage_events (at_ms DESC)`,
];
