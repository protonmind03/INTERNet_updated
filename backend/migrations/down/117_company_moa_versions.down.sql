-- Rollback 117_company_moa_versions.sql
-- Archived agreement files stay in the private file store; only their index is dropped.

DROP INDEX IF EXISTS idx_company_moa_versions_company;
DROP TABLE IF EXISTS company_moa_versions;
