import type { Pool } from "pg";
import { withStatementTimeout } from "../services/db";
import { tryEnqueue } from "../jobs/queue";

/*
|--------------------------------------------------------------------------
| TRAINEE FACTS MATERIALIZED VIEW REFRESH (Plan C Task 1)
|--------------------------------------------------------------------------
|
| Refreshes `trainee_facts` concurrently (non-blocking for readers) via
| the `facts.refresh` pg-boss job (every 5 minutes and after writes).
|
*/

export async function refreshFacts(pool: Pool): Promise<void> {
  await withStatementTimeout(pool, 60_000, async (client) => {
    await client.query(`REFRESH MATERIALIZED VIEW CONCURRENTLY trainee_facts`);
  });
}

/** Schedules a coalesced background refresh (policy: "short", singletonKey: "facts"). */
export function scheduleFactsRefresh(): void {
  void tryEnqueue("facts.refresh", {}, { singletonKey: "facts" });
}
