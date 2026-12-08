import { useState } from "react";
import { API_URL } from "../lib/api";

/*
|--------------------------------------------------------------------------
| READ-ONLY "VIEW AS" BANNER (Plan D, Task 6; decision D-21)
|--------------------------------------------------------------------------
|
| Shown at the top of every trainee or supervisor screen while a coordinator
| or the Director is viewing as that person. Ending restores the staff token.
|
*/

const STORAGE_KEY = "internet_view_as";

export type ViewAsMeta = {
  id: string;
  targetKind: "student" | "supervisor";
  targetName: string;
  returnPath: string;
};

function readViewAs(): ViewAsMeta | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as ViewAsMeta) : null;
  } catch {
    return null;
  }
}

export default function ViewAsBanner() {
  const [meta, setMeta] = useState<ViewAsMeta | null>(() => readViewAs());
  const [ending, setEnding] = useState(false);

  if (!meta) return null;

  const end = async () => {
    setEnding(true);
    try {
      const token = localStorage.getItem(`${meta.targetKind}_token`);
      if (token) {
        await fetch(`${API_URL}/api/view-as/end`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ id: meta.id }),
        }).catch(() => undefined);
      }
    } finally {
      localStorage.removeItem(`${meta.targetKind}_token`);
      localStorage.removeItem(meta.targetKind);
      localStorage.removeItem(`${meta.targetKind}_id`);
      sessionStorage.removeItem(STORAGE_KEY);
      setMeta(null);
      window.location.assign(meta.returnPath || "/");
    }
  };

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 bg-amber-100 px-4 py-2 text-sm text-amber-950 border-b border-amber-300"
    >
      <p className="font-medium">
        Viewing as <strong>{meta.targetName}</strong> (read-only). Changes are disabled and every page view is logged.
      </p>
      <button
        type="button"
        disabled={ending}
        onClick={end}
        className="rounded-md bg-amber-900 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-60"
      >
        {ending ? "Ending…" : "Stop viewing as"}
      </button>
    </div>
  );
}
