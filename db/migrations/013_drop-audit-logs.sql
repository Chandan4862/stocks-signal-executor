-- Audit events now live in logs/audit-%DATE%.log via logger.ts.
DROP INDEX IF EXISTS idx_audit_user;
DROP TABLE IF EXISTS audit_logs;
