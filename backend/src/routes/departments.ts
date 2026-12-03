import type express from "express";
import type { Pool } from "pg";
import { companyScopeSql, currentScope } from "../auth/scope";
import { UNASSIGNED, tidyName } from "../services/departments";

/*
| Plan B Task 7: a company's branches and departments (migration 097).
|
|   GET  /api/coordinator/companies/:id/departments          the list, with each one's supervisors
|   POST /api/coordinator/companies/:id/departments          add one (a name, and a branch if the company has them)
|   PUT  /api/coordinator/companies/:id/departments/:deptId  rename, move to a branch, set its slots
|   GET  /api/coordinator/companies/:id/branches
|   POST /api/coordinator/companies/:id/branches
|
| A company outside the coordinator's scope is answered as one that does not
| exist, word for word (companyScopeSql). The "Unassigned" department is
| every company's and cannot be renamed, moved or deleted.
*/

type Dependencies = { pool: Pool; requireCoordinator: express.RequestHandler };

const NOT_FOUND = { message: "Company not found." };
const optionalText = (value: unknown, label: string, max: number): { value: string | null } | { problem: string } => {
  if (value === undefined || value === null || value === "") return { value: null };
  if (typeof value !== "string") return { problem: `${label} must be text.` };
  const text = tidyName(value);
  return text.length > max ? { problem: `Keep ${label.toLowerCase()} to ${max} characters.` } : { value: text || null };
};
const coordinate = (value: unknown, label: string, limit: number): { value: number | null } | { problem: string } => {
  if (value === undefined || value === null || value === "") return { value: null };
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= limit ? { value: number } : { problem: `${label} is not a valid coordinate.` };
};

export function registerDepartmentRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireCoordinator } = deps;

  /** The company's id when it exists and is inside the scope; otherwise null (one answer for both). */
  async function scopedCompany(raw: unknown): Promise<number | null> {
    if (!/^\d{1,9}$/.test(String(raw))) return null;
    const inScope = companyScopeSql(currentScope(), "c", 1);
    const found = await pool.query<{ id: number }>(`SELECT c.id FROM companies c WHERE c.id = $1 AND ${inScope.sql}`, [Number(raw), ...inScope.values]);
    return found.rows[0]?.id ?? null;
  }

  const readName = (value: unknown): { value: string } | { problem: string } => {
    const name = tidyName(value);
    if (!name) return { problem: "Write the department's name." };
    if (name.length > 150) return { problem: "Keep the name to 150 characters." };
    if (name.toLowerCase() === UNASSIGNED.toLowerCase()) return { problem: `"${UNASSIGNED}" is kept for supervisors nobody has placed. Choose another name.` };
    return { value: name };
  };

  const readSlots = (value: unknown): { value: number | null } | { problem: string } => {
    if (value === undefined || value === null || value === "") return { value: null };
    const slots = Number(value);
    return Number.isInteger(slots) && slots >= 0 && slots <= 10000 ? { value: slots } : { problem: "Slots is a whole number, 0 or more." };
  };

  const DEPARTMENT_COLUMNS = `d.id, d.company_id, d.branch_id, b.name AS branch_name, d.name, d.slots, d.is_unassigned,
       (SELECT COUNT(*)::int FROM supervisors p WHERE p.department_id = d.id AND p.is_active = TRUE) AS supervisors`;

  async function departmentRow(id: number) {
    const found = await pool.query(`SELECT ${DEPARTMENT_COLUMNS} FROM departments d LEFT JOIN branches b ON b.id = d.branch_id WHERE d.id = $1`, [id]);
    return found.rows[0];
  }

  /** A branch id from the request, which must be this company's; null for the main office. */
  async function readBranch(companyId: number, value: unknown): Promise<{ value: number | null } | { problem: string }> {
    if (value === undefined || value === null || value === "") return { value: null };
    if (!/^\d{1,9}$/.test(String(value))) return { problem: "Choose a branch from the list." };
    const own = await pool.query(`SELECT 1 FROM branches WHERE id = $1 AND company_id = $2`, [Number(value), companyId]);
    return own.rows.length > 0 ? { value: Number(value) } : { problem: "Choose one of this company's branches." };
  }

  app.get("/api/coordinator/companies/:id/departments", requireCoordinator, async (req, res) => {
    try {
      const companyId = await scopedCompany(req.params.id);
      if (companyId === null) return res.status(404).json(NOT_FOUND);
      const found = await pool.query(
        `SELECT ${DEPARTMENT_COLUMNS} FROM departments d LEFT JOIN branches b ON b.id = d.branch_id
         WHERE d.company_id = $1 ORDER BY d.is_unassigned, LOWER(d.name), d.id`,
        [companyId]
      );
      return res.json({ departments: found.rows });
    } catch (err) {
      console.error("LIST DEPARTMENTS ERROR:", err);
      return res.status(500).json({ message: "Failed to load the departments." });
    }
  });

  app.post("/api/coordinator/companies/:id/departments", requireCoordinator, async (req, res) => {
    try {
      const companyId = await scopedCompany(req.params.id);
      if (companyId === null) return res.status(404).json(NOT_FOUND);
      const name = readName(req.body?.name);
      if ("problem" in name) return res.status(400).json({ message: name.problem });
      const slots = readSlots(req.body?.slots);
      if ("problem" in slots) return res.status(400).json({ message: slots.problem });
      const branch = await readBranch(companyId, req.body?.branch_id);
      if ("problem" in branch) return res.status(400).json({ message: branch.problem });
      const made = await pool.query<{ id: number }>(
        `INSERT INTO departments (company_id, branch_id, name, slots) VALUES ($1, $2, $3, $4) RETURNING id`,
        [companyId, branch.value, name.value, slots.value]
      );
      return res.status(201).json({ message: "Department added.", department: await departmentRow(made.rows[0].id) });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return res.status(409).json({ message: "This company already has a department of that name there." });
      }
      console.error("CREATE DEPARTMENT ERROR:", err);
      return res.status(500).json({ message: "Failed to add the department." });
    }
  });

  app.put("/api/coordinator/companies/:id/departments/:departmentId", requireCoordinator, async (req, res) => {
    try {
      const companyId = await scopedCompany(req.params.id);
      if (companyId === null) return res.status(404).json(NOT_FOUND);
      if (!/^\d{1,9}$/.test(String(req.params.departmentId))) return res.status(404).json({ message: "Department not found." });
      const current = await pool.query<{ name: string; branch_id: number | null; slots: number | null; is_unassigned: boolean }>(
        `SELECT name, branch_id, slots, is_unassigned FROM departments WHERE id = $1 AND company_id = $2`,
        [Number(req.params.departmentId), companyId]
      );
      if (current.rows.length === 0) return res.status(404).json({ message: "Department not found." });
      const before = current.rows[0];
      const sent = (field: string) => Object.prototype.hasOwnProperty.call(req.body ?? {}, field);
      if (before.is_unassigned && (sent("name") || sent("branch_id"))) {
        return res.status(400).json({ message: `"${UNASSIGNED}" cannot be renamed or moved.` });
      }
      let name = before.name;
      if (sent("name")) {
        const read = readName(req.body.name);
        if ("problem" in read) return res.status(400).json({ message: read.problem });
        name = read.value;
      }
      let slots = before.slots;
      if (sent("slots")) {
        const read = readSlots(req.body.slots);
        if ("problem" in read) return res.status(400).json({ message: read.problem });
        slots = read.value;
      }
      let branchId = before.branch_id;
      if (sent("branch_id")) {
        const read = await readBranch(companyId, req.body.branch_id);
        if ("problem" in read) return res.status(400).json({ message: read.problem });
        branchId = read.value;
      }
      await pool.query(`UPDATE departments SET name = $2, branch_id = $3, slots = $4 WHERE id = $1`, [Number(req.params.departmentId), name, branchId, slots]);
      return res.json({ message: "Department saved.", department: await departmentRow(Number(req.params.departmentId)) });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return res.status(409).json({ message: "This company already has a department of that name there." });
      }
      console.error("UPDATE DEPARTMENT ERROR:", err);
      return res.status(500).json({ message: "Failed to save the department." });
    }
  });

  app.get("/api/coordinator/companies/:id/branches", requireCoordinator, async (req, res) => {
    try {
      const companyId = await scopedCompany(req.params.id);
      if (companyId === null) return res.status(404).json(NOT_FOUND);
      const found = await pool.query(
        `SELECT id, company_id, name, address, municipality, province, latitude::float AS latitude, longitude::float AS longitude
         FROM branches WHERE company_id = $1 ORDER BY LOWER(name), id`,
        [companyId]
      );
      return res.json({ branches: found.rows });
    } catch (err) {
      console.error("LIST BRANCHES ERROR:", err);
      return res.status(500).json({ message: "Failed to load the branches." });
    }
  });

  app.post("/api/coordinator/companies/:id/branches", requireCoordinator, async (req, res) => {
    try {
      const companyId = await scopedCompany(req.params.id);
      if (companyId === null) return res.status(404).json(NOT_FOUND);
      const name = tidyName(req.body?.name);
      if (!name) return res.status(400).json({ message: "Write the branch's name." });
      if (name.length > 150) return res.status(400).json({ message: "Keep the name to 150 characters." });
      const address = optionalText(req.body?.address, "The address", 300);
      const municipality = optionalText(req.body?.municipality, "The municipality", 100);
      const province = optionalText(req.body?.province, "The province", 100);
      const latitude = coordinate(req.body?.latitude, "The latitude", 90);
      const longitude = coordinate(req.body?.longitude, "The longitude", 180);
      for (const read of [address, municipality, province, latitude, longitude]) {
        if ("problem" in read) return res.status(400).json({ message: read.problem });
      }
      const made = await pool.query(
        `INSERT INTO branches (company_id, name, address, municipality, province, latitude, longitude)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, company_id, name, address, municipality, province, latitude::float AS latitude, longitude::float AS longitude`,
        [
          companyId,
          name,
          (address as { value: string | null }).value,
          (municipality as { value: string | null }).value,
          (province as { value: string | null }).value,
          (latitude as { value: number | null }).value,
          (longitude as { value: number | null }).value,
        ]
      );
      return res.status(201).json({ message: "Branch added.", branch: made.rows[0] });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return res.status(409).json({ message: "This company already has a branch of that name." });
      }
      console.error("CREATE BRANCH ERROR:", err);
      return res.status(500).json({ message: "Failed to add the branch." });
    }
  });
}
