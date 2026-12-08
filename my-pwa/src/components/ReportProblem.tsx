import { useEffect, useRef, useState } from "react";
import { API_URL } from "../lib/api";
import { getRecentRequestIds } from "../lib/requestIds";

/*
|--------------------------------------------------------------------------
| REPORT A PROBLEM (Plan D Task 7)
|--------------------------------------------------------------------------
|
| Lets any signed-in user send a short description of what went wrong.
| Sends only: current page path, role, app version, text (<= 1000 chars),
| and the last 5 request IDs. Never sends name, email, or account ID.
|
*/

const MAX_LENGTH = 1000;

export default function ReportProblem({ role }: { role: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!open) return;
    textareaRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  function close() {
    setOpen(false);
    setError("");
    setSent(false);
    triggerRef.current?.focus();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = text.trim();
    if (trimmed.length < 5) {
      setError("Please describe the problem in at least 5 characters.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`${API_URL}/api/problem-reports`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          route: window.location.pathname,
          role,
          appVersion: __APP_VERSION__,
          text: trimmed.slice(0, MAX_LENGTH),
          requestIds: getRecentRequestIds(),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(typeof body?.message === "string" ? body.message : "Could not send your report right now.");
        return;
      }
      setSent(true);
      setText("");
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          setSent(false);
          setError("");
          setOpen(true);
        }}
        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-600"
      >
        Report a problem
      </button>

      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="report-problem-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
        >
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <h2 id="report-problem-title" className="text-base font-bold text-slate-900">
                Report a problem
              </h2>
              <button
                type="button"
                onClick={close}
                aria-label="Close"
                className="rounded-md px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 hover:text-slate-900"
              >
                ×
              </button>
            </div>

            {sent ? (
              <div className="mt-4 space-y-4">
                <p className="text-sm text-slate-700">
                  Thank you. Your report was sent to the system administrator without your name or email.
                </p>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={close}
                    className="rounded-lg bg-[#0A2540] px-4 py-2 text-sm font-medium text-white hover:bg-[#103457]"
                  >
                    Done
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={submit} className="mt-3 space-y-3">
                <p className="text-xs text-slate-600">
                  Sends only this page, your role, the app version, your note, and the last 5 request codes. No name or email is included.
                </p>
                <div>
                  <label htmlFor="report-problem-text" className="block text-sm font-medium text-slate-800">
                    What happened?
                  </label>
                  <textarea
                    ref={textareaRef}
                    id="report-problem-text"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    maxLength={MAX_LENGTH}
                    rows={4}
                    required
                    placeholder="Example: Time-out froze after I tapped submit."
                    className="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                  <p className="mt-1 text-right text-xs text-slate-500">
                    {text.length}/{MAX_LENGTH}
                  </p>
                </div>

                {error && (
                  <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
                    {error}
                  </p>
                )}

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={close}
                    className="rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="rounded-lg bg-[#0A2540] px-4 py-2 text-sm font-medium text-white hover:bg-[#103457] disabled:opacity-60"
                  >
                    {busy ? "Sending…" : "Send report"}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </>
  );
}
