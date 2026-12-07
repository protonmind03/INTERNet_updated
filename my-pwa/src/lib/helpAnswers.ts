/*
|--------------------------------------------------------------------------
| HELP ANSWERS, WRITTEN ONCE (PSU redesign, Section 8)
|--------------------------------------------------------------------------
|
| Every answer is written here once and tagged by role, topic and the
| screens it is about. Two doors read it, and never copy it:
|
|   - the Help centre (pages/Help.tsx): pick a role, browse topics, search;
|   - "Help for this screen" (components/ScreenHelp.tsx): only the answers
|     tagged with the screen open now, two or three at most.
|
| Short answers, two lines each, about what the system does today. The
| offline table beside it (lib/offlineHelp.ts) stays its own section.
|
*/

export type HelpRole = "student" | "supervisor" | "coordinator" | "director" | "admin";

export type HelpAnswer = {
  id: string;
  roles: HelpRole[];
  topic: string;
  question: string;
  answer: string;
  /** Routes whose "Help for this screen" shows it. */
  screens: string[];
};

export const HELP_ROLE_NAME: Record<HelpRole, string> = { student: "Trainee", supervisor: "Supervisor", coordinator: "Coordinator", director: "OJT Director", admin: "System administrator" };

/** The screens' names, as the help sheet's heading says them. */
export const SCREEN_NAMES: Record<string, string> = {
  "/student/dashboard": "Today",
  "/daily-log": "Attendance",
  "/schedule": "Schedule",
  "/task": "Tasks",
  "/documents": "Documents",
  "/journal": "Progress reports",
  "/profile": "Profile",
  "/supervisor/dashboard": "Review",
  "/supervisor/attendance": "Attendance",
  "/supervisor/interns": "Interns",
  "/supervisor/tasks": "Tasks",
  "/supervisor/journals": "Weekly reports",
  "/supervisor/documents": "Documents",
  "/supervisor/time-record": "Time records",
  "/supervisor/messages": "Messages",
  "/supervisor/announcements": "Announcements",
  "/supervisor/complaints": "Concerns",
  "/coordinator/dashboard": "Home",
  "/coordinator/monitoring": "Monitoring",
  "/coordinator/resolution": "Decide",
  "/coordinator/students": "Students",
  "/coordinator/programs": "Programs",
};

export const HELP_ANSWERS: HelpAnswer[] = [
  {
    id: "camera-check",
    roles: ["student"],
    topic: "Timing in",
    question: "The camera check keeps failing",
    answer: "Face the camera in good light and turn your head when asked. After a few tries, ask your supervisor to time you in from their phone.",
    screens: ["/student/dashboard", "/daily-log"],
  },
  {
    id: "no-signal",
    roles: ["student"],
    topic: "Timing in",
    question: "Can I time in without signal?",
    answer: "Yes, once the app has been opened with a connection. The time-in waits on the phone, is sent when the signal is back, and your supervisor confirms it.",
    screens: ["/student/dashboard", "/daily-log"],
  },
  {
    id: "forgot-time-out",
    roles: ["student"],
    topic: "Timing in",
    question: "I forgot to time out",
    answer: "Open Attendance and enter the time you left on that day's log. Your supervisor checks it.",
    screens: ["/student/dashboard", "/daily-log"],
  },
  {
    id: "hours-not-counting",
    roles: ["student"],
    topic: "Hours and rejections",
    question: "Why aren't my hours counting yet?",
    answer: "A day counts once it is verified. A clean day (camera check passed, timed out normally) counts on its own two working days later unless your supervisor rejects it; anything unusual waits for your supervisor. Attendance shows when each day counts.",
    screens: ["/student/dashboard", "/daily-log", "/schedule"],
  },
  {
    id: "photo-rejected",
    roles: ["student"],
    topic: "Hours and rejections",
    question: "My photo was rejected",
    answer: "Retake it from the red row on Today before the time shown. With no new photo in time, the day is closed as an absence.",
    screens: ["/student/dashboard", "/daily-log"],
  },
  {
    id: "disagree",
    roles: ["student"],
    topic: "Hours and rejections",
    question: "I disagree with a decision",
    answer: "Tap Appeal on that day in Attendance while the appeal is open. The coordinator reads the day and decides.",
    screens: ["/daily-log"],
  },
  {
    id: "finish-date",
    roles: ["student"],
    topic: "Hours and rejections",
    question: "When will I finish?",
    answer: "Schedule shows your expected finish date from your schedule and your verified hours, and how it was worked out.",
    screens: ["/schedule", "/student/dashboard"],
  },
  {
    id: "submit-task",
    roles: ["student"],
    topic: "Tasks and documents",
    question: "How do I submit a task?",
    answer: "Open Tasks, choose the task and add your work. Your supervisor reviews it and may return it with a note.",
    screens: ["/task"],
  },
  {
    id: "upload-requirements",
    roles: ["student"],
    topic: "Tasks and documents",
    question: "Where do I upload requirements?",
    answer: "In More, Documents. Each requirement shows what is due and when.",
    screens: ["/documents"],
  },
  {
    id: "weekly-journal",
    roles: ["student"],
    topic: "Tasks and documents",
    question: "What goes in the weekly report?",
    answer: "What you did and learned that week. Your supervisor reads it; up to three pictures can go with it.",
    screens: ["/journal"],
  },
  {
    id: "passkey",
    roles: ["student"],
    topic: "Account and app",
    question: "Why does Time out ask for my fingerprint?",
    answer: "You added a passkey in Profile. It confirms Lunch break, End break and Time out; cancelling it still records the step.",
    screens: ["/student/dashboard", "/profile"],
  },
  {
    id: "iphone-notifications",
    roles: ["student", "supervisor", "coordinator"],
    topic: "Account and app",
    question: "No notifications on my iPhone",
    answer: "On an iPhone they need the app added to the Home Screen and opened from there. Then turn them on in Profile.",
    screens: ["/profile"],
  },
  {
    id: "verify-fast",
    roles: ["supervisor"],
    topic: "Reviewing",
    question: "Fastest way to verify logs",
    answer: "Clean days count on their own after two working days, so only reject one that should not count. Use Verify all for the others that have a time-out; time-ins made offline are confirmed one by one.",
    screens: ["/supervisor/dashboard", "/supervisor/attendance"],
  },
  {
    id: "reject-photo-or-day",
    roles: ["supervisor"],
    topic: "Reviewing",
    question: "Reject the photo or the whole day?",
    answer: "Reject the photo when only the picture is wrong: the trainee retakes it and keeps working. Reject the day when the attendance itself is wrong.",
    screens: ["/supervisor/dashboard", "/supervisor/attendance"],
  },
  {
    id: "record-time-in",
    roles: ["supervisor"],
    topic: "Reviewing",
    question: "An intern's camera check keeps failing",
    answer: "Open the intern and use Record time-in to time them in yourself.",
    screens: ["/supervisor/dashboard", "/supervisor/interns"],
  },
  {
    id: "team-tasks",
    roles: ["supervisor"],
    topic: "Tasks",
    question: "Give one task to a whole team",
    answer: "Open Tasks, then Teams, and make the team. Assign a task from the team's row: each member gets their own copy and is reviewed on their own.",
    screens: ["/supervisor/tasks"],
  },
  {
    id: "send-back-task",
    roles: ["supervisor"],
    topic: "Tasks",
    question: "Send a task back for changes",
    answer: "Open the submitted task and choose Return with a note saying what to change. It shows as Sent back until the intern hands it in again.",
    screens: ["/supervisor/tasks", "/supervisor/dashboard"],
  },
  {
    id: "return-weekly-report",
    roles: ["supervisor"],
    topic: "Reviewing",
    question: "A weekly report needs more",
    answer: "Open it with Review now and return it with what to add. The intern edits it and sends it again; it comes back to your Review queue.",
    screens: ["/supervisor/journals"],
  },
  {
    id: "reject-document",
    roles: ["supervisor"],
    topic: "Reviewing",
    question: "A document is wrong or unsigned",
    answer: "Review it and reject it with a note that says what is wrong. The intern sees your note and uploads a new file, which comes back to you.",
    screens: ["/supervisor/documents"],
  },
  {
    id: "certify-time-record",
    roles: ["supervisor"],
    topic: "Time records",
    question: "Certify a month's time record",
    answer: "Open Time records, choose the intern and the month, check the days and certify it. It prints with your certification; withdraw it if a log is corrected afterwards.",
    screens: ["/supervisor/time-record"],
  },
  {
    id: "report-concern",
    roles: ["supervisor"],
    topic: "Talking to the OJT office",
    question: "Report a problem with an intern",
    answer: "Open Concerns and choose Report a concern. Describe what happened and attach any evidence; the OJT coordinator answers there, and you can follow its status.",
    screens: ["/supervisor/complaints", "/supervisor/messages"],
  },
  {
    id: "message-coordinator",
    roles: ["supervisor"],
    topic: "Talking to the OJT office",
    question: "Reach the OJT coordinator",
    answer: "Open Messages and choose Message the coordinator. Their reply arrives in the same conversation and in your notifications.",
    screens: ["/supervisor/messages", "/supervisor/announcements", "/supervisor/complaints"],
  },
  {
    id: "changed-meanwhile",
    roles: ["supervisor", "coordinator"],
    topic: "Reviewing",
    question: "It says the record changed",
    answer: "Someone decided it after you opened it. The page reloads it; check it again before deciding.",
    screens: ["/supervisor/dashboard", "/supervisor/attendance", "/coordinator/resolution"],
  },
  // Phase 1.6: the OJT Director.
  {
    id: "director-colleges",
    roles: ["director"],
    topic: "The campus",
    question: "What do the college marks do?",
    answer: "Choosing a college's mark shows that college only, on every page that has the marks. All colleges shows the whole campus.",
    screens: ["/director/overview", "/director/students", "/director/programs"],
  },
  {
    id: "director-scope",
    roles: ["director"],
    topic: "Coordinators",
    question: "What does a coordinator see?",
    answer: "The students of the colleges and programs you tick under their name. A new coordinator starts with every student of the campus they were made on; once you save with none ticked, they see no student until you tick some.",
    screens: ["/director/coordinators"],
  },
  {
    id: "director-gate",
    roles: ["director"],
    topic: "Rules",
    question: "What does the deployment gate do?",
    answer: "With it on, a student can time in only once their coordinator has cleared them: eligible, every requirement before deployment approved, and a company assigned.",
    screens: ["/director/rules", "/director/approvals"],
  },
  {
    id: "director-shared-records",
    roles: ["director"],
    topic: "Rules",
    question: "Who changes the requirements and the evaluation form for every campus?",
    answer: "You do, on Requirements and Evaluation form. A requirement asked of every program and the final evaluation form are shared by every campus, so a campus coordinator cannot change them. Coordinators still add and change their own programs' requirements.",
    screens: ["/director/requirements", "/director/evaluation-form"],
  },
  // Phase 1.7: the system administrator.
  {
    id: "admin-temporary-password",
    roles: ["admin"],
    topic: "Accounts",
    question: "Why can't I see the temporary password I send?",
    answer: "It goes to the account's owner by email only, so nobody who runs the system can sign in as someone else. Without email set up on the server it cannot be sent at all.",
    screens: ["/admin/accounts"],
  },
  {
    id: "admin-unlock",
    roles: ["admin"],
    topic: "Accounts",
    question: "Someone is locked out after too many wrong passwords.",
    answer: "Find them on Accounts and choose Unlock from their row's menu. They can try their password again at once; if they forgot it, email them a temporary password.",
    screens: ["/admin/accounts"],
  },
  {
    id: "admin-records",
    roles: ["admin"],
    topic: "Accounts",
    question: "Can I open a student's record?",
    answer: "No. This portal shows who an account is, never what is in it: no records, documents, photos or grades. Coordinators and the OJT Director see those.",
    screens: ["/admin/accounts", "/admin/audit"],
  },
  {
    id: "admin-backup",
    roles: ["admin"],
    topic: "Backups",
    question: "How do I know the backups work?",
    answer: "Backups lists each night's run. A backup is only proven by restoring it: once a month restore one on your own computer and record it on System status.",
    screens: ["/admin/backups", "/admin/status"],
  },
  {
    id: "flagged-log",
    roles: ["coordinator"],
    topic: "Monitoring",
    question: "What's a flagged log?",
    answer: "A log that was rejected, is missing a time-out, or has waited more than 2 days for its supervisor.",
    screens: ["/coordinator/dashboard", "/coordinator/monitoring"],
  },
  {
    id: "behind-schedule",
    roles: ["coordinator"],
    topic: "Monitoring",
    question: "Who counts as behind?",
    answer: "A trainee whose expected finish, from their schedule and verified hours, falls after the term ends.",
    screens: ["/coordinator/dashboard", "/coordinator/students"],
  },
  {
    id: "decide-appeal",
    roles: ["coordinator"],
    topic: "Deciding",
    question: "How do I decide an appeal?",
    answer: "Open it, read the day's timeline, then uphold the decision or overturn it. The trainee and the supervisor are both told.",
    screens: ["/coordinator/dashboard", "/coordinator/resolution"],
  },
  {
    id: "program-marks",
    roles: ["coordinator"],
    topic: "Setting up",
    question: "How do I set a college's seal?",
    answer: "In Programs, edit the college or program and pick its mark from the PSU set.",
    screens: ["/coordinator/programs"],
  },
  {
    id: "install",
    roles: ["student", "supervisor", "coordinator"],
    topic: "Installing the app",
    question: "How do I install the app?",
    answer: "Open your sign-in page and choose Install. On an iPhone or iPad, tap Share, then Add to Home Screen.",
    screens: [],
  },
];

/** The answers for one screen and role, at most three. */
export function answersFor(role: HelpRole, pathname: string): HelpAnswer[] {
  return HELP_ANSWERS.filter((answer) => answer.roles.includes(role) && answer.screens.includes(pathname)).slice(0, 3);
}
