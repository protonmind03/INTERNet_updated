import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { errorText } from "../../lib/toast";
import { coordinatorRequest } from "./request";

/*
| Plan B Task 8: the department where a trainee is placed (PR-042). The
| options are the departments of the trainee's company (the coordinator's
| scope decides which companies those can be). "Unassigned" is offered only
| where leaving it unrecorded is allowed (the student form), never when
| clearing for deployment.
*/

type Department = { id: number; name: string; branch_name: string | null; is_unassigned: boolean };

export default function DepartmentSelect({
  id,
  companyId,
  value,
  onChange,
  allowUnassigned = false,
  describedBy,
}: {
  id: string;
  companyId: number;
  /** A department id as text, or "" for none chosen / Unassigned. */
  value: string;
  onChange: (value: string) => void;
  allowUnassigned?: boolean;
  describedBy?: string;
}) {
  const [departments, setDepartments] = useState<Department[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    coordinatorRequest<{ departments: Department[] }>(`/api/coordinator/companies/${companyId}/departments`)
      .then((data) => {
        if (!current) return;
        setDepartments(data.departments);
        setError("");
      })
      .catch((failure) => current && setError(errorText(failure, "The company's departments could not be loaded.")));
    return () => {
      current = false;
    };
  }, [companyId]);

  const real = (departments ?? []).filter((item) => !item.is_unassigned);
  if (error) return <p className="text-sm text-red-700">{error}</p>;
  if (departments && real.length === 0) {
    return (
      <p className="text-sm text-slate-700">
        This company has no departments yet.{" "}
        <Link to={`/coordinator/companies/${companyId}`} className="font-semibold text-psu-700 underline">
          Add them on the company's page
        </Link>
        .
      </p>
    );
  }
  return (
    <select
      id={id}
      className="field"
      value={real.some((item) => String(item.id) === value) ? value : ""}
      disabled={!departments}
      aria-describedby={describedBy}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">{!departments ? "Loading departments" : allowUnassigned ? "Not recorded yet" : "Choose a department"}</option>
      {real.map((item) => (
        <option key={item.id} value={String(item.id)}>
          {item.name}
          {item.branch_name ? ` (${item.branch_name})` : ""}
        </option>
      ))}
    </select>
  );
}
