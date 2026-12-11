import { useEffect, useState, type ReactNode } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { useRoleTheme } from "../../brand/useRoleTheme";
import MessageThreadHost from "../../components/MessageThreadHost";
import RoleShell, { type SideItem } from "../../components/RoleShell";
import RoleSwitcher from "../../components/RoleSwitcher";
import SavedDataNotice from "../../components/SavedDataNotice";
import TemplateNotice from "../../components/TemplateNotice";
import type { DockItem } from "../../components/RoleDock";
import { ConfirmDialog } from "../../components/ui";
import { actsAsInstructor } from "../../lib/activeRole";
import { getInitials } from "../../lib/format";
import { signOut as endSession, useAccount } from "../../lib/session";

/*
|--------------------------------------------------------------------------
| THE SUBJECT INSTRUCTOR'S PORTAL LAYOUT (Plan B Task 6)
|--------------------------------------------------------------------------
|
| A faculty account acting as an instructor. It wears the coordinator's navy
| and gold (the same account, the same staff sign-in) in the shared shell,
| with two places only: Home, their sections and what waits on them, and
| Trainees, everyone in those sections. A person who also coordinates
| switches role from the account menu (components/RoleSwitcher.tsx).
|
*/

const HOME = "/instructor/home";

const DOCK: DockItem[] = [
  { label: "Home", path: HOME, icon: "home" },
  { label: "Trainees", path: "/instructor/trainees", icon: "users" },
  { label: "Messages", path: "/instructor/messages", icon: "chat" },
];

const SIDE: SideItem[] = [
  { label: "Home", path: HOME, icon: "home" },
  { label: "Trainees", path: "/instructor/trainees", icon: "users" },
  { label: "Messages", path: "/instructor/messages", icon: "chat" },
];

export default function InstructorLayout({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  useRoleTheme("coordinator");
  const navigate = useNavigate();
  const account = useAccount("coordinator");
  const [confirmSignOut, setConfirmSignOut] = useState(false);

  useEffect(() => {
    document.title = `${title} · INTERNet`;
  }, [title]);

  if (!account) return <Navigate to="/coordinator/sign-in" replace />;
  // Acting as a coordinator: that portal, not this one.
  if (!actsAsInstructor()) return <Navigate to="/coordinator/dashboard" replace />;

  const signOut = () => {
    endSession("coordinator");
    navigate("/", { replace: true });
  };

  return (
    <>
      <RoleShell
        role="coordinator"
        title={title}
        context={subtitle ?? "Subject Instructor"}
        side={SIDE}
        dock={DOCK}
        more={[
          {
            label: "You",
            items: [{ label: "Profile", path: "/instructor/profile", icon: "user" }],
          },
        ]}
        account={{
          initials: getInitials(account.name, "SI"),
          name: account.name,
          detail: "Subject Instructor",
          profilePath: "/instructor/profile",
          onSignOut: () => setConfirmSignOut(true),
          extra: (tone) => <RoleSwitcher tone={tone} />,
        }}
      >
        <div className="mx-auto w-full max-w-5xl animate-page-in px-4 pb-32 pt-4 md:px-8 md:pb-12 md:pt-6">
          <SavedDataNotice />
          {/* Plan A Task 6: a new version of an official form, until they have read it. */}
          <TemplateNotice />
          {children}
        </div>
      </RoleShell>
      <MessageThreadHost role="coordinator" />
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
