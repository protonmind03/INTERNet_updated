import { useCallback, useEffect, useState } from "react";
import { Button, Card, CardHeader, EmptyState, FormError, StatusBadge } from "../../components/ui";
import { errorText, toast } from "../../lib/toast";
import { coordinatorRequest } from "./request";

/*
| Plan B Task 7: a company's departments and branches. The official forms ask
| for the trainee's department, so a department is a record of the company,
| not text a supervisor typed. Every company has an "Unassigned" department
| that holds supervisors nobody has placed; it stays as it is.
*/

type Department = {
  id: number;
  name: string;
  branch_id: number | null;
  branch_name: string | null;
  is_unassigned: boolean;
  supervisors: number;
};
type Branch = { id: number; name: string; municipality: string | null };

export default function CompanyDepartments({ company }: { company: { id: number } }) {
  const base = `/api/coordinator/companies/${company.id}`;
  const [departments, setDepartments] = useState<Department[] | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [loadError, setLoadError] = useState("");
  const [name, setName] = useState("");
  const [branchId, setBranchId] = useState("");
  const [branchName, setBranchName] = useState("");
  const [editing, setEditing] = useState<{ id: number; name: string; branchId: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [d, b] = await Promise.all([
        coordinatorRequest<{ departments: Department[] }>(`${base}/departments`),
        coordinatorRequest<{ branches: Branch[] }>(`${base}/branches`),
      ]);
      setDepartments(d.departments);
      setBranches(b.branches);
      setLoadError("");
    } catch (failure) {
      setLoadError(errorText(failure, "The departments could not be loaded."));
    }
  }, [base]);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  const run = async (work: () => Promise<{ message: string }>, failure: string) => {
    setBusy(true);
    setError("");
    try {
      toast.success((await work()).message);
      await load();
      return true;
    } catch (caught) {
      setError(errorText(caught, failure));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      setError("Write the department's name.");
      return;
    }
    const ok = await run(
      () => coordinatorRequest<{ message: string }>(`${base}/departments`, { method: "POST", body: { name: name.trim(), branch_id: branchId ? Number(branchId) : null } }),
      "The department could not be added."
    );
    if (ok) setName("");
  };

  const saveEdit = async () => {
    if (!editing) return;
    const ok = await run(
      () => coordinatorRequest<{ message: string }>(`${base}/departments/${editing.id}`, { method: "PUT", body: { name: editing.name.trim(), branch_id: editing.branchId ? Number(editing.branchId) : null } }),
      "The department could not be saved."
    );
    if (ok) setEditing(null);
  };

  const addBranch = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!branchName.trim()) {
      setError("Write the branch's name.");
      return;
    }
    const ok = await run(
      () => coordinatorRequest<{ message: string }>(`${base}/branches`, { method: "POST", body: { name: branchName.trim() } }),
      "The branch could not be added."
    );
    if (ok) setBranchName("");
  };

  const branchSelect = (id: string, value: string, onChange: (next: string) => void) => (
    <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className="field">
      <option value="">Main office</option>
      {branches.map((branch) => (
        <option key={branch.id} value={branch.id}>
          {branch.name}
        </option>
      ))}
    </select>
  );

  return (
    <Card>
      <CardHeader icon="building" title="Departments and branches" description="Where interns and supervisors sit in this company. The forms ask for the department." />
      {loadError && <p role="alert" className="px-4 pb-4 text-sm text-red-700 sm:px-5">{loadError}</p>}
      {departments === null && !loadError ? null : departments && departments.length <= 1 && departments.every((d) => d.is_unassigned) ? (
        <EmptyState icon="building" title="No departments yet" description="Add the departments interns are placed in, such as IT or Accounting." />
      ) : (
        <ul className="divide-y divide-slate-100 border-t border-slate-100" aria-label="Departments">
          {departments?.map((department) => (
            <li key={department.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
              {editing?.id === department.id ? (
                <div className="flex w-full flex-wrap items-end gap-3">
                  <div className="min-w-48 flex-1">
                    <label htmlFor={`rename-${department.id}`} className="mb-1.5 block text-sm font-medium text-slate-700">Name</label>
                    <input id={`rename-${department.id}`} className="field" maxLength={150} value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} />
                  </div>
                  <div className="min-w-40">
                    <label htmlFor={`branch-${department.id}`} className="mb-1.5 block text-sm font-medium text-slate-700">Branch</label>
                    {branchSelect(`branch-${department.id}`, editing.branchId, (next) => setEditing({ ...editing, branchId: next }))}
                  </div>
                  <Button busy={busy} onClick={() => void saveEdit()}>Save</Button>
                  <Button variant="secondary" onClick={() => setEditing(null)} disabled={busy}>Cancel</Button>
                </div>
              ) : (
                <>
                  <span className="min-w-0">
                    <span className="font-semibold text-slate-900">{department.name}</span>
                    <span className="block text-xs text-slate-600">
                      {department.branch_name ?? "Main office"}
                      {" · "}
                      {department.supervisors} {department.supervisors === 1 ? "supervisor" : "supervisors"}
                    </span>
                  </span>
                  {department.is_unassigned ? (
                    <StatusBadge status="Kept as is" tone="neutral" />
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      icon="edit"
                      aria-label={`Edit ${department.name}`}
                      onClick={() => setEditing({ id: department.id, name: department.name, branchId: department.branch_id ? String(department.branch_id) : "" })}
                    >
                      Edit
                    </Button>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="space-y-4 border-t border-slate-100 px-4 py-4 sm:px-5">
        <form onSubmit={add} className="flex flex-wrap items-end gap-3">
          <div className="min-w-48 flex-1">
            <label htmlFor="new-department" className="mb-1.5 block text-sm font-medium text-slate-700">New department</label>
            <input id="new-department" className="field" maxLength={150} value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          {branches.length > 0 && (
            <div className="min-w-40">
              <label htmlFor="new-department-branch" className="mb-1.5 block text-sm font-medium text-slate-700">Branch</label>
              {branchSelect("new-department-branch", branchId, setBranchId)}
            </div>
          )}
          <Button type="submit" icon="plus" busy={busy}>Add department</Button>
        </form>
        <form onSubmit={addBranch} className="flex flex-wrap items-end gap-3">
          <div className="min-w-48 flex-1">
            <label htmlFor="new-branch" className="mb-1.5 block text-sm font-medium text-slate-700">
              New branch <span className="font-normal text-slate-500">(only if the company has another site)</span>
            </label>
            <input id="new-branch" className="field" maxLength={150} value={branchName} onChange={(event) => setBranchName(event.target.value)} />
          </div>
          <Button type="submit" variant="secondary" icon="plus" disabled={busy}>Add branch</Button>
        </form>
        <FormError message={error} />
      </div>
    </Card>
  );
}
