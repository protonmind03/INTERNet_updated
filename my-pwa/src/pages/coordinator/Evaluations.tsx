import { SummaryTiles } from "../../components/display";
import { useCallback, useEffect, useMemo, useState } from "react";
import Pagination from "../../components/Pagination";
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorNotice,
  FormError,
  FormField,
  Modal,
  SkeletonRows,
  StarInput,
  Stars,
} from "../../components/ui";
import CoordinatorLayout from "../../layouts/CoordinatorLayout";
import { EVALUATION_CATEGORIES } from "../../lib/evaluation";
import { formatDate } from "../../lib/format";
import { errorText, toast } from "../../lib/toast";
import { useEvaluationForm } from "../../lib/useFinalEvaluation";
import { usePagination } from "../../lib/usePagination";
import EvaluationFormEditor from "./EvaluationFormEditor";
import CoordinatorFilters from "./CoordinatorFilters";
import { GradeSheet } from "./FinalGrade";
import { coordinatorRequest } from "./request";
import { useCoordinatorFilter } from "./useCoordinatorFilter";
import { sameId } from "../../lib/ids";

type EvaluatorType = "supervisor" | "student" | "teacher";

type EvaluationRow = {
  id: number;
  student_id: string;
  student_name: string | null;
  company: string | null;
  evaluator_type: EvaluatorType;
  evaluator_name: string | null;
  category: string;
  rating: number;
  comments: string | null;
  eval_date: string | null;
  created_at: string;
  /** True for an evaluation this coordinator wrote, which they may change. */
  mine?: boolean;
};

type StudentOption = { student_id: string; name: string; company: string | null };

type Filter = "all" | EvaluatorType;

// The same list the supervisor portal uses, so ratings group together.
const CATEGORIES: readonly string[] = EVALUATION_CATEGORIES;

/** Who rated whom, in a sentence. */
function summaryOf(row: EvaluationRow): string {
  const student = row.student_name || row.student_id;
  if (row.evaluator_type === "supervisor") {
    return `${row.evaluator_name || "Supervisor"} rated ${student}`;
  }
  if (row.evaluator_type === "teacher") {
    return `${row.evaluator_name || "Coordinator"} (coordinator) rated ${student}`;
  }
  return `${student} rated their training at ${row.company || "their company"}`;
}

export default function CoordinatorEvaluations() {
  const [rows, setRows] = useState<EvaluationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [evaluating, setEvaluating] = useState(false);
  const [editing, setEditing] = useState<EvaluationRow | null>(null);
  const [removing, setRemoving] = useState<EvaluationRow | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  const remove = async () => {
    if (!removing) return;
    setRemoveBusy(true);
    try {
      await coordinatorRequest(`/api/evaluations/${removing.id}`, { method: "DELETE" });
      toast.success("Evaluation removed.");
      setRemoving(null);
      await load();
    } catch (removeError) {
      toast.error(errorText(removeError, "The evaluation could not be removed."));
    } finally {
      setRemoveBusy(false);
    }
  };

  const studentFilters = useCoordinatorFilter();
  const chosen = studentFilters.query;

  const load = useCallback(async () => {
    try {
      const data = await coordinatorRequest<{ evaluations: EvaluationRow[] }>(
        `/api/coordinator/evaluations${chosen ? `?${chosen}` : ""}`
      );
      setRows(data.evaluations || []);
      setError("");
    } catch (loadError) {
      setError(errorText(loadError, "Could not load evaluations."));
    } finally {
      setLoading(false);
    }
  }, [chosen]);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  const counts = useMemo(
    () => ({
      all: rows.length,
      supervisor: rows.filter((row) => row.evaluator_type === "supervisor").length,
      teacher: rows.filter((row) => row.evaluator_type === "teacher").length,
      student: rows.filter((row) => row.evaluator_type === "student").length,
    }),
    [rows]
  );

  const visible = useMemo(
    () => (filter === "all" ? rows : rows.filter((row) => row.evaluator_type === filter)),
    [rows, filter]
  );
  const pager = usePagination(visible, 15);
  const evaluationForm = useEvaluationForm("coordinator");
  const [editingForm, setEditingForm] = useState(false);

  return (
    <CoordinatorLayout
      title="Evaluations"
      subtitle="Ratings of students by supervisors and by you, and students' feedback on their companies."
      actions={
        <>
          <Button
            variant="secondary"
            icon="clipboard"
            onClick={() => setEditingForm(true)}
            disabled={evaluationForm.loaded && !evaluationForm.canEdit}
            title={evaluationForm.loaded && !evaluationForm.canEdit ? "Shared by every campus. Only the OJT Director changes it." : undefined}
          >
            Final evaluation form
          </Button>
          <Button icon="plus" onClick={() => setEvaluating(true)}>
            Evaluate a student
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <CoordinatorFilters
          state={studentFilters}
          note={studentFilters.active ? "Showing only evaluations of the students these choices leave." : undefined}
        />
        {/* Phase 1.5: HTE, instructor and final for the students the filters leave. */}
        <GradeSheet query={chosen} />
        {error && <ErrorNotice message={error} onRetry={() => void load()} />}

        {evaluationForm.loaded && !evaluationForm.canEdit && (
          <p className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
            The final evaluation form is shared by every campus, so only the OJT Director changes it.
          </p>
        )}
        {evaluationForm.form?.is_sample && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            Supervisors are filling in a <span className="font-semibold">sample</span> final
            evaluation form. Open "Final evaluation form" to enter the university's own criteria.
          </p>
        )}
        {editingForm && evaluationForm.loaded && (
          <EvaluationFormEditor
            form={evaluationForm.form}
            onClose={() => setEditingForm(false)}
            onSaved={() => {
              setEditingForm(false);
              void evaluationForm.reload();
            }}
          />
        )}

        <div className="w-full">
          <SummaryTiles
            label="Filter evaluations"
            value={filter}
            onChange={setFilter}
            tiles={[
              { value: "all", label: "All", count: counts.all, icon: "list", tone: "brand" },
              { value: "supervisor", label: "By supervisors", count: counts.supervisor, icon: "briefcase", tone: "brand" },
              { value: "teacher", label: "By coordinator", count: counts.teacher, icon: "user", tone: "brand" },
              { value: "student", label: "Company feedback", count: counts.student, icon: "building", tone: "brand" },
            ]}
          />
        </div>

        <Card>
          {loading ? (
            <SkeletonRows rows={5} />
          ) : visible.length === 0 ? (
            <EmptyState
              icon="star"
              title={rows.length === 0 ? "No evaluations yet" : "No evaluations of this kind"}
              description={
                rows.length === 0
                  ? "Evaluations from supervisors, students and you will be listed here."
                  : undefined
              }
            />
          ) : (
            <>
            <ul className="divide-y divide-slate-100">
              {pager.pageItems.map((row) => (
                <li key={row.id} className="px-4 py-4 sm:px-5">
                  <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900">{row.category}</p>
                      <p className="text-sm text-slate-600">{summaryOf(row)}</p>
                    </div>
                    <Stars value={row.rating} size={16} />
                  </div>
                  {row.comments && (
                    <p className="mt-2 whitespace-pre-line border-l-2 border-slate-200 pl-3 text-sm text-slate-700">
                      {row.comments}
                    </p>
                  )}
                  <p className="mt-2 text-xs text-slate-500">
                    {formatDate(row.eval_date || row.created_at)}
                  </p>
                  {row.mine && (
                    <div className="mt-1.5 flex gap-1">
                      <button
                        type="button"
                        onClick={() => setEditing(row)}
                        className="inline-flex items-center rounded-md px-2 min-h-11 text-sm font-medium text-psu-700 hover:bg-slate-100"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => setRemoving(row)}
                        className="inline-flex items-center rounded-md px-2 min-h-11 text-sm font-medium text-red-600 hover:bg-slate-100"
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <Pagination state={pager} noun="evaluation" />
            </>
          )}
        </Card>
      </div>

      <EvaluateDialog
        key={editing ? `edit-${editing.id}` : "new"}
        open={evaluating || editing !== null}
        editing={editing}
        onClose={() => {
          setEvaluating(false);
          setEditing(null);
        }}
        onSaved={() => {
          setEvaluating(false);
          setEditing(null);
          setFilter("all");
          void load();
        }}
      />

      <ConfirmDialog
        open={removing !== null}
        title="Remove this evaluation?"
        message={
          removing
            ? `Your ${removing.category} rating for ${
                removing.student_name || removing.student_id
              } will be deleted for them too. This cannot be undone.`
            : undefined
        }
        confirmLabel="Remove"
        cancelLabel="Keep it"
        tone="danger"
        busy={removeBusy}
        onConfirm={() => void remove()}
        onCancel={() => setRemoving(null)}
      />
    </CoordinatorLayout>
  );
}

function EvaluateDialog({
  open,
  editing,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** The evaluation being changed, or null when adding a new one. */
  editing: EvaluationRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [students, setStudents] = useState<StudentOption[]>([]);
  const [studentId, setStudentId] = useState(editing?.student_id ?? "");
  const [category, setCategory] = useState(editing?.category ?? CATEGORIES[0]);
  const [rating, setRating] = useState(editing ? Number(editing.rating) : 0);
  const [comments, setComments] = useState(editing?.comments ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || students.length > 0) return;
    coordinatorRequest<{ students: StudentOption[] }>("/api/coordinator/students?status=active")
      .then((data) => setStudents(data.students || []))
      .catch(() => setError("The student list could not be loaded."));
  }, [open, students.length]);

  const reset = () => {
    setStudentId("");
    setCategory(CATEGORIES[0]);
    setRating(0);
    setComments("");
    setError("");
  };

  const close = () => {
    if (saving) return;
    reset();
    onClose();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!studentId) return setError("Choose the student you are evaluating.");
    if (!rating) return setError("Choose a rating from 1 to 5 stars.");
    setSaving(true);
    setError("");
    try {
      await coordinatorRequest(editing ? `/api/evaluations/${editing.id}` : "/api/evaluations", {
        method: editing ? "PUT" : "POST",
        body: { student_id: studentId, category, rating, comments: comments.trim() || null },
      });
      const name =
        students.find((item) => sameId(item.student_id, studentId))?.name ||
        editing?.student_name ||
        "The student";
      toast.success(`Evaluation ${editing ? "updated" : "saved"}. ${name} has been notified.`);
      reset();
      onSaved();
    } catch (saveError) {
      setError(errorText(saveError, "The evaluation could not be saved."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title={editing ? "Edit evaluation" : "Evaluate a student"}
      description="The student sees this evaluation in their Resolution Center, under Evaluations."
      locked={saving}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" form="evaluation-form" busy={saving} failed={Boolean(error)}>
            {saving ? "Saving" : editing ? "Save changes" : "Save evaluation"}
          </Button>
        </>
      }
    >
      <form id="evaluation-form" onSubmit={submit} className="space-y-4" noValidate>
        <FormField label="Student" htmlFor="evaluation-student">
          <select
            id="evaluation-student"
            value={studentId}
            disabled={editing !== null}
            onChange={(event) => setStudentId(event.target.value)}
            className="field"
          >
            <option value="">Choose a student</option>
            {/* Keeps the name showing for a student who is no longer active. */}
            {editing && !students.some((item) => sameId(item.student_id, editing.student_id)) && (
              <option value={editing.student_id}>
                {editing.student_name || editing.student_id}
              </option>
            )}
            {students.map((item) => (
              <option key={item.student_id} value={item.student_id}>
                {item.name}
                {item.company ? ` · ${item.company}` : ""}
              </option>
            ))}
          </select>
        </FormField>
        <FormField label="What are you rating?" htmlFor="evaluation-category">
          <select
            id="evaluation-category"
            value={category}
            onChange={(event) => setCategory(event.target.value)}
            className="field"
          >
            {!CATEGORIES.includes(category) && <option>{category}</option>}
            {CATEGORIES.map((option) => (
              <option key={option}>{option}</option>
            ))}
          </select>
        </FormField>
        <div>
          <p className="mb-1 text-sm font-medium text-slate-700">Rating</p>
          <StarInput value={rating} onChange={setRating} label="Rating from 1 to 5 stars" />
        </div>
        <FormField label="Comments" htmlFor="evaluation-comments" optional>
          <textarea
            id="evaluation-comments"
            rows={4}
            maxLength={2000}
            value={comments}
            onChange={(event) => setComments(event.target.value)}
            className="field resize-none"
          />
        </FormField>
        <FormError message={error} />
      </form>
    </Modal>
  );
}
