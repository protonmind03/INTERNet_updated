import type { ClientBase, Pool, PoolClient } from "pg";
import { companyInScope, type Scope } from "../auth/scope";

/*
|--------------------------------------------------------------------------
| PLACING A TRAINEE: DEPLOYMENTS (Plan B Task 8, migration 098)
|--------------------------------------------------------------------------
|
| A trainee's placement is a deployment: company, branch, department,
| supervisor, term, dates, hours, status. This file is the only code that
| writes one, and the only code that writes students.company, company_id
| or supervisor_id (npm run check:scope fails any other). A trigger copies
| the open deployment into those student columns, for every query that
| still reads them there; nothing copies the other way.
|
|   placeTrainee        opens a deployment, closing the open one first.
|                       No department given: the company's "Unassigned".
|   transferTrainee     the same, for a trainee who has one open (why it
|                       ended is kept on the old one).
|   changeSupervisor    same deployment, new supervisor; the change is a
|                       row of deployment_supervisors.
|   setDeploymentStatus seeking -> deployed -> (on_leave <-> deployed) ->
|                       completed | dropped | terminated. "deployed" needs a
|                       real department, not "Unassigned" (PR-042).
|
| Capacity, checked when a trainee is newly at a company or a department:
| the company must be active and approved and its slots (NULL: no limit)
| not exceeded by its active trainees of the trainee's term (NO_SLOTS,
| COMPANY_NOT_APPROVED); a department with slots set, the same within the
| department (NO_DEPARTMENT_SLOTS). The company row (and the department
| row) is locked first, so two placements at the same place wait for each
| other instead of both taking the last slot.
|
| Concurrency: every entry point locks the trainee's row first, so two
| transfers of one trainee run one after the other; the partial unique
| index deployments_one_open refuses a second open deployment whatever
| writes the table.
|
| The status and the facts. The status is authoritative. The clearance and
| completion routes still write their facts (cleared_for_deployment_at,
| completion_approved_at) and, in the same transaction, call
| syncStatusWithFacts, which moves the status along as far as the facts and
| the department allow: cleared and in a real department is deployed;
| completion approved is completed. Cleared while still in "Unassigned"
| stays seeking until the department is recorded (then it moves). Taking a
| clearance or an approval back steps the status back (revertDeploymentStatus,
| the only way back).
|
| The routes speak in the old terms (a company typed by name, a supervisor,
| sometimes a department): applyPlacement turns one such request into the
| calls above. A company name that matches no record is kept as typed on the
| student, with no deployment, as before; it is linked (linkTypedStudents)
| once a company with that name is recorded.
|
*/

type Db = Pick<ClientBase, "query">;

export type DeploymentStatus = "seeking" | "deployed" | "on_leave" | "completed" | "dropped" | "terminated";
export type WorkArrangement = "onsite" | "hybrid" | "remote";
/** Who made the change: kept as created_by / changed_by. */
export type Actor = { id: string };

export type Deployment = {
  id: number;
  student_id: string;
  company_id: number;
  branch_id: number | null;
  department_id: number;
  supervisor_id: string | null;
  term_id: number | null;
  start_date: string;
  end_date: string | null;
  required_hours: number;
  work_arrangement: WorkArrangement;
  role_task: string | null;
  status: DeploymentStatus;
  ended_reason: string | null;
  created_by: string;
  created_at: string;
};

export type PlacementCode =
  | "NO_SLOTS"
  | "COMPANY_NOT_APPROVED"
  | "NO_DEPARTMENT_SLOTS"
  | "DEPARTMENT_REQUIRED"
  | "BAD_DEPARTMENT"
  | "BAD_TRANSITION"
  | "NOT_PLACED"
  | "NOT_FOUND";

export class PlacementError extends Error {
  constructor(
    readonly code: PlacementCode,
    message: string,
    /** The HTTP status a route answers with. */
    readonly status: number = 409
  ) {
    super(message);
  }
}

/** The status moves a coordinator can make (design B section 11). */
const ALLOWED: Record<DeploymentStatus, DeploymentStatus[]> = {
  seeking: ["deployed"],
  deployed: ["on_leave", "completed", "dropped", "terminated"],
  on_leave: ["deployed", "completed", "dropped", "terminated"],
  completed: [],
  dropped: [],
  terminated: [],
};
/** The only steps back: a clearance or a completion approval taken back. */
const REVERSIBLE: Partial<Record<DeploymentStatus, DeploymentStatus>> = { deployed: "seeking", completed: "deployed" };

type Company = { id: number; name: string; status: string; is_active: boolean; slots: number | null };
type Department = { id: number; company_id: number; branch_id: number | null; name: string; slots: number | null; is_unassigned: boolean };
type StudentRow = {
  student_id: string;
  company_id: number | null;
  supervisor_id: string | null;
  required_hours: number;
  term_id: number | null;
  cleared: boolean;
  approved: boolean;
};

const STATUS_WORDS: Record<string, string> = {
  applied: "has applied and is not approved yet",
  screening: "is being screened and is not approved yet",
  suspended: "is suspended",
};

/** Runs `work` in one transaction on its own connection. */
export async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function lockStudent(db: Db, studentId: string): Promise<StudentRow | null> {
  const found = await db.query<StudentRow>(
    `SELECT student_id, company_id, supervisor_id, required_hours, term_id,
            cleared_for_deployment_at IS NOT NULL AS cleared, completion_approved_at IS NOT NULL AS approved
     FROM students WHERE student_id = $1 FOR UPDATE`,
    [studentId]
  );
  return found.rows[0] ?? null;
}

/** The trainee's open deployment, locked. */
export async function openDeployment(db: Db, studentId: string): Promise<Deployment | null> {
  const found = await db.query<Deployment>(`SELECT * FROM deployments WHERE student_id = $1 AND end_date IS NULL FOR UPDATE`, [studentId]);
  return found.rows[0] ?? null;
}

async function lockCompany(db: Db, companyId: number): Promise<Company> {
  const found = await db.query<Company>(`SELECT id, name, status, is_active, slots FROM companies WHERE id = $1 FOR UPDATE`, [companyId]);
  if (!found.rows[0]) throw new PlacementError("NOT_FOUND", "Company not found.", 404);
  return found.rows[0];
}

/** The department to use at the company: the one given (it must be the company's), else "Unassigned". */
async function resolveDepartment(db: Db, companyId: number, departmentId: number | null | undefined, branchId: number | null | undefined) {
  const id =
    departmentId === null || departmentId === undefined
      ? (await db.query<{ id: number }>(`SELECT ensure_unassigned_department($1) AS id`, [companyId])).rows[0].id
      : departmentId;
  const found = await db.query<Department>(
    `SELECT id, company_id, branch_id, name, slots, is_unassigned FROM departments WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [id, companyId]
  );
  const department = found.rows[0];
  if (!department) {
    throw new PlacementError("BAD_DEPARTMENT", "That department belongs to another company. Choose one of this company's departments.", 400);
  }
  const branch = department.branch_id ?? branchId ?? null;
  if (department.branch_id !== null && branchId !== undefined && branchId !== null && branchId !== department.branch_id) {
    throw new PlacementError("BAD_DEPARTMENT", "That department is at another branch.", 400);
  }
  if (branch !== null) {
    const own = await db.query(`SELECT 1 FROM branches WHERE id = $1 AND company_id = $2`, [branch, companyId]);
    if (own.rows.length === 0) throw new PlacementError("BAD_DEPARTMENT", "That branch belongs to another company.", 400);
  }
  return { department, branchId: branch };
}

/** Whether a company can take this student: approved, active, with room in the term. */
export async function placementProblem(db: Db, company: Company, studentId: string): Promise<PlacementError | null> {
  if (!company.is_active) return new PlacementError("COMPANY_NOT_APPROVED", `${company.name} is marked inactive. Choose another company.`);
  if (company.status !== "approved") {
    return new PlacementError("COMPANY_NOT_APPROVED", `${company.name} ${STATUS_WORDS[company.status] ?? "is not approved"}. Students are placed only at approved companies.`);
  }
  if (company.slots === null) return null;
  // Counted on the student rows (kept equal to the open deployments), so a
  // trainee placed before deployments existed counts too.
  const counted = await db.query<{ placed: number }>(
    `SELECT COUNT(*)::int AS placed FROM students s
     WHERE s.company_id = $1 AND s.is_active = TRUE
       AND COALESCE(s.term_id, 0) = COALESCE((SELECT term_id FROM students WHERE student_id = $2), 0)`,
    [company.id, studentId]
  );
  if (counted.rows[0].placed > company.slots) {
    return new PlacementError(
      "NO_SLOTS",
      `${company.name} has no free slots: all ${company.slots} are taken this term. Choose another company or ask the office to raise its slots.`
    );
  }
  return null;
}

async function departmentProblem(db: Db, department: Department, studentId: string): Promise<PlacementError | null> {
  if (department.slots === null) return null;
  const counted = await db.query<{ placed: number }>(
    `SELECT COUNT(*)::int AS placed FROM deployments d JOIN students s ON s.student_id = d.student_id
     WHERE d.department_id = $1 AND d.end_date IS NULL AND s.is_active = TRUE
       AND COALESCE(s.term_id, 0) = COALESCE((SELECT term_id FROM students WHERE student_id = $2), 0)`,
    [department.id, studentId]
  );
  if (counted.rows[0].placed > department.slots) {
    return new PlacementError(
      "NO_DEPARTMENT_SLOTS",
      `${department.name} has no free slots: all ${department.slots} are taken this term. Choose another department or raise its slots.`
    );
  }
  return null;
}

/** Where a new deployment starts, from the facts already on the student. */
function startingStatus(student: StudentRow, department: Department): DeploymentStatus {
  if (department.is_unassigned) return "seeking";
  if (student.approved) return "completed";
  if (student.cleared) return "deployed";
  return "seeking";
}

async function closeDeployment(db: Db, deployment: Deployment, reason: string) {
  await db.query(`UPDATE deployments SET end_date = CURRENT_DATE, ended_reason = $2 WHERE id = $1`, [deployment.id, reason.slice(0, 500)]);
  await db.query(`UPDATE deployment_supervisors SET to_date = CURRENT_DATE WHERE deployment_id = $1 AND to_date IS NULL`, [deployment.id]);
}

export type PlaceInput = {
  studentId: string;
  companyId: number;
  branchId?: number | null;
  departmentId?: number | null;
  supervisorId?: string | null;
  /** YYYY-MM-DD; today when left out. */
  startDate?: string | null;
  /** The student's required hours when left out. */
  requiredHours?: number | null;
  workArrangement?: WorkArrangement;
  roleTask?: string | null;
  actor: Actor;
  /** Why the open deployment (if any) ends. */
  reason?: string;
};

/** Opens a deployment for the trainee, closing the open one first; capacity checked. */
export async function placeTrainee(db: Db, input: PlaceInput): Promise<Deployment> {
  const student = await lockStudent(db, input.studentId);
  if (!student) throw new PlacementError("NOT_FOUND", "Student not found.", 404);
  const company = await lockCompany(db, input.companyId);
  const { department, branchId } = await resolveDepartment(db, company.id, input.departmentId, input.branchId);
  const current = await openDeployment(db, student.student_id);
  const wasAtCompany = (current?.company_id ?? student.company_id) === company.id;
  const wasInDepartment = current?.department_id === department.id;
  if (current) await closeDeployment(db, current, input.reason ?? `Placed at ${company.name}.`);

  const saved = await db.query<Deployment>(
    `INSERT INTO deployments
       (student_id, company_id, branch_id, department_id, supervisor_id, term_id, start_date, required_hours,
        work_arrangement, role_task, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::date, CURRENT_DATE), $8, $9, $10, $11, $12)
     RETURNING *`,
    [
      student.student_id,
      company.id,
      branchId,
      department.id,
      input.supervisorId ?? null,
      student.term_id,
      input.startDate ?? null,
      Math.max(0, Math.round(input.requiredHours ?? student.required_hours ?? 0)),
      input.workArrangement ?? "onsite",
      input.roleTask ?? null,
      startingStatus(student, department),
      input.actor.id,
    ]
  );
  const deployment = saved.rows[0];
  await db.query(
    `INSERT INTO deployment_supervisors (deployment_id, supervisor_id, from_date, changed_by, reason) VALUES ($1, $2, CURRENT_DATE, $3, $4)`,
    [deployment.id, deployment.supervisor_id, input.actor.id, current ? "Transferred." : "Placed."]
  );

  // The checks run after the write, as before: the count includes this trainee.
  if (!wasAtCompany) {
    const problem = await placementProblem(db, company, student.student_id);
    if (problem) throw problem;
  }
  if (!wasInDepartment) {
    const problem = await departmentProblem(db, department, student.student_id);
    if (problem) throw problem;
  }
  return deployment;
}

/** Moves a placed trainee: the open deployment is closed with the reason, the next one opened. */
export async function transferTrainee(
  db: Db,
  input: { studentId: string; to: Omit<PlaceInput, "studentId" | "actor" | "reason">; reason: string; actor: Actor }
): Promise<Deployment> {
  const student = await lockStudent(db, input.studentId);
  if (!student) throw new PlacementError("NOT_FOUND", "Student not found.", 404);
  const current = await openDeployment(db, student.student_id);
  if (!current) throw new PlacementError("NOT_PLACED", "This trainee is not placed anywhere yet. Place them first.");
  const sameCompany = current.company_id === input.to.companyId;
  return placeTrainee(db, {
    // Within the company the supervisor, hours and arrangement carry over unless given.
    supervisorId: sameCompany ? current.supervisor_id : null,
    requiredHours: current.required_hours,
    workArrangement: current.work_arrangement,
    roleTask: sameCompany ? current.role_task : null,
    ...input.to,
    studentId: student.student_id,
    actor: input.actor,
    reason: input.reason,
  });
}

/** A new supervisor on the same deployment, with a history row. */
export async function changeSupervisor(
  db: Db,
  input: { deploymentId: number; supervisorId: string | null; reason?: string; actor: Actor }
): Promise<Deployment> {
  const found = await db.query<Deployment>(`SELECT * FROM deployments WHERE id = $1 FOR UPDATE`, [input.deploymentId]);
  const deployment = found.rows[0];
  if (!deployment) throw new PlacementError("NOT_FOUND", "Deployment not found.", 404);
  if (deployment.end_date !== null) throw new PlacementError("NOT_PLACED", "That deployment has ended; its supervisor is history.");
  if (deployment.supervisor_id === input.supervisorId) return deployment;
  const saved = await db.query<Deployment>(`UPDATE deployments SET supervisor_id = $2 WHERE id = $1 RETURNING *`, [deployment.id, input.supervisorId]);
  await db.query(`UPDATE deployment_supervisors SET to_date = CURRENT_DATE WHERE deployment_id = $1 AND to_date IS NULL`, [deployment.id]);
  await db.query(
    `INSERT INTO deployment_supervisors (deployment_id, supervisor_id, from_date, changed_by, reason) VALUES ($1, $2, CURRENT_DATE, $3, $4)`,
    [deployment.id, input.supervisorId, input.actor.id, input.reason?.slice(0, 500) ?? null]
  );
  return saved.rows[0];
}

async function lockedDeployment(db: Db, deploymentId: number) {
  const found = await db.query<Deployment & { is_unassigned: boolean }>(
    `SELECT d.*, dep.is_unassigned FROM deployments d JOIN departments dep ON dep.id = d.department_id WHERE d.id = $1 FOR UPDATE OF d`,
    [deploymentId]
  );
  if (!found.rows[0]) throw new PlacementError("NOT_FOUND", "Deployment not found.", 404);
  return found.rows[0];
}

async function writeStatus(db: Db, id: number, status: DeploymentStatus, reason: string | null | undefined) {
  const terminal = status === "dropped" || status === "terminated";
  const saved = await db.query<Deployment>(
    `UPDATE deployments SET status = $2, status_changed_at = NOW(),
            ended_reason = CASE WHEN $3::boolean THEN $4 ELSE ended_reason END
     WHERE id = $1 RETURNING *`,
    [id, status, terminal, reason?.slice(0, 500) ?? null]
  );
  return saved.rows[0];
}

/** One step along seeking -> deployed -> (on_leave <-> deployed) -> completed | dropped | terminated. */
export async function setDeploymentStatus(
  db: Db,
  input: { deploymentId: number; status: DeploymentStatus; reason?: string | null; actor: Actor }
): Promise<Deployment> {
  const deployment = await lockedDeployment(db, input.deploymentId);
  if (deployment.status === input.status) return deployment;
  if (deployment.end_date !== null) throw new PlacementError("BAD_TRANSITION", "That deployment has ended.");
  if (!ALLOWED[deployment.status].includes(input.status)) {
    throw new PlacementError("BAD_TRANSITION", `A deployment that is ${deployment.status} cannot become ${input.status}.`);
  }
  if (input.status === "deployed" && deployment.is_unassigned) {
    throw new PlacementError("DEPARTMENT_REQUIRED", "Record the department where the trainee is placed before marking them deployed.");
  }
  return writeStatus(db, deployment.id, input.status, input.reason);
}

/** The one step back: deployed -> seeking (clearance taken back), completed -> deployed (approval taken back). */
export async function revertDeploymentStatus(
  db: Db,
  input: { deploymentId: number; from: DeploymentStatus; reason?: string | null; actor: Actor }
): Promise<Deployment> {
  const deployment = await lockedDeployment(db, input.deploymentId);
  const back = REVERSIBLE[input.from];
  if (!back || deployment.status !== input.from) {
    throw new PlacementError("BAD_TRANSITION", `A deployment that is ${deployment.status} cannot be stepped back from ${input.from}.`);
  }
  return writeStatus(db, deployment.id, back, input.reason);
}

/**
 * Moves the open deployment's status as far as the facts on the student and
 * the department allow (see the header). Answers the status, or null when the
 * trainee has no open deployment. on_leave, dropped and terminated are left.
 */
export async function syncStatusWithFacts(db: Db, studentId: string, actor: Actor): Promise<DeploymentStatus | null> {
  const student = await lockStudent(db, studentId);
  if (!student) return null;
  const current = await openDeployment(db, studentId);
  if (!current) return null;
  const { is_unassigned: unassigned } = await lockedDeployment(db, current.id);
  let status = current.status;
  const step = async (to: DeploymentStatus) => {
    status = (await setDeploymentStatus(db, { deploymentId: current.id, status: to, actor })).status;
  };
  const back = async (from: DeploymentStatus) => {
    status = (await revertDeploymentStatus(db, { deploymentId: current.id, from, actor })).status;
  };
  if (student.approved) {
    if (status === "seeking" && student.cleared && !unassigned) await step("deployed");
    if (status === "deployed" || status === "on_leave") await step("completed");
  } else if (student.cleared) {
    if (status === "completed") await back("completed");
    if (status === "seeking" && !unassigned) await step("deployed");
  } else {
    if (status === "completed") await back("completed");
    if (status === "deployed") await back("deployed");
  }
  return status;
}

const COMPANY_NOT_FOUND = "That company does not exist.";

/**
 * Why a company typed by name may not be used by this scope, or null: a
 * name of a recorded company outside the scope answers as one that does not
 * exist (Plan B final review I4). A name with no record, or none, is fine
 * (kept as typed). For routes, before anything is written.
 */
export async function typedCompanyProblem(db: Db, scope: Scope, typed: unknown): Promise<string | null> {
  const name = typeof typed === "string" ? typed.trim() : "";
  if (!name) return null;
  const found = await db.query<{ id: number }>(`SELECT id FROM companies WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))`, [name]);
  const id = found.rows[0]?.id;
  if (id === undefined) return null;
  return (await companyInScope(db, scope, String(id))) ? null : COMPANY_NOT_FOUND;
}

export type PlacementRequest = {
  studentId: string;
  /** A company typed by name: undefined leaves it, "" or null takes the trainee off. */
  company?: string | null;
  /** A company chosen by id (wins over `company`). */
  companyId?: number;
  /** undefined leaves the supervisor as it is. */
  supervisorId?: string | null;
  /** A supervisor of another company than the new one is dropped. */
  dropOtherCompanySupervisor?: boolean;
  /** undefined leaves it; null is "Unassigned". */
  departmentId?: number | null;
  /**
   * The acting coordinator's scope: a company typed by name that is outside
   * it is refused as one that does not exist (Plan B final review I4). It
   * cannot be kept as typed text: the 020 trigger links any typed name to
   * the company of that name. Routes check typedCompanyProblem before
   * writing; this is the backstop.
   */
  visibleTo?: Scope;
  actor: Actor;
};

/**
 * One request of a route (create, edit, import, assign from the choices
 * board) in the terms above. Answers the open deployment (null when none),
 * or undefined when the student does not exist. Throws PlacementError.
 */
export async function applyPlacement(db: Db, request: PlacementRequest): Promise<Deployment | null | undefined> {
  const student = await lockStudent(db, request.studentId);
  if (!student) return undefined;
  const current = await openDeployment(db, student.student_id);

  // The company asked for: an id, a recorded name, a typed name, none, or no change.
  let target: number | null | undefined;
  let typed: string | null = null;
  if (request.companyId !== undefined) {
    target = request.companyId;
  } else if (request.company !== undefined) {
    const name = String(request.company ?? "").trim();
    if (!name) target = null;
    else {
      const found = await db.query<{ id: number }>(`SELECT id FROM companies WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))`, [name]);
      target = found.rows[0]?.id ?? null;
      if (target !== null && request.visibleTo && !(await companyInScope(db, request.visibleTo, String(target)))) {
        throw new PlacementError("NOT_FOUND", COMPANY_NOT_FOUND, 400);
      }
      if (target === null) typed = name;
    }
  }

  let supervisorId = request.supervisorId === undefined ? student.supervisor_id : request.supervisorId;
  if (request.dropOtherCompanySupervisor && supervisorId && typeof target === "number") {
    const at = await db.query<{ company_id: number | null }>(`SELECT company_id FROM supervisors WHERE supervisor_id = $1`, [supervisorId]);
    if ((at.rows[0]?.company_id ?? null) !== target) supervisorId = null;
  }

  if (target === null) {
    // Off the company, or at a name with no record yet: no deployment, the name kept as typed.
    if (current) await closeDeployment(db, current, typed ? `Moved to ${typed}, not a recorded company.` : "Taken off the company.");
    await db.query(`UPDATE students SET company = $2, supervisor_id = $3 WHERE student_id = $1`, [student.student_id, typed, supervisorId]);
  } else if (target !== undefined && target !== current?.company_id) {
    // Another company (or the first): a new deployment.
    await placeTrainee(db, {
      studentId: student.student_id,
      companyId: target,
      departmentId: request.departmentId,
      supervisorId,
      actor: request.actor,
      reason: "Transferred to another company.",
    });
  } else if (current) {
    // The same company.
    if (request.departmentId !== undefined) {
      const { department } = await resolveDepartment(db, current.company_id, request.departmentId, undefined);
      if (department.id !== current.department_id) {
        await transferTrainee(db, {
          studentId: student.student_id,
          to: { companyId: current.company_id, departmentId: department.id, branchId: department.branch_id, supervisorId },
          reason: "Moved to another department.",
          actor: request.actor,
        });
      }
    }
    const open = await openDeployment(db, student.student_id);
    if (open && open.supervisor_id !== supervisorId) {
      await changeSupervisor(db, { deploymentId: open.id, supervisorId, reason: "Supervisor changed.", actor: request.actor });
    }
  } else if (student.company_id !== null && request.departmentId !== undefined) {
    // Placed before deployments existed (the company is on the row only): recorded now, in that department.
    await placeTrainee(db, {
      studentId: student.student_id,
      companyId: student.company_id,
      departmentId: request.departmentId,
      supervisorId,
      actor: request.actor,
    });
  } else {
    if (request.departmentId !== undefined && request.departmentId !== null) {
      throw new PlacementError("NOT_PLACED", "Choose the company before the department.", 400);
    }
    // Not placed: only the supervisor can change.
    if (supervisorId !== student.supervisor_id) {
      await db.query(`UPDATE students SET supervisor_id = $2 WHERE student_id = $1`, [student.student_id, supervisorId]);
    }
  }

  // The hours follow the student's; the status follows the facts.
  await db.query(
    `UPDATE deployments d SET required_hours = s.required_hours
     FROM students s
     WHERE s.student_id = d.student_id AND d.student_id = $1 AND d.end_date IS NULL AND d.required_hours IS DISTINCT FROM s.required_hours`,
    [student.student_id]
  );
  await syncStatusWithFacts(db, student.student_id, request.actor);
  return openDeployment(db, student.student_id);
}

/**
 * Moves the given trainees from one supervisor to another: the open
 * deployment's supervisor (with a history row), or, for a trainee with no
 * deployment, the student row. Answers the ones moved.
 */
export async function moveSupervisorsTrainees(
  db: Db,
  input: { studentIds: string[]; from: string; to: string; actor: Actor }
): Promise<string[]> {
  const moved: string[] = [];
  for (const studentId of input.studentIds) {
    const student = await lockStudent(db, studentId);
    if (!student || student.supervisor_id !== input.from) continue;
    const current = await openDeployment(db, studentId);
    if (current) {
      await changeSupervisor(db, { deploymentId: current.id, supervisorId: input.to, reason: "All of a supervisor's interns moved.", actor: input.actor });
    } else {
      await db.query(`UPDATE students SET supervisor_id = $2 WHERE student_id = $1`, [studentId, input.to]);
    }
    moved.push(studentId);
  }
  return moved;
}

/**
 * Locks, in student_id order, every trainee a write of this company may
 * touch: those at it, and those whose typed company is one of `names`. A
 * company route calls it BEFORE it locks the company row, so the order is
 * always trainee -> company, as in placeTrainee, and the two cannot deadlock.
 */
export async function lockTraineesOfCompany(db: Db, companyId: number | null, names: string[]): Promise<void> {
  await db.query(
    `SELECT student_id FROM students
     WHERE ($1::int IS NOT NULL AND company_id = $1) OR LOWER(TRIM(company)) = ANY($2::text[])
     ORDER BY student_id
     FOR UPDATE`,
    [companyId, names.map((name) => name.trim().toLowerCase())]
  );
}

/** A company's new name, on its trainees' rows (what every screen shows). */
export async function companyRenamed(db: Db, companyId: number, name: string): Promise<void> {
  await db.query(`UPDATE students SET company = $2 WHERE company_id = $1 AND company IS DISTINCT FROM $2`, [companyId, name]);
}

/**
 * Trainees whose typed company is this company's name, and who have no
 * deployment, are recorded at it: what they typed is what they had. No slot
 * check (the placement was already made). They start in "Unassigned", so as
 * seeking (the starting-status rule); the department is recorded next.
 */
export async function linkTypedStudents(db: Db, companyId: number, name: string, actor: Actor): Promise<number> {
  const typed = await db.query<{ student_id: string }>(
    `SELECT s.student_id FROM students s
     WHERE s.company_id IS DISTINCT FROM $1 AND LOWER(TRIM(s.company)) = LOWER(TRIM($2))
       AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.student_id = s.student_id AND d.end_date IS NULL)
     ORDER BY s.student_id
     FOR UPDATE OF s`,
    [companyId, name]
  );
  for (const { student_id: studentId } of typed.rows) {
    const saved = await db.query<{ id: number; supervisor_id: string | null }>(
      `INSERT INTO deployments (student_id, company_id, department_id, supervisor_id, term_id, required_hours, status, created_by)
       SELECT s.student_id, $2, ensure_unassigned_department($2),
              CASE WHEN EXISTS (SELECT 1 FROM supervisors p WHERE p.supervisor_id = s.supervisor_id) THEN s.supervisor_id END,
              s.term_id, GREATEST(COALESCE(s.required_hours, 0), 0),
              -- In "Unassigned", so seeking whatever the facts say (PR-042): only 098's backfill was exempt.
              'seeking',
              $3
       FROM students s WHERE s.student_id = $1
       RETURNING id, supervisor_id`,
      [studentId, companyId, actor.id]
    );
    await db.query(
      `INSERT INTO deployment_supervisors (deployment_id, supervisor_id, from_date, changed_by, reason) VALUES ($1, $2, CURRENT_DATE, $3, $4)`,
      [saved.rows[0].id, saved.rows[0].supervisor_id, actor.id, "Recorded when the company was recorded."]
    );
  }
  return typed.rows.length;
}
