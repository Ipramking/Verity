import type { Metadata } from "next";
import { backendGet } from "../../lib/server-api";
import type { GateConfig } from "../../lib/types";
import { bpsToPercent, formatDuration, formatUnits, resolveBondAsset } from "../../lib/format";
import { glossary } from "../../lib/glossary";

export const metadata: Metadata = { title: "Glossary" };

/** Plain definitions of the dashboard's terms, each with a stable anchor
 * (`/glossary#challenge-window`). Every rate, length and amount is this
 * deployment's, read from `/v1/config` as the home page does; without it the
 * definitions cannot be stated truthfully, so a failed read reaches the error
 * screen. */
export default async function GlossaryPage() {
  const config = await backendGet<GateConfig>("/v1/config");
  const asset = resolveBondAsset(config.bond_asset);
  const windowText =
    config.window_tier_large_s === config.window_tier_small_s
      ? `${formatDuration(config.window_tier_small_s)} for every submission`
      : `${formatDuration(config.window_tier_small_s)} for an escrow value under ${formatUnits(
          config.window_tier_small_ceiling,
          asset.decimals,
          asset.symbol
        )}, and ${formatDuration(config.window_tier_large_s)} from there`;
  const sections = glossary({
    agentBond: bpsToPercent(config.agent_bond_min_bps),
    challengerBond: bpsToPercent(config.challenger_bond_min_bps),
    window: windowText,
    minStake: formatUnits(config.min_stake_floor, asset.decimals, asset.symbol),
    quorum: String(config.quorum_min_reexecutors),
    supermajority: bpsToPercent(config.quorum_supermajority_bps),
    challengerShare: bpsToPercent(config.slash_split_challenger_bps),
    reexecutorSlash: bpsToPercent(config.reexecutor_slash_bps),
  });

  return (
    <div className="space-y-10">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Glossary</h1>
        <p className="mt-1 max-w-2xl text-sm text-text-secondary">
          The terms this dashboard uses, in plain words. Rates, lengths and amounts are this
          deployment&rsquo;s, read from its configuration.
        </p>
      </div>

      {sections.map((section, i) => (
        <section key={section.title} aria-labelledby={`glossary-section-${i}`}>
          <h2 id={`glossary-section-${i}`} className="text-lg font-medium">
            {section.title}
          </h2>
          {section.note && (
            <p className="mt-1 max-w-2xl text-sm text-text-tertiary">{section.note}</p>
          )}
          <dl className="mt-4 space-y-5">
            {section.terms.map((t) => (
              <div key={t.id} id={t.id} className="scroll-mt-24">
                <dt className="font-medium">
                  <a href={`#${t.id}`} className="underline-offset-2 hover:underline">
                    {t.term}
                  </a>
                </dt>
                <dd className="mt-1 max-w-prose text-sm leading-relaxed text-text-secondary">
                  {t.definition}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
