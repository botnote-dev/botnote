-- Inbox notifications (BOT-263): one row per recipient and event group.
-- The row stores no title, excerpt or project key: those are joined at read
-- time through the visibility filter, so an item can never reveal a task its
-- recipient cannot see. Expand-only: older code ignores the table.

CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL
    DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES workspaces(id),
  recipient_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type text NOT NULL,
  entity_id uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  source_entity_id uuid REFERENCES entities(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_token_id uuid REFERENCES tokens(id) ON DELETE SET NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  event_count integer NOT NULL DEFAULT 1,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_event_at timestamptz NOT NULL DEFAULT now()
);

-- At most one unread row per recipient, task and type: later events of the
-- same kind are folded into it.
CREATE UNIQUE INDEX IF NOT EXISTS notifications_unread_unique
  ON notifications (recipient_user_id, entity_id, type)
  WHERE read_at IS NULL;

CREATE INDEX IF NOT EXISTS notifications_recipient_recent_idx
  ON notifications (recipient_user_id, last_event_at DESC);

CREATE INDEX IF NOT EXISTS notifications_entity_idx
  ON notifications (entity_id);
