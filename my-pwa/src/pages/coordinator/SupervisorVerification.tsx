import { useState } from "react";
import ProfileCompleteness, { type Completeness } from "../../components/ProfileCompleteness";
import { Button, Card, CardHeader, StatusBadge } from "../../components/ui";
import { errorText, toast } from "../../lib/toast";
import { coordinatorRequest } from "./request";

/*
| The coordinator's side of a supervisor's profile (Plan B Task 9, design B
| section 8): the Coordinator-Verified fields, and Verify, Suspend, Restore.
| A suspended supervisor can sign in and read, and approves nothing.
*/

export type Verification = {
  verification_status: "unverified" | "verified" | "suspended";
  can_sign: boolean;
  authority_ref: string | null;
  valid_id_checked_on: string | null;
  orientation_on: string | null;
  moa_reference: string | null;
};

const TONE = { verified: "good", unverified: "neutral", suspended: "bad" } as const;
const LABEL = { verified: "Verified", unverified: "Not verified", suspended: "Suspended" } as const;

export default function SupervisorVerification({
  supervisorId,
  verification,
  completeness,
  onChanged,
}: {
  supervisorId: string;
  verification: Verification;
  completeness: Completeness;
  onChanged: () => void;
}) {
  const [canSign, setCanSign] = useState(verification.can_sign);
  const [authority, setAuthority] = useState(verification.authority_ref ?? "");
  const [idSeen, setIdSeen] = useState(verification.valid_id_checked_on ?? "");
  const [orientation, setOrientation] = useState(verification.orientation_on ?? "");
  const [moa, setMoa] = useState(verification.moa_reference ?? "");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const send = async (action: "verify" | "suspend" | "restore" | "save") => {
    setBusy(action);
    setError("");
    try {
      const data = await coordinatorRequest<{ message: string }>(
        `/api/coordinator/supervisors/${encodeURIComponent(supervisorId)}/verification`,
        {
          method: "PATCH",
          body: {
            can_sign: canSign,
            authority_ref: authority,
            valid_id_checked_on: idSeen,
            orientation_on: orientation,
            moa_reference: moa,
            ...(action === "save" ? {} : { action }),
          },
        }
      );
      toast.success(data.message);
      onChanged();
    } catch (sendError) {
      setError(errorText(sendError, "That could not be saved."));
    } finally {
      setBusy("");
    }
  };

  const status = verification.verification_status;
  return (
    <Card>
      <CardHeader
        icon="shield"
        title="Verification"
        description="What you have checked. Signing needs the authority; a suspended supervisor approves nothing."
        action={<StatusBadge status={LABEL[status]} tone={TONE[status]} />}
      />
      <div className="space-y-4 px-4 pb-5 pt-3 sm:px-5">
        <ProfileCompleteness completeness={completeness} audience="coordinator" />
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex items-start gap-2 text-sm text-slate-700 sm:col-span-2">
            <input type="checkbox" checked={canSign} onChange={(event) => setCanSign(event.target.checked)} className="mt-1" />
            <span>May sign time records and the final evaluation</span>
          </label>
          <Text id="sv-authority" label="Designation letter, reference or date" value={authority} onChange={setAuthority} wide />
          <Text id="sv-id" label="Date a valid ID was seen" value={idSeen} onChange={setIdSeen} type="date" />
          <Text id="sv-orientation" label="Orientation date" value={orientation} onChange={setOrientation} type="date" />
          <Text id="sv-moa" label="MOA reference" value={moa} onChange={setMoa} wide />
        </div>
        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" busy={busy === "save"} onClick={() => void send("save")}>
            Save checks
          </Button>
          {status !== "verified" && (
            <Button busy={busy === "verify"} onClick={() => void send("verify")}>
              Verify
            </Button>
          )}
          {status !== "suspended" && (
            <Button variant="secondary" busy={busy === "suspend"} onClick={() => void send("suspend")}>
              Suspend
            </Button>
          )}
          {status === "suspended" && (
            <Button variant="secondary" busy={busy === "restore"} onClick={() => void send("restore")}>
              Restore
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

function Text({
  id,
  label,
  value,
  onChange,
  type = "text",
  wide = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  wide?: boolean;
}) {
  return (
    <div className={wide ? "sm:col-span-2" : undefined}>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-slate-700">
        {label}
      </label>
      <input id={id} type={type} value={value} onChange={(event) => onChange(event.target.value)} className="field" />
    </div>
  );
}
