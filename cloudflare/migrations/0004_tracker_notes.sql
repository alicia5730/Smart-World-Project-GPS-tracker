-- Aanvullende vrije opmerkingen per tracker; bestaande telemetrie en koppelingen blijven behouden.
ALTER TABLE trackers ADD COLUMN notes TEXT NOT NULL DEFAULT '';
