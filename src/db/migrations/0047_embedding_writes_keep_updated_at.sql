-- Writing or clearing an entity's embedding is index maintenance, not an edit:
-- it must not move the entity's updated_at. Before this, every vector the
-- worker stored (and every row of a full re-index) stamped "now" on the row,
-- so a rebuilt index reordered every recently-updated list and time decay.
--
-- An UPDATE whose only change is body_vec keeps updated_at; every other
-- UPDATE is stamped exactly as botnote_touch_updated_at (0032) does.
-- Expand-only: same trigger name, so 0033/0034 still disable it by name.
CREATE OR REPLACE FUNCTION botnote_touch_entity_updated_at() RETURNS trigger AS $$
BEGIN
  IF NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    RETURN NEW;
  END IF;
  IF NEW.body_vec IS DISTINCT FROM OLD.body_vec
     AND (to_jsonb(NEW) - 'body_vec' - 'body_tsv') = (to_jsonb(OLD) - 'body_vec' - 'body_tsv') THEN
    RETURN NEW;
  END IF;
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS entities_touch_updated_at ON entities;
CREATE TRIGGER entities_touch_updated_at
  BEFORE UPDATE ON entities
  FOR EACH ROW EXECUTE FUNCTION botnote_touch_entity_updated_at();
