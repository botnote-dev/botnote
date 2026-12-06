-- Device authorization (BOT-274): `botnote setup` on a machine without a
-- token asks for one, a signed-in person approves it in the browser, and the
-- CLI collects a new API token. Same shape as RFC 8628 / `gh auth login`.
--
-- Both codes are stored as sha256 only. device_code is the CLI's secret and
-- is returned once; user_code is the short code the person types or follows.
-- The API token itself is never stored here: it is created at the moment the
-- approved request is collected, so status moves
--   pending -> approved -> delivered     or     pending -> denied.

CREATE TABLE IF NOT EXISTS device_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code_hash text NOT NULL,
  user_code_hash text NOT NULL,
  client_name text NOT NULL,
  hostname text NOT NULL,
  requester_ip text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  -- Chosen by the person who approves; client and host only describe the request.
  token_name text,
  token_id uuid REFERENCES tokens(id) ON DELETE SET NULL,
  interval_seconds integer NOT NULL,
  last_polled_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS device_authorizations_device_code_idx
  ON device_authorizations (device_code_hash);
CREATE UNIQUE INDEX IF NOT EXISTS device_authorizations_user_code_idx
  ON device_authorizations (user_code_hash);
CREATE INDEX IF NOT EXISTS device_authorizations_expires_at_idx
  ON device_authorizations (expires_at);
