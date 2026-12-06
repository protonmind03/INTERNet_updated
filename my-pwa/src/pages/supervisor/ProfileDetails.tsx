import { useState } from "react";
import SignaturePad from "../../components/SignaturePad";
import { Button, Card } from "../../components/ui";
import { API_URL, withSupervisorAuth } from "../../lib/api";
import type { SignatureOutput } from "../../lib/signature";
import { errorText, toast } from "../../lib/toast";

/*
| The supervisor's own profile fields beyond name, email and department
| (Plan B Task 9, design B section 8): what FM-13 needs (position and a
| signature), what the placement uses (capacity, arrangement, expertise) and
| the privacy agreement. Nothing here is required to sign in; each field says
| what it is for.
*/

export type ProfileDetails = {
  position: string | null;
  employee_id: string | null;
  max_trainees: number;
  work_arrangement: string | null;
  schedule: string | null;
  expertise: string[];
  prc_license: string | null;
  has_esignature: boolean;
  privacy_consent_current: boolean;
  privacy_notice_version: string;
};

type Saved = { supervisor: ProfileDetails; completeness: unknown; message?: string };

export default function ProfileDetailsCard({
  supervisorId,
  name,
  email,
  details,
  onSaved,
}: {
  supervisorId: string;
  name: string;
  email: string;
  details: ProfileDetails;
  onSaved: (data: Saved) => void;
}) {
  const [position, setPosition] = useState(details.position ?? "");
  const [employeeId, setEmployeeId] = useState(details.employee_id ?? "");
  const [capacity, setCapacity] = useState(String(details.max_trainees));
  const [arrangement, setArrangement] = useState(details.work_arrangement ?? "");
  const [schedule, setSchedule] = useState(details.schedule ?? "");
  const [expertise, setExpertise] = useState(details.expertise.join(", "));
  const [licence, setLicence] = useState(details.prc_license ?? "");
  const [agree, setAgree] = useState(false);
  const [saving, setSaving] = useState(false);
  const [signing, setSigning] = useState(false);
  const [signatureSaving, setSignatureSaving] = useState(false);
  const [error, setError] = useState("");

  const route = `${API_URL}/api/supervisors/${encodeURIComponent(supervisorId)}`;

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const tags = expertise.split(",").map((tag) => tag.trim()).filter(Boolean);
    setSaving(true);
    setError("");
    try {
      const response = await fetch(
        `${route}/profile`,
        withSupervisorAuth({
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            email,
            position,
            employee_id: employeeId,
            max_trainees: Number(capacity),
            work_arrangement: arrangement,
            schedule,
            expertise: tags,
            prc_license: licence,
            ...(agree ? { privacy_consent_version: details.privacy_notice_version } : {}),
          }),
        })
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Your details could not be saved.");
      setAgree(false);
      onSaved(data);
      toast.success("Details saved.");
    } catch (saveError) {
      setError(errorText(saveError, "Your details could not be saved."));
    } finally {
      setSaving(false);
    }
  };

  const saveSignature = async (output: SignatureOutput) => {
    setSignatureSaving(true);
    try {
      const response = await fetch(
        `${route}/signature`,
        withSupervisorAuth({ method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(output) })
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Your signature could not be saved.");
      onSaved({ supervisor: { ...details, has_esignature: true }, completeness: undefined });
      setSigning(false);
      toast.success("Signature saved.");
    } catch (saveError) {
      toast.error(errorText(saveError, "Your signature could not be saved."));
    } finally {
      setSignatureSaving(false);
    }
  };

  return (
    <Card>
      <form onSubmit={save} className="p-4 sm:p-5" noValidate>
        <h2 className="text-[16px] font-bold text-slate-900">Work details</h2>
        <p className="mt-1 text-sm text-slate-600">Your position and signature are needed to sign the final evaluation.</p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field id="pd-position" label="Position" value={position} onChange={setPosition} max={120} />
          <Field id="pd-employee" label="Employee ID" value={employeeId} onChange={setEmployeeId} max={40} />
          <Field id="pd-capacity" label="Most trainees you can take" value={capacity} onChange={setCapacity} max={2} type="number" />
          <div>
            <label htmlFor="pd-arrangement" className="mb-1.5 block text-sm font-medium text-slate-700">
              Work arrangement
            </label>
            <select id="pd-arrangement" value={arrangement} onChange={(event) => setArrangement(event.target.value)} className="field">
              <option value="">Not set</option>
              <option value="onsite">On site</option>
              <option value="hybrid">Hybrid</option>
              <option value="remote">Remote</option>
            </select>
          </div>
          <Field id="pd-schedule" label="Schedule" value={schedule} onChange={setSchedule} max={200} wide />
          <Field id="pd-expertise" label="Areas of expertise (separate with commas)" value={expertise} onChange={setExpertise} max={400} wide />
          <Field id="pd-licence" label="Professional licence, if any" value={licence} onChange={setLicence} max={120} wide />
        </div>

        {!details.privacy_consent_current && (
          <label className="mt-4 flex items-start gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={agree} onChange={(event) => setAgree(event.target.checked)} className="mt-1" />
            <span>I agree to the privacy notice, the same one your interns accept.</span>
          </label>
        )}
        {error && (
          <p role="alert" className="mt-3 text-sm text-red-600">
            {error}
          </p>
        )}
        <Button type="submit" busy={saving} doneLabel="Saved" failed={Boolean(error)} className="mt-4">
          {saving ? "Saving" : "Save details"}
        </Button>
      </form>

      <section aria-labelledby="sv-signature" className="border-t border-slate-100 p-4 sm:p-5">
        <h2 id="sv-signature" className="text-[16px] font-bold text-slate-900">
          Signature
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          {details.has_esignature ? "A signature is on file. Draw it again to replace it." : "Not set. Draw it once; it goes on the final evaluation."}
        </p>
        {signing ? (
          <div className="mt-3">
            <SignaturePad onSave={saveSignature} saving={signatureSaving} onCancel={() => setSigning(false)} />
          </div>
        ) : (
          <Button icon="edit" onClick={() => setSigning(true)} className="mt-3">
            {details.has_esignature ? "Sign again" : "Add signature"}
          </Button>
        )}
      </section>
    </Card>
  );
}

function Field({
  id,
  label,
  value,
  onChange,
  max,
  type = "text",
  wide = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  max: number;
  type?: string;
  wide?: boolean;
}) {
  return (
    <div className={wide ? "sm:col-span-2" : undefined}>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-slate-700">
        {label}
      </label>
      <input
        id={id}
        type={type}
        inputMode={type === "number" ? "numeric" : undefined}
        maxLength={type === "number" ? undefined : max}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="field"
      />
    </div>
  );
}
