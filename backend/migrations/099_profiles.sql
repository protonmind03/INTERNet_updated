-- Supervisor and company profiles (Plan B, Task 9, design B sections 4 and 8).
--
-- A supervisor's record grows from a name and an email into the profile the
-- forms need, in three classes (design B section 8):
--
--   Required                registration (name, email, company) and the
--                           privacy consent at first sign-in.
--   Optional-Deferred       position (job_title, already there), employee ID,
--                           years in the company, employment status, capacity,
--                           schedule, site-visit availability, work
--                           arrangement, expertise tags, PRC licence if any
--                           (free text), the e-signature specimen.
--   Coordinator-Verified    signing authority (can_sign, with the reference of
--                           the designation letter), that a valid ID was
--                           seen, the orientation date, the MOA reference,
--                           and the verification status itself.
--
-- What blocks what (services/profileCompleteness.ts): signing FM-13 needs
-- can_sign, a position and the e-signature specimen; certifying a DTR needs
-- can_sign; a suspended supervisor approves nothing.
--
-- Left out on purpose (design B section 8, "recommend dropping"): highest
-- educational attainment and years in the current position. The designation
-- letter and the valid ID are recorded as seen (a reference, a date), not as
-- uploaded files: nothing reads an image of either, and a copy of an ID card
-- is more personal data to keep than the check needs.
--
-- Existing supervisors keep the authority they had: can_sign starts TRUE for
-- every account that exists now (a coordinator revokes it on the record) and
-- FALSE for every account made after.
--
-- The company grows the fields the placement forms print: accreditation,
-- municipality and province, allowances, safety notes and working hours.

ALTER TABLE supervisors
  ADD COLUMN IF NOT EXISTS employee_id              VARCHAR(40),
  ADD COLUMN IF NOT EXISTS years_in_company         SMALLINT,
  ADD COLUMN IF NOT EXISTS employment_status        VARCHAR(40),
  ADD COLUMN IF NOT EXISTS prc_license              VARCHAR(120),
  ADD COLUMN IF NOT EXISTS expertise                TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS max_trainees             SMALLINT NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS schedule                 VARCHAR(200),
  ADD COLUMN IF NOT EXISTS site_visit_availability  VARCHAR(200),
  ADD COLUMN IF NOT EXISTS work_arrangement         VARCHAR(10),
  ADD COLUMN IF NOT EXISTS esignature_path          TEXT,
  ADD COLUMN IF NOT EXISTS privacy_consent_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS privacy_consent_version  TEXT,
  ADD COLUMN IF NOT EXISTS can_sign                 BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS authority_ref            VARCHAR(200),
  ADD COLUMN IF NOT EXISTS valid_id_checked_on      DATE,
  ADD COLUMN IF NOT EXISTS orientation_on           DATE,
  ADD COLUMN IF NOT EXISTS moa_reference            VARCHAR(120),
  ADD COLUMN IF NOT EXISTS verification_status      TEXT NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS verified_by              TEXT,
  ADD COLUMN IF NOT EXISTS verified_at              TIMESTAMPTZ;

-- Accounts that exist now could sign before; they still can.
UPDATE supervisors SET can_sign = TRUE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supervisors_verification_status_check') THEN
    ALTER TABLE supervisors ADD CONSTRAINT supervisors_verification_status_check
      CHECK (verification_status IN ('unverified', 'verified', 'suspended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supervisors_work_arrangement_check') THEN
    ALTER TABLE supervisors ADD CONSTRAINT supervisors_work_arrangement_check
      CHECK (work_arrangement IS NULL OR work_arrangement IN ('onsite', 'hybrid', 'remote'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supervisors_max_trainees_check') THEN
    ALTER TABLE supervisors ADD CONSTRAINT supervisors_max_trainees_check CHECK (max_trainees BETWEEN 1 AND 50);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supervisors_years_in_company_check') THEN
    ALTER TABLE supervisors ADD CONSTRAINT supervisors_years_in_company_check
      CHECK (years_in_company IS NULL OR years_in_company BETWEEN 0 AND 80);
  END IF;
END $$;

ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS accreditation_status   TEXT NOT NULL DEFAULT 'not_accredited',
  ADD COLUMN IF NOT EXISTS accredited_on          DATE,
  ADD COLUMN IF NOT EXISTS accreditation_expires  DATE,
  ADD COLUMN IF NOT EXISTS municipality           VARCHAR(120),
  ADD COLUMN IF NOT EXISTS province               VARCHAR(120),
  ADD COLUMN IF NOT EXISTS allowances             TEXT,
  ADD COLUMN IF NOT EXISTS safety_notes           TEXT,
  ADD COLUMN IF NOT EXISTS working_hours          VARCHAR(200);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'companies_accreditation_status_check') THEN
    ALTER TABLE companies ADD CONSTRAINT companies_accreditation_status_check
      CHECK (accreditation_status IN ('not_accredited', 'pending', 'accredited', 'lapsed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'companies_accreditation_dates_check') THEN
    ALTER TABLE companies ADD CONSTRAINT companies_accreditation_dates_check
      CHECK (accreditation_expires IS NULL OR accredited_on IS NULL OR accreditation_expires >= accredited_on);
  END IF;
END $$;
