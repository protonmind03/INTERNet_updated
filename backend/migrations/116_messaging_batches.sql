-- Role-aware group messaging batches (private 1-to-1 fan-out threads linked by batch_id)

CREATE TABLE IF NOT EXISTS message_batches (
  id SERIAL PRIMARY KEY,
  sender_role VARCHAR(20) NOT NULL CHECK (sender_role IN ('student', 'supervisor', 'coordinator', 'director', 'admin')),
  sender_id VARCHAR(50) NOT NULL,
  sender_name VARCHAR(150) NOT NULL,
  registry VARCHAR(30) NOT NULL CHECK (registry IN ('trainees', 'supervisors', 'coordinators', 'mixed')),
  filter_spec JSONB,
  audience_description TEXT,
  subject VARCHAR(150) NOT NULL,
  body TEXT NOT NULL,
  recipient_count INTEGER NOT NULL DEFAULT 0,
  delivered_count INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);

ALTER TABLE message_threads
  ADD COLUMN IF NOT EXISTS batch_id INTEGER REFERENCES message_batches(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_message_threads_batch
  ON message_threads (batch_id)
  WHERE batch_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_message_batches_sender
  ON message_batches (sender_role, sender_id, created_at DESC);
