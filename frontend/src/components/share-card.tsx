import { ImageResponse } from "next/og";
import { isTestnetPassphrase, MAINNET_PASSPHRASE, NETWORK_PASSPHRASE } from "../lib/config";
import { CARD_COLORS, CARD_SIZE, CARD_TONES } from "../lib/share-card";
import type { VerdictDescription } from "../lib/verdict";

const NETWORK = isTestnetPassphrase()
  ? "Stellar testnet"
  : NETWORK_PASSPHRASE.trim() === MAINNET_PASSPHRASE
    ? "Stellar mainnet"
    : "Custom network";

/** The link preview image: one submission's verdict, or the site's own card. */
export function shareCard(submission?: { number: string; verdict: VerdictDescription }): ImageResponse {
  const { surface, border, text, muted } = CARD_COLORS;
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: 72,
          background: surface,
          color: text,
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 36 }}>
          <div style={{ display: "flex" }}>Verity</div>
          <div
            style={{
              display: "flex",
              border: `2px solid ${border}`,
              borderRadius: 999,
              padding: "8px 24px",
              fontSize: 26,
              color: muted,
            }}
          >
            {NETWORK}
          </div>
        </div>
        {submission ? (
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ display: "flex", fontSize: 40, color: muted }}>{`Submission #${submission.number}`}</div>
            <div style={{ display: "flex", marginTop: 12, fontSize: 88, color: CARD_TONES[submission.verdict.tone] }}>
              {submission.verdict.label}
            </div>
            <div style={{ display: "flex", marginTop: 20, fontSize: 38, lineHeight: 1.35 }}>
              {submission.verdict.mechanism}
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", fontSize: 68, lineHeight: 1.2 }}>
            Verdicts an escrow can check before it pays an agent.
          </div>
        )}
      </div>
    ),
    // A verdict can still change, so the year-long caching ImageResponse
    // defaults to would keep showing an old one.
    { ...CARD_SIZE, headers: { "cache-control": "public, max-age=300" } }
  );
}
