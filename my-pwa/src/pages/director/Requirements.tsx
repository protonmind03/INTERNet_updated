import DirectorLayout from "../../layouts/DirectorLayout";
import RequiredDocuments from "../coordinator/RequiredDocuments";

/*
| The OJT requirements, for the Director: every requirement of every
| program. One asked of every program is a shared record; once a Director
| is active only staff covering every campus change it, so it is changed
| here (backend routes/requirements.ts). The list and its dialogs are the
| coordinator's own (pages/coordinator/RequiredDocuments.tsx), with the
| Director's session.
*/

export default function DirectorRequirements() {
  return (
    <DirectorLayout title="Requirements">
      <p className="mb-4 max-w-[65ch] text-sm text-slate-700">
        The documents students submit. A requirement you add is asked of every program; coordinators add their own
        programs' requirements on their Deliverables page.
      </p>
      <RequiredDocuments role="director" />
    </DirectorLayout>
  );
}
