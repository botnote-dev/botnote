-- How a person orders projects in the web UI (BOT-430). It belongs to the
-- person, not to the project: two members can order shared projects differently.
-- Expand-only: older code ignores both columns.
ALTER TABLE users ADD COLUMN IF NOT EXISTS project_sort text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS project_order uuid[] NOT NULL DEFAULT '{}';
