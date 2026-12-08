import { useEffect, useState } from "react";
import { Card, ErrorNotice, SkeletonRows, StatusBadge } from "../../components/ui";
import AdminLayout from "../../layouts/AdminLayout";
import { errorText, toast } from "../../lib/toast";
import { adminRequest } from "./request";

/*
|--------------------------------------------------------------------------
| BETA FEEDBACK TRIAGE BOARD (Plan D Task 10)
|--------------------------------------------------------------------------
*/

type FeedbackItem = {
  id: number;
  role: string;
  route: string;
  app_version: string;
  category: string;
  message: string;
  status: "open" | "reviewed" | "closed";
  created_at: string;
};

export default function AdminFeedback() {
  const [items, setItems] = useState<FeedbackItem[] | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    adminRequest<{ items: FeedbackItem[] }>("/api/admin/feedback", { signal: controller.signal })
      .then((d) => {
        setItems(d.items ?? []);
        setError("");
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(errorText(err, "Could not load feedback."));
      });
    return () => controller.abort();
  }, [reload]);

  async function setStatus(id: number, status: FeedbackItem["status"]) {
    try {
      await adminRequest(`/api/admin/feedback/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      toast.success("Status updated.");
      setReload((n) => n + 1);
    } catch (err) {
      toast.error(errorText(err, "Could not update feedback."));
    }
  }

  return (
    <AdminLayout title="Beta feedback">
      <div className="max-w-4xl">
        <Card className="p-4 sm:p-5">
          <h2 className="text-[16px] font-bold text-slate-900">Feedback triage board</h2>
          <p className="mt-1 text-sm text-slate-600">Anonymous notes submitted during beta; no personal data is stored.</p>

          {error ? (
            <div className="mt-3"><ErrorNotice message={error} onRetry={() => setReload((n) => n + 1)} /></div>
          ) : items === null ? (
            <div className="mt-3"><SkeletonRows rows={4} /></div>
          ) : items.length === 0 ? (
            <p className="mt-3 text-sm text-slate-600">No feedback items yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-slate-100 border-t border-slate-100">
              {items.map((item) => (
                <li key={item.id} className="py-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                    <StatusBadge status={item.status} tone={item.status === "closed" ? "good" : "neutral"} />
                    <span className="font-medium">{item.role}</span>
                    <span className="font-mono">{item.route || "/"}</span>
                    <span>{item.category}</span>
                    <div className="ml-auto flex gap-1.5">
                      {(["open", "reviewed", "closed"] as const).map((st) => (
                        <button
                          key={st}
                          type="button"
                          disabled={item.status === st}
                          onClick={() => void setStatus(item.id, st)}
                          className="rounded border border-slate-300 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                        >
                          {st}
                        </button>
                      ))}
                    </div>
                  </div>
                  <p className="mt-1.5 text-sm text-slate-900">{item.message}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </AdminLayout>
  );
}
