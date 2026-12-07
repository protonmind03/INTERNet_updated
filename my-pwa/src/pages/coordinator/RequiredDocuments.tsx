import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  Button,
  Card,
  CardHeader,
  EmptyState,
  ErrorNotice,
  FormError,
  FormField,
  SkeletonRows,
  StatusBadge,
} from "../../components/ui";
import { BrandLoader } from "../../brand";
import { errorText, toast } from "../../lib/toast";
import { staffRequest, type StaffRole } from "./request";
import DeliverableDialog from "./DeliverableDialog";
import { CATEGORY_LABELS, deliverableLine, type DeliverableFields } from "./deliverableText";

/*
| The documents students must submit: add, rename, retire or restore one,
| and set its due date, reviewer and reach (DeliverableDialog). Shared by
| the coordinator's Deliverables page and the Director's Requirements page
| (role). What each may change is the server's: a coordinator inside their
| grant; the Director, whose grant covers every campus, also those asked of
| every program (backend services/requirementScope.ts).
*/

type Requirement = {
  id: number;
  name: string;
  description: string | null;
  is_active: boolean;
  sort_order: number;
} & DeliverableFields;

export default function RequiredDocuments({ role = "coordinator" }: { role?: StaffRole }) {
  const send = staffRequest(role);
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [addError, setAddError] = useState("");
  const [adding, setAdding] = useState(false);

  const [editing, setEditing] = useState<Requirement | null>(null);
  // The requirement whose due date, reviewer and reach are being set.
  const [settingUp, setSettingUp] = useState<Requirement | null>(null);
  const [savingId, setSavingId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await send<{ requirements: Requirement[] }>(
        "/api/ojt-requirements?all=1"
      );
      setRequirements(data.requirements || []);
      setError("");
    } catch (loadError) {
      setError(errorText(loadError, "Could not load the requirements."));
    } finally {
      setLoading(false);
    }
  }, [send]);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!newName.trim()) {
      setAddError("Enter a name for the requirement.");
      return;
    }
    setAdding(true);
    setAddError("");
    try {
      await send("/api/coordinator/requirements", {
        method: "POST",
        body: {
          name: newName.trim(),
          description: newDescription.trim() || null,
          sort_order: requirements.reduce((max, item) => Math.max(max, item.sort_order), 0) + 1,
          is_active: true,
        },
      });
      toast.success(`"${newName.trim()}" added to every student's checklist.`);
      setNewName("");
      setNewDescription("");
      await load();
    } catch (saveError) {
      setAddError(errorText(saveError, "The requirement could not be added."));
    } finally {
      setAdding(false);
    }
  };

  const update = async (requirement: Requirement, message: string) => {
    setSavingId(requirement.id);
    try {
      await send(`/api/coordinator/requirements/${requirement.id}`, {
        method: "PUT",
        body: requirement,
      });
      toast.success(message);
      setEditing(null);
      await load();
    } catch (saveError) {
      toast.error(errorText(saveError, "The requirement could not be saved."));
    } finally {
      setSavingId(null);
    }
  };

  const active = requirements.filter((item) => item.is_active).length;

  return (
    <Card className="xl:col-span-2">
      <CardHeader icon="document"
        title="Required documents"
        description={
          loading
            ? undefined
            : `${active} active. Retired items leave the checklist but keep their upload history.`
        }
      />
      <div className="mt-3">
        {error && (
          <div className="px-4 pb-3 sm:px-5">
            <ErrorNotice message={error} onRetry={() => void load()} />
          </div>
        )}
        {loading ? (
          <SkeletonRows rows={5} />
        ) : requirements.length === 0 ? (
          <EmptyState
            icon="clipboard"
            title="No requirements yet"
            description="Add the first document students must submit."
          />
        ) : (
          <ul className="divide-y divide-slate-100 border-t border-slate-100">
            {requirements.map((item) =>
              editing?.id === item.id ? (
                <li key={item.id} className="space-y-3 bg-slate-50 px-4 py-4 sm:px-5">
                  <FormField label="Name" htmlFor={`requirement-name-${item.id}`}>
                    <input
                      id={`requirement-name-${item.id}`}
                      type="text"
                      maxLength={150}
                      value={editing.name}
                      onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                      className="field"
                    />
                  </FormField>
                  <FormField
                    label="Description"
                    htmlFor={`requirement-description-${item.id}`}
                    optional
                  >
                    <input
                      id={`requirement-description-${item.id}`}
                      type="text"
                      maxLength={300}
                      value={editing.description || ""}
                      onChange={(event) =>
                        setEditing({ ...editing, description: event.target.value })
                      }
                      className="field"
                    />
                  </FormField>
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      busy={savingId === item.id}
                      doneLabel="Saved"
                      disabled={!editing.name.trim()}
                      onClick={() =>
                        void update(
                          { ...editing, name: editing.name.trim() },
                          "Requirement saved."
                        )
                      }
                    >
                      Save
                    </Button>
                    <Button size="sm" variant="secondary" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                  </div>
                </li>
              ) : (
                <li
                  key={item.id}
                  className="flex flex-col gap-2 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3 sm:px-5"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p
                        className={`text-sm font-medium ${
                          item.is_active ? "text-slate-900" : "text-slate-500"
                        }`}
                      >
                        {item.name}
                      </p>
                      {!item.is_active && <StatusBadge status="Retired" tone="neutral" />}
                      {item.category && item.category !== "general" && (
                        <StatusBadge status={CATEGORY_LABELS[item.category]} tone="neutral" />
                      )}
                    </div>
                    {item.description && (
                      <p className="mt-0.5 text-sm text-slate-500">{item.description}</p>
                    )}
                    {deliverableLine(item) && (
                      <p className="mt-0.5 text-sm font-medium text-slate-700">{deliverableLine(item)}</p>
                    )}
                  </div>
                  {/* On a phone the actions wrap under the requirement; each is a 44 px target. */}
                  <div className="-ml-2 flex min-w-0 flex-wrap gap-1 sm:ml-0 sm:shrink-0 sm:justify-end">
                    {/* Roadmap 5.5: straight to the files submitted for it (the coordinator's Documents page). */}
                    {role === "coordinator" && (
                      <Link
                        to={`/coordinator/documents?doc_type=${encodeURIComponent(item.name)}`}
                        className="inline-flex min-h-11 items-center rounded-md px-2 text-sm font-medium text-psu-700 hover:bg-slate-100"
                      >
                        Submissions<span className="sr-only"> for {item.name}</span>
                      </Link>
                    )}
                    <button
                      type="button"
                      onClick={() => setSettingUp(item)}
                      className="inline-flex min-h-11 items-center rounded-md px-2 text-sm font-medium text-psu-700 hover:bg-slate-100"
                    >
                      Due date and reviewer<span className="sr-only"> for {item.name}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditing(item)}
                      className="inline-flex min-h-11 items-center rounded-md px-2 text-sm font-medium text-psu-700 hover:bg-slate-100"
                    >
                      Edit<span className="sr-only"> {item.name}</span>
                    </button>
                    <button
                      type="button"
                      disabled={savingId === item.id}
                      onClick={() =>
                        void update(
                          { ...item, is_active: !item.is_active },
                          item.is_active
                            ? `"${item.name}" retired.`
                            : `"${item.name}" restored to the checklist.`
                        )
                      }
                      className={`inline-flex min-h-11 items-center gap-1.5 rounded-md px-2 text-sm font-medium hover:bg-slate-100 disabled:opacity-50 ${
                        item.is_active ? "text-red-600" : "text-emerald-700"
                      }`}
                    >
                      {savingId === item.id && (
                        <BrandLoader variant="button" role={role} process="save" />
                      )}
                      {item.is_active ? "Retire" : "Restore"}
                    </button>
                  </div>
                </li>
              )
            )}
          </ul>
        )}

        {settingUp && (
          <DeliverableDialog
            key={settingUp.id}
            role={role}
            requirement={settingUp}
            onClose={() => setSettingUp(null)}
            onSaved={() => {
              setSettingUp(null);
              void load();
            }}
          />
        )}

        <form
          onSubmit={add}
          className="space-y-3 rounded-b-xl border-t border-slate-200 bg-slate-50 px-4 py-4 sm:px-5"
          noValidate
        >
          <p className="text-sm font-semibold text-slate-900">Add a requirement</p>
          <FormField label="Name" htmlFor="new-requirement-name">
            <input
              id="new-requirement-name"
              type="text"
              maxLength={150}
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="For example, Certificate of Completion"
              className="field"
            />
          </FormField>
          <FormField label="Description" htmlFor="new-requirement-description" optional>
            <input
              id="new-requirement-description"
              type="text"
              maxLength={300}
              value={newDescription}
              onChange={(event) => setNewDescription(event.target.value)}
              placeholder="What the student should upload"
              className="field"
            />
          </FormField>
          <FormError message={addError} />
          <Button type="submit" icon="plus" busy={adding} doneLabel="Added" failed={Boolean(addError)}>
            Add requirement
          </Button>
        </form>
      </div>
    </Card>
  );
}
