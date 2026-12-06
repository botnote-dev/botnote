-- The person approving a device authorization names the token (BOT-274).
-- botnote does not derive a name from the client or the machine: those two
-- stay on the request only so the approver can judge it. The name waits here
-- between approval and the poll that creates the token.
ALTER TABLE device_authorizations ADD COLUMN IF NOT EXISTS token_name text;
