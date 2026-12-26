import { shareCard } from "../components/share-card";
import { CARD_SIZE, siteUrl } from "../lib/share-card";

// SITE_URL is read when the server runs, not when it is built.
export const dynamic = "force-dynamic";

/** Without SITE_URL there is no image: its URL could not be made absolute. */
export function generateImageMetadata() {
  return siteUrl() ? [{ id: "card", alt: "Verity", size: CARD_SIZE, contentType: "image/png" }] : [];
}

export default function Image() {
  return shareCard();
}
