-- An idempotency key is a retry marker for the person (or their agent) who
-- made the write. The workspace-wide unique index let one member's key block
-- another's: a second person using the same key hit a unique violation on a
-- row they could not see. Scope the index to the author. Rows without an
-- author (an instance with no accounts, background jobs) share one slot.
--
-- Every existing row satisfies the new index, because the old one was
-- stricter, so the new index is built before the old one is dropped and the
-- table is never without a guard.
-- Idempotent: safe to re-run.
CREATE UNIQUE INDEX IF NOT EXISTS entities_ws_author_idem_unique
  ON entities (
    workspace_id,
    COALESCE(author_user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    idempotency_key
  )
  WHERE idempotency_key IS NOT NULL;

DROP INDEX IF EXISTS entities_ws_idem_unique;
