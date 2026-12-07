import { useState } from "react";
import { Button, Card, CardHeader, SkeletonRows } from "../../components/ui";
import DirectorLayout from "../../layouts/DirectorLayout";
import { useEvaluationForm } from "../../lib/useFinalEvaluation";
import EvaluationFormEditor from "../coordinator/EvaluationFormEditor";

/*
| The final evaluation form (FM-13), for the Director: the one form every
| campus's supervisors fill in. It is a shared record, so once a Director is
| active it is changed here (backend routes/evaluationForm.ts). The editor
| is the coordinator's own (pages/coordinator/EvaluationFormEditor.tsx),
| with the Director's session. Saving starts a new form; evaluations
| already submitted keep the criteria they were written on.
*/

export default function DirectorEvaluationForm() {
  const evaluationForm = useEvaluationForm("director");
  const [editing, setEditing] = useState(false);
  const form = evaluationForm.form;

  return (
    <DirectorLayout
      title="Evaluation form"
      actions={
        <Button
          variant="secondary"
          icon="clipboard"
          onClick={() => setEditing(true)}
          disabled={!evaluationForm.loaded || !evaluationForm.canEdit}
        >
          Edit the form
        </Button>
      }
    >
      <div className="space-y-4">
        <p className="max-w-[65ch] text-sm text-slate-700">
          The final evaluation (FM-13): what supervisors rate each intern on at the end of the OJT, on every campus. A change applies to evaluations
          written from now on.
        </p>
        {evaluationForm.loaded && !evaluationForm.canEdit && (
          <p className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
            Your account cannot change the form. Ask the IT administrator to check your access.
          </p>
        )}
        {form?.is_sample && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            Supervisors are filling in a <span className="font-semibold">sample</span> form. Choose "Edit the form" to
            enter the university's own criteria.
          </p>
        )}
        <Card>
          <CardHeader
            icon="clipboard"
            title={form ? form.name : "No form yet"}
            description={form ? `Rated from 1 to ${form.scale_max}. ${form.criteria.length} criteria.` : undefined}
          />
          {!evaluationForm.loaded ? (
            <div className="p-4">
              <SkeletonRows rows={4} />
            </div>
          ) : form ? (
            <ol className="mt-3 divide-y divide-slate-100 border-t border-slate-100">
              {form.criteria.map((criterion) => (
                <li key={criterion.key} className="px-4 py-3 sm:px-5">
                  <p className="font-semibold text-(--role-ink)">
                    {criterion.label}
                    {criterion.weight !== undefined && <span className="font-normal text-slate-600"> · {criterion.weight}%</span>}
                  </p>
                  {criterion.description && <p className="mt-0.5 text-sm text-slate-700">{criterion.description}</p>}
                </li>
              ))}
            </ol>
          ) : (
            <p className="px-4 py-3 text-sm text-slate-700 sm:px-5">Choose "Edit the form" to write the first one.</p>
          )}
        </Card>
      </div>
      {editing && evaluationForm.loaded && (
        <EvaluationFormEditor
          role="director"
          form={form}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void evaluationForm.reload();
          }}
        />
      )}
    </DirectorLayout>
  );
}
