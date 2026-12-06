-- Undoes 099_profiles.sql: the supervisor profile columns and the company's
-- accreditation, place, allowance, safety and hours fields. Nothing else.
-- (can_sign's backfill goes with the column.)

ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_accreditation_dates_check;
ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_accreditation_status_check;
ALTER TABLE companies
  DROP COLUMN IF EXISTS working_hours,
  DROP COLUMN IF EXISTS safety_notes,
  DROP COLUMN IF EXISTS allowances,
  DROP COLUMN IF EXISTS province,
  DROP COLUMN IF EXISTS municipality,
  DROP COLUMN IF EXISTS accreditation_expires,
  DROP COLUMN IF EXISTS accredited_on,
  DROP COLUMN IF EXISTS accreditation_status;

ALTER TABLE supervisors DROP CONSTRAINT IF EXISTS supervisors_years_in_company_check;
ALTER TABLE supervisors DROP CONSTRAINT IF EXISTS supervisors_max_trainees_check;
ALTER TABLE supervisors DROP CONSTRAINT IF EXISTS supervisors_work_arrangement_check;
ALTER TABLE supervisors DROP CONSTRAINT IF EXISTS supervisors_verification_status_check;
ALTER TABLE supervisors
  DROP COLUMN IF EXISTS verified_at,
  DROP COLUMN IF EXISTS verified_by,
  DROP COLUMN IF EXISTS verification_status,
  DROP COLUMN IF EXISTS moa_reference,
  DROP COLUMN IF EXISTS orientation_on,
  DROP COLUMN IF EXISTS valid_id_checked_on,
  DROP COLUMN IF EXISTS authority_ref,
  DROP COLUMN IF EXISTS can_sign,
  DROP COLUMN IF EXISTS privacy_consent_version,
  DROP COLUMN IF EXISTS privacy_consent_at,
  DROP COLUMN IF EXISTS esignature_path,
  DROP COLUMN IF EXISTS work_arrangement,
  DROP COLUMN IF EXISTS site_visit_availability,
  DROP COLUMN IF EXISTS schedule,
  DROP COLUMN IF EXISTS max_trainees,
  DROP COLUMN IF EXISTS expertise,
  DROP COLUMN IF EXISTS prc_license,
  DROP COLUMN IF EXISTS employment_status,
  DROP COLUMN IF EXISTS years_in_company,
  DROP COLUMN IF EXISTS employee_id;
