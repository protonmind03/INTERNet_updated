import { useEffect, useState, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { useRoleTheme } from "../brand/useRoleTheme";
import Onboarding from "../components/Onboarding";
import ComposeMessage from "../components/ComposeMessage";
import CoordinatorSearch from "../components/CoordinatorSearch";
import MessageThreadHost from "../components/MessageThreadHost";
import NotificationBell from "../components/NotificationBell";
import RoleShell, { type SideItem } from "../components/RoleShell";
import type { DockGroup, DockItem } from "../components/RoleDock";
import ScreenHelp from "../components/ScreenHelp";
import TemplateNotice from "../components/TemplateNotice";
import { Button, ConfirmDialog } from "../components/ui";
import { getInitials, firstNameOf } from "../lib/format";
import { useNavCounts } from "../lib/navCounts";
import { signOut as endSession, useAccount } from "../lib/session";
import RoleSwitcher from "../components/RoleSwitcher";
import { actsAsInstructor } from "../lib/activeRole";
import { INSTRUCTOR_HOME } from "../lib/homePages";
import { HUBS, useHub } from "../pages/coordinator/hubConfig";
import HubNav from "../pages/coordinator/HubNav";

/*
|--------------------------------------------------------------------------
| COORDINATOR PORTAL LAYOUT
|--------------------------------------------------------------------------
|
| PSU redesign, Section 11 (components/RoleShell.tsx draws the frame). The
| coordinator's route map: a flat navy header with Help and the bell; on a
| phone a navy dock with a gold pill (Home, Decide, Students, Reports,
| More), More with "Find anyone" at the top. On a tablet or computer a
| navy (#121A5E) side menu: "Find anyone" ("/" jumps to it), then
| text-first groups that open one at a time, with no icon tiles:
|
|   Home      Needs you, figures, this week
|   Decide    Concerns, Appeals, Needs attention      what waits on you
|   Track     Monitoring, Submissions, Evaluations,   the term as it runs
|             Site visits
|   People    Students, Supervisors, Companies, Coordinators
|   Setup     Terms, Programs, Holidays, Deliverables what is set once
|   Talk      Messages, Announcements, Form notices
|   Reports   Analytics, Audit log, System status
|
| Each entry is one page, named as the page is titled, in one group; the
| shell marks the one entry the address belongs to (lib/navMatch.ts).
| Pages about one subject in one group are tabs of a hub
| (pages/coordinator/hubs.ts); the tabs show only when the side menu is not
| open to list them (pages/coordinator/HubNav.tsx).
|
*/

const RESOLUTION = HUBS.resolution.path;

/*
| One destination, one entry, one name: each label below is the title of
| the page it opens, and no page is listed in two groups. The dock's four
| are not repeated in More.
*/
const DOCK: DockItem[] = [
  { label: "Home", path: "/coordinator/dashboard", icon: "home" },
  { label: "Decide", path: RESOLUTION, icon: "flag" },
  { label: "Students", path: "/coordinator/students", icon: "users" },
  { label: "Reports", path: "/coordinator/analytics", icon: "chart" },
];

const MORE: DockGroup[] = [
  {
    label: "Decide",
    // Concerns and Appeals are the Decide page's own tabs.
    items: [
      { label: "Needs attention", path: "/coordinator/monitoring?scope=attention", icon: "alert" },
      { label: "Clearance", path: "/coordinator/clearance", icon: "check" },
    ],
  },
  {
    label: "Track",
    items: [
      { label: "Monitoring", path: "/coordinator/monitoring", icon: "activity" },
      { label: "Submissions", path: "/coordinator/documents", icon: "inbox" },
      { label: "Evaluations", path: "/coordinator/evaluations", icon: "star" },
      { label: "Site visits", path: "/coordinator/site-visits", icon: "map-pin" },
    ],
  },
  {
    label: "People",
    items: [
      { label: "Supervisors", path: "/coordinator/companies?tab=supervisors", icon: "briefcase" },
      { label: "Companies", path: "/coordinator/companies", icon: "building" },
      { label: "Coordinators", path: "/coordinator/coordinators", icon: "user" },
      { label: "Instructors", path: "/coordinator/instructors", icon: "cap" },
    ],
  },
  {
    label: "Setup",
    items: [
      { label: "Terms", path: "/coordinator/terms", icon: "calendar" },
      { label: "Programs", path: "/coordinator/programs", icon: "cap" },
      { label: "Holidays", path: "/coordinator/holidays", icon: "clock" },
      { label: "Deliverables", path: "/coordinator/requirements", icon: "clipboard" },
    ],
  },
  {
    label: "Talk",
    items: [
      { label: "Messages", path: "/coordinator/messages", icon: "chat" },
      { label: "Announcements", path: "/coordinator/announcements", icon: "megaphone" },
      { label: "Form notices", path: "/coordinator/form-notices", icon: "document" },
    ],
  },
  {
    label: "Reports",
    items: [
      { label: "Audit log", path: "/coordinator/audit", icon: "clipboard" },
      { label: "System status", path: "/coordinator/status", icon: "sliders" },
    ],
  },
  {
    label: "Support",
    items: [{ label: "Help", path: "/coordinator/help", icon: "help" }],
  },
];

export default function CoordinatorLayout({
  title,
  subtitle,
  actions,
  hideHeading = false,
  children,
}: {
  title: string;
  subtitle?: string;
  /** Buttons shown beside the page title. */
  actions?: ReactNode;
  /**
   * True for a page that draws its own heading (the student record's folder).
   * The title still names the browser tab and the header.
   */
  hideHeading?: boolean;
  children: ReactNode;
}) {
  useRoleTheme("coordinator");
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const coordinator = useAccount("coordinator");
  const counts = useNavCounts("coordinator");
  const hub = useHub();
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [writing, setWriting] = useState(false);
  // A student's record draws its own heading; its Message action is added here.
  const recordOf = hideHeading ? /^\/coordinator\/students\/([^/]+)\/?$/.exec(pathname)?.[1] : undefined;
  const recordStudentId = recordOf ? decodeURIComponent(recordOf) : undefined;

  useEffect(() => {
    document.title = `${title} · INTERNet`;
  }, [title]);

  if (!coordinator) return <Navigate to="/" replace />;
  // A faculty account acting as an instructor has its own portal (Plan B Task 6).
  if (actsAsInstructor()) return <Navigate to={INSTRUCTOR_HOME} replace />;

  const signOut = () => {
    endSession("coordinator");
    navigate("/", { replace: true });
  };

  const decide = counts[RESOLUTION] ?? 0;
  const flagged = counts["/coordinator/monitoring"] ?? 0;
  const side: SideItem[] = [
    { label: "Home", path: "/coordinator/dashboard", icon: "home", detail: "Needs you, figures, this week" },
    {
      label: "Decide",
      icon: "flag",
      count: decide + flagged,
      children: [
        { label: "Concerns", path: RESOLUTION, count: decide },
        { label: "Appeals", path: `${RESOLUTION}?tab=appeals` },
        { label: "Needs attention", path: "/coordinator/monitoring?scope=attention", count: flagged },
        { label: "Clearance", path: "/coordinator/clearance" },
      ],
    },
    {
      label: "Track",
      icon: "activity",
      detail: "Monitoring, submissions, evaluations, visits",
      children: [
        { label: "Monitoring", path: "/coordinator/monitoring" },
        { label: "Submissions", path: "/coordinator/documents" },
        { label: "Evaluations", path: "/coordinator/evaluations" },
        { label: "Site visits", path: "/coordinator/site-visits" },
      ],
    },
    {
      label: "People",
      icon: "users",
      detail: "Students, supervisors, companies",
      children: [
        { label: "Students", path: "/coordinator/students" },
        { label: "Supervisors", path: "/coordinator/companies?tab=supervisors", also: ["/coordinator/supervisors"] },
        { label: "Companies", path: "/coordinator/companies" },
        { label: "Coordinators", path: "/coordinator/coordinators" },
        { label: "Instructors", path: "/coordinator/instructors" },
      ],
    },
    {
      label: "Setup",
      icon: "sliders",
      detail: "Terms, programs, holidays, deliverables",
      children: [
        { label: "Terms", path: "/coordinator/terms" },
        { label: "Programs", path: "/coordinator/programs" },
        { label: "Holidays", path: "/coordinator/holidays" },
        { label: "Deliverables", path: "/coordinator/requirements" },
      ],
    },
    {
      label: "Talk",
      icon: "chat",
      detail: "Messages, announcements, form notices",
      children: [
        { label: "Messages", path: "/coordinator/messages" },
        { label: "Announcements", path: "/coordinator/announcements" },
        { label: "Form notices", path: "/coordinator/form-notices" },
      ],
    },
    {
      label: "Reports",
      icon: "chart",
      detail: "Analytics, audit log, system status",
      children: [
        { label: "Analytics", path: "/coordinator/analytics" },
        { label: "Audit log", path: "/coordinator/audit" },
        { label: "System status", path: "/coordinator/status" },
      ],
    },
  ];

  return (
    <>
      {/* Iteration 23: the first open of the installed app. */}
      <Onboarding role="coordinator" />
      <RoleShell
        role="coordinator"
        textFirst
        titleIsHeading={!hideHeading}
        title={title}
        context={subtitle ?? coordinator.department ?? "Pangasinan State University · Lingayen Campus"}
        headerRight={
          <>
            <ScreenHelp role="coordinator" />
            <NotificationBell
              role="coordinator"
              viewAllPath="/coordinator/notifications"
              announcementsFor="coordinator"
              buttonClassName="relative flex h-11 w-11 items-center justify-center rounded-xl border border-white/25 text-white hover:bg-white/10 md:border-(--role-hairline) md:bg-white md:text-(--role-ink) md:hover:bg-slate-50"
            />
          </>
        }
        sideTop={<CoordinatorSearch tone="dark" shortcut />}
        side={side}
        dock={DOCK.map((item) => ({ ...item, count: item.path === RESOLUTION ? decide + flagged : counts[item.path] }))}
        more={MORE}
        moreSearch={(close) => (
          <div className="mb-1">
            <CoordinatorSearch tone="light" onGo={close} />
          </div>
        )}
        account={{
          initials: getInitials(coordinator.name, "OC"),
          name: coordinator.name,
          detail: coordinator.department || "OJT Coordinator",
          profilePath: "/coordinator/profile",
          onSignOut: () => setConfirmSignOut(true),
          extra: (tone) => <RoleSwitcher tone={tone} />,
        }}
      >
        <div className="mx-auto w-full max-w-7xl animate-page-in px-4 pb-32 pt-4 md:px-8 md:pb-12 md:pt-6 print:max-w-none print:p-0">
          {!hideHeading && actions && <div className="mb-4 flex flex-wrap justify-end gap-2 print:hidden">{actions}</div>}
          {hub && <HubNav hub={hub.hub} tab={hub.tab} />}
          {/* Plan A Task 6: a new version of an official form, until they have read it. */}
          <TemplateNotice />
          {recordStudentId && (
            <div className="mb-3 flex justify-end print:hidden">
              <Button variant="secondary" icon="mail" onClick={() => setWriting(true)}>
                Message {firstNameOf(title)}
              </Button>
            </div>
          )}
          {children}
          <MessageThreadHost role="coordinator" />
          {writing && recordStudentId && (
            <ComposeMessage
              role="coordinator"
              to={{ role: "student", id: recordStudentId }}
              subject="About your OJT"
              context={{ type: "student", id: recordStudentId, label: `Student record, ${title}` }}
              onClose={() => setWriting(false)}
            />
          )}
        </div>
      </RoleShell>

      <ConfirmDialog
        open={confirmSignOut}
        title="Sign out?"
        message="You will need your password to sign in again."
        confirmLabel="Sign out"
        cancelLabel="Stay signed in"
        tone="danger"
        onConfirm={signOut}
        onCancel={() => setConfirmSignOut(false)}
      />
    </>
  );
}
