-- Student account life data (aligned with PSU Student Master File Maintenance)
-- for auto-prefilled, locked Pre-OJT and trainee portal forms.

ALTER TABLE students
  -- Structured Name
  ADD COLUMN IF NOT EXISTS first_name VARCHAR(80),
  ADD COLUMN IF NOT EXISTS middle_name VARCHAR(80),
  ADD COLUMN IF NOT EXISTS last_name VARCHAR(80),
  ADD COLUMN IF NOT EXISTS suffix VARCHAR(20),

  -- Personal Data (PSU Student Master File)
  ADD COLUMN IF NOT EXISTS student_batch VARCHAR(20),
  ADD COLUMN IF NOT EXISTS student_class VARCHAR(40),
  ADD COLUMN IF NOT EXISTS province_origin VARCHAR(100),
  ADD COLUMN IF NOT EXISTS nationality VARCHAR(80),
  ADD COLUMN IF NOT EXISTS religion VARCHAR(100),
  ADD COLUMN IF NOT EXISTS date_of_birth DATE,
  ADD COLUMN IF NOT EXISTS place_of_birth VARCHAR(150),
  ADD COLUMN IF NOT EXISTS civil_status VARCHAR(30)
    CHECK (civil_status IS NULL OR civil_status IN ('single', 'married', 'widowed', 'separated')),
  ADD COLUMN IF NOT EXISTS birth_order VARCHAR(30),
  ADD COLUMN IF NOT EXISTS lrn VARCHAR(30),
  ADD COLUMN IF NOT EXISTS mother_tongue VARCHAR(80),

  -- Contact & Structured Philippine Address (Current Address)
  ADD COLUMN IF NOT EXISTS address_region VARCHAR(80),
  ADD COLUMN IF NOT EXISTS address_province VARCHAR(100),
  ADD COLUMN IF NOT EXISTS address_city VARCHAR(100),
  ADD COLUMN IF NOT EXISTS address_zip VARCHAR(15),
  ADD COLUMN IF NOT EXISTS address_barangay VARCHAR(100),
  ADD COLUMN IF NOT EXISTS address_street VARCHAR(200),
  ADD COLUMN IF NOT EXISTS current_address TEXT,
  ADD COLUMN IF NOT EXISTS home_address TEXT,
  ADD COLUMN IF NOT EXISTS home_phone VARCHAR(30),

  -- Guardian Information
  ADD COLUMN IF NOT EXISTS guardian_name VARCHAR(150),
  ADD COLUMN IF NOT EXISTS guardian_phone VARCHAR(30),
  ADD COLUMN IF NOT EXISTS guardian_relationship VARCHAR(60),
  ADD COLUMN IF NOT EXISTS guardian_job VARCHAR(120),
  ADD COLUMN IF NOT EXISTS guardian_address_region VARCHAR(80),
  ADD COLUMN IF NOT EXISTS guardian_address_province VARCHAR(100),
  ADD COLUMN IF NOT EXISTS guardian_address_city VARCHAR(100),
  ADD COLUMN IF NOT EXISTS guardian_address_zip VARCHAR(15),
  ADD COLUMN IF NOT EXISTS guardian_address_barangay VARCHAR(100),
  ADD COLUMN IF NOT EXISTS guardian_address_street VARCHAR(200),

  -- Emergency Contact Address & Other Information
  ADD COLUMN IF NOT EXISTS emergency_contact_address TEXT,
  ADD COLUMN IF NOT EXISTS financial_source VARCHAR(100);

-- Backfill structured name parts from legacy single-string `name` where not yet populated
UPDATE students
SET
  first_name = CASE
    WHEN array_length(regexp_split_to_array(TRIM(name), '\s+'), 1) = 1 THEN TRIM(name)
    ELSE array_to_string(
      (regexp_split_to_array(TRIM(name), '\s+'))[1 : array_length(regexp_split_to_array(TRIM(name), '\s+'), 1) - 1],
      ' '
    )
  END,
  last_name = CASE
    WHEN array_length(regexp_split_to_array(TRIM(name), '\s+'), 1) = 1 THEN NULL
    ELSE (regexp_split_to_array(TRIM(name), '\s+'))[array_length(regexp_split_to_array(TRIM(name), '\s+'), 1)]
  END
WHERE first_name IS NULL
  AND last_name IS NULL
  AND name IS NOT NULL
  AND TRIM(name) <> '';

-- Backfill guardian_name from emergency_contact_name where not yet populated
UPDATE students
SET guardian_name = TRIM(emergency_contact_name)
WHERE guardian_name IS NULL
  AND emergency_contact_name IS NOT NULL
  AND TRIM(emergency_contact_name) <> '';
