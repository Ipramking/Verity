import { unstable_rethrow } from "next/navigation";
import { shareCard } from "../../../components/share-card";
import { CARD_SIZE, siteUrl } from "../../../lib/share-card";
import { loadSubmissionDetail } from "../../../lib/submission-detail";
import { describeVerdict } from "../../../lib/verdict";

// Reads the submission and SITE_URL on every request.
export const dynamic = "force-dynamic";

/** Without SITE_URL there is no image: its URL could not be made absolute. */
export function generateImageMetadata() {
  return siteUrl()
    ? [{ id: "card", alt: "The submission's verdict on Verity", size: CARD_SIZE, contentType: "image/png" }]
    : [];
}

/** The submission's verdict, or the site's own card when there is none to show. */
export default async function Image({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const detail = await loadSubmissionDetail(id);
    if (detail?.submission.chain_submission_id != null) {
      const { submission, challenge } = detail;
      return shareCard({
        number: String(submission.chain_submission_id),
        verdict: describeVerdict(submission.status, submission.resolution_method, challenge !== null),
      });
    }
  } catch (err) {
    unstable_rethrow(err);
    console.error(`link preview: submission ${id} could not be read; showing the site card`, err);
  }
  return shareCard();
}
