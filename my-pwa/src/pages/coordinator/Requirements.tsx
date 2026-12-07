import { Link, useSearchParams } from "react-router-dom";
import Icon from "../../components/Icon";
import { Card, CardHeader } from "../../components/ui";
import CoordinatorLayout from "../../layouts/CoordinatorLayout";
import RequiredDocuments from "./RequiredDocuments";

/*
 * Coordinator use case "Set OJT Requirements":
 *  - the documents every student must submit, and
 *  - where each student's weekly OJT schedule is set (it is no longer edited here).
 * Required hours stay on the student's account (Students page).
 */

export default function CoordinatorRequirements() {
  return (
    <CoordinatorLayout
      title="Deliverables"
      subtitle="What students must submit, when it is due and who reviews it."
    >
      <div className="grid items-start gap-6 xl:grid-cols-3">
        <RequiredDocuments />
        <StudentSchedule />
      </div>
    </CoordinatorLayout>
  );
}

/*
|--------------------------------------------------------------------------
| STUDENT SCHEDULE
|--------------------------------------------------------------------------
*/

/**
 * Schedules used to be edited here, one student at a time. They are now
 * set where the students are: one student's on their record, a whole
 * block's from Programs or Students. This card says so, and an old link
 * that named a student ("?student=") still leads to that student.
 */
function StudentSchedule() {
  const [searchParams] = useSearchParams();
  const selected = searchParams.get("student") || "";
  return (
    <Card>
      <CardHeader icon="calendar" title="Schedules" description="The days and hours students report for OJT." />
      <div className="mt-3 space-y-3 border-t border-slate-100 px-4 py-4 text-sm text-slate-700 sm:px-5">
        <p className="flex items-start gap-2 rounded-lg bg-slate-100 px-3 py-2.5">
          <Icon name="info" size={16} className="mt-0.5 shrink-0 text-slate-500" />
          <span>
            A student's schedule is on their own record, under the Schedule tab, beside their attendance
            and hours.
            {selected && (
              <>
                {" "}
                <Link
                  to={`/coordinator/students/${encodeURIComponent(selected)}?tab=schedule`}
                  className="font-semibold text-psu-700 hover:underline"
                >
                  Open this student's record
                </Link>
              </>
            )}
          </span>
        </p>
        <p>
          To give every student of a block the same schedule, open{" "}
          <Link to="/coordinator/programs" className="font-semibold text-psu-700 hover:underline">
            Programs
          </Link>
          , find the block, and choose "Set schedule". The same button is on{" "}
          <Link to="/coordinator/students" className="font-semibold text-psu-700 hover:underline">
            Students
          </Link>{" "}
          once a block is chosen in the filters.
        </p>
      </div>
    </Card>
  );
}
