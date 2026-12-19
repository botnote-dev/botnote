-- Convert legacy 0-1 OKR key result scores to 0-100 integer percentages (idempotent).
UPDATE entities
SET metadata = jsonb_set(
  jsonb_set(
    metadata,
    '{score}',
    to_jsonb(ROUND(((metadata->>'score')::numeric) * 100)::int),
    true
  ),
  '{scoreScale}',
  '"percent"'::jsonb,
  true
)
WHERE kind = 'key_result'
  AND metadata ? 'score'
  AND jsonb_typeof(metadata->'score') = 'number'
  AND NOT (metadata ? 'scoreScale')
  AND (metadata->>'score')::numeric >= 0
  AND (metadata->>'score')::numeric <= 1;
