-- Roll back 106: drop feedback_items, data_requests, and impersonations.

DROP TABLE IF EXISTS feedback_items;
DROP TABLE IF EXISTS data_requests;
DROP TABLE IF EXISTS impersonations;
