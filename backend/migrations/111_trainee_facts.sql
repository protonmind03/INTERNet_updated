-- 111: trainee_facts materialized view for unified filtering (Plan C Task 1).

CREATE MATERIALIZED VIEW IF NOT EXISTS trainee_facts AS
WITH cfg AS (
  SELECT
    COALESCE((SELECT value::numeric FROM ojt_settings WHERE key = 'support_pace_pct'), -15) AS pace_pct,
    COALESCE((SELECT value::int FROM ojt_settings WHERE key = 'support_dtr_streak'), 3) AS dtr_streak,
    COALESCE((SELECT value::int FROM ojt_settings WHERE key = 'support_journal_weeks'), 2) AS journal_weeks,
    COALESCE((SELECT value::int FROM ojt_settings WHERE key = 'support_inactive_days'), 7) AS inactive_days,
    COALESCE((SELECT value::numeric FROM ojt_settings WHERE key = 'support_eval_score'), 75) AS eval_score
),
latest_dep AS (
  SELECT DISTINCT ON (d.student_id)
    d.student_id,
    d.company_id,
    d.branch_id,
    d.department_id,
    d.supervisor_id,
    d.status AS deployment_status,
    d.work_arrangement,
    d.required_hours AS dep_required_hours,
    d.start_date
  FROM deployments d
  ORDER BY d.student_id, (d.end_date IS NULL) DESC, d.id DESC
),
att AS (
  SELECT
    a.student_id,
    COALESCE(SUM(CASE WHEN a.status IS DISTINCT FROM 'Rejected' THEN COALESCE(a.hours, 0) ELSE 0 END), 0)::numeric(10,2) AS hours_rendered,
    MAX(a.date) AS last_att_date
  FROM attendance a
  GROUP BY a.student_id
),
jrn AS (
  SELECT
    j.student_id,
    MAX(j.updated_at) AS last_journal_at
  FROM journals j
  GROUP BY j.student_id
),
docs AS (
  SELECT
    d.student_id,
    COUNT(*) FILTER (WHERE LOWER(d.status) = 'pending')::int AS docs_pending,
    COUNT(*) FILTER (WHERE LOWER(d.status) = 'rejected')::int AS docs_rejected
  FROM documents d
  GROUP BY d.student_id
),
inst AS (
  SELECT
    isec.block_id,
    isec.term_id,
    ARRAY_AGG(DISTINCT isec.account_id ORDER BY isec.account_id) AS instructor_ids,
    ARRAY_REMOVE(ARRAY_AGG(DISTINCT isec.subject_code ORDER BY isec.subject_code), NULL) AS subject_codes
  FROM instructor_sections isec
  GROUP BY isec.block_id, isec.term_id
),
base AS (
  SELECT
    s.student_id,
    s.name,
    s.email,
    s.campus_id,
    p.college_id,
    s.program_id,
    b.year_level::int AS year_level,
    s.block_id,
    s.term_id,
    COALESCE(substring(t.name FROM '(\d{4}-\d{4})'), '') AS academic_year,
    COALESCE(t.name, '') AS semester,
    COALESCE(inst.instructor_ids, '{}'::varchar[]) AS instructor_ids,
    COALESCE(inst.subject_codes, '{}'::text[]) AS subject_codes,
    COALESCE(ld.company_id, s.company_id) AS company_id,
    ld.branch_id,
    ld.department_id,
    COALESCE(ld.supervisor_id, s.supervisor_id) AS supervisor_id,
    COALESCE(br.municipality, co.municipality, '') AS municipality,
    COALESCE(ld.deployment_status, CASE WHEN s.company_id IS NOT NULL THEN 'deployed' ELSE 'seeking' END) AS deployment_status,
    COALESCE(ld.work_arrangement, 'onsite') AS work_arrangement,
    COALESCE(ld.dep_required_hours, s.required_hours, 180)::int AS required_hours,
    COALESCE(att.hours_rendered, 0)::numeric(10,2) AS hours_rendered,
    GREATEST(COALESCE(ld.dep_required_hours, s.required_hours, 180) - COALESCE(att.hours_rendered, 0), 0)::numeric(10,2) AS hours_remaining,
    GREATEST(att.last_att_date::timestamptz, jrn.last_journal_at) AS last_activity_at,
    CASE
      WHEN att.last_att_date IS NULL THEN 0
      ELSE GREATEST((CURRENT_DATE - att.last_att_date)::int, 0)
    END AS missing_dtr_streak,
    CASE
      WHEN jrn.last_journal_at IS NULL THEN 0
      ELSE GREATEST(FLOOR(EXTRACT(EPOCH FROM (NOW() - jrn.last_journal_at)) / (7 * 86400))::int, 0)
    END AS weeks_without_journal,
    0::int AS docs_missing,
    COALESCE(docs.docs_pending, 0)::int AS docs_pending,
    COALESCE(docs.docs_rejected, 0)::int AS docs_rejected,
    CASE
      WHEN fe.id IS NOT NULL THEN 'done'
      WHEN COALESCE(ld.deployment_status, '') = 'deployed' THEN 'pending'
      ELSE 'none'
    END AS evaluation_status,
    fe.average AS evaluation_score,
    0::numeric(6,2) AS pace_delta_pct
  FROM students s
  LEFT JOIN programs p ON p.id = s.program_id
  LEFT JOIN blocks b ON b.id = s.block_id
  LEFT JOIN terms t ON t.id = s.term_id
  LEFT JOIN latest_dep ld ON ld.student_id = s.student_id
  LEFT JOIN branches br ON br.id = ld.branch_id
  LEFT JOIN companies co ON co.id = COALESCE(ld.company_id, s.company_id)
  LEFT JOIN att ON att.student_id = s.student_id
  LEFT JOIN jrn ON jrn.student_id = s.student_id
  LEFT JOIN docs ON docs.student_id = s.student_id
  LEFT JOIN final_evaluations fe ON fe.student_id = s.student_id
  LEFT JOIN inst ON inst.block_id = s.block_id AND inst.term_id = s.term_id
)
SELECT
  b.student_id,
  b.name,
  b.email,
  b.campus_id,
  b.college_id,
  b.program_id,
  b.year_level,
  b.block_id,
  b.term_id,
  b.academic_year,
  b.semester,
  b.instructor_ids,
  b.subject_codes,
  b.company_id,
  b.branch_id,
  b.department_id,
  b.supervisor_id,
  b.municipality,
  b.deployment_status,
  b.work_arrangement,
  b.required_hours,
  b.hours_rendered,
  b.hours_remaining,
  CASE
    WHEN b.required_hours > 0 AND b.hours_rendered >= b.required_hours THEN '100'
    WHEN b.required_hours > 0 AND (b.hours_rendered * 100.0 / b.required_hours) >= 75 THEN '75-99'
    WHEN b.required_hours > 0 AND (b.hours_rendered * 100.0 / b.required_hours) >= 50 THEN '50-75'
    WHEN b.required_hours > 0 AND (b.hours_rendered * 100.0 / b.required_hours) >= 25 THEN '25-50'
    ELSE '0-25'
  END AS hours_band,
  b.pace_delta_pct,
  b.last_activity_at,
  b.missing_dtr_streak,
  b.weeks_without_journal,
  b.docs_missing,
  b.docs_pending,
  b.docs_rejected,
  b.evaluation_status,
  b.evaluation_score,
  (
    (b.pace_delta_pct <= cfg.pace_pct)
    OR (b.missing_dtr_streak >= cfg.dtr_streak AND b.deployment_status = 'deployed')
    OR (b.weeks_without_journal >= cfg.journal_weeks AND b.deployment_status = 'deployed')
    OR (
      b.last_activity_at IS NOT NULL
      AND b.last_activity_at < NOW() - make_interval(days => cfg.inactive_days)
      AND b.deployment_status = 'deployed'
    )
    OR (b.evaluation_score IS NOT NULL AND b.evaluation_score < cfg.eval_score)
  ) AS needs_support,
  NOW() AS refreshed_at
FROM base b
CROSS JOIN cfg;

CREATE UNIQUE INDEX IF NOT EXISTS idx_trainee_facts_student_id
  ON trainee_facts (student_id);

CREATE INDEX IF NOT EXISTS idx_trainee_facts_campus_prog_status
  ON trainee_facts (campus_id, program_id, deployment_status);

CREATE INDEX IF NOT EXISTS idx_trainee_facts_company_dept
  ON trainee_facts (company_id, department_id);

CREATE INDEX IF NOT EXISTS idx_trainee_facts_supervisor
  ON trainee_facts (supervisor_id);

CREATE INDEX IF NOT EXISTS idx_trainee_facts_support_band
  ON trainee_facts (needs_support, hours_band);

CREATE INDEX IF NOT EXISTS idx_trainee_facts_term
  ON trainee_facts (term_id);

CREATE INDEX IF NOT EXISTS idx_trainee_facts_name_trgm
  ON trainee_facts USING gin (LOWER(name) gin_trgm_ops);
