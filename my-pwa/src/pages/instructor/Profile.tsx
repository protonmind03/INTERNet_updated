import { Card } from "../../components/ui";
import PasswordForm from "../../components/PasswordForm";
import { useAccount } from "../../lib/session";
import InstructorLayout from "./InstructorLayout";

/** The instructor's account: who they are, and a way to change the password. */
export default function InstructorProfile() {
  const account = useAccount("coordinator");
  return (
    <InstructorLayout title="Profile" subtitle="Your account">
      <div className="space-y-5">
        <Card>
          <dl className="grid gap-3 p-4 text-sm sm:grid-cols-2 sm:p-5">
            <div>
              <dt className="text-slate-600">Name</dt>
              <dd className="font-semibold text-slate-900">{account?.name}</dd>
            </div>
            <div>
              <dt className="text-slate-600">Email</dt>
              <dd className="break-all font-semibold text-slate-900">{account?.email}</dd>
            </div>
            <div>
              <dt className="text-slate-600">Account ID</dt>
              <dd className="font-semibold text-slate-900">{account?.coordinator_id}</dd>
            </div>
          </dl>
        </Card>
        {account && <PasswordForm role="coordinator" accountId={account.coordinator_id} />}
      </div>
    </InstructorLayout>
  );
}
