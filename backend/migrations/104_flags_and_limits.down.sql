-- Roll back 104: drop rate_counters and feature_flags.

DROP TABLE IF EXISTS rate_counters;
DROP TABLE IF EXISTS feature_flags;
