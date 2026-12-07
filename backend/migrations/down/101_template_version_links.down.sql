-- Undoes 101_template_version_links.sql: form_outputs, form_template_versions.edited_from,
-- and the template_version_id column (with its index) on each submission table.

DROP TABLE IF EXISTS form_outputs;
ALTER TABLE documents DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE journals DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE daily_reports DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE final_evaluations DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE student_feedback_forms DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE overtime_requests DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE site_visits DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE hard_copies DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE form_template_versions DROP COLUMN IF EXISTS edited_from;
