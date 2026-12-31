# CR11 daily ledger (manual only)

Build with `npm run build`. Supply `REORDER_DATABASE_URL` and `REORDER_CAS_DIR` explicitly to a trusted operator process. Opening Store applies pending migrations (PostgreSQL 17). No timer or HTTP admin route is installed.

```sh
node dist/daily-reorder-cli.js register "$STREAM_UUID" identity.json
node dist/daily-reorder-cli.js run "$RUN_UUID" identity.json 2027-01-01
```

The identity file contains `model` (exact artifact identifier) and `hashParams` (nonempty JSON object with the complete hash parameters). Only register streams whose provenance, CR11 schema and Hot50 pin have been independently verified. Registration is immutable. No automatic attribution of historical batches.

The date is the exclusive Beijing midnight cutoff; omitted means today. Preserve the explicit date, identity and run UUID for retries. One repeatable-read transaction holds the advisory lock through all pages. A failure rolls back the entire run; retry scans again, including any newly committed eligible keys. A committed UUID cannot be reused with a different identity or cutoff. Empty runs make no shards. Missing counts cover sequence 0 through the highest applied key. Unregistered or invalid records remain queryable and are rechecked next run.

Consume only `reorder_training` filtered by exact `identity_spec`. Sum `row_freq` and `edge_freq` JSON integer values across shards by `day_bjt`; edge keys are `low:high`. A later conflict excludes the affected shard without changing it. The first 4096 positions per (stream, CR11 session) are budgeted in application order; a frame crossing the cap is dropped whole because empty groups are not encoded. The current producer uses a chunk serial rather than a persistent request identity. Late arrivals after saturation do not evict earlier contributions. No text, credentials or additional raw payloads are copied into the ledger.
