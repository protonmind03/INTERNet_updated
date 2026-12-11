import { useState } from "react";
import { Button, Card, FormError, FormField } from "../../components/ui";
import { API_URL, withStudentAuth } from "../../lib/api";
import { updateStoredAccount } from "../../lib/session";
import { errorText, toast } from "../../lib/toast";

/*
| The student's PSU Student Master File & life-data details (migrations 078 & 115),
| saved through PUT /api/students/:id/personal:
|
|   Personal Data   Surname, First/Middle Name, Suffix, Student Batch, Student Class,
|                   Sex, Province Origin, Nationality, Religion, Date of Birth (with
|                   automatic age computation), Place of Birth, Civil Status, Birth
|                   Order, LRN, Mother Tongue.
|   Address         Structured Philippine Address (Region, Province, Municipality/City,
|                   ZIP/Postal Code, Barangay, Street/Subdivision) -> auto-composes
|                   current_address.
|   Guardian Info   Guardian Name, Phone Number, Relationship, Guardian Job, and
|                   Guardian/Home Address -> auto-composes home_address.
|   Other Info      Financial Source.
|   SSS, Pag-IBIG   On Contact; advised for employment after OJT.
*/

export type Personal = {
  name?: string;
  first_name?: string | null;
  middle_name?: string | null;
  last_name?: string | null;
  suffix?: string | null;
  student_batch?: string | null;
  student_class?: string | null;
  province_origin?: string | null;
  nationality?: string | null;
  religion?: string | null;
  date_of_birth?: string | null;
  place_of_birth?: string | null;
  age?: number | null;
  sex?: "female" | "male" | null;
  civil_status?: "single" | "married" | "widowed" | "separated" | null;
  birth_order?: string | null;
  lrn?: string | null;
  mother_tongue?: string | null;
  address_region?: string | null;
  address_province?: string | null;
  address_city?: string | null;
  address_zip?: string | null;
  address_barangay?: string | null;
  address_street?: string | null;
  current_address?: string | null;
  home_address?: string | null;
  guardian_name?: string | null;
  guardian_phone?: string | null;
  guardian_relationship?: string | null;
  guardian_job?: string | null;
  guardian_address_region?: string | null;
  guardian_address_province?: string | null;
  guardian_address_city?: string | null;
  guardian_address_zip?: string | null;
  guardian_address_barangay?: string | null;
  guardian_address_street?: string | null;
  financial_source?: string | null;
  sss_number?: string | null;
  pagibig_number?: string | null;
};

type PersonalPayload = Partial<Record<Exclude<keyof Personal, "name" | "age">, string | null>>;

const PH_REGIONS = [
  "REGION I",
  "REGION II",
  "REGION III",
  "REGION IV-A",
  "REGION IV-B",
  "REGION V",
  "REGION VI",
  "REGION VII",
  "REGION VIII",
  "REGION IX",
  "REGION X",
  "REGION XI",
  "REGION XII",
  "REGION XIII",
  "NCR",
  "CAR",
  "BARMM",
];

const STUDENT_CLASSES = ["Old Student", "New Student", "Transferee", "Returning Student"];
const BIRTH_ORDERS = ["1st", "2nd", "3rd", "4th", "5th", "6th", "7th", "8th", "9th", "10th+"];
const FINANCIAL_SOURCES = [
  "Parents",
  "Scholarship / Grant",
  "Working Student / Self-Supporting",
  "Relatives / Guardian",
  "Educational Plan",
  "Other",
];

async function savePersonal(studentId: string, body: PersonalPayload): Promise<Personal> {
  const response = await fetch(
    `${API_URL}/api/students/${encodeURIComponent(studentId)}/personal`,
    withStudentAuth({ method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || "Your details could not be saved. Try again.");
  return data.personal as Personal;
}

function previewAge(dob: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
  const [by, bm, bd] = dob.split("-").map(Number);
  const now = new Date();
  let age = now.getFullYear() - by;
  if (now.getMonth() + 1 < bm || (now.getMonth() + 1 === bm && now.getDate() < bd)) age -= 1;
  return age >= 0 && age <= 120 ? age : null;
}

/** Structured PSU Student Master File life data used to auto-prefill and lock all OJT forms. */
export function LifeDataCard({
  studentId,
  personal,
  emergencyContactName,
  onSaved,
}: {
  studentId: string;
  personal: Personal;
  emergencyContactName?: string | null;
  onSaved: (personal: Personal) => void;
}) {
  // Personal Data
  const [lastName, setLastName] = useState(personal.last_name ?? "");
  const [firstName, setFirstName] = useState(personal.first_name ?? "");
  const [middleName, setMiddleName] = useState(personal.middle_name ?? "");
  const [suffix, setSuffix] = useState(personal.suffix ?? "");
  const [studentBatch, setStudentBatch] = useState(personal.student_batch ?? "");
  const [studentClass, setStudentClass] = useState(personal.student_class ?? "");
  const [sex, setSex] = useState<string>(personal.sex ?? "");
  const [provinceOrigin, setProvinceOrigin] = useState(personal.province_origin ?? "");
  const [nationality, setNationality] = useState(personal.nationality ?? "Filipino");
  const [religion, setReligion] = useState(personal.religion ?? "");
  const [dob, setDob] = useState(personal.date_of_birth ?? "");
  const [placeOfBirth, setPlaceOfBirth] = useState(personal.place_of_birth ?? "");
  const [civilStatus, setCivilStatus] = useState<string>(personal.civil_status ?? "");
  const [birthOrder, setBirthOrder] = useState(personal.birth_order ?? "");
  const [lrn, setLrn] = useState(personal.lrn ?? "");
  const [motherTongue, setMotherTongue] = useState(personal.mother_tongue ?? "");

  // Current Address (structured Philippine address)
  const [addrRegion, setAddrRegion] = useState(personal.address_region ?? "");
  const [addrProvince, setAddrProvince] = useState(personal.address_province ?? "");
  const [addrCity, setAddrCity] = useState(personal.address_city ?? "");
  const [addrZip, setAddrZip] = useState(personal.address_zip ?? "");
  const [addrBarangay, setAddrBarangay] = useState(personal.address_barangay ?? "");
  const [addrStreet, setAddrStreet] = useState(personal.address_street ?? "");

  // Guardian Information & Home Address
  const [guardianName, setGuardianName] = useState(personal.guardian_name ?? "");
  const [guardianPhone, setGuardianPhone] = useState(personal.guardian_phone ?? "");
  const [guardianRelationship, setGuardianRelationship] = useState(personal.guardian_relationship ?? "");
  const [guardianJob, setGuardianJob] = useState(personal.guardian_job ?? "");
  const [gRegion, setGRegion] = useState(personal.guardian_address_region ?? "");
  const [gProvince, setGProvince] = useState(personal.guardian_address_province ?? "");
  const [gCity, setGCity] = useState(personal.guardian_address_city ?? "");
  const [gZip, setGZip] = useState(personal.guardian_address_zip ?? "");
  const [gBarangay, setGBarangay] = useState(personal.guardian_address_barangay ?? "");
  const [gStreet, setGStreet] = useState(personal.guardian_address_street ?? "");

  // Other Information
  const [financialSource, setFinancialSource] = useState(personal.financial_source ?? "");

  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const computedAge = previewAge(dob);

  const copyCurrentToGuardianAddress = () => {
    setGRegion(addrRegion);
    setGProvince(addrProvince);
    setGCity(addrCity);
    setGZip(addrZip);
    setGBarangay(addrBarangay);
    setGStreet(addrStreet);
  };

  const changed =
    lastName.trim() !== (personal.last_name ?? "") ||
    firstName.trim() !== (personal.first_name ?? "") ||
    middleName.trim() !== (personal.middle_name ?? "") ||
    suffix.trim() !== (personal.suffix ?? "") ||
    studentBatch.trim() !== (personal.student_batch ?? "") ||
    studentClass !== (personal.student_class ?? "") ||
    sex !== (personal.sex ?? "") ||
    provinceOrigin.trim() !== (personal.province_origin ?? "") ||
    nationality.trim() !== (personal.nationality ?? "") ||
    religion.trim() !== (personal.religion ?? "") ||
    dob !== (personal.date_of_birth ?? "") ||
    placeOfBirth.trim() !== (personal.place_of_birth ?? "") ||
    civilStatus !== (personal.civil_status ?? "") ||
    birthOrder !== (personal.birth_order ?? "") ||
    lrn.trim() !== (personal.lrn ?? "") ||
    motherTongue.trim() !== (personal.mother_tongue ?? "") ||
    addrRegion !== (personal.address_region ?? "") ||
    addrProvince.trim() !== (personal.address_province ?? "") ||
    addrCity.trim() !== (personal.address_city ?? "") ||
    addrZip.trim() !== (personal.address_zip ?? "") ||
    addrBarangay.trim() !== (personal.address_barangay ?? "") ||
    addrStreet.trim() !== (personal.address_street ?? "") ||
    guardianName.trim() !== (personal.guardian_name ?? "") ||
    guardianPhone.trim() !== (personal.guardian_phone ?? "") ||
    guardianRelationship.trim() !== (personal.guardian_relationship ?? "") ||
    guardianJob.trim() !== (personal.guardian_job ?? "") ||
    gRegion !== (personal.guardian_address_region ?? "") ||
    gProvince.trim() !== (personal.guardian_address_province ?? "") ||
    gCity.trim() !== (personal.guardian_address_city ?? "") ||
    gZip.trim() !== (personal.guardian_address_zip ?? "") ||
    gBarangay.trim() !== (personal.guardian_address_barangay ?? "") ||
    gStreet.trim() !== (personal.guardian_address_street ?? "") ||
    financialSource !== (personal.financial_source ?? "");

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (dob && (computedAge === null || computedAge < 14 || computedAge > 90)) {
      setError("Check your date of birth and try again.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const saved = await savePersonal(studentId, {
        last_name: lastName.trim() || null,
        first_name: firstName.trim() || null,
        middle_name: middleName.trim() || null,
        suffix: suffix.trim() || null,
        student_batch: studentBatch.trim() || null,
        student_class: studentClass || null,
        sex: sex || null,
        province_origin: provinceOrigin.trim() || null,
        nationality: nationality.trim() || null,
        religion: religion.trim() || null,
        date_of_birth: dob || null,
        place_of_birth: placeOfBirth.trim() || null,
        civil_status: civilStatus || null,
        birth_order: birthOrder || null,
        lrn: lrn.trim() || null,
        mother_tongue: motherTongue.trim() || null,
        address_region: addrRegion || null,
        address_province: addrProvince.trim() || null,
        address_city: addrCity.trim() || null,
        address_zip: addrZip.trim() || null,
        address_barangay: addrBarangay.trim() || null,
        address_street: addrStreet.trim() || null,
        guardian_name: guardianName.trim() || null,
        guardian_phone: guardianPhone.trim() || null,
        guardian_relationship: guardianRelationship.trim() || null,
        guardian_job: guardianJob.trim() || null,
        guardian_address_region: gRegion || null,
        guardian_address_province: gProvince.trim() || null,
        guardian_address_city: gCity.trim() || null,
        guardian_address_zip: gZip.trim() || null,
        guardian_address_barangay: gBarangay.trim() || null,
        guardian_address_street: gStreet.trim() || null,
        financial_source: financialSource || null,
      });
      if (saved.name) {
        updateStoredAccount("student", { name: saved.name });
      }
      onSaved(saved);
      toast.success("Student profile details saved. Your OJT forms are now updated.");
    } catch (saveError) {
      setError(errorText(saveError, "Your personal details could not be saved. Try again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <form onSubmit={save} className="space-y-6 p-4 sm:p-5" noValidate>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 className="text-[15px] font-bold text-slate-900">Personal Data (PSU Student Master File)</h3>
            <p className="mt-0.5 text-sm text-slate-600">
              Fill this out once. These details automatically pre-fill and lock across all your OJT forms.
            </p>
          </div>
          <span className="rounded-full bg-psu-50 px-2.5 py-1 text-xs font-semibold text-psu-700">
            Auto-fills &amp; locks forms
          </span>
        </div>

        {/* Name & Student Classification */}
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Surname" htmlFor="life-last-name">
            <input id="life-last-name" type="text" autoComplete="family-name" maxLength={80} value={lastName} onChange={(e) => setLastName(e.target.value)} className="field" />
          </FormField>
          <FormField label="First Name" htmlFor="life-first-name">
            <input id="life-first-name" type="text" autoComplete="given-name" maxLength={80} value={firstName} onChange={(e) => setFirstName(e.target.value)} className="field" />
          </FormField>
          <FormField label="Middle Name" htmlFor="life-middle-name" optional>
            <input id="life-middle-name" type="text" autoComplete="additional-name" maxLength={80} value={middleName} onChange={(e) => setMiddleName(e.target.value)} className="field" />
          </FormField>
          <FormField label="Suffix" htmlFor="life-suffix" optional>
            <input id="life-suffix" type="text" maxLength={20} placeholder="Jr., III" value={suffix} onChange={(e) => setSuffix(e.target.value)} className="field" />
          </FormField>
          <FormField label="Student Batch" htmlFor="life-batch" optional>
            <input id="life-batch" type="text" maxLength={20} placeholder="e.g. 2024" value={studentBatch} onChange={(e) => setStudentBatch(e.target.value)} className="field" />
          </FormField>
          <FormField label="Student Class" htmlFor="life-class" optional>
            <select id="life-class" value={studentClass} onChange={(e) => setStudentClass(e.target.value)} className="field">
              <option value="">Select</option>
              {STUDENT_CLASSES.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </FormField>
        </div>

        {/* Demographics */}
        <div className="grid gap-4 sm:grid-cols-3">
          <FormField label="Sex" htmlFor="life-sex" hint="Also used for medical requirements">
            <select id="life-sex" value={sex} onChange={(e) => setSex(e.target.value)} className="field">
              <option value="">Not given</option>
              <option value="male">Male</option>
              <option value="female">Female</option>
            </select>
          </FormField>
          <FormField
            label="Date of Birth"
            htmlFor="life-dob"
            hint={computedAge !== null ? `${computedAge} yrs. old (auto-computed)` : "Automatic age computation"}
          >
            <input id="life-dob" type="date" value={dob} onChange={(e) => setDob(e.target.value)} className="field" />
          </FormField>
          <FormField label="Civil Status" htmlFor="life-civil-status">
            <select id="life-civil-status" value={civilStatus} onChange={(e) => setCivilStatus(e.target.value)} className="field">
              <option value="">Not given</option>
              <option value="single">Single</option>
              <option value="married">Married</option>
              <option value="widowed">Widowed</option>
              <option value="separated">Separated</option>
            </select>
          </FormField>
          <FormField label="Place of Birth" htmlFor="life-pob" className="sm:col-span-2">
            <input id="life-pob" type="text" maxLength={150} placeholder="City/Municipality, Province" value={placeOfBirth} onChange={(e) => setPlaceOfBirth(e.target.value)} className="field" />
          </FormField>
          <FormField label="Province Origin" htmlFor="life-prov-origin" optional>
            <input id="life-prov-origin" type="text" maxLength={100} placeholder="e.g. PANGASINAN" value={provinceOrigin} onChange={(e) => setProvinceOrigin(e.target.value)} className="field" />
          </FormField>
          <FormField label="Nationality" htmlFor="life-nationality">
            <input id="life-nationality" type="text" maxLength={80} placeholder="Filipino" value={nationality} onChange={(e) => setNationality(e.target.value)} className="field" />
          </FormField>
          <FormField label="Religion" htmlFor="life-religion" optional>
            <input id="life-religion" type="text" maxLength={100} value={religion} onChange={(e) => setReligion(e.target.value)} className="field" />
          </FormField>
          <FormField label="Birth Order" htmlFor="life-birth-order" optional>
            <select id="life-birth-order" value={birthOrder} onChange={(e) => setBirthOrder(e.target.value)} className="field">
              <option value="">Select</option>
              {BIRTH_ORDERS.map((b) => (
                <option key={b} value={b}>{b}</option>
              ))}
            </select>
          </FormField>
          <FormField label="LRN (Learner Reference No.)" htmlFor="life-lrn" optional>
            <input id="life-lrn" type="text" inputMode="numeric" maxLength={30} value={lrn} onChange={(e) => setLrn(e.target.value)} className="field" />
          </FormField>
          <FormField label="Mother Tongue" htmlFor="life-mother-tongue" optional className="sm:col-span-2">
            <input id="life-mother-tongue" type="text" maxLength={80} placeholder="e.g. Filipino, Pangasinan, Ilocano" value={motherTongue} onChange={(e) => setMotherTongue(e.target.value)} className="field" />
          </FormField>
        </div>

        {/* Current Address */}
        <div className="border-t border-(--role-hairline) pt-5">
          <h4 className="text-sm font-bold text-slate-900">Address (Current / Mailing)</h4>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <FormField label="Region" htmlFor="addr-region">
              <select id="addr-region" value={addrRegion} onChange={(e) => setAddrRegion(e.target.value)} className="field">
                <option value="">Select region</option>
                {PH_REGIONS.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </FormField>
            <FormField label="Province" htmlFor="addr-province">
              <input id="addr-province" type="text" maxLength={100} placeholder="e.g. PANGASINAN" value={addrProvince} onChange={(e) => setAddrProvince(e.target.value)} className="field" />
            </FormField>
            <FormField label="Municipality / City" htmlFor="addr-city">
              <input id="addr-city" type="text" maxLength={100} placeholder="e.g. DAGUPAN CITY" value={addrCity} onChange={(e) => setAddrCity(e.target.value)} className="field" />
            </FormField>
            <FormField label="Barangay" htmlFor="addr-barangay">
              <input id="addr-barangay" type="text" maxLength={100} value={addrBarangay} onChange={(e) => setAddrBarangay(e.target.value)} className="field" />
            </FormField>
            <FormField label="ZIP / Postal Code" htmlFor="addr-zip" optional>
              <input id="addr-zip" type="text" inputMode="numeric" maxLength={15} placeholder="2400" value={addrZip} onChange={(e) => setAddrZip(e.target.value)} className="field" />
            </FormField>
            <FormField label="Street / Village / Subdivision" htmlFor="addr-street" className="sm:col-span-3">
              <input id="addr-street" type="text" maxLength={200} placeholder="House/Lot No., Street Name, Subdivision" value={addrStreet} onChange={(e) => setAddrStreet(e.target.value)} className="field" />
            </FormField>
          </div>
        </div>

        {/* Guardian Information */}
        <div className="border-t border-(--role-hairline) pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-bold text-slate-900">Guardian Information &amp; Home Address</h4>
            <div className="flex flex-wrap gap-3">
              {emergencyContactName?.trim() && guardianName.trim() !== emergencyContactName.trim() && (
                <button type="button" onClick={() => setGuardianName(emergencyContactName.trim())} className="text-xs font-semibold text-psu-700 hover:underline">
                  Copy emergency contact name
                </button>
              )}
              {(addrCity.trim() || addrStreet.trim()) && (
                <button type="button" onClick={copyCurrentToGuardianAddress} className="text-xs font-semibold text-psu-700 hover:underline">
                  Same address as above
                </button>
              )}
            </div>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <FormField label="Guardian Full Name" htmlFor="life-guardian">
              <input id="life-guardian" type="text" maxLength={150} value={guardianName} onChange={(e) => setGuardianName(e.target.value)} className="field" />
            </FormField>
            <FormField label="Guardian's Phone Number" htmlFor="life-guardian-phone">
              <input id="life-guardian-phone" type="tel" maxLength={30} value={guardianPhone} onChange={(e) => setGuardianPhone(e.target.value)} className="field" />
            </FormField>
            <FormField label="Relationship" htmlFor="life-guardian-rel">
              <input id="life-guardian-rel" type="text" maxLength={60} placeholder="e.g. Mother, Father, Aunt" value={guardianRelationship} onChange={(e) => setGuardianRelationship(e.target.value)} className="field" />
            </FormField>
            <FormField label="Guardian Job / Occupation" htmlFor="life-guardian-job">
              <input id="life-guardian-job" type="text" maxLength={120} value={guardianJob} onChange={(e) => setGuardianJob(e.target.value)} className="field" />
            </FormField>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <FormField label="Home Region" htmlFor="gaddr-region">
              <select id="gaddr-region" value={gRegion} onChange={(e) => setGRegion(e.target.value)} className="field">
                <option value="">Select region</option>
                {PH_REGIONS.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </FormField>
            <FormField label="Home Province" htmlFor="gaddr-province">
              <input id="gaddr-province" type="text" maxLength={100} value={gProvince} onChange={(e) => setGProvince(e.target.value)} className="field" />
            </FormField>
            <FormField label="Home Municipality / City" htmlFor="gaddr-city">
              <input id="gaddr-city" type="text" maxLength={100} value={gCity} onChange={(e) => setGCity(e.target.value)} className="field" />
            </FormField>
            <FormField label="Home Barangay" htmlFor="gaddr-barangay">
              <input id="gaddr-barangay" type="text" maxLength={100} value={gBarangay} onChange={(e) => setGBarangay(e.target.value)} className="field" />
            </FormField>
            <FormField label="Home ZIP Code" htmlFor="gaddr-zip" optional>
              <input id="gaddr-zip" type="text" inputMode="numeric" maxLength={15} value={gZip} onChange={(e) => setGZip(e.target.value)} className="field" />
            </FormField>
            <FormField label="Home Street / Village / Subdivision" htmlFor="gaddr-street" className="sm:col-span-3">
              <input id="gaddr-street" type="text" maxLength={200} value={gStreet} onChange={(e) => setGStreet(e.target.value)} className="field" />
            </FormField>
          </div>
        </div>

        {/* Other Information */}
        <div className="border-t border-(--role-hairline) pt-5">
          <h4 className="text-sm font-bold text-slate-900">Other Information</h4>
          <div className="mt-3 max-w-sm">
            <FormField label="Financial Source" htmlFor="life-financial-source" hint="Primary source of financial support in college">
              <select id="life-financial-source" value={financialSource} onChange={(e) => setFinancialSource(e.target.value)} className="field">
                <option value="">Select source</option>
                {FINANCIAL_SOURCES.map((src) => (
                  <option key={src} value={src}>{src}</option>
                ))}
              </select>
            </FormField>
          </div>
        </div>

        <FormError message={error} />
        <Button type="submit" busy={saving} doneLabel="Saved" failed={Boolean(error)} disabled={!changed}>
          {saving ? "Saving" : "Save personal details"}
        </Button>
      </form>
    </Card>
  );
}

/** Sex, on Account, kept exported for backwards compatibility. */
export function SexCard({ studentId, personal, onSaved }: { studentId: string; personal: Personal; onSaved: (personal: Personal) => void }) {
  const [sex, setSex] = useState(personal.sex ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      onSaved(await savePersonal(studentId, { sex: sex || null }));
      toast.success("Saved.");
    } catch (saveError) {
      setError(errorText(saveError, "Your details could not be saved. Try again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <form onSubmit={save} className="p-4 sm:p-5" noValidate>
        <FormField
          label="Sex"
          htmlFor="personal-sex"
          optional
          hint="Used only to choose which medical requirements you are asked for."
        >
          <select id="personal-sex" value={sex} onChange={(event) => setSex(event.target.value)} className="field max-w-64">
            <option value="">Not given</option>
            <option value="female">Female</option>
            <option value="male">Male</option>
          </select>
        </FormField>
        <FormError message={error} />
        <Button type="submit" busy={saving} doneLabel="Saved" failed={Boolean(error)} disabled={sex === (personal.sex ?? "")} className="mt-4">
          {saving ? "Saving" : "Save"}
        </Button>
      </form>
    </Card>
  );
}

/** SSS and Pag-IBIG numbers, on Contact. */
export function GovernmentNumbersCard({
  studentId,
  personal,
  onSaved,
}: {
  studentId: string;
  personal: Personal;
  onSaved: (personal: Personal) => void;
}) {
  const [sss, setSss] = useState(personal.sss_number ?? "");
  const [pagibig, setPagibig] = useState(personal.pagibig_number ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const changed = sss.trim() !== (personal.sss_number ?? "") || pagibig.trim() !== (personal.pagibig_number ?? "");

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const digits = (value: string) => value.replace(/\D/g, "").length;
    if (sss.trim() && digits(sss) !== 10) return setError("An SSS number has 10 digits, as in 34-5678901-2.");
    if (pagibig.trim() && digits(pagibig) !== 12) return setError("A Pag-IBIG MID number has 12 digits, as in 1234-5678-9012.");
    setSaving(true);
    setError("");
    try {
      const saved = await savePersonal(studentId, { sss_number: sss.trim() || null, pagibig_number: pagibig.trim() || null });
      setSss(saved.sss_number ?? "");
      setPagibig(saved.pagibig_number ?? "");
      onSaved(saved);
      toast.success("Numbers saved.");
    } catch (saveError) {
      setError(errorText(saveError, "Your numbers could not be saved. Try again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="p-5">
      <form onSubmit={save} noValidate>
        <h2 className="text-[16px] font-bold text-slate-900">SSS and Pag-IBIG</h2>
        <p className="mt-1 text-sm text-slate-600">Advised, for employment after OJT. Only you and the OJT office see them.</p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <FormField label="SSS number" htmlFor="personal-sss" optional>
            <input
              id="personal-sss"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              maxLength={20}
              placeholder="34-5678901-2"
              value={sss}
              onChange={(event) => setSss(event.target.value)}
              className="field"
            />
          </FormField>
          <FormField label="Pag-IBIG MID number" htmlFor="personal-pagibig" optional>
            <input
              id="personal-pagibig"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              maxLength={20}
              placeholder="1234-5678-9012"
              value={pagibig}
              onChange={(event) => setPagibig(event.target.value)}
              className="field"
            />
          </FormField>
        </div>
        <FormError message={error} />
        <Button type="submit" busy={saving} doneLabel="Saved" failed={Boolean(error)} disabled={!changed} className="mt-4">
          {saving ? "Saving" : "Save numbers"}
        </Button>
      </form>
    </Card>
  );
}
