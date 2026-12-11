import type express from "express";
import type { Pool } from "pg";
import { coordinatorCoversStudentSql } from "../auth/grants";
import { currentScope, traineeInScope } from "../auth/scope";
import { sameId } from "../services/ids";

type Role = "student" | "supervisor" | "coordinator" | "director" | "admin";
type Authed = express.Request & { auth?: { role: Role; id: string } };

type Dependencies = {
  pool: Pool;
  requireRole: (roles: Role[]) => express.RequestHandler;
};

/** Compute age in whole years from a YYYY-MM-DD birthdate string (timezone-safe). */
export function computeAgeFromDateOfBirth(dob: string | null | undefined, todayIso?: string): number | null {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
  const [by, bm, bd] = dob.split("-").map(Number);
  const now = todayIso && /^\d{4}-\d{2}-\d{2}$/.test(todayIso)
    ? todayIso.split("-").map(Number)
    : (() => {
        const d = new Date();
        return [d.getFullYear(), d.getMonth() + 1, d.getDate()];
      })();
  const [ny, nm, nd] = now;
  let age = ny - by;
  if (nm < bm || (nm === bm && nd < bd)) age -= 1;
  return age >= 0 && age <= 120 ? age : null;
}

/** Compose display full name from structured name parts, falling back to legacy name. */
export function composeFullName(parts: {
  first_name?: string | null;
  middle_name?: string | null;
  last_name?: string | null;
  suffix?: string | null;
  name?: string | null;
}): string {
  const first = (parts.first_name ?? "").trim();
  const middle = (parts.middle_name ?? "").trim();
  const last = (parts.last_name ?? "").trim();
  const suffix = (parts.suffix ?? "").trim();
  if (!first && !last) return (parts.name ?? "").trim();
  return [first, middle, last, suffix].filter(Boolean).join(" ");
}

/** Compose a clean single-line Philippine address from structured PSU portal address parts. */
export function composePhilippineAddress(parts: {
  street?: string | null;
  barangay?: string | null;
  city?: string | null;
  province?: string | null;
  zip?: string | null;
  region?: string | null;
  fallback?: string | null;
}): string {
  const line = [parts.street, parts.barangay, parts.city, parts.province]
    .map((v) => (v ?? "").trim())
    .filter(Boolean)
    .join(", ");
  const zip = (parts.zip ?? "").trim();
  if (line) return zip ? `${line} ${zip}` : line;
  return (parts.fallback ?? "").trim();
}

const REQUIRED_PROFILE_FIELDS: Array<{ key: string; label: string }> = [
  { key: "first_name", label: "First name" },
  { key: "last_name", label: "Last name" },
  { key: "date_of_birth", label: "Date of birth" },
  { key: "sex", label: "Sex" },
  { key: "civil_status", label: "Civil status" },
  { key: "phone", label: "Contact number" },
  { key: "current_address", label: "Current address" },
  { key: "home_address", label: "Home address" },
  { key: "guardian_name", label: "Parent or guardian name" },
];

/**
 * Unified canonical form-prefill endpoint for all student/trainee fill-out forms
 * (FM-AA-INT-01, 02, 03, 15, 17, 18, 19, 20, DTR, Narrative, and Official .docx/.pdf templates).
 *
 * Strictly separates:
 * - profile: student's own life data (locked in forms; edited in Student Account Settings)
 * - academics & placement & contacts: system/public records (locked in forms; respects show_mobile)
 */
export function registerFormPrefillRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireRole } = deps;

  app.get(
    "/api/students/:studentId/form-prefill",
    requireRole(["student", "coordinator", "director"]),
    async (req, res) => {
      try {
        const auth = (req as Authed).auth!;
        const studentId = String(req.params.studentId);

        if (auth.role === "student") {
          if (!sameId(auth.id, studentId)) {
            return res.status(403).json({ message: "You can only access your own form details." });
          }
        } else {
          const allowed = await traineeInScope(pool, currentScope(), studentId);
          if (!allowed) {
            return res.status(404).json({ message: "Student not found." });
          }
        }

        const studentRes = await pool.query(
          `
          SELECT
            s.student_id, s.email, s.name,
            s.first_name, s.middle_name, s.last_name, s.suffix,
            s.student_batch, s.student_class, s.province_origin, s.nationality, s.religion,
            TO_CHAR(s.date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
            s.place_of_birth, s.sex, s.civil_status, s.birth_order, s.lrn, s.mother_tongue,
            s.phone, s.home_phone,
            s.address_region, s.address_province, s.address_city, s.address_zip, s.address_barangay, s.address_street,
            s.current_address, s.home_address,
            s.guardian_name, s.guardian_phone, s.guardian_relationship, s.guardian_job,
            s.guardian_address_region, s.guardian_address_province, s.guardian_address_city,
            s.guardian_address_zip, s.guardian_address_barangay, s.guardian_address_street,
            s.emergency_contact_name, s.emergency_contact_phone, s.emergency_contact_address,
            s.financial_source,
            s.sss_number, s.pagibig_number,
            s.program, s.required_hours, s.company, s.company_id, s.supervisor_id,
            s.campus_id, s.block_id, s.term_id,
            ca.name AS campus_name,
            col.name AS college_name, col.short_name AS college_short,
            COALESCE(p.formal_name, p.name, s.program) AS course,
            p.short_code AS program_code,
            m.name AS major,
            b.year_level, b.section,
            t.name AS term_name,
            TO_CHAR(t.start_date, 'YYYY-MM-DD') AS term_start,
            TO_CHAR(t.end_date, 'YYYY-MM-DD') AS term_end
          FROM students s
          LEFT JOIN campuses ca ON ca.id = s.campus_id
          LEFT JOIN programs p ON p.id = s.program_id
          LEFT JOIN colleges col ON col.id = p.college_id
          LEFT JOIN majors m ON m.id = s.major_id
          LEFT JOIN blocks b ON b.id = s.block_id
          LEFT JOIN terms t ON t.id = s.term_id
          WHERE s.student_id::text = $1::text
          `,
          [studentId]
        );

        const s = studentRes.rows[0];
        if (!s) {
          return res.status(404).json({ message: "Student not found." });
        }

        // Open deployment + public company/branch/department details
        const placementRes = await pool.query(
          `
          SELECT
            COALESCE(c.name, s.company, '') AS company_name,
            COALESCE(NULLIF(TRIM(br.address), ''), NULLIF(TRIM(c.address), ''), '') AS company_address,
            COALESCE(NULLIF(TRIM(br.municipality), ''), NULLIF(TRIM(c.municipality), ''), '') AS municipality,
            COALESCE(NULLIF(TRIM(br.province), ''), NULLIF(TRIM(c.province), ''), '') AS province,
            COALESCE(NULLIF(TRIM(c.contact_person), ''), '') AS company_head,
            COALESCE(NULLIF(TRIM(c.contact_phone), ''), NULLIF(TRIM(c.contact_email), ''), '') AS company_contact,
            COALESCE(NULLIF(TRIM(c.contact_email), ''), '') AS company_email,
            CASE WHEN dep.is_unassigned THEN '' ELSE COALESCE(dep.name, '') END AS department_name,
            TO_CHAR(d.start_date, 'YYYY-MM-DD') AS start_date,
            TO_CHAR(d.end_date, 'YYYY-MM-DD') AS end_date,
            COALESCE(d.required_hours, s.required_hours) AS required_hours,
            COALESCE(d.role_task, '') AS job_description,
            COALESCE(d.work_arrangement, '') AS work_arrangement,
            COALESCE(d.supervisor_id, s.supervisor_id) AS effective_supervisor_id
          FROM students s
          LEFT JOIN deployments d
            ON d.student_id::text = s.student_id::text AND d.end_date IS NULL
          LEFT JOIN companies c
            ON c.id = COALESCE(d.company_id, s.company_id)
          LEFT JOIN branches br
            ON br.id = d.branch_id
          LEFT JOIN departments dep
            ON dep.id = d.department_id
          WHERE s.student_id::text = $1::text
          LIMIT 1
          `,
          [studentId]
        );
        const pl = placementRes.rows[0] ?? {};

        const effectiveSupervisorId = pl.effective_supervisor_id ?? s.supervisor_id ?? null;

        // Public contact details for Supervisor, Subject Instructor, Coordinator, Director, Institution
        const [supRes, instRes, coordRes, dirRes, instProfileRes] = await Promise.all([
          effectiveSupervisorId
            ? pool.query(
                `SELECT supervisor_id, name, job_title, email, work_phone, contact_hours,
                        COALESCE(supervisor_department_name(supervisors), '') AS department,
                        CASE WHEN show_mobile THEN mobile_number ELSE NULL END AS mobile
                 FROM supervisors
                 WHERE supervisor_id::text = $1::text AND COALESCE(is_active, TRUE) = TRUE`,
                [effectiveSupervisorId]
              )
            : Promise.resolve({ rows: [] }),
          s.block_id
            ? pool.query(
                `SELECT c.coordinator_id, c.name, c.email, c.position, isec.subject_code
                 FROM instructor_sections isec
                 JOIN coordinators c ON c.coordinator_id = isec.account_id
                 WHERE isec.block_id = $1
                   AND ($2::int IS NULL OR isec.term_id = $2::int)
                   AND COALESCE(c.is_active, TRUE) = TRUE
                 ORDER BY isec.assigned_at ASC NULLS LAST, c.coordinator_id ASC
                 LIMIT 1`,
                [s.block_id, s.term_id ?? null]
              )
            : Promise.resolve({ rows: [] }),
          pool.query(
            `SELECT c.coordinator_id, c.name, c.email, c.department, c.position, c.office_hours,
                    CASE WHEN c.show_mobile THEN c.mobile_number ELSE NULL END AS mobile
             FROM coordinators c
             WHERE COALESCE(c.is_active, TRUE) = TRUE
               AND ${coordinatorCoversStudentSql("c.coordinator_id", "$1")}
             ORDER BY (c.coordinator_id::text = (
                        SELECT coordinator_id::text FROM students WHERE student_id = $1
                      )) DESC NULLS LAST,
                      c.created_at ASC NULLS LAST, c.coordinator_id ASC
             LIMIT 1`,
            [studentId]
          ),
          pool.query(
            `SELECT director_id, name, position, department, email
             FROM directors
             WHERE COALESCE(is_active, TRUE) = TRUE
             ORDER BY director_id ASC
             LIMIT 1`
          ),
          pool.query(
            `SELECT republic_line, university_name, campus_name, locality_line
             FROM institution_profile WHERE id = 1`
          ),
        ]);

        const sup = supRes.rows[0] ?? null;
        const inst = instRes.rows[0] ?? null;
        const coord = coordRes.rows[0] ?? null;
        const dir = dirRes.rows[0] ?? null;
        const institution = instProfileRes.rows[0] ?? null;

        const age = computeAgeFromDateOfBirth(s.date_of_birth);
        const fullName = composeFullName(s);
        const yearSection =
          s.year_level && s.section
            ? `${s.year_level}${s.section}`
            : s.section
              ? String(s.section)
              : "";
        const blockLabel =
          s.program_code && yearSection
            ? `${s.program_code} ${yearSection}`
            : yearSection;

        // Compose company address fallback with municipality/province if address alone is empty
        const companyAddress =
          pl.company_address ||
          [pl.municipality, pl.province].filter(Boolean).join(", ");

        const resolvedCurrentAddress = composePhilippineAddress({
          street: s.address_street,
          barangay: s.address_barangay,
          city: s.address_city,
          province: s.address_province,
          zip: s.address_zip,
          region: s.address_region,
          fallback: s.current_address,
        });
        const resolvedHomeAddress =
          composePhilippineAddress({
            street: s.guardian_address_street,
            barangay: s.guardian_address_barangay,
            city: s.guardian_address_city,
            province: s.guardian_address_province,
            zip: s.guardian_address_zip,
            region: s.guardian_address_region,
            fallback: s.home_address,
          }) || resolvedCurrentAddress;

        const profile = {
          student_id: s.student_id,
          first_name: s.first_name ?? "",
          middle_name: s.middle_name ?? "",
          last_name: s.last_name ?? "",
          suffix: s.suffix ?? "",
          full_name: fullName,
          student_batch: s.student_batch ?? "",
          student_class: s.student_class ?? "",
          province_origin: s.province_origin ?? "",
          nationality: s.nationality ?? "",
          religion: s.religion ?? "",
          date_of_birth: s.date_of_birth ?? "",
          place_of_birth: s.place_of_birth ?? "",
          age: age !== null ? String(age) : "",
          sex: s.sex ?? "",
          civil_status: s.civil_status ?? "",
          birth_order: s.birth_order ?? "",
          lrn: s.lrn ?? "",
          mother_tongue: s.mother_tongue ?? "",
          phone: s.phone ?? "",
          home_phone: s.home_phone ?? "",
          email: s.email ?? "",
          current_address: resolvedCurrentAddress,
          home_address: resolvedHomeAddress,
          guardian_name: s.guardian_name || s.emergency_contact_name || "",
          guardian_phone: s.guardian_phone ?? "",
          guardian_relationship: s.guardian_relationship ?? "",
          guardian_job: s.guardian_job ?? "",
          emergency_contact_name: s.emergency_contact_name ?? "",
          emergency_contact_phone: s.emergency_contact_phone ?? "",
          emergency_contact_address: s.emergency_contact_address ?? "",
          financial_source: s.financial_source ?? "",
          sss_number: s.sss_number ?? "",
          pagibig_number: s.pagibig_number ?? "",
        };

        const missing_profile_fields = REQUIRED_PROFILE_FIELDS.filter(
          (f) => !String((profile as Record<string, string>)[f.key] ?? "").trim()
        );

        return res.json({
          profile,
          academics: {
            campus_name: s.campus_name || institution?.campus_name || "",
            college_name: s.college_name ?? "",
            college_short: s.college_short ?? "",
            course: s.course ?? "",
            program_code: s.program_code ?? "",
            major: s.major ?? "",
            year_section: blockLabel,
            year_level: s.year_level ?? null,
            section: s.section ?? "",
            required_hours: pl.required_hours ?? s.required_hours ?? null,
            term_name: s.term_name ?? "",
            term_start: s.term_start ?? "",
            term_end: s.term_end ?? "",
          },
          placement: {
            company_name: pl.company_name ?? s.company ?? "",
            company_address: companyAddress,
            company_head: pl.company_head ?? "",
            company_contact: pl.company_contact ?? "",
            company_email: pl.company_email ?? "",
            department_name: pl.department_name || sup?.department || "",
            start_date: pl.start_date || s.term_start || "",
            end_date: pl.end_date || s.term_end || "",
            job_description: pl.job_description ?? "",
            work_arrangement: pl.work_arrangement ?? "",
          },
          contacts: {
            supervisor: sup
              ? {
                  id: sup.supervisor_id,
                  name: sup.name,
                  job_title: sup.job_title ?? "",
                  department: sup.department ?? "",
                  email: sup.email ?? "",
                  work_phone: sup.work_phone ?? "",
                  mobile: sup.mobile ?? null,
                }
              : null,
            instructor: inst
              ? {
                  id: inst.coordinator_id,
                  name: inst.name,
                  email: inst.email ?? "",
                  position: inst.position ?? "",
                  subject_code: inst.subject_code ?? "",
                }
              : null,
            coordinator: coord
              ? {
                  id: coord.coordinator_id,
                  name: coord.name,
                  email: coord.email ?? "",
                  position: coord.position ?? "",
                  department: coord.department ?? "",
                  mobile: coord.mobile ?? null,
                }
              : null,
            director: dir
              ? {
                  id: dir.director_id,
                  name: dir.name,
                  position: dir.position ?? "",
                  department: dir.department ?? "",
                }
              : null,
          },
          institution: institution ?? null,
          missing_profile_fields,
        });
      } catch (error) {
        console.error("GET STUDENT FORM PREFILL ERROR:", error);
        return res.status(500).json({ message: "Failed to load form details." });
      }
    }
  );
}
