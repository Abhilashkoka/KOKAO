-- UAE support: the market a workspace operates in (ISO alpha-2, e.g. IN, AE)
-- and how it was set. Additive; safe to run more than once. Existing
-- workspaces keep NULL, which the app treats as India.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS country text;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS country_source text;
