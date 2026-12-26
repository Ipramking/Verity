import { cache } from "react";
import { unstable_rethrow } from "next/navigation";
import { lastGood } from "./last-good";
import { backendGetOrNull } from "./server-api";
import type { SubmissionDetail } from "./types";

/** One submission, for its page and its link preview. Falls back to the last
 * copy read when the backend does not answer. */
export const loadSubmissionDetail = cache(async (id: string): Promise<SubmissionDetail | null> => {
  try {
    const detail = await backendGetOrNull<SubmissionDetail>(`/v1/submissions/${id}`);
    if (detail) lastGood.submissions.keep(id, detail);
    return detail;
  } catch (err) {
    // Next's own control-flow errors (dynamic rendering, redirects) must pass.
    unstable_rethrow(err);
    const kept = lastGood.submissions.get(id);
    if (!kept) throw err;
    console.error(`submission page: ${id} could not be read; rendering the last copy`, err);
    return kept;
  }
});
