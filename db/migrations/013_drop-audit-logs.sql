-- Audit events now live in the app/worker daily log files via logger.ts.
DROP INDEX IF EXISTS idx_audit_user;
DROP TABLE IF EXISTS audit_logs;
