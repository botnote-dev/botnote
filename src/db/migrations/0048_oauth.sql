-- OAuth for /mcp (BOT-356): the daemon is its own authorization server, so a
-- client such as claude.ai or ChatGPT is connected by signing in and
-- approving, with no API token to copy.
--
-- A connection is one row in `tokens` with kind 'oauth'. Authorship
-- (actor_token_id), the token list, revoking, and removing a member then work
-- for it exactly as for an API token. That row holds no secret: the access and
-- refresh tokens are rows in oauth_tokens, stored as sha256 only. Deleting the
-- `tokens` row ends the connection through the cascades below.

ALTER TABLE tokens ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'api';
ALTER TABLE tokens ALTER COLUMN token_hash DROP NOT NULL;

-- source 'dcr': the client registered itself (RFC 7591) and client_id was
-- generated here. source 'cimd': client_id is the URL of the client's metadata
-- document and the row caches it until expires_at.
-- requester_ip is only used to decide which unused client to drop when the
-- table is full.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id text NOT NULL,
  source text NOT NULL,
  client_name text NOT NULL,
  redirect_uris jsonb NOT NULL,
  client_uri text,
  requester_ip text,
  expires_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS oauth_clients_client_id_idx
  ON oauth_clients (client_id);
CREATE INDEX IF NOT EXISTS oauth_clients_created_idx
  ON oauth_clients (created_at);

-- client_id is the client's identifier, not a reference to oauth_clients: a
-- cached metadata document may be dropped while its connections live on.
CREATE TABLE IF NOT EXISTS oauth_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_id uuid NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  resource text NOT NULL,
  scope text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS oauth_grants_token_idx
  ON oauth_grants (token_id);
CREATE INDEX IF NOT EXISTS oauth_grants_client_idx
  ON oauth_grants (client_id);

-- kind is 'access' or 'refresh'. A refresh token is kept after it has been
-- exchanged (superseded_at), until it would have expired anyway: seeing it
-- again later is how a stolen one is noticed.
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id uuid NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind text NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  superseded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS oauth_tokens_token_hash_idx
  ON oauth_tokens (token_hash);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant_idx
  ON oauth_tokens (grant_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_expires_at_idx
  ON oauth_tokens (expires_at);

-- An authorization code, single use. client_name is copied from the client at
-- approval so the exchange can name the connection without looking it up.
-- grant_id records what the code was exchanged for, so that a second use of
-- the code can end that connection.
CREATE TABLE IF NOT EXISTS oauth_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash text NOT NULL,
  client_id text NOT NULL,
  client_name text NOT NULL,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  resource text NOT NULL,
  scope text NOT NULL,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  used_at timestamptz,
  grant_id uuid REFERENCES oauth_grants(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS oauth_codes_code_hash_idx
  ON oauth_codes (code_hash);
CREATE INDEX IF NOT EXISTS oauth_codes_expires_at_idx
  ON oauth_codes (expires_at);
