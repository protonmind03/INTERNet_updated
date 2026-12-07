-- Undoes 102_seed_official_forms.sql: version 1.0 of the 24 official forms
-- and their templates. Refuses (foreign key) once a submission or a later
-- version refers to them. The files the seeder stored stay in the private
-- store; migrating up again stores fresh copies under new keys.

DELETE FROM form_template_versions v USING form_templates t
WHERE v.template_id = t.id AND v.version = '1.0'
  AND t.code IN ('FM-AA-INT-01', 'FM-AA-INT-02', 'FM-AA-INT-03', 'FM-AA-INT-05', 'FM-AA-INT-06', 'FM-AA-INT-08', 'FM-AA-INT-09', 'FM-AA-INT-10a', 'FM-AA-INT-10b', 'FM-AA-INT-11', 'FM-AA-INT-12', 'FM-AA-INT-13', 'FM-AA-INT-15', 'FM-AA-INT-16', 'FM-AA-INT-17', 'FM-AA-INT-18', 'FM-AA-INT-19', 'FM-AA-INT-20', 'FM-AA-INT-21', 'FM-AA-INT-22', 'FM-AA-INT-23a', 'FM-AA-INT-23b', 'FM-AA-INT-23c', 'FM-AA-INT-24');
DELETE FROM form_templates
WHERE code IN ('FM-AA-INT-01', 'FM-AA-INT-02', 'FM-AA-INT-03', 'FM-AA-INT-05', 'FM-AA-INT-06', 'FM-AA-INT-08', 'FM-AA-INT-09', 'FM-AA-INT-10a', 'FM-AA-INT-10b', 'FM-AA-INT-11', 'FM-AA-INT-12', 'FM-AA-INT-13', 'FM-AA-INT-15', 'FM-AA-INT-16', 'FM-AA-INT-17', 'FM-AA-INT-18', 'FM-AA-INT-19', 'FM-AA-INT-20', 'FM-AA-INT-21', 'FM-AA-INT-22', 'FM-AA-INT-23a', 'FM-AA-INT-23b', 'FM-AA-INT-23c', 'FM-AA-INT-24');
