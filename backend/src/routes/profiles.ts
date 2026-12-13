/*
| Everyone's own profile, and a student's contact details.
|
| G-4: cut out of server.ts unchanged. server.ts calls registerProfileRoutes at
| the same point in its route order as before.
*/
import type { Express } from "express";
import type { ServerDeps, AuthedRequest } from "../server";
import { coordinatorCoversStudentSql, coordinatorCoversSupervisorSql } from "../auth/grants";
import { composeFullName, composePhilippineAddress, computeAgeFromDateOfBirth } from "./formPrefill";
import { profileView, readOwnProfile, saveOwnProfile } from "./supervisorProfile";
import { DepartmentError, holdingText, placeSupervisor } from "../services/departments";
import { sameId } from "../services/ids";

export function registerProfileRoutes(app: Express, deps: Pick<ServerDeps, "changeOwnPassword" | "hasActiveDirector" | "notificationList" | "pool" | "requireCoordinator" | "requireRole">): void {
  const { changeOwnPassword, hasActiveDirector, notificationList, pool, requireCoordinator, requireRole } = deps;

  /*
  |--------------------------------------------------------------------------
  | PROFILE MANAGEMENT (Feature 11) — self-service, any logged-in user
  |--------------------------------------------------------------------------
  |
  | This was completely missing — every "Profile" button across the app
  | pointed at a route that didn't exist. Students and supervisors can now
  | view and update their own name/email, and change their password.
  |
  */

  app.get(
    "/api/students/:studentId/profile",
    requireRole("student"),
    async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { studentId } = req.params;
      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({ message: "You can only view your own profile." });
      }

      const result = await pool.query(
        `
      SELECT s.student_id, s.email, s.name, s.program, s.company, s.supervisor_id,
        s.required_hours, s.is_active,
        s.phone, s.home_phone, s.emergency_contact_name, s.emergency_contact_phone, s.emergency_contact_address,
        -- Migration 078: optional, the student's own.
        s.sex, s.sss_number, s.pagibig_number,
        -- Migration 115: PSU Student Master File structured life data for pre-filled, locked forms.
        s.first_name, s.middle_name, s.last_name, s.suffix,
        s.student_batch, s.student_class, s.province_origin, s.nationality, s.religion,
        TO_CHAR(s.date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
        s.place_of_birth, s.civil_status, s.birth_order, s.lrn, s.mother_tongue,
        s.address_region, s.address_province, s.address_city, s.address_zip, s.address_barangay, s.address_street,
        s.current_address, s.home_address,
        s.guardian_name, s.guardian_phone, s.guardian_relationship, s.guardian_job,
        s.guardian_address_region, s.guardian_address_province, s.guardian_address_city,
        s.guardian_address_zip, s.guardian_address_barangay, s.guardian_address_street,
        s.financial_source,
        b.year_level, b.section,
        -- PSU redesign (migration 071): the program's or major's organisation mark for Profile.
        p.short_code AS program_code, m.name AS major,
        COALESCE(m.mark_key, p.mark_key) AS org_mark_key,
        CASE WHEN m.mark_key IS NOT NULL THEN m.org_name ELSE p.org_name END AS org_name,
        c.short_name AS college_short, c.mark_key AS college_mark_key
      FROM students s
      LEFT JOIN programs p ON p.id = s.program_id
      LEFT JOIN majors m ON m.id = s.major_id
      LEFT JOIN colleges c ON c.id = p.college_id
      LEFT JOIN blocks b ON b.id = s.block_id
      WHERE s.student_id = $1
      `,
        [studentId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Student not found." });
      }

      // Who runs the programme for this student: of the active coordinators
      // whose grant covers them, the one they are assigned to or, for the many
      // students assigned to none, the one who has been a coordinator longest.
      // Never a coordinator of another campus or program (Plan B final review C1):
      // with none covering them, no card.
      const coordinator = await pool.query(
        `
      SELECT c.coordinator_id, c.name, c.email, c.department, c.position, c.office_hours,
             CASE WHEN c.show_mobile THEN c.mobile_number END AS mobile
      FROM coordinators c
      WHERE c.is_active = TRUE AND ${coordinatorCoversStudentSql("c.coordinator_id", "$1")}
      ORDER BY (c.coordinator_id::text = (
                 SELECT coordinator_id::text FROM students WHERE student_id = $1
               )) DESC NULLS LAST,
               c.created_at ASC NULLS LAST, c.coordinator_id ASC
      LIMIT 1
      `,
        [studentId]
      );

      // The student's supervisor, for the card on their Profile.
      const supervisorCard = result.rows[0].supervisor_id
        ? await pool.query(
            `SELECT supervisor_id, name, email, company, supervisor_department_name(supervisors) AS department, job_title AS position, contact_hours AS office_hours,
                  CASE WHEN show_mobile THEN mobile_number END AS mobile
           FROM supervisors WHERE supervisor_id = $1 AND is_active = TRUE`,
            [result.rows[0].supervisor_id]
          )
        : null;

      // The term the student is in, for counting the weeks of their OJT from
      // its start when they have no log yet.
      const term = await pool.query(
        `SELECT t.name, TO_CHAR(t.start_date, 'YYYY-MM-DD') AS start_date,
              TO_CHAR(t.end_date, 'YYYY-MM-DD') AS end_date
       FROM terms t JOIN students s ON s.term_id = t.id
       WHERE s.student_id = $1`,
        [studentId]
      );

      const studentRow = {
        ...result.rows[0],
        age: computeAgeFromDateOfBirth(result.rows[0].date_of_birth),
      };

      return res.json({
        student: studentRow,
        coordinator: coordinator.rows[0] ?? null,
        supervisor: supervisorCard?.rows[0] ?? null,
        term: term.rows[0] ?? null,
      });
    } catch (error) {
      console.error("GET STUDENT PROFILE ERROR:", error);
      return res.status(500).json({
        message: "Failed to load profile.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );

  app.put(
    "/api/students/:studentId/profile",
    requireRole("student"),
    async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { studentId } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({ message: "You can only update your own profile." });
      }
      // A request with no body leaves req.body undefined.
      const { name, email } = req.body ?? {};
      if (!name || !email) {
        return res.status(400).json({
          message: "Name and email are required.",
        });
      }

      const result = await pool.query(
        `
      UPDATE students SET name = $1, email = $2
      WHERE student_id = $3
      RETURNING student_id, email, name, program, company, supervisor_id, required_hours
      `,
        [name, email, studentId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Student not found." });
      }

      return res.json({
        message: "Profile updated.",
        student: result.rows[0],
      });
    } catch (error: any) {
      console.error("UPDATE STUDENT PROFILE ERROR:", error);

      if (error?.code === "23505") {
        return res.status(409).json({
          message: "That email is already in use.",
        });
      }

      return res.status(500).json({
        message: "Failed to update profile.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | STUDENT CONTACT DETAILS
  |--------------------------------------------------------------------------
  |
  | The student's own phone number and emergency contact. Kept apart from the
  | name-and-email route above, so that route answers exactly as it always
  | has. A field that is not sent is left as it is; an empty one is cleared.
  |
  */

  const PHONE_PATTERN = /^[0-9+() .-]{7,20}$/;

  app.put(
    "/api/students/:studentId/contact",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const { studentId } = req.params;
        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({ message: "You can only update your own contact details." });
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const read = (key: string, max: number): { sent: boolean; value: string | null } | null => {
          if (body[key] === undefined) return { sent: false, value: null };
          if (body[key] !== null && typeof body[key] !== "string") return null;
          const value = typeof body[key] === "string" ? (body[key] as string).trim() : "";
          return value.length > max ? null : { sent: true, value: value || null };
        };
        const phone = read("phone", 20);
        const homePhone = read("home_phone", 20);
        const contactName = read("emergency_contact_name", 150);
        const contactPhone = read("emergency_contact_phone", 20);
        const contactAddress = read("emergency_contact_address", 300);
        if (!phone || !homePhone || !contactName || !contactPhone || !contactAddress) {
          return res.status(400).json({ message: "Those contact details are not readable." });
        }
        for (const number of [phone.value, homePhone.value, contactPhone.value]) {
          if (number && !PHONE_PATTERN.test(number)) {
            return res.status(400).json({
              message: "Write phone numbers with 7 to 20 digits. Spaces, +, - and brackets are fine.",
            });
          }
        }
        if (contactName.value && contactName.value.length < 2) {
          return res.status(400).json({ message: "Give your emergency contact's name." });
        }

        const result = await pool.query(
          `
        UPDATE students SET
          phone = CASE WHEN $2 THEN $3 ELSE phone END,
          home_phone = CASE WHEN $4 THEN $5 ELSE home_phone END,
          emergency_contact_name = CASE WHEN $6 THEN $7 ELSE emergency_contact_name END,
          emergency_contact_phone = CASE WHEN $8 THEN $9 ELSE emergency_contact_phone END,
          emergency_contact_address = CASE WHEN $10 THEN $11 ELSE emergency_contact_address END
        WHERE student_id = $1
        RETURNING phone, home_phone, emergency_contact_name, emergency_contact_phone, emergency_contact_address
        `,
          [
            studentId,
            phone.sent, phone.value,
            homePhone.sent, homePhone.value,
            contactName.sent, contactName.value,
            contactPhone.sent, contactPhone.value,
            contactAddress.sent, contactAddress.value,
          ]
        );
        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Student not found." });
        }
        return res.json({ message: "Contact details saved.", contact: result.rows[0] });
      } catch (error) {
        console.error("UPDATE STUDENT CONTACT ERROR:", error);
        return res.status(500).json({ message: "Failed to save your contact details." });
      }
    }
  );

  /*
  | Migration 078: the student's own optional details. Sex is used only to
  | target a requirement (the pregnancy test); the SSS and Pag-IBIG numbers
  | are advised for employment after OJT. Each is checked in form only and
  | stored in one way ("34-5678901-2", "1234-5678-9012"). A field left out is
  | kept; null or "" clears it.
  */
  const GOVERNMENT_NUMBERS = {
    sss_number: { digits: 10, groups: [2, 7, 1], label: "An SSS number has 10 digits, as in 34-5678901-2." },
    pagibig_number: { digits: 12, groups: [4, 4, 4], label: "A Pag-IBIG MID number has 12 digits, as in 1234-5678-9012." },
  } as const;

  /** The number in its stored form, null for empty, or "bad". */
  function governmentNumber(value: unknown, kind: keyof typeof GOVERNMENT_NUMBERS): string | null | "bad" {
    if (value === null || value === "") return null;
    if (typeof value !== "string" || !/^[\d\s-]{1,30}$/.test(value)) return "bad";
    const digits = value.replace(/\D/g, "");
    const { digits: length, groups } = GOVERNMENT_NUMBERS[kind];
    if (digits.length !== length) return "bad";
    let at = 0;
    return groups.map((size) => digits.slice(at, (at += size))).join("-");
  }

  app.put(
    "/api/students/:studentId/personal",
    requireRole("student"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        const { studentId } = req.params;
        if (!auth || !sameId(auth.id, studentId)) {
          return res.status(403).json({ message: "You can only update your own details." });
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const sent = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
        const sex = body.sex === null || body.sex === "" ? null : body.sex;
        if (sent("sex") && sex !== null && sex !== "female" && sex !== "male") {
          return res.status(400).json({ message: "Choose female or male, or leave it empty." });
        }
        const civilStatus = body.civil_status === null || body.civil_status === "" ? null : body.civil_status;
        if (
          sent("civil_status") &&
          civilStatus !== null &&
          !["single", "married", "widowed", "separated"].includes(String(civilStatus))
        ) {
          return res.status(400).json({ message: "Choose a valid civil status, or leave it empty." });
        }
        const dateOfBirth = body.date_of_birth === null || body.date_of_birth === "" ? null : body.date_of_birth;
        if (sent("date_of_birth") && dateOfBirth !== null) {
          if (typeof dateOfBirth !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) {
            return res.status(400).json({ message: "Enter your date of birth in YYYY-MM-DD format." });
          }
          // A real calendar day (2001-02-31 would otherwise reach the database and fail there).
          const [y, m, d] = dateOfBirth.split("-").map(Number);
          const asDate = new Date(Date.UTC(y, m - 1, d));
          if (asDate.getUTCFullYear() !== y || asDate.getUTCMonth() !== m - 1 || asDate.getUTCDate() !== d) {
            return res.status(400).json({ message: "Check your date of birth and save again." });
          }
          const computedAge = computeAgeFromDateOfBirth(dateOfBirth);
          if (computedAge === null || computedAge < 14 || computedAge > 90) {
            return res.status(400).json({ message: "Check your date of birth and save again." });
          }
        }
        const readText = (key: string, max: number): { sent: boolean; value: string | null } | "bad" => {
          if (!sent(key)) return { sent: false, value: null };
          if (body[key] === null || body[key] === "") return { sent: true, value: null };
          if (typeof body[key] !== "string") return "bad";
          const trimmed = (body[key] as string).trim();
          if (trimmed.length > max) return "bad";
          return { sent: true, value: trimmed || null };
        };
        const TEXT_LIMITS: Record<string, number> = {
          first_name: 80,
          middle_name: 80,
          last_name: 80,
          suffix: 20,
          student_batch: 20,
          student_class: 40,
          province_origin: 100,
          nationality: 80,
          religion: 100,
          place_of_birth: 150,
          birth_order: 30,
          lrn: 30,
          mother_tongue: 80,
          address_region: 80,
          address_province: 100,
          address_city: 100,
          address_zip: 15,
          address_barangay: 100,
          address_street: 200,
          current_address: 300,
          home_address: 300,
          home_phone: 30,
          guardian_name: 150,
          guardian_phone: 30,
          guardian_relationship: 60,
          guardian_job: 120,
          guardian_address_region: 80,
          guardian_address_province: 100,
          guardian_address_city: 100,
          guardian_address_zip: 15,
          guardian_address_barangay: 100,
          guardian_address_street: 200,
          emergency_contact_address: 300,
          financial_source: 100,
        };
        const textUpdates: Record<string, string | null> = {};
        for (const [col, max] of Object.entries(TEXT_LIMITS)) {
          const parsed = readText(col, max);
          if (parsed === "bad") {
            return res.status(400).json({ message: "One or more personal details are too long or not readable." });
          }
          if (parsed.sent) textUpdates[col] = parsed.value;
        }

        const numbers: Record<string, string | null> = {};
        for (const kind of Object.keys(GOVERNMENT_NUMBERS) as (keyof typeof GOVERNMENT_NUMBERS)[]) {
          if (!sent(kind)) continue;
          const value = governmentNumber(body[kind], kind);
          if (value === "bad") return res.status(400).json({ message: `${GOVERNMENT_NUMBERS[kind].label} Check it and save again.` });
          numbers[kind] = value;
        }

        const updates: Array<{ col: string; val: unknown; cast?: string }> = [];
        if (sent("sex")) updates.push({ col: "sex", val: sex });
        if (sent("civil_status")) updates.push({ col: "civil_status", val: civilStatus });
        if (sent("date_of_birth")) updates.push({ col: "date_of_birth", val: dateOfBirth, cast: "::date" });
        for (const [col, val] of Object.entries(numbers)) updates.push({ col, val });
        for (const [col, val] of Object.entries(textUpdates)) updates.push({ col, val });

        const changed = updates.map((u) => u.col);
        if (changed.length === 0) return res.status(400).json({ message: "Nothing to save." });

        const setSql = updates.map((u, i) => `${u.col} = $${i + 2}${u.cast ?? ""}`).join(", ");
        const result = await pool.query(
          `UPDATE students SET ${setSql}
         WHERE student_id = $1
         RETURNING name, sex, sss_number, pagibig_number,
                   first_name, middle_name, last_name, suffix,
                   student_batch, student_class, province_origin, nationality, religion,
                   TO_CHAR(date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
                   place_of_birth, civil_status, birth_order, lrn, mother_tongue,
                   address_region, address_province, address_city, address_zip, address_barangay, address_street,
                   current_address, home_address, home_phone,
                   guardian_name, guardian_phone, guardian_relationship, guardian_job,
                   guardian_address_region, guardian_address_province, guardian_address_city,
                   guardian_address_zip, guardian_address_barangay, guardian_address_street,
                   emergency_contact_address, financial_source`,
          [studentId, ...updates.map((u) => u.val)]
        );
        if (result.rows.length === 0) return res.status(404).json({ message: "Student not found." });

        // Keep legacy `name`, `current_address`, and `home_address` synchronized
        let personal = result.rows[0];
        const syncCols: string[] = [];
        const syncVals: unknown[] = [studentId];
        if (sent("first_name") || sent("middle_name") || sent("last_name") || sent("suffix")) {
          const syncedName = composeFullName(personal);
          if (syncedName && syncedName !== personal.name) {
            syncVals.push(syncedName);
            syncCols.push(`name = $${syncVals.length}`);
            personal = { ...personal, name: syncedName };
          }
        }
        if (
          sent("address_street") ||
          sent("address_barangay") ||
          sent("address_city") ||
          sent("address_province") ||
          sent("address_zip") ||
          sent("address_region")
        ) {
          const composedCur = composePhilippineAddress({
            street: personal.address_street,
            barangay: personal.address_barangay,
            city: personal.address_city,
            province: personal.address_province,
            zip: personal.address_zip,
            region: personal.address_region,
            fallback: personal.current_address,
          });
          if (composedCur !== (personal.current_address ?? "")) {
            syncVals.push(composedCur || null);
            syncCols.push(`current_address = $${syncVals.length}`);
            personal = { ...personal, current_address: composedCur || null };
          }
        }
        if (
          sent("guardian_address_street") ||
          sent("guardian_address_barangay") ||
          sent("guardian_address_city") ||
          sent("guardian_address_province") ||
          sent("guardian_address_zip") ||
          sent("guardian_address_region")
        ) {
          const composedHome = composePhilippineAddress({
            street: personal.guardian_address_street,
            barangay: personal.guardian_address_barangay,
            city: personal.guardian_address_city,
            province: personal.guardian_address_province,
            zip: personal.guardian_address_zip,
            region: personal.guardian_address_region,
            fallback: personal.home_address,
          });
          if (composedHome !== (personal.home_address ?? "")) {
            syncVals.push(composedHome || null);
            syncCols.push(`home_address = $${syncVals.length}`);
            personal = { ...personal, home_address: composedHome || null };
          }
        }
        if (syncCols.length > 0) {
          await pool.query(`UPDATE students SET ${syncCols.join(", ")} WHERE student_id = $1`, syncVals);
        }
        personal = { ...personal, age: computeAgeFromDateOfBirth(personal.date_of_birth) };
        // `changed` names the fields for the audit log, never their values.
        return res.json({ message: "Details saved.", personal, changed });
      } catch (error) {
        console.error("UPDATE STUDENT PERSONAL ERROR:", error);
        return res.status(500).json({ message: "Failed to save your details." });
      }
    }
  );

  app.put(
    "/api/students/:studentId/password",
    requireRole("student"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      const accountId = String(req.params.studentId);

      if (!auth || !sameId(auth.id, accountId)) {
        return res.status(403).json({
          message: "You can only change your own password.",
        });
      }

      try {
        const outcome = await changeOwnPassword(
          "student",
          accountId,
          req.body?.current_password,
          req.body?.new_password
        );
        return res.status(outcome.status).json(outcome.body);
      } catch (error) {
        console.error("UPDATE STUDENT PASSWORD ERROR:", error);
        return res.status(500).json({
          message: "Failed to update password.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.get(
    "/api/supervisors/:supervisorId/profile",
    requireRole("supervisor"),
    async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { supervisorId } = req.params;
      if (!auth || !sameId(auth.id, supervisorId)) {
        return res.status(403).json({ message: "You can only view your own profile." });
      }

      const result = await pool.query(
        `
      SELECT supervisor_id, email, name, company, supervisor_department_name(supervisors) AS department, department_id, is_active
      FROM supervisors
      WHERE supervisor_id = $1
      `,
        [supervisorId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Supervisor not found." });
      }

      // Who to write to about the programme. A supervisor is not assigned to
      // a coordinator, so it is the active coordinator who has been one
      // longest, of those whose grant sees this supervisor (their company's
      // campus, or an intern inside the grant); never one of another campus
      // (Plan B final review C1). With none, no card.
      const coordinator = await pool.query(
        `
      SELECT c.coordinator_id, c.name, c.email, c.department, c.position, c.office_hours,
             CASE WHEN c.show_mobile THEN c.mobile_number END AS mobile
      FROM coordinators c
      WHERE c.is_active = TRUE AND ${coordinatorCoversSupervisorSql("c.coordinator_id", "$1")}
      ORDER BY c.created_at ASC NULLS LAST, c.coordinator_id ASC
      LIMIT 1
      `,
        [supervisorId]
      );

      // Plan B Task 7: the departments of their own company, for the choice on the profile.
      const departments = await pool.query(
        `SELECT d.id, d.name, d.is_unassigned, b.name AS branch_name
       FROM departments d JOIN supervisors p ON p.company_id = d.company_id AND p.supervisor_id = $1
       LEFT JOIN branches b ON b.id = d.branch_id
       ORDER BY d.is_unassigned DESC, LOWER(d.name), d.id`,
        [supervisorId]
      );
      // Plan B Task 9: the profile's other fields, and how complete it is (design B section 8).
      const view = await profileView(pool, supervisorId);
      return res.json({
        supervisor: { ...result.rows[0], ...view?.profile },
        completeness: view?.completeness ?? { percent: 0, missing: [] },
        coordinator: coordinator.rows[0] ?? null,
        departments: departments.rows,
      });
    } catch (error) {
      console.error("GET SUPERVISOR PROFILE ERROR:", error);
      return res.status(500).json({
        message: "Failed to load profile.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );

  app.put(
    "/api/supervisors/:supervisorId/profile",
    requireRole("supervisor"),
    async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { supervisorId } = req.params;
      const { name, email, department } = req.body;

      if (!auth || !sameId(auth.id, supervisorId)) {
        return res.status(403).json({ message: "You can only update your own profile." });
      }
      if (!name || !email) {
        return res.status(400).json({
          message: "Name and email are required.",
        });
      }
      const own = readOwnProfile(req.body);
      if ("problem" in own) return res.status(400).json({ message: own.problem });

      // Plan B Task 7: the department is one of the company's own (a name from an
      // old client is matched, else "Unassigned"). Nothing sent keeps the one they have.
      const mine = await pool.query<{ company_id: number | null; department_id: number | null }>(`SELECT company_id, department_id FROM supervisors WHERE supervisor_id = $1`, [supervisorId]);
      const departmentSent = (req.body?.department_id ?? "") !== "" || (department ?? "") !== "";
      const myCompany = mine.rows[0]?.company_id ?? null;
      const departmentId = departmentSent
        ? await placeSupervisor(pool, myCompany, { id: req.body?.department_id, name: department, currentId: mine.rows[0]?.department_id ?? null })
        : null;
      const held = departmentSent ? holdingText(myCompany, department) : null;
      const holding = departmentSent && myCompany === null;
      const result = await pool.query(
        `
      UPDATE supervisors SET name = $1, email = $2, department_id = CASE WHEN $5::boolean THEN $3::int ELSE department_id END,
        legacy_department = CASE WHEN $7::boolean THEN $6::text ELSE legacy_department END
      WHERE supervisor_id = $4
      RETURNING supervisor_id, email, name, company, supervisor_department_name(supervisors) AS department, department_id
      `,
        [name, email, departmentId, supervisorId, departmentSent, held, holding]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Supervisor not found." });
      }
      await saveOwnProfile(pool, supervisorId, own.changes);
      const view = await profileView(pool, supervisorId);

      return res.json({
        message: "Profile updated.",
        supervisor: { ...result.rows[0], ...view?.profile },
        completeness: view?.completeness,
      });
    } catch (error: any) {
      if (error instanceof DepartmentError) return res.status(error.status).json({ message: error.reply });
      console.error("UPDATE SUPERVISOR PROFILE ERROR:", error);

      if (error?.code === "23505") {
        return res.status(409).json({
          message: "That email is already in use.",
        });
      }

      return res.status(500).json({
        message: "Failed to update profile.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    }
  );

  app.put(
    "/api/supervisors/:supervisorId/password",
    requireRole("supervisor"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      const accountId = String(req.params.supervisorId);

      if (!auth || !sameId(auth.id, accountId)) {
        return res.status(403).json({
          message: "You can only change your own password.",
        });
      }

      try {
        const outcome = await changeOwnPassword(
          "supervisor",
          accountId,
          req.body?.current_password,
          req.body?.new_password
        );
        return res.status(outcome.status).json(outcome.body);
      } catch (error) {
        console.error("UPDATE SUPERVISOR PASSWORD ERROR:", error);
        return res.status(500).json({
          message: "Failed to update password.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  /*
  | Phase 1.6: the OJT Director's own account and notifications.
  */



  app.get(
    "/api/notifications/director/:directorId",
    requireRole("director"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        if (!auth || !sameId(auth.id, req.params.directorId)) {
          return res.status(403).json({ message: "You can only view your own notifications." });
        }
        return res.json(await notificationList(req, "director_id", auth.id, "LIMIT 100"));
      } catch (error) {
        console.error("GET DIRECTOR NOTIFICATIONS ERROR:", error);
        return res.status(500).json({ message: "Failed to get notifications." });
      }
    }
  );

  app.get(
    "/api/directors/:directorId/profile",
    requireRole("director"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth || !sameId(auth.id, req.params.directorId)) {
        return res.status(403).json({ message: "You can only view your own profile." });
      }
      try {
        const result = await pool.query(
          `SELECT director_id, email, name, department, is_active, position, office_hours, mobile_number, show_mobile, office_location
         FROM directors WHERE director_id = $1`,
          [auth.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ message: "Account not found." });
        return res.json({ director: result.rows[0] });
      } catch (error) {
        console.error("GET DIRECTOR PROFILE ERROR:", error);
        return res.status(500).json({ message: "Failed to load profile." });
      }
    }
  );

  app.put(
    "/api/directors/:directorId/profile",
    requireRole("director"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth || !sameId(auth.id, req.params.directorId)) {
        return res.status(403).json({ message: "You can only change your own profile." });
      }
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
      if (name.length < 2 || name.length > 150) return res.status(400).json({ message: "Enter your full name." });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 150) {
        return res.status(400).json({ message: "Enter a valid email address." });
      }
      try {
        const result = await pool.query(
          `UPDATE directors SET name = $2, email = $3 WHERE director_id = $1
         RETURNING director_id, email, name, department, is_active`,
          [auth.id, name, email]
        );
        if (result.rows.length === 0) return res.status(404).json({ message: "Account not found." });
        return res.json({ message: "Profile saved.", director: result.rows[0] });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          return res.status(409).json({ message: "Another OJT Director account already uses that email." });
        }
        console.error("UPDATE DIRECTOR PROFILE ERROR:", error);
        return res.status(500).json({ message: "Failed to save your profile." });
      }
    }
  );

  // For the coordinator's Home: whether an OJT Director account exists yet (the banner when not).
  app.get("/api/coordinator/office", requireCoordinator, async (_req, res) => {
    try {
      return res.json({ director_exists: await hasActiveDirector() });
    } catch (error) {
      console.error("GET OFFICE ERROR:", error);
      return res.status(500).json({ message: "Failed to load the OJT office." });
    }
  });

  app.get(
    "/api/coordinators/:coordinatorId/profile",
    requireRole("coordinator"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      const { coordinatorId } = req.params;

      if (!auth || !sameId(auth.id, coordinatorId)) {
        return res.status(403).json({
          message: "You can only view your own profile.",
        });
      }

      try {
        const result = await pool.query(
          `
        SELECT coordinator_id, email, name, department, is_active
        FROM coordinators
        WHERE coordinator_id = $1
        `,
          [coordinatorId]
        );

        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Coordinator not found." });
        }

        return res.json({ coordinator: result.rows[0] });
      } catch (error) {
        console.error("GET COORDINATOR PROFILE ERROR:", error);
        return res.status(500).json({
          message: "Failed to load profile.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.put(
    "/api/coordinators/:coordinatorId/profile",
    requireRole("coordinator"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      const { coordinatorId } = req.params;
      const name =
        typeof req.body?.name === "string" ? req.body.name.trim() : "";
      const email =
        typeof req.body?.email === "string"
          ? req.body.email.trim().toLowerCase()
          : "";
      const department =
        typeof req.body?.department === "string"
          ? req.body.department.trim()
          : null;

      if (!auth || !sameId(auth.id, coordinatorId)) {
        return res.status(403).json({
          message: "You can only update your own profile.",
        });
      }

      if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({
          message: "A valid name and email are required.",
        });
      }

      try {
        const result = await pool.query(
          `
        UPDATE coordinators
        SET name = $1, email = $2, department = $3
        WHERE coordinator_id = $4
        RETURNING coordinator_id, email, name, department, is_active
        `,
          [name, email, department || null, coordinatorId]
        );

        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Coordinator not found." });
        }

        return res.json({
          message: "Profile updated.",
          coordinator: result.rows[0],
        });
      } catch (error) {
        console.error("UPDATE COORDINATOR PROFILE ERROR:", error);
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "23505"
        ) {
          return res.status(409).json({ message: "That email is already in use." });
        }

        return res.status(500).json({
          message: "Failed to update profile.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  app.put(
    "/api/coordinators/:coordinatorId/password",
    requireRole(["coordinator", "instructor"]),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      const accountId = String(req.params.coordinatorId);

      if (!auth || !sameId(auth.id, accountId)) {
        return res.status(403).json({
          message: "You can only change your own password.",
        });
      }

      try {
        const outcome = await changeOwnPassword(
          "coordinator",
          accountId,
          req.body?.current_password,
          req.body?.new_password,
          auth.activeRole
        );
        return res.status(outcome.status).json(outcome.body);
      } catch (error) {
        console.error("UPDATE COORDINATOR PASSWORD ERROR:", error);
        return res.status(500).json({
          message: "Failed to update password.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  // Phase 1.6: the OJT Director changes their own password the same way.
  app.put(
    "/api/directors/:directorId/password",
    requireRole("director"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      const accountId = String(req.params.directorId);
      if (!auth || !sameId(auth.id, accountId)) {
        return res.status(403).json({ message: "You can only change your own password." });
      }
      try {
        const outcome = await changeOwnPassword("director", accountId, req.body?.current_password, req.body?.new_password);
        return res.status(outcome.status).json(outcome.body);
      } catch (error) {
        console.error("UPDATE DIRECTOR PASSWORD ERROR:", error);
        return res.status(500).json({ message: "Failed to update password." });
      }
    }
  );
  /*
  | Phase 1.7: the IT administrator's own account, notifications and password,
  | the way the Director's work.
  */
  app.get(
    "/api/notifications/admin/:adminId",
    requireRole("admin"),
    async (req, res) => {
      try {
        const auth = (req as AuthedRequest).auth;
        if (!auth || !sameId(auth.id, req.params.adminId)) {
          return res.status(403).json({ message: "You can only view your own notifications." });
        }
        return res.json(await notificationList(req, "admin_id", auth.id, "LIMIT 100"));
      } catch (error) {
        console.error("GET ADMIN NOTIFICATIONS ERROR:", error);
        return res.status(500).json({ message: "Failed to get notifications." });
      }
    }
  );

  app.get(
    "/api/admins/:adminId/profile",
    requireRole("admin"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth || !sameId(auth.id, req.params.adminId)) {
        return res.status(403).json({ message: "You can only view your own profile." });
      }
      try {
        const result = await pool.query(
          `SELECT admin_id, email, name, department, is_active FROM system_admins WHERE admin_id = $1`,
          [auth.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ message: "Account not found." });
        return res.json({ admin: result.rows[0] });
      } catch (error) {
        console.error("GET ADMIN PROFILE ERROR:", error);
        return res.status(500).json({ message: "Failed to load profile." });
      }
    }
  );

  app.put(
    "/api/admins/:adminId/profile",
    requireRole("admin"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      if (!auth || !sameId(auth.id, req.params.adminId)) {
        return res.status(403).json({ message: "You can only change your own profile." });
      }
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
      if (name.length < 2 || name.length > 150) return res.status(400).json({ message: "Enter your full name." });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 150) {
        return res.status(400).json({ message: "Enter a valid email address." });
      }
      try {
        const result = await pool.query(
          `UPDATE system_admins SET name = $2, email = $3 WHERE admin_id = $1
         RETURNING admin_id, email, name, department, is_active`,
          [auth.id, name, email]
        );
        if (result.rows.length === 0) return res.status(404).json({ message: "Account not found." });
        return res.json({ message: "Profile saved.", admin: result.rows[0] });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          return res.status(409).json({ message: "Another administrator account already uses that email." });
        }
        console.error("UPDATE ADMIN PROFILE ERROR:", error);
        return res.status(500).json({ message: "Failed to save your profile." });
      }
    }
  );

  app.put(
    "/api/admins/:adminId/password",
    requireRole("admin"),
    async (req, res) => {
      const auth = (req as AuthedRequest).auth;
      const accountId = String(req.params.adminId);
      if (!auth || !sameId(auth.id, accountId)) {
        return res.status(403).json({ message: "You can only change your own password." });
      }
      try {
        const outcome = await changeOwnPassword("admin", accountId, req.body?.current_password, req.body?.new_password);
        return res.status(outcome.status).json(outcome.body);
      } catch (error) {
        console.error("UPDATE ADMIN PASSWORD ERROR:", error);
        return res.status(500).json({ message: "Failed to update password." });
      }
    }
  );
}
