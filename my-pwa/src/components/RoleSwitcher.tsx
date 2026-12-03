import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { API_URL, withCoordinatorAuth } from "../lib/api";
import { activeRoleOf } from "../lib/activeRole";
import { homePathFor } from "../lib/homePages";
import { toast } from "../lib/toast";

/*
|--------------------------------------------------------------------------
| ACTING AS ANOTHER ROLE (Plan B Task 6, design B §7)
|--------------------------------------------------------------------------
|
| Shown in the account menu only for a person who holds more than one role
| (GET /api/me/roles). Each role keeps its own home: switching asks the
| server for a new token (POST /api/me/active-role), which refuses a role
| without a live grant, and opens that role's portal. Nobody else sees it.
|
*/

const NAMES: Record<string, string> = { coordinator: "Coordinator", instructor: "Instructor" };

export default function RoleSwitcher({ tone = "light" }: { tone?: "dark" | "light" }) {
  const navigate = useNavigate();
  const [roles, setRoles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const active = activeRoleOf("coordinator");

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const response = await fetch(`${API_URL}/api/me/roles`, withCoordinatorAuth());
        const data = await response.json().catch(() => ({}));
        if (alive && response.ok && Array.isArray(data.roles)) setRoles(data.roles.filter((role: unknown) => typeof role === "string"));
      } catch {
        /* the switcher is only an extra: without it the page works as before */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (roles.length < 2) return null;

  const switchTo = async (role: string) => {
    if (busy || role === active) return;
    setBusy(true);
    try {
      const response = await fetch(
        `${API_URL}/api/me/active-role`,
        withCoordinatorAuth({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role }) })
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok || typeof data.token !== "string") throw new Error(typeof data.message === "string" ? data.message : "You do not hold that role.");
      localStorage.setItem("coordinator_token", data.token);
      window.dispatchEvent(new Event("internet-auth-changed"));
      navigate(homePathFor("coordinator"), { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The role could not be changed.");
    } finally {
      setBusy(false);
    }
  };

  const dark = tone === "dark";
  return (
    <div role="group" aria-label="Act as" className="flex flex-col gap-1.5">
      <span className={`text-xs font-bold ${dark ? "text-white/70" : "text-slate-600"}`}>Acting as</span>
      <div className={`flex gap-1 rounded-xl p-1 ${dark ? "bg-white/10" : "bg-slate-100"}`}>
        {roles.map((role) => {
          const on = role === active;
          return (
            <button
              key={role}
              type="button"
              aria-pressed={on}
              disabled={busy}
              onClick={() => void switchTo(role)}
              className={`min-h-10 flex-1 rounded-lg px-3 text-sm font-bold transition-colors ${
                on
                  ? dark
                    ? "bg-[#f5c518] text-[#121a5e]"
                    : "bg-[#121a5e] text-white"
                  : dark
                    ? "text-white hover:bg-white/10"
                    : "text-slate-800 hover:bg-white"
              }`}
            >
              {NAMES[role] ?? role}
            </button>
          );
        })}
      </div>
    </div>
  );
}
