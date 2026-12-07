# Placeholder review: the 24 official forms (Plan A, Task 2)

The files in `backend/seed-templates/` are the official forms of `docs/ojt-processes/`, renamed by code
(`MANIFEST.json` maps each to its source file). For the converted forms, only `word/document.xml` changed;
every other part of each .docx (headers with the code, revision and date, styles, images, numbering) is
byte-for-byte the original. Page headers are checked against the originals by `backend/test/templates.test.cjs`.

## How the edits were made

Unpack, edit `word/document.xml`, pack (the docx skill approach), with a small script so that every edit is
listed below and nothing else moves. Each placeholder is one whole Word run (one `w:t`), which the test
`placeholders sit whole in one run and name an allowed source` checks for every file. The edit kinds:

- **blank line** (`_____` inside a sentence or on its own): the underscores are replaced by the placeholder,
  in a run of its own with the original run formatting plus a single underline, so filled text still reads as
  written on the line. Text before and after it is unchanged.
- **empty table cell**: the placeholder goes into the cell's empty paragraph, with the paragraph mark's formatting.
- **new paragraph**: where the value sits above or below a printed caption in the same cell (FM-01 names,
  FM-19 week dates, FM-20 problems/concerns), a paragraph with the same paragraph properties is added; the
  caption is unchanged.

Sources (Task 3 enforces): `student.*`, `deployment.*`, `company.*`, `department.*`, `supervisor.*`,
`campus.*`, `term.*`, `weeks[]`, `days[]`, `input` (written `input.<name>`: typed by the person filling the form).
Required hours always come from `{{deployment.required_hours}}` (D-07): the constants 486 (FM-13) and 400 (FM-15)
are gone. Signature lines of officials, registrar entries, notarial parts and handwritten dates stay blank.

Whitespace changes made on purpose: `{{campus.name}} ` carries a trailing space where the blank ran straight into
"Campus" (FM-01, FM-18, FM-19), and FM-03 item 1 reads `for {{student.course}}` (the blank followed "for" with no space).

## Status

| Code | Title | Status | Placeholders |
|---|---|---|---|
| FM-AA-INT-01 | Application for Internship | converted | 19 |
| FM-AA-INT-02 | Certification of Units Earned for Practicum/Internship | converted | 6 |
| FM-AA-INT-03 | Consent and Waiver | converted | 26 |
| FM-AA-INT-05 | Directory of Student-Interns | **to convert** | 0 |
| FM-AA-INT-06 | Endorsement Letter | converted | 13 |
| FM-AA-INT-08 | Masterlist of Partner Industries | **to convert** | 0 |
| FM-AA-INT-09 | Masterlist of Student-Trainees | **to convert** | 0 |
| FM-AA-INT-10a | Memorandum of Agreement | **to convert** | 0 |
| FM-AA-INT-10b | Memorandum of Agreement (Rev. 01, superseded by FM-AA-INT-10a) | **to convert** | 0 |
| FM-AA-INT-11 | Internship Resume | **to convert** | 0 |
| FM-AA-INT-12 | Internship Agreement | **to convert** | 0 |
| FM-AA-INT-13 | Internship Evaluation Form | converted | 31 |
| FM-AA-INT-15 | Internship Release Form | converted | 19 |
| FM-AA-INT-16 | Internship Site Monitoring Report | **to convert** (blank-only form, D-19) | 0 |
| FM-AA-INT-17 | Internship Time Frame | converted | 18 |
| FM-AA-INT-18 | Training Agreement and Liability Waiver Form (Overtime) | converted | 12 |
| FM-AA-INT-19 | Practicum/Internship Weekly Report | converted | 25 |
| FM-AA-INT-20 | Student-Intern’s Feedback Form | converted | 46 |
| FM-AA-INT-21 | Training Supervisor’s Feedback Form | **to convert** (blank-only form, D-19) | 0 |
| FM-AA-INT-22 | Weekly Monitoring Plan | **to convert** (blank-only form, D-19) | 0 |
| FM-AA-INT-23a | Evaluation Instrument of PSU Partner Agencies (Internship/Practicum Subject Instructor) | **to convert** (blank-only form, D-19) | 0 |
| FM-AA-INT-23b | Evaluation Instrument of PSU Partner Agencies (Self-Ratee) | **to convert** (blank-only form, D-19) | 0 |
| FM-AA-INT-23c | Evaluation Instrument of PSU Partner Agencies (Student) | **to convert** (blank-only form, D-19) | 0 |
| FM-AA-INT-24 | Accreditation Instrument of PSU Partner Agencies as Host Training Establishment | **to convert** (blank-only form, D-19) | 0 |

**Not converted in this task (to convert):** FM-AA-INT-05, 08, 09, 10a, 10b, 11, 12 (forms the app does not
generate yet), and the blank-only forms 16, 21, 22, 23a, 23b, 23c, 24 (D-19: printed blank and filled by hand,
so they may keep few or no placeholders). They are seeded as the unchanged official files (byte-for-byte copies),
pass the template guard, and wait for the Director like the others. Converting them is a follow-up: version 1.1 of each, uploaded
through the normal maker-checker flow (Task 4). Changing a file in seed-templates/ does not change an installed
version: once a version has its file, the trigger of migration 100 keeps it.

## Per form

### FM-AA-INT-01 — Application for Internship

Source: `01 APPLICATION FOR INTERNSHIP_rev.01.docx`. Placeholders (19 distinct, 19 in all): `{{campus.name}}`, `{{student.last_name}}`, `{{student.first_name}}`, `{{student.middle_name}}`, `{{student.age}}`, `{{student.civil_status}}`, `{{student.sex}}`, `{{student.contact_number}}`, `{{student.course}}`, `{{student.year_section}}`, `{{student.major}}`, `{{student.guardian_name}}`, `{{student.current_address}}`, `{{student.home_address}}`, `{{company.name}}`, `{{company.address}}`, `{{company.head}}`, `{{company.contact_number}}`, `{{deployment.required_hours}}`.

Left for the registrar and signatories: the units passed, the subject rows, the qualification line, every signature line.

| P# | Before | After |
|---|---|---|
| 3 | _________Campus | {{campus.name}} Campus |
| 6 | (new paragraph before) | {{student.last_name}} |
| 7 | (new paragraph before) | {{student.first_name}} |
| 8 | (new paragraph before) | {{student.middle_name}} |
| 10 | (empty) | {{student.age}} |
| 12 | (empty) | {{student.civil_status}} |
| 14 | (empty) | {{student.sex}} |
| 16 | (empty) | {{student.contact_number}} |
| 18 | (empty) | {{student.course}} |
| 20 | (empty) | {{student.year_section}} |
| 22 | (empty) | {{student.major}} |
| 24 | (empty) | {{student.guardian_name}} |
| 26 | (empty) | {{student.current_address}} |
| 28 | (empty) | {{student.home_address}} |
| 98 | (empty) | {{company.name}} |
| 100 | (empty) | {{company.address}} |
| 102 | (empty) | {{company.head}} |
| 104 | (empty) | {{company.contact_number}} |
| 106 | (empty) | {{deployment.required_hours}} |

### FM-AA-INT-02 — Certification of Units Earned for Practicum/Internship

Source: `02 CERTIFICATION OF UNITS EARNED FOR PRACTICUM_rev.01.docx`. Placeholders (6 distinct, 6 in all): `{{campus.name}}`, `{{student.last_name}}`, `{{student.first_name}}`, `{{student.middle_name}}`, `{{student.course}}`, `{{student.major}}`.

The courses earned, courses failed and the certification stay blank for the registrar (as the app's generator does: the course list differs by curriculum).

| P# | Before | After |
|---|---|---|
| 4 | ____________ Campus | {{campus.name}} Campus |
| 6 | (empty) | {{student.last_name}} |
| 8 | (empty) | {{student.first_name}} |
| 10 | (empty) | {{student.middle_name}} |
| 13 | (empty) | {{student.course}} |
| 15 | (empty) | {{student.major}} |

### FM-AA-INT-03 — Consent and Waiver

Source: `03 CONSENT AND WAIVER_rev.02.docx`. Placeholders (11 distinct, 26 in all): `{{campus.name}}`, `{{student.name}}`, `{{student.home_address}}`, `{{student.course}}`, `{{deployment.required_hours}}`, `{{company.name}}`, `{{input.signed_place}}`, `{{input.res_cert_no}}`, `{{input.res_cert_place}}`, `{{input.res_cert_date}}`, `{{student.guardian_name}}`.

The company-name blank in item 6 was three runs of underscores: the first became the placeholder, the other two were emptied. Left blank: the day, month and year of signing, the witnesses' and CED's signature lines, the notary's part.

| P# | Before | After |
|---|---|---|
| 1 | PANGASINAN STATE UNIVERSITY____________ Campus | PANGASINAN STATE UNIVERSITY{{campus.name}} Campus |
| 7 | PANGASINAN STATE UNIVERSITY____________ Campus | PANGASINAN STATE UNIVERSITY{{campus.name}} Campus |
| 14 | I, _________________________________________, Filipino, of legal age, and residing at _______________________________ after being duly sworn by law, do hereb… | I, {{student.name}}, Filipino, of legal age, and residing at {{student.home_address}} after being duly sworn by law, do hereby depose and say that: |
| 15 | I am a student of Pangasinan State University, __________ Campus and that as a course requirement for________________________, I am required to undergo Inter… | I am a student of Pangasinan State University, {{campus.name}} Campus and that as a course requirement for {{student.course}}, I am required to undergo Inter… |
| 17 | That the Pangasinan State University, ____________ Campus, thru the Campus Internship Coordinator and the Internship/Practicum Subject Instructor has request… | That the Pangasinan State University, {{campus.name}} Campus, thru the Campus Internship Coordinator and the Internship/Practicum Subject Instructor has requ… |
| 19 | I promise to render the necessary work to the best of my ability in order that my practicum shall be brought to a successful conclusion and that ____________… | I promise to render the necessary work to the best of my ability in order that my practicum shall be brought to a successful conclusion and that {{company.na… |
| 21 | That while performing the practicum and the duration thereof, I shall abide by the rules and policies of said Company and Pangasinan State University, ______… | That while performing the practicum and the duration thereof, I shall abide by the rules and policies of said Company and Pangasinan State University, {{camp… |
| 25 | I declare unconditional that there exists no employer-employee relationship between _______________________________________________ and me, and hereby hold i… | I declare unconditional that there exists no employer-employee relationship between {{company.name}} and me, and hereby hold its officers, directors and pers… |
| 27 | Signed at _____________, Pangasinan. This ___ day of ________, 20____.⇥⇥⇥ | Signed at {{input.signed_place}}, Pangasinan. This ___ day of ________, 20____.⇥⇥⇥ |
| 45 | _________________________________ | {{student.name}} |
| 49 | Residence Cert. No.:  ____________ | Residence Cert. No.:  {{input.res_cert_no}} |
| 50 | Issued at:  _____________________ | Issued at:  {{input.res_cert_place}} |
| 51 | Issued on: _____________________ | Issued on: {{input.res_cert_date}} |
| 53 | _________________________________ | {{student.guardian_name}} |
| 58 | _________________________________ | {{student.name}} |
| 62 | Residence Cert. No.:  ____________ | Residence Cert. No.:  {{input.res_cert_no}} |
| 63 | Issued at:  _____________________ | Issued at:  {{input.res_cert_place}} |
| 64 | Issued on: _____________________ | Issued on: {{input.res_cert_date}} |
| 66 | _________________________________ | {{student.guardian_name}} |
| 73 | PSU ___________ Campus | PSU {{campus.name}} Campus |
| 79 | PSU ___________ Campus | PSU {{campus.name}} Campus |

### FM-AA-INT-06 — Endorsement Letter

Source: `06 ENDORSEMENT LETTER_rev.02.docx`. Placeholders (8 distinct, 13 in all): `{{campus.name}}`, `{{input.letter_date}}`, `{{company.head}}`, `{{company.head_position}}`, `{{company.name}}`, `{{student.name}}`, `{{student.course}}`, `{{input.training_venues}}`.

The bearer's name and the degree were underlined spaces: the first underlined space run of each became the placeholder (still underlined); the tabs around the degree are kept. The CED's signature line stays blank.

| P# | Before | After |
|---|---|---|
| 2 | ___________ Campus | {{campus.name}} Campus |
| 9 | ___________ Campus | {{campus.name}} Campus |
| 15 | _________________________ | {{input.letter_date}} |
| 18 | _________________________ | {{input.letter_date}} |
| 23 | _________________________ | {{company.head}} |
| 25 | _________________________ | {{company.head_position}} |
| 27 | _________________________ | {{company.name}} |
| 31 | _________________________ | {{company.head}} |
| 33 | _________________________ | {{company.head_position}} |
| 35 | _________________________ | {{company.name}} |
| 43 | This is to introduce the bearer, Mr./Ms.␣×81a bonafide student of this Universit… | This is to introduce the bearer, Mr./Ms. {{student.name}} a bonafide student of this University who wishes to undergo Internship in your company, as an acade… |
| 48 | (empty) | {{input.training_venues}} |

### FM-AA-INT-13 — Internship Evaluation Form

Source: `13 INTERNSHIP EVALUATION FORM_rev.01.docx`. Placeholders (28 distinct, 31 in all): `{{campus.name}}`, `{{deployment.required_hours}}`, `{{student.name}}`, `{{company.name}}`, `{{company.address}}`, `{{deployment.start_date}}`, `{{deployment.end_date}}`, `{{input.points_a}}`, `{{input.points_b}}`, `{{input.points_c}}`, `{{input.points_d}}`, `{{input.points_e}}`, `{{input.points_f}}`, `{{input.points_g}}`, `{{input.points_h}}`, `{{input.ojt_grade}}`, `{{input.terminated_lack_of_work}}`, `{{input.terminated_absences}}`, `{{input.terminated_company_rules}}`, `{{input.terminated_disrespect}}`, `{{input.terminated_work_habits}}`, `{{input.terminated_no_interest}}`, `{{input.terminated_altercation}}`, `{{input.terminated_other}}`, `{{input.terminated_other_reason}}`, `{{input.employ_in_future}}`, `{{input.needs_improvement}}`, `{{supervisor.name}}`.

The required hours in the opening sentence were the constant 486: now {{deployment.required_hours}} (D-07). The printed ratings 5-1 stay as text (the rating is circled; the points per competency go in its Remarks cell, as the app prints them). The Training Supervisor's APPROVED signature line stays blank.

| P# | Before | After |
|---|---|---|
| 4 | ________________ Campus | {{campus.name}} Campus |
| 5 | This form is to be completed by the host company or a designated supervisor. This form shall be completed and submitted to the office of Campus Internship Co… | This form is to be completed by the host company or a designated supervisor. This form shall be completed and submitted to the office of Campus Internship Co… |
| 7 | (empty) | {{student.name}} |
| 9 | (empty) | {{company.name}} |
| 12 | (empty) | {{company.address}} |
| 14 | (empty) | {{deployment.start_date}} |
| 16 | (empty) | {{deployment.end_date}} |
| 25 | (empty) | {{input.points_a}} |
| 45 | (empty) | {{input.points_b}} |
| 65 | (empty) | {{input.points_c}} |
| 85 | (empty) | {{input.points_d}} |
| 105 | (empty) | {{input.points_e}} |
| 129 | (empty) | {{input.points_f}} |
| 149 | (empty) | {{input.points_g}} |
| 169 | (empty) | {{input.points_h}} |
| 188 | (empty) | {{input.ojt_grade}} |
| 192 | _____ due “only” for lack of work” | {{input.terminated_lack_of_work}} due “only” for lack of work” |
| 193 | _____ too much absences and tardiness | {{input.terminated_absences}} too much absences and tardiness |
| 194 | _____ violation of Company Rules | {{input.terminated_company_rules}} violation of Company Rules |
| 195 | _____ disrespectful to co-trainee or personnel | {{input.terminated_disrespect}} disrespectful to co-trainee or personnel |
| 196 | _____ unfavorable work habits and practices | {{input.terminated_work_habits}} unfavorable work habits and practices |
| 197 | _____ does not demonstrate interest and desire to learn | {{input.terminated_no_interest}} does not demonstrate interest and desire to learn |
| 198 | _____ altercation on the job | {{input.terminated_altercation}} altercation on the job |
| 199 | _____ other(s), please specify ____________________ | {{input.terminated_other}} other(s), please specify {{input.terminated_other_reason}} |
| 200 | _____ We would be pleased to employ this Student-Trainee in the future | {{input.employ_in_future}} We would be pleased to employ this Student-Trainee in the future |
| 201 | _____ He/She needs to improve his/her performance. | {{input.needs_improvement}} He/She needs to improve his/her performance. |
| 203 | ___________________________________ | {{supervisor.name}} |
| 205 | ___________________________________ | {{supervisor.name}} |
| 209 | ___________________________________ | {{student.name}} |
| 211 | ___________________________________ | {{student.name}} |

### FM-AA-INT-15 — Internship Release Form

Source: `15 INTERNSHIP RELEASE FORM_rev.01.docx`. Placeholders (13 distinct, 19 in all): `{{campus.name}}`, `{{input.release_date}}`, `{{student.name}}`, `{{student.home_address}}`, `{{student.course}}`, `{{student.major}}`, `{{deployment.required_hours}}`, `{{company.name}}`, `{{company.address}}`, `{{deployment.start_date}}`, `{{deployment.end_date}}`, `{{campus.coordinator_name}}`, `{{campus.ced_name}}`.

PR-071: the coordinator's and CED's names were typed into the body (PROF. FRANCIS LAZO; ARMANDO D. JUNIO, Ph. D, the second split over two runs and joined into one): now {{campus.coordinator_name}} and {{campus.ced_name}}. The hours were the constant 400: now {{deployment.required_hours}} (D-07). Each From/to date blank was '______________, _______' (day and year): one placeholder each. The third line of the address block stays blank (the app prints two lines: name and home address).

| P# | Before | After |
|---|---|---|
| 2 | ________ Campus | {{campus.name}} Campus |
| 6 | ________ Campus | {{campus.name}} Campus |
| 9 | _________________________ | {{input.release_date}} |
| 12 | _________________________ | {{input.release_date}} |
| 17 | _________________________ | {{student.name}} |
| 19 | _________________________ | {{student.home_address}} |
| 25 | _________________________ | {{student.name}} |
| 27 | _________________________ | {{student.home_address}} |
| 37 | Course:  | Course: {{student.course}} |
| 38 | Major:  | Major: {{student.major}} |
| 40 | Upon completion and submission of all your required documents for your Internship / Practicum activity, you are hereby released to undergo 400  hours Interns… | Upon completion and submission of all your required documents for your Internship / Practicum activity, you are hereby released to undergo {{deployment.requi… |
| 42 | Cooperating Company/Agency/Firm: ____________________________________________________ | Cooperating Company/Agency/Firm: {{company.name}} |
| 44 | Company/Agency/Firm Address: ________________________________________________________ | Company/Agency/Firm Address: {{company.address}} |
| 46 | From ______________, _______ to ______________, _______.  | From {{deployment.start_date}} to {{deployment.end_date}}.  |
| 50 | PROF. FRANCIS LAZO | {{campus.coordinator_name}} |
| 52 | PROF. FRANCIS LAZO | {{campus.coordinator_name}} |
| 62 | ARMANDO D. JUNIO, Ph. D | {{campus.ced_name}} |
| 64 | ARMANDO D. JUNIO, Ph. D | {{campus.ced_name}} |

### FM-AA-INT-17 — Internship Time Frame

Source: `17 INTERNSHIP TIMEFRAME_rev.01.docx`. Placeholders (14 distinct, 18 in all): `{{campus.name}}`, `{{student.name}}`, `{{student.year_course}}`, `{{company.name}}`, `{{company.address}}`, `{{deployment.required_hours}}`, `{{#days}}`, `{{date}}`, `{{day}}`, `{{hours}}`, `{{/days}}`, `{{deployment.hours_rendered}}`, `{{student.instructor_name}}`, `{{supervisor.name}}`.

The first empty day row is the days[] loop row (one row per day worked). The other 27 ruled rows stay below it, empty, so the blank form still has lines to write on. The Date lines under the signatures stay blank.

| P# | Before | After |
|---|---|---|
| 3 | _________ Campus | {{campus.name}} Campus |
| 5 | (empty) | {{student.name}} |
| 7 | (empty) | {{student.year_course}} |
| 9 |   |  {{company.name}} |
| 11 | (empty) | {{company.address}} |
| 13 | (empty) | {{deployment.required_hours}} |
| 17 | (empty) | {{#days}}{{date}} |
| 18 | (empty) | {{day}} |
| 19 | (empty) | {{hours}}{{/days}} |
| 102 | (empty) | {{deployment.hours_rendered}} |
| 104 | ___________________________________ | {{student.name}} |
| 108 | ___________________________________ | {{student.name}} |
| 114 | NOTED BY:___________________________________ | NOTED BY:{{student.instructor_name}} |
| 118 | ___________________________________ | {{student.instructor_name}} |
| 123 | ___________________________________ | {{supervisor.name}} |
| 127 | ___________________________________ | {{supervisor.name}} |

### FM-AA-INT-18 — Training Agreement and Liability Waiver Form (Overtime)

Source: `18 TRAINING AGREEMENT AND LIABILITY WAIVER FORM_rev.01.docx`. Placeholders (8 distinct, 12 in all): `{{campus.name}}`, `{{student.name}}`, `{{company.name}}`, `{{input.res_cert_no}}`, `{{input.res_cert_date}}`, `{{input.res_cert_place}}`, `{{student.guardian_name}}`, `{{input.company_representative}}`.

The two other residence-certificate blocks (P41-43, P45-47: under the parent/guardian and the company representative, in floating text boxes) stay blank: the file does not say which box belongs to whom. The notary's part stays blank.

| P# | Before | After |
|---|---|---|
| 4 | ___________Campus | {{campus.name}} Campus |
| 10 | ___________Campus | {{campus.name}} Campus |
| 13 | I, ____________________________, a student of Pangasinan State University, hereby voluntarily agree to undergo overtime training in my Internship Training at… | I, {{student.name}}, a student of Pangasinan State University, hereby voluntarily agree to undergo overtime training in my Internship Training at {{company.n… |
| 16 | That I fully understand that the Pangasinan State University and __________________________ is no longer responsible/liable for any injury or incident that m… | That I fully understand that the Pangasinan State University and {{company.name}} is no longer responsible/liable for any injury or incident that may occur d… |
| 18 | ____________________________ | {{student.name}} |
| 20 | ____________________________ | {{student.name}} |
| 24 | Res. Cert No.: _________________ | Res. Cert No.: {{input.res_cert_no}} |
| 25 | Issued on: ____________________ | Issued on: {{input.res_cert_date}} |
| 26 | Issued at:_____________________ | Issued at:{{input.res_cert_place}} |
| 35 | ____________________________ | {{student.guardian_name}} |
| 38 | ____________________________ | {{input.company_representative}} |

### FM-AA-INT-19 — Practicum/Internship Weekly Report

Source: `19 PRACTICUM WEEKLY REPORT_rev.01.docx`. Placeholders (24 distinct, 25 in all): `{{campus.name}}`, `{{student.name}}`, `{{student.instructor_name}}`, `{{company.name}}`, `{{deployment.job_description}}`, `{{deployment.start_date}}`, `{{deployment.end_date}}`, `{{deployment.required_hours}}`, `{{weeks.0.dates}}`, `{{weeks.0.tasks}}`, `{{weeks.0.learned}}`, `{{weeks.1.dates}}`, `{{weeks.1.tasks}}`, `{{weeks.1.learned}}`, `{{weeks.2.dates}}`, `{{weeks.2.tasks}}`, `{{weeks.2.learned}}`, `{{weeks.3.dates}}`, `{{weeks.3.tasks}}`, `{{weeks.3.learned}}`, `{{weeks.4.dates}}`, `{{weeks.4.tasks}}`, `{{weeks.4.learned}}`, `{{supervisor.name}}`.

The form prints four fixed rows 'Week 1 (Dates of Coverage)' to 'Week 4' and a fifth empty row. Their text is kept, so the weeks are indexed (weeks.0 to weeks.4) instead of a row loop; the week's dates go on a new line under each printed label. Task 3's parser must accept a numeric index after weeks.

| P# | Before | After |
|---|---|---|
| 4 | _________Campus | {{campus.name}} Campus |
| 6 | (empty) | {{student.name}} |
| 8 | (empty) | {{student.instructor_name}} |
| 10 | (empty) | {{company.name}} |
| 12 | (empty) | {{deployment.job_description}} |
| 16 | (empty) | {{deployment.start_date}} |
| 18 | (empty) | {{deployment.end_date}} |
| 20 | (empty) | {{deployment.required_hours}} |
| 24 | (new paragraph after) | {{weeks.0.dates}} |
| 25 | (empty) | {{weeks.0.tasks}} |
| 53 | (empty) | {{weeks.0.learned}} |
| 54 | (new paragraph after) | {{weeks.1.dates}} |
| 55 | (empty) | {{weeks.1.tasks}} |
| 85 | (empty) | {{weeks.1.learned}} |
| 86 | (new paragraph after) | {{weeks.2.dates}} |
| 87 | (empty) | {{weeks.2.tasks}} |
| 110 | (empty) | {{weeks.2.learned}} |
| 111 | (new paragraph after) | {{weeks.3.dates}} |
| 112 | (empty) | {{weeks.3.tasks}} |
| 133 | (empty) | {{weeks.3.learned}} |
| 134 | (empty) | {{weeks.4.dates}} |
| 135 | (empty) | {{weeks.4.tasks}} |
| 161 | (empty) | {{weeks.4.learned}} |
| 163 | PREPARED BY: ___________________________________ | PREPARED BY: {{student.name}} |
| 168 | ␣×12NOTED BY: ___________________________________ | ␣×12NOTED BY: {{supervisor.name}} |

### FM-AA-INT-20 — Student-Intern’s Feedback Form

Source: `20 STUDENT-INTERN_S FEEDBACK_rev.01.docx`. Placeholders (43 distinct, 46 in all): `{{campus.name}}`, `{{student.name}}`, `{{student.course}}`, `{{department.name}}`, `{{company.name}}`, `{{input.aligned_5}}`, `{{input.aligned_4}}`, `{{input.aligned_3}}`, `{{input.aligned_2}}`, `{{input.aligned_1}}`, `{{input.challenging_5}}`, `{{input.challenging_4}}`, `{{input.challenging_3}}`, `{{input.challenging_2}}`, `{{input.challenging_1}}`, `{{input.learning_5}}`, `{{input.learning_4}}`, `{{input.learning_3}}`, `{{input.learning_2}}`, `{{input.learning_1}}`, `{{input.policies_5}}`, `{{input.policies_4}}`, `{{input.policies_3}}`, `{{input.policies_2}}`, `{{input.policies_1}}`, `{{input.relationship_5}}`, `{{input.relationship_4}}`, `{{input.relationship_3}}`, `{{input.relationship_2}}`, `{{input.relationship_1}}`, `{{input.hazards_5}}`, `{{input.hazards_4}}`, `{{input.hazards_3}}`, `{{input.hazards_2}}`, `{{input.hazards_1}}`, `{{input.safety_5}}`, `{{input.safety_4}}`, `{{input.safety_3}}`, `{{input.safety_2}}`, `{{input.safety_1}}`, `{{input.problems}}`, `{{input.concerns}}`, `{{input.date}}`.

Each rating cell is a checkbox placeholder input.<criterion>_<5..1> (5 = Strongly Agree), named after the app's criteria keys.

| P# | Before | After |
|---|---|---|
| 3 | _________ Campus | {{campus.name}} Campus |
| 5 | (empty) | {{student.name}} |
| 7 | (empty) | {{student.course}} |
| 9 | (empty) | {{department.name}} |
| 11 | (empty) | {{company.name}} |
| 19 | (empty) | {{input.aligned_5}} |
| 20 | (empty) | {{input.aligned_4}} |
| 21 | (empty) | {{input.aligned_3}} |
| 22 | (empty) | {{input.aligned_2}} |
| 23 | (empty) | {{input.aligned_1}} |
| 25 | (empty) | {{input.challenging_5}} |
| 26 | (empty) | {{input.challenging_4}} |
| 27 | (empty) | {{input.challenging_3}} |
| 28 | (empty) | {{input.challenging_2}} |
| 29 | (empty) | {{input.challenging_1}} |
| 31 | (empty) | {{input.learning_5}} |
| 32 | (empty) | {{input.learning_4}} |
| 33 | (empty) | {{input.learning_3}} |
| 34 | (empty) | {{input.learning_2}} |
| 35 | (empty) | {{input.learning_1}} |
| 37 | (empty) | {{input.policies_5}} |
| 38 | (empty) | {{input.policies_4}} |
| 39 | (empty) | {{input.policies_3}} |
| 40 | (empty) | {{input.policies_2}} |
| 41 | (empty) | {{input.policies_1}} |
| 43 | (empty) | {{input.relationship_5}} |
| 44 | (empty) | {{input.relationship_4}} |
| 45 | (empty) | {{input.relationship_3}} |
| 46 | (empty) | {{input.relationship_2}} |
| 47 | (empty) | {{input.relationship_1}} |
| 49 | (empty) | {{input.hazards_5}} |
| 50 | (empty) | {{input.hazards_4}} |
| 51 | (empty) | {{input.hazards_3}} |
| 52 | (empty) | {{input.hazards_2}} |
| 53 | (empty) | {{input.hazards_1}} |
| 55 | (empty) | {{input.safety_5}} |
| 56 | (empty) | {{input.safety_4}} |
| 57 | (empty) | {{input.safety_3}} |
| 58 | (empty) | {{input.safety_2}} |
| 59 | (empty) | {{input.safety_1}} |
| 61 | (new paragraph after) | {{input.problems}} |
| 62 | (new paragraph after) | {{input.concerns}} |
| 63 | ___________________________________ | {{student.name}} |
| 67 | Date: _______________________________ | Date: {{input.date}} |
| 68 | ___________________________________ | {{student.name}} |
| 72 | Date: _______________________________ | Date: {{input.date}} |

P# is the paragraph number in word/document.xml (paragraph order, textbox copies counted separately: forms
with floating text boxes hold each box twice, a Word 2010+ copy and a fallback copy, and both were edited alike).
Long sentences are shortened with … in this table; only the blanks named in them changed.
