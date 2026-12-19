-- Tokens made before 0.3 were also stored readable (0014) so Settings could
-- copy them again. Since then only the sha256 hash is kept and a token is
-- shown once, at creation. Empty what the old rows still hold: a database
-- dump or a SQL injection should not yield working credentials.
-- The column stays so an older daemon can still start against this schema.
-- Idempotent: safe to re-run.
UPDATE tokens SET plaintext = NULL WHERE plaintext IS NOT NULL;
