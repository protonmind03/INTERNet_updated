# 01 — Process requirements (from the official PSU OJT forms)

**Source:** the 24 files in `docs/ojt-processes/` (zip received 2026-12-02). Each file's code, revision and date come from its page header. Text was extracted with a read-only Python script (no macros, OLE objects or external links were found in any file).

**How to read this:** every rule has an ID (`PR-nnn`). Phase 3 tests must name the rule they prove. "System today" is filled in from the Phase 1 audit (`01-audit-report.md`).

Abbreviations: **SI** = Internship/Practicum Subject Instructor; **CIC** = Campus Internship Coordinator; **CED** = Campus Executive Director; **HTE** = Host Training Establishment (partner company/agency).

---

## 1. The form register

| Code | Title | Rev. / date (official) | Filled by | Signed / noted / approved by | System today |
|---|---|---|---|---|---|
| FM-AA-INT-01 | Application for Internship | Rev. 1, 14-Oct-2024 | Student; Registrar certifies units | Recommending: SI, CIC, Dept Chair, College Dean. Approved: CED | Generated; prints **Rev. 0, 03-Oct-2017** (stale) |
| FM-AA-INT-02 | Certification of Units Earned | Rev. 1, 14-Oct-2024 | Registrar | Registrar | Generated + requirement (078); prints **Rev. 0, 2017** (stale) |
| FM-AA-INT-03 | Consent (and Waiver) | Rev. 02, 14-Oct-2024 | Student, parent/guardian | Witness: CIC. Noted: CED. Sworn | Generated; revision matches |
| FM-AA-INT-04 | *(missing from the set)* | — | — | — | — |
| FM-AA-INT-05 | Directory of Student-Interns | Rev. 1, 14-Oct-2024 | SI | Noted: CIC, CED | Not generated |
| FM-AA-INT-06 | Endorsement Letter | Rev. 02, 14-Oct-2024 | Office | CED | Generated; prints date **03-Oct-2024** (wrong) |
| FM-AA-INT-07 | *(missing from the set)* | — | — | — | — |
| FM-AA-INT-08 | Masterlist of Partner Industries | Rev. 1, 14-Oct-2024 | SI | Noted: CIC, CED | Not generated |
| FM-AA-INT-09 | Masterlist of Student-Trainees (per company) | Rev. 1, 14-Oct-2024 | SI | Noted: CIC, CED | Not generated |
| FM-AA-INT-10a | Memorandum of Agreement (Internship) | **Rev. 04, 20-Jul-2026** | Office, HTE | University President, HTE head; witness CED; notarised | Not generated |
| FM-AA-INT-10b | Memorandum of Agreement (older format) | Rev. 1, 14-Oct-2024 | Office, HTE | University President, HTE; witness CED; notarised | Not generated |
| FM-AA-INT-11 | Internship Resume | Rev. 1, 14-Oct-2024 | Student | — | Not generated |
| FM-AA-INT-12 | Internship Agreement | Rev. 03, 14-Oct-2024 | Office, student, HTE | CED, student, HTE head, parent/guardian/spouse, HTE in-charge, CIC, SI; notarised | Not generated |
| FM-AA-INT-13 | Internship Evaluation Form | Rev. 1, 14-Oct-2024 | HTE / designated supervisor | Evaluator, student; approved by Training Supervisor | Generated (weighted, Nov 2026); prints **Rev. 0, 2017** (stale) |
| FM-AA-INT-14 | *(missing from the set)* | — | — | — | — |
| FM-AA-INT-15 | Internship Release Form | Rev. 1, 14-Oct-2024 | Office | CIC, SI; noted CED | Not generated |
| FM-AA-INT-16 | Internship Site Monitoring Report | Rev. 1, 14-Oct-2024 | SI | Noted: CIC, CED | Site visits exist (audit) |
| FM-AA-INT-17 | Internship Time Frame | Rev. 1, 14-Oct-2024 | Student | Noted: SI. Approved: HTE authorised rep | Generated; prints **Rev. 0, 2017** (stale) |
| FM-AA-INT-18 | Training Agreement and Liability Waiver (Overtime) | Rev. 1, 14-Oct-2024 | Student, parent, HTE rep | Sworn | Generated; prints **Rev. 0, 2017** (stale) |
| FM-AA-INT-19 | Practicum/Internship Weekly Report | Rev. 1, 14-Oct-2024 | Student | Noted: on-site supervisor | Generated; revision matches |
| FM-AA-INT-20 | Student-Intern's Feedback Form | Rev. 1, 14-Oct-2024 | Student | — | In app (traineeRecord); prints **Rev. 0, 2017** (stale) |
| FM-AA-INT-21 | Training Supervisor's Feedback Form | Rev. 1, 14-Oct-2024 | Supervisor | — | Audit |
| FM-AA-INT-22 | Weekly Monitoring Plan | Rev. 1, 14-Oct-2024 | SI | Noted: CIC. Approved: CED | Monitoring plan (087); audit |
| FM-AA-INT-23a/b/c | Evaluation Instrument of PSU Partner Agencies (SI / HTE self / Student) | Rev. 1, 14-Oct-2024 | SI, HTE rep, student | Rater | Audit |
| FM-AA-INT-24 | Accreditation Instrument of Partner Agencies as HTE | Rev. 02, 14-Oct-2024 | SI | Reviewed: CIC. Recommended: Dean. Approved: CED | HTE profile (083); audit |

**PR-001.** Every generated form prints the code, revision and date of the **currently published** version of that form, never a constant in code. *(Today 7 of the 9 forms the app generates print the wrong revision or date: see audit finding F-01.)*

**PR-002.** The register is data: adding FM-AA-INT-04, -07, -14 later, or a new revision of any form, is an admin action, not a code change.

---

## 2. Rules per form

### Application and eligibility
- **PR-010** (FM-01) The application captures: surname, given and middle name, age, civil status, sex, contact number, course, year & section, major, parent/guardian, current address, home address; HTE name, address, head, contact number; number of hours.
- **PR-011** (FM-01) The Registrar certifies units passed and lists failed subjects (sem, SY, subject, grade) and states whether the student is eligible to undergo internship.
- **PR-012** (FM-01 note) A **medical certificate and psychological test from a government physician** must be attached. *(System today: medical pack in 078 has medical exam, urinalysis, X-ray, CBC, pregnancy; no psychological test: audit.)*
- **PR-013** (FM-01) Approval chain: SI → CIC → Department Chair → College Dean (recommending) → CED (approves).
- **PR-014** (FM-02) Units earned are certified per year level and semester (1st, 2nd, summer) with totals, plus courses not yet taken.

### Consent, agreement, waivers (sworn / notarised)
- **PR-020** (FM-03) The student declares: hours required, the HTE named, abiding by HTE and PSU rules, punctual attendance, **no employer–employee relationship**, non-compensable internship. Conforme by student and parent/guardian with residence certificate details. Witness CIC; noted CED.
- **PR-021** (FM-12) The Internship Agreement certifies the student is bonafide and has completed all pre-requisites; hours "not less than ___"; the student need **not report during calamities, health problems or emergencies**; no compensation unless the HTE voluntarily gives allowances.
- **PR-022** (FM-12) **Grounds for termination**: habitual absenteeism; wilful disobedience/insubordination; poor physical condition or prolonged illness; theft or malicious destruction; prolonged poor performance despite warnings; violence or gross misconduct; other analogous cases. Termination is by written notice to the Internship Coordinator.
- **PR-023** (FM-18) **Overtime** requires a signed Training Agreement and Liability Waiver: parent/guardian consent, HTE knowledge, and acknowledgement that PSU and the HTE are not liable. *(System today: overtime exists, migration 084: audit whether it requires the waiver.)*
- **PR-024** (FM-03, 10, 12, 18) Notarised/sworn documents are paper. The system tracks that the signed hard copy was received (migration 088 hard copies), it does not e-sign them.

### Partner agencies, MOA, accreditation
- **PR-030** (FM-10a §4.1) An MOA is in force for **three years from signing** unless pre-terminated. The system must record MOA signing date and expiry and alert before expiry.
- **PR-031** (FM-10a §3.1) Daily schedule: a flexible **8 hours a day within 6 am–8 pm**, stated "only for programs related to tourism, hotels, hospitals, food industries, industrial technology and technical-vocational industries", **excluding regular and special holidays**. *(Ambiguous for other programs: open question Q-03.)*
- **PR-032** (FM-10a §3.2, FM-10b §3) **Calamity recall**: during calamities or emergencies, on government advice, interns are not required on site; PSU temporarily recalls them; they resume when authorities declare it safe.
- **PR-033** (FM-10a §1.3, FM-10b §5) PSU assures the HTE that interns are mentally and physically fit (ties to PR-012).
- **PR-034** (FM-10a §2 1.3–1.4) The HTE allows monitoring through the assigned Internship Coordinator and evaluates performance on PSU's rating sheets after completion.
- **PR-035** (FM-10a §3.7) Interns observe the Data Privacy Act and do not disclose information during and after the internship.
- **PR-036** (FM-24) Accreditation criteria (each Compliant / Non-compliant + remarks): legitimate entity; **signed MOA required**; **in operation for at least 5 years**; commits to quality experiences; assures safety; permits site visits by SI/CIC/Dept Chair; adequate resources; reputable. Prepared by SI, reviewed by CIC, recommended by Dean, approved by CED.
- **PR-037** (FM-08, FM-09) Per college/semester/AY: masterlist of partner industries with number of trainees each; per company: masterlist of trainees (name, year, course) with the company contact person and designation.
- **PR-038** (FM-23a/b/c) Partner agencies are rated by three rater types (SI, HTE self-rating, student) on 15 criteria in 5 groups (Communication, Ethical dealings, Student satisfaction–PSU, Student satisfaction–HTE, Quality delivery), scale 1–5. Rater records name, agency, **unit/division**, age, sex.

### Deployment
- **PR-040** (FM-15) A student is **released for deployment only after completing and submitting all required documents**. The release names the HTE, its address and the date range. *(Ties to migration 079 deployment gate.)*
- **PR-041** (FM-06) The endorsement letter lists the venues/areas/positions the trainee may be assigned to, and encloses the Internship Agreement, Resume and later the Evaluation Form. Termination is at the HTE's discretion.
- **PR-042** (FM-20, FM-21, FM-23) The **department / unit / division** where the trainee is placed is recorded (both feedback forms and the partner-agency instrument ask for it). Supports the master prompt's "deployment must record the department".
- **PR-043** (FM-05) Per college/semester/AY directory of interns: name, home address, email, contact number.

### During the internship
- **PR-050** (FM-17) Time frame: per day worked, date, day and hours; total hours; prepared by student, noted by SI, approved by the HTE authorised representative.
- **PR-051** (FM-19) Weekly report: student, internship instructor, company, job description, start and end dates, hours; per week (with dates of coverage): tasks accomplished and knowledge/skills/values learned; four weeks per sheet; noted by the on-site supervisor.
- **PR-052** (FM-22) The SI's weekly monitoring plan (company per weekday + detailed plan) must be **submitted a week before the visit**; **no authority to travel is approved without it**. Noted by CIC, approved by CED.
- **PR-053** (FM-16) Site monitoring report: company, date of monitoring, trainees (course, year), supervisor's feedback (attendance and punctuality, performance, general attitude), trainees' feedback (training, working condition, treatment), problems met, actions taken.
- **PR-054** (FM-21) Supervisor feedback: 7 statements on a 5-point agreement scale, plus comments; mentions an **Internship Training Plan** the trainee follows.
- **PR-055** (FM-20) Student feedback: 7 statements on a 5-point agreement scale, problems met, other concerns.

### Evaluation and grade
- **PR-060** (FM-13) Completed by the host company or designated supervisor and submitted to the CIC and SI **upon completion of the training hours** (the form prints 486: see PR-070).
- **PR-061** (FM-13) Eight competencies, each rated 1–5 with descriptive anchors and weights: Ability to learn 10%, Work attitude 15%, Conduct 10%, Motivation/initiative 10%, Quality and accuracy 20%, Quantity of work 10%, Safety practices 15%, Appearance/hygiene 10% (total 100%).
- **PR-062** (FM-13) Grade formula as printed: "Total Points (A+B+…+H × 10) / 50 × 50 + 50". *(Ambiguous with the weights above: the app already implements a weighted reading (lib/ojtGrade.ts). Open question Q-04.)*
- **PR-063** (FM-13) If the HTE terminated the trainee, it ticks a reason (lack of work; absences/tardiness; violation of rules; disrespect; unfavourable work habits; no interest to learn; altercation; other), plus "would employ in future" / "needs to improve".

### Cross-cutting
- **PR-070** Required hours are set per program and filled into forms. The official forms disagree (486 / 400 / 600 / blank), so no form text is authoritative (decision D-07).
- **PR-071** Each form is per campus ("_______ Campus" on every header): templates carry a campus placeholder, and signatory names come from campus settings (decision D-08). FM-15 currently prints two real names in its body; these become placeholders.
- **PR-072** The Subject Instructor is a distinct actor who prepares FM-05, 08, 09, 16, 22, 23a and 24 and notes FM-17 (decision D-04).

---

## 3. Open questions for the OJT Director

| ID | Question | Why it matters |
|---|---|---|
| Q-01 | FM-AA-INT-04, -07 and -14 are missing from the set. Do they exist, and should the system carry them? | Template library completeness. |
| Q-02 | Which MOA is in force: 10a Rev. 04 (Jul 2026) or 10b Rev. 01? Should 10b be archived? | First real use of the archive flow. |
| Q-03 | Does the 8 h/day, 6 am–8 pm window (MOA 10a §3.1) apply to every program or only the listed industries? | Time-in validation rules. |
| Q-04 | FM-13 grade formula vs. the printed weights: confirm the weighted reading the app uses. | Final grade correctness. |
| Q-05 | Required hours per program (forms show 400, 486 and 600). | PR-070. |
| Q-06 | Should the Campus Executive Director, Dean or Department Chair get logins (approvals in-system), or stay signatories on paper? | Role model beyond six levels. |
| Q-07 | Is a psychological test (FM-01 note) required for every student? It is not in the requirements pack. | PR-012. |
