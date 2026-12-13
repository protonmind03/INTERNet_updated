/*
| The attendance columns and limits the attendance routes share (G-4:
| moved out of server.ts so every route module reads the same ones).
*/

/** What the day's rules wrote on a log (migration 065), for every answer the app reads. */
export const DAY_RULE_COLUMNS = `
  session,
  credited_from,
  late_minutes,
  geo_status,
  geo_distance_m,
  geo_source,
  geo_needs_review,
  -- Phase 2.7: why a time-in came without a photo.
  no_photo_reason,
  TO_CHAR(scheduled_start, 'HH24:MI') AS scheduled_start,
  lunch_late_minutes
`;

/** The columns of an attendance log the app reads back. */
export const ATTENDANCE_COLUMNS = `
  id,
  student_id,
  TO_CHAR(date, 'YYYY-MM-DD') AS date,
  time_in,
  break_time,
  break_end_time,
  time_out,
  hours,
  note,
  status,
  image_url,
  review_notes,
  correction_note,
  corrected_at,
  capture_method
`;

// A shift is never longer than this, so a typo cannot record a multi-day log.
export const MAX_SHIFT_HOURS = 16;

// The note a student writes at time-out about what they did that day.
export const ACCOMPLISHMENT_MIN = 15;
export const ACCOMPLISHMENT_MAX = 1000;
