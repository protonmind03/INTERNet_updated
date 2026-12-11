-- Rollback 116_messaging_batches.sql

DROP INDEX IF EXISTS idx_message_batches_sender;
DROP INDEX IF EXISTS idx_message_threads_batch;

ALTER TABLE message_threads
  DROP COLUMN IF EXISTS batch_id;

DROP TABLE IF EXISTS message_batches;
