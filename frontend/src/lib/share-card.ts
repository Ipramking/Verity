import type { VerdictDescription, VerdictTone } from "./verdict";

/** This deployment's own public address, or undefined when SITE_URL is unset
 * or not an http(s) URL. Link previews need it: an image URL has to be absolute. */
export function siteUrl(value: string | undefined = process.env.SITE_URL): URL | undefined {
  const url = URL.parse(value?.trim() ?? "");
  return url?.protocol === "https:" || url?.protocol === "http:" ? url : undefined;
}

/** The verdict and how it was reached, always together, so that "Verified by
 * default" never reads as a plain "Verified". */
export function verdictSentence({ label, mechanism }: VerdictDescription): string {
  return `${label}: ${mechanism.replace(/\.$/, "")}.`;
}

export const CARD_SIZE = { width: 1200, height: 630 };

/** The dark theme's colours from globals.css: the image has no stylesheet. */
export const CARD_COLORS = {
  surface: "#0a0a0b",
  border: "#34343c",
  text: "#f4f4f5",
  muted: "#a1a1aa",
};

export const CARD_TONES: Record<VerdictTone, string> = {
  verified: "#10b981",
  pending: "#d97706",
  disputed: "#d97706",
  slashed: "#fb7185",
  expired: "#9a9aa4",
  neutral: "#a1a1aa",
};
