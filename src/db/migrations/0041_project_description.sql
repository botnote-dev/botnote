-- A project carries a one-line description instead of an AGENTS.md blob.
-- Conventions agents must read belong in pinned notes. agents_md stays in the
-- table so the previous release keeps working on this schema; nothing reads it.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';

-- A single short line of AGENTS.md was a description in all but name.
UPDATE projects
   SET description = btrim(agents_md)
 WHERE description = ''
   AND btrim(agents_md) <> ''
   AND position(E'\n' IN btrim(agents_md)) = 0
   AND length(btrim(agents_md)) <= 300;
