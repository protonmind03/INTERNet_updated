/** A deployment's status in plain words, for the trainee's and the supervisor's homes (Plan B Task 10). */
export const PLACEMENT_STATUS: Record<string, string> = {
  seeking: "Not deployed yet",
  deployed: "Deployed",
  on_leave: "On leave",
  completed: "Completed",
  dropped: "Dropped",
  terminated: "Ended by the company",
};

/** The words for a status, or the status itself when it is new. */
export const placementStatusWords = (status: string): string => PLACEMENT_STATUS[status] ?? status;
