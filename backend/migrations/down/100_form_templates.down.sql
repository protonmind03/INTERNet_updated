-- Undoes 100_form_templates.sql: the template library's tables (and the backup manifest and the notices), the
-- immutability trigger and its function, and the two ojt_settings keys.

DROP TABLE IF EXISTS template_notices;
DROP TABLE IF EXISTS form_template_backups;
DROP TABLE IF EXISTS template_acknowledgements;
DROP TABLE IF EXISTS form_field_mappings;
DROP TRIGGER IF EXISTS trg_form_template_versions_immutable ON form_template_versions;
DROP FUNCTION IF EXISTS form_template_version_immutable();
DROP TABLE IF EXISTS form_template_versions;
DROP TABLE IF EXISTS form_templates;
DELETE FROM ojt_settings WHERE key IN ('template_retention_days', 'template_approver');
