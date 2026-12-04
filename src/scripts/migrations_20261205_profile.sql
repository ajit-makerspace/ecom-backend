-- Customer profile: GST numbers & addresses (2026-12-05)
-- Idempotent; applied at server start by src/services/profileSchema.js.
--
-- user_gst_numbers was created by migrations_20261123.sql with
-- `legal_name VARCHAR(200) NOT NULL`, but every writer uses
-- `legal_business_name`, so every GST save failed with a NOT NULL violation.
-- legal_business_name is the column the app uses; legal_name is kept in sync
-- for anything that may still read it.

ALTER TABLE user_gst_numbers ADD COLUMN IF NOT EXISTS legal_business_name VARCHAR(255);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'user_gst_numbers' AND column_name = 'legal_name'
  ) THEN
    ALTER TABLE user_gst_numbers ALTER COLUMN legal_name DROP NOT NULL;
    UPDATE user_gst_numbers SET legal_business_name = legal_name
      WHERE legal_business_name IS NULL AND legal_name IS NOT NULL;
    UPDATE user_gst_numbers SET legal_name = LEFT(legal_business_name, 200)
      WHERE legal_name IS NULL AND legal_business_name IS NOT NULL;

    CREATE OR REPLACE FUNCTION sync_user_gst_legal_name() RETURNS trigger AS $f$
    BEGIN
      NEW.legal_name := LEFT(COALESCE(NEW.legal_business_name, NEW.legal_name), 200);
      NEW.legal_business_name := COALESCE(NEW.legal_business_name, NEW.legal_name);
      RETURN NEW;
    END;
    $f$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_sync_user_gst_legal_name ON user_gst_numbers;
    CREATE TRIGGER trg_sync_user_gst_legal_name
      BEFORE INSERT OR UPDATE ON user_gst_numbers
      FOR EACH ROW EXECUTE PROCEDURE sync_user_gst_legal_name(); -- PROCEDURE: also works on PostgreSQL < 11
  END IF;
END $$;

ALTER TABLE user_gst_numbers ADD COLUMN IF NOT EXISTS billing_address_id INTEGER;
ALTER TABLE user_gst_numbers ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE user_gst_numbers ADD COLUMN IF NOT EXISTS status SMALLINT NOT NULL DEFAULT 1;
