-- Roll back 105: drop admin_security_settings, mfa_recovery_codes, user_mfa, and sessions.

DROP TABLE IF EXISTS admin_security_settings;
DROP TABLE IF EXISTS mfa_recovery_codes;
DROP TABLE IF EXISTS user_mfa;
DROP TABLE IF EXISTS sessions;
