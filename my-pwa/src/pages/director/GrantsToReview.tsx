import { useCallback, useEffect, useState } from "react";
import { Button, ConfirmDialog, ErrorNotice, SkeletonRows } from "../../components/ui";
import { formatDate } from "../../lib/format";
import { errorText, toast } from "../../lib/toast";
import { directorWrite } from "./request";
import { API_URL, withDirectorAuth } from "../../lib/api";

/*
|--------------------------------------------------------------------------
| ACCESS TO REVIEW (Plan B Task 10, design B section 11)
|--------------------------------------------------------------------------
|
| Coordinators give instructors their sections, and coordinators hold their
| own grants; the Director sees every one and may take any away. There is no
| "pending" grant (a grant is live when it is given, D-22): reviewing is
| reading the newest first and revoking what should not be there. Five a
| page, "Show more" for the next five (GET /api/director/grants, at most 100
| a page). Always read fresh, never from the offline copy: a revoke must act
| on what is live.
|
*/

type Grant = {
  id: number;
  account_id: string;
  account_name: string | null;
  role: "instructor" | "coordinator";
  scope_kind: string;
  scope_name: string | null;
  granted_at: string;
  granted_by_name: string | null;
};
type Page = { grants: Grant[]; total: number };

const PAGE = 5;
const ROLE_WORDS: Record<string, string> = { instructor: "Instructor", coordinator: "Coordinator" };

async function readPage(offset: number): Promise<Page> {
  const response = await fetch(`${API_URL}/api/director/grants?account=faculty&order=recent&limit=${PAGE}&offset=${offset}`, withDirectorAuth());
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.message === "string" ? data.message : "The access list could not be loaded.");
  return data as Page;
}

export default function GrantsToReview() {
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState("");
  const [more, setMore] = useState(false);
  const [revoking, setRevoking] = useState<Grant | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const page = await readPage(0);
      setGrants(page.grants);
      setTotal(page.total);
      setError("");
    } catch (loadError) {
      setError(errorText(loadError, "The access list could not be loaded."));
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  const showMore = async () => {
    if (!grants) return;
    setMore(true);
    try {
      const page = await readPage(grants.length);
      setGrants([...grants, ...page.grants.filter((grant) => !grants.some((shown) => shown.id === grant.id))]);
      setTotal(page.total);
    } catch (loadError) {
      toast.error(errorText(loadError, "The next ones could not be loaded."));
    } finally {
      setMore(false);
    }
  };

  const revoke = async () => {
    if (!revoking) return;
    setBusy(true);
    try {
      await directorWrite(`/api/director/grants/${revoking.id}`, "DELETE");
      toast.success(`${revoking.account_name ?? "Their"} access as ${ROLE_WORDS[revoking.role]?.toLowerCase() ?? revoking.role} is revoked.`);
      setGrants((current) => (current ?? []).filter((grant) => grant.id !== revoking.id));
      setTotal((count) => Math.max(0, count - 1));
      setRevoking(null);
    } catch (revokeError) {
      toast.error(errorText(revokeError, "The access could not be revoked."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="access-title" className="rounded-2xl border border-(--role-hairline) bg-white">
      <div className="px-4 pt-4 pb-2">
        <h2 id="access-title" className="text-lg font-bold text-(--role-ink)">
          Access to review
        </h2>
        <p className="mt-0.5 max-w-[65ch] text-sm text-slate-600">Who coordinators gave access to, newest first. Keep it, or revoke what should not be there.</p>
      </div>

      {error && (
        <div className="px-4 pb-4">
          <ErrorNotice message={error} onRetry={() => void load()} />
        </div>
      )}

      {!grants && !error ? (
        <div className="px-4 pb-4">
          <SkeletonRows rows={3} />
        </div>
      ) : grants && grants.length === 0 ? (
        <p className="border-t border-(--role-hairline) px-4 py-4 text-sm text-slate-600">No coordinator or instructor holds access yet.</p>
      ) : grants ? (
        <>
          <ul className="divide-y divide-slate-100 border-t border-(--role-hairline)">
            {grants.map((grant) => (
              <li key={grant.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="font-semibold text-(--role-ink)">{grant.account_name ?? grant.account_id}</p>
                  <p className="text-sm text-slate-700">
                    {ROLE_WORDS[grant.role] ?? grant.role} of {grant.scope_name ?? "a part of the university"}
                  </p>
                  <p className="text-[13px] text-slate-500">
                    Given {formatDate(grant.granted_at)}
                    {grant.granted_by_name ? ` by ${grant.granted_by_name}` : ""}
                  </p>
                </div>
                <Button variant="secondary" size="sm" onClick={() => setRevoking(grant)} aria-label={`Revoke ${grant.account_name ?? grant.account_id}'s access as ${(ROLE_WORDS[grant.role] ?? grant.role).toLowerCase()}`}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
          {grants.length < total && (
            <div className="border-t border-(--role-hairline) px-4 py-2">
              <Button variant="ghost" size="sm" busy={more} busyProcess="students" onClick={() => void showMore()}>
                Show more ({total - grants.length} left)
              </Button>
            </div>
          )}
        </>
      ) : null}

      <ConfirmDialog
        open={revoking !== null}
        title="Revoke this access?"
        message={
          revoking
            ? `${revoking.account_name ?? revoking.account_id} stops acting as ${(ROLE_WORDS[revoking.role] ?? revoking.role).toLowerCase()} of ${revoking.scope_name ?? "this part of the university"} at their next step. A coordinator can give it again.`
            : undefined
        }
        confirmLabel="Revoke"
        tone="danger"
        busy={busy}
        onConfirm={() => void revoke()}
        onCancel={() => setRevoking(null)}
      />
    </section>
  );
}
