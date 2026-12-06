import { useCallback, useEffect, useState } from "react";
import { Button, Card, EmptyState, ErrorNotice, FormError, FormField, Modal, SkeletonRows, StatusBadge } from "../../components/ui";
import CoordinatorLayout from "../../layouts/CoordinatorLayout";
import { PASSWORD_POLICY_HINT, passwordPolicyError } from "../../lib/api";
import { errorText, toast } from "../../lib/toast";
import { coordinatorRequest } from "./request";

/*
|--------------------------------------------------------------------------
| SUBJECT INSTRUCTORS (Plan B Task 6)
|--------------------------------------------------------------------------
|
| A coordinator makes instructor accounts and gives them sections, only in
| the programs they look after: the sections offered are those inside their
| own scope. An instructor sees only the trainees of the sections given for a
| term that is open. The OJT Director can see and withdraw any access.
|
*/

type Choice = { block_id: number; label: string; program: string; term_id: number; term: string };
type Given = { block_id: number; term_id: number; term: string; label: string; subject_code: string | null };
type Instructor = { coordinator_id: string; name: string; email: string; is_active: boolean; sections: Given[] };
type Picked = Record<string, string>; // "block:term" -> subject code ("" for none)

type Page = { instructors: Instructor[]; total: number };

const keyOf = (blockId: number, termId: number) => `${blockId}:${termId}`;
// The list comes a page at a time (at most 100 a page, the server's limit).
const PAGE = 50;
const readPage = (offset: number) => coordinatorRequest<Page>(`/api/coordinator/instructors?limit=${PAGE}&offset=${offset}`);

export default function Instructors() {
  const [instructors, setInstructors] = useState<Instructor[] | null>(null);
  const [total, setTotal] = useState(0);
  const [more, setMore] = useState(false);
  const [choices, setChoices] = useState<Choice[]>([]);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Instructor | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, offered] = await Promise.all([
        readPage(0),
        coordinatorRequest<{ sections: Choice[] }>("/api/coordinator/instructors/choices"),
      ]);
      setInstructors(list.instructors);
      setTotal(list.total);
      setChoices(offered.sections);
      setError("");
    } catch (loadError) {
      setError(errorText(loadError, "The instructors could not be loaded."));
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  const showMore = async () => {
    if (!instructors) return;
    setMore(true);
    try {
      const page = await readPage(instructors.length);
      setInstructors([...instructors, ...page.instructors.filter((item) => !instructors.some((shown) => shown.coordinator_id === item.coordinator_id))]);
      setTotal(page.total);
    } catch (loadError) {
      toast.error(errorText(loadError, "The next ones could not be loaded."));
    } finally {
      setMore(false);
    }
  };

  return (
    <CoordinatorLayout
      title="Instructors"
      subtitle="Who teaches which section."
      actions={
        <Button icon="plus" onClick={() => setAdding(true)}>
          Add instructor
        </Button>
      }
    >
      <div className="space-y-5">
        {error && <ErrorNotice message={error} onRetry={() => void load()} />}
        <Card>
          {!instructors ? (
            <SkeletonRows rows={2} />
          ) : instructors.length === 0 ? (
            <EmptyState icon="cap" title="No instructors yet" description="Add one and give them the sections they teach." />
          ) : (
            <ul className="divide-y divide-slate-100">
              {instructors.map((item) => (
                <li key={item.coordinator_id} className="flex items-start justify-between gap-3 px-4 py-4 sm:px-5">
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-900">
                      {item.name}
                      {!item.is_active && <StatusBadge status="Deactivated" tone="neutral" />}
                    </p>
                    <p className="break-all text-sm text-slate-600">{item.email}</p>
                    <p className="mt-0.5 text-xs text-slate-600">{item.coordinator_id}</p>
                    <p className="mt-1 text-sm text-slate-800">
                      {item.sections.length === 0
                        ? "No sections"
                        : item.sections.map((section) => `${section.label}${section.subject_code ? ` (${section.subject_code})` : ""}`).join(", ")}
                    </p>
                  </div>
                  <Button variant="secondary" onClick={() => setEditing(item)}>
                    Sections
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {instructors && instructors.length < total && (
            <div className="border-t border-slate-100 px-4 py-2 sm:px-5">
              <Button variant="ghost" size="sm" busy={more} busyProcess="students" onClick={() => void showMore()}>
                Show more ({total - instructors.length} left)
              </Button>
            </div>
          )}
        </Card>
      </div>

      {adding && (
        <InstructorForm
          choices={choices}
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            void load();
          }}
        />
      )}
      {editing && (
        <InstructorForm
          choices={choices}
          instructor={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}
    </CoordinatorLayout>
  );
}

function InstructorForm({
  choices,
  instructor,
  onClose,
  onSaved,
}: {
  choices: Choice[];
  instructor?: Instructor;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState({ name: "", email: "", password: "" });
  const [picked, setPicked] = useState<Picked>(() =>
    Object.fromEntries((instructor?.sections ?? []).map((section) => [keyOf(section.block_id, section.term_id), section.subject_code ?? ""]))
  );
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const set = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement>) => setForm((current) => ({ ...current, [key]: event.target.value }));

  const toggle = (choice: Choice) =>
    setPicked((current) => {
      const key = keyOf(choice.block_id, choice.term_id);
      const next = { ...current };
      if (key in next) delete next[key];
      else next[key] = "";
      return next;
    });

  const sections = choices
    .filter((choice) => keyOf(choice.block_id, choice.term_id) in picked)
    .map((choice) => ({ block_id: choice.block_id, term_id: choice.term_id, subject_code: picked[keyOf(choice.block_id, choice.term_id)].trim() || undefined }));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!instructor) {
      if (!form.name.trim() || !form.email.trim()) return setError("The name and email are both needed.");
      const policy = passwordPolicyError(form.password);
      if (policy) return setError(`Starting password: ${policy}`);
      if (sections.length === 0) return setError("Choose at least one section.");
    }
    setSaving(true);
    setError("");
    try {
      const data = instructor
        ? await coordinatorRequest<{ message: string }>(`/api/coordinator/instructors/${encodeURIComponent(instructor.coordinator_id)}/sections`, { method: "PUT", body: { sections } })
        : await coordinatorRequest<{ message: string }>("/api/coordinator/instructors", { method: "POST", body: { ...form, sections } });
      toast.success(data.message);
      onSaved();
    } catch (saveError) {
      setError(errorText(saveError, "It could not be saved."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={() => !saving && onClose()}
      title={instructor ? "Sections" : "Add instructor"}
      description={instructor ? instructor.name : "They see only the trainees of the sections you choose."}
      locked={saving}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" form="instructor-form" busy={saving} failed={Boolean(error)}>
            {saving ? "Saving" : instructor ? "Save sections" : "Add instructor"}
          </Button>
        </>
      }
    >
      <form id="instructor-form" onSubmit={submit} className="space-y-4">
        {!instructor && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField label="Name" htmlFor="instructor-name">
                <input id="instructor-name" type="text" maxLength={150} value={form.name} onChange={set("name")} className="field" />
              </FormField>
              <FormField label="Email" htmlFor="instructor-email">
                <input id="instructor-email" type="email" maxLength={150} value={form.email} onChange={set("email")} className="field" />
              </FormField>
            </div>
            <FormField label="Starting password" htmlFor="instructor-password" hint={`${PASSWORD_POLICY_HINT} They must set their own at first sign-in.`}>
              <input id="instructor-password" type="text" autoComplete="off" value={form.password} onChange={set("password")} className="field font-mono" />
            </FormField>
          </>
        )}
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium text-slate-700">Sections they teach</legend>
          {choices.length === 0 ? (
            <p className="text-sm text-slate-600">There is no section in an open term in your programs. Add the term&apos;s sections first.</p>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
              {choices.map((choice) => {
                const key = keyOf(choice.block_id, choice.term_id);
                const on = key in picked;
                return (
                  <li key={key} className="flex flex-wrap items-center gap-3 px-3 py-2">
                    <label className="flex min-h-11 min-w-0 flex-1 items-center gap-3 text-sm text-slate-900">
                      <input type="checkbox" checked={on} onChange={() => toggle(choice)} className="h-5 w-5" />
                      <span className="min-w-0">
                        <span className="block font-semibold">{choice.label}</span>
                        <span className="block text-xs text-slate-600">{choice.term}</span>
                      </span>
                    </label>
                    {on && (
                      <input
                        aria-label={`Subject code for ${choice.label}`}
                        placeholder="Subject (optional)"
                        maxLength={20}
                        value={picked[key]}
                        onChange={(event) => setPicked((current) => ({ ...current, [key]: event.target.value }))}
                        className="field w-40"
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </fieldset>
        <FormError message={error} />
      </form>
    </Modal>
  );
}
