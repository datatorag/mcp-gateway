import type { Metadata } from "next";
import Link from "next/link";
import { PromoChip } from "@/components/promo-banner";
import { PROMO, isPromoCode } from "@/lib/promo";
import { db } from "@/lib/db";
import { publicToolCountOrNull } from "@/lib/public-tools";
import { Navbar } from "@/components/navbar";
import {
  FREE_MONTHLY_CAP,
  PRO_MONTHLY_INCLUDED,
  planLimits,
} from "@/gateway/billing/plans";
import { PricingConversionListener } from "./pricing-ctas";
import { PlanCards } from "@/components/plan-cards";
import { FaqSection } from "@/components/faq-section";
import { JsonLd } from "@/components/json-ld";
import { faqPageNode } from "@/lib/site-schema";
import { CUSTOM_INTEGRATION, siteFaqGroups, siteFaqs } from "@/lib/site-faq";
import { PUBLIC_CONNECTORS_TEXT } from "@/lib/public-integrations";
import { PRICE_LABEL } from "./price-label";
import { SOCIAL_OPEN_GRAPH, SOCIAL_TWITTER } from "@/lib/social-card";
import { SignInConsent } from "@/components/sign-in-consent";

/** Answers live in lib/site-faq.ts keyed by route, with the free allowance
 * imported from the same constants this page renders and the gateway enforces,
 * so an answer cannot quote a cap nobody applies. No dollar amounts in an
 * answer: those are hand-written here and in the checkout, and a third copy in
 * the format a machine repeats verbatim is how a stale price gets quoted back
 * at us. */
const pricingFaqs = siteFaqs("/pricing");

export const dynamic = "force-dynamic";

// Call allowances render from the same constants enforcement reads
// (billing/plans.ts), so the page cannot say one number while the gateway
// enforces another. The dollar amounts come from PRICE_LABEL, next to the
// checkout that charges them, here and on the cards.
const FREE_CALLS = FREE_MONTHLY_CAP.toLocaleString("en-US");
const PRO_CALLS = PRO_MONTHLY_INCLUDED.toLocaleString("en-US");
const FREE_RUNS = planLimits("free").agentRuns.toLocaleString("en-US");
const PRO_RUNS = planLimits("pro").agentRuns.toLocaleString("en-US");

// Both allowances, like the cards and the answers below them. Naming only the
// calls was complete until agent runs became the second dimension (SCRUM-290),
// and the run cap is the one expected to bind first.
const description = `Free tier with ${FREE_CALLS} tool calls and ${FREE_RUNS} agent runs a month, no card required. Pro is ${PRICE_LABEL.monthly.amount} a month or ${PRICE_LABEL.yearly.amount} a year with ${PRO_CALLS} calls and ${PRO_RUNS} runs included. Every tier gets all connectors, multi-account, and approval before every write in a dashboard Agent conversation.`;

export const metadata: Metadata = {
  title: "Pricing | DataToRAG",
  description,
  alternates: { canonical: "https://datatorag.com/pricing" },
  twitter: SOCIAL_TWITTER,
  openGraph: {
    ...SOCIAL_OPEN_GRAPH,
    title: "Pricing | DataToRAG",
    description,
    type: "website",
    url: "https://datatorag.com/pricing",
  },
};

// All quote-path CTAs land on the contact form tagged as pricing-originated
// (?from=pricing → utm_source "pricing_page" on the lead + analytics event),
// so these conversations stay separable from ad-driven form fills.
const CONTACT_HREF = "/contact?from=pricing";

export default async function PricingPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const totalTools = await publicToolCountOrNull(db);
  // SCRUM-231: the banner carries the campaign code here; only the exact
  // code is passed on, and the checkout route decides whether it applies.
  const params = (await searchParams) ?? {};
  const promo = isPromoCode(params.promo) ? PROMO.code : null;

  return (
    <>
      <Navbar />
      <PricingConversionListener />
      <main>
        <JsonLd nodes={pricingFaqs.length > 0 ? [faqPageNode(pricingFaqs)] : []} />
        <div className="mx-auto max-w-6xl px-6 pb-16 pt-32 sm:pt-36">
          <div className="relative mx-auto max-w-2xl text-center">
            {/* The promo chip, above the heading and out of the flow (it is
                decided on the client), so the heading does not move when the
                chip appears or the campaign ends. It sits in the page's top
                padding, under the fixed navbar. */}
            <div className="absolute inset-x-0 bottom-full mb-3 flex justify-center">
              <PromoChip tone="light" />
            </div>
            <p className="text-sm font-semibold uppercase tracking-widest text-primary">
              Pricing
            </p>
            <h1 className="mt-3 font-display text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
              Every tier gets the full gateway
            </h1>
            <p className="mt-5 text-base leading-relaxed text-muted-foreground">
              Free to start, no card required. One flat price when you outgrow
              the free allowance, and a straight quote for committed volume.
            </p>
          </div>

          {/* The tier cards live in components/plan-cards.tsx (SCRUM-352), shared
              with the dashboard's Billing page so the two cannot drift. */}
          <PlanCards promo={promo} className="mt-14 grid gap-6 lg:grid-cols-3" />
          {/* The plan buttons start sign-in themselves (SCRUM-408). */}
          <SignInConsent className="mt-6 text-center" />

          <div className="mx-auto mt-14 max-w-3xl rounded-2xl border border-border bg-secondary/30 p-8 text-center">
            <h2 className="font-display text-xl font-semibold text-foreground">
              Included in every tier
            </h2>
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              {[
                `${totalTools ? `${totalTools} tools` : "Tools"} across ${PUBLIC_CONNECTORS_TEXT}`,
                "All connectors, no per-connector upsell",
                "Multi-account",
                "Approval before every write in an Agent conversation",
                "Google-verified · CASA Tier 2",
                "Open source",
              ].map((item) => (
                <span
                  key={item}
                  className="rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-muted-foreground"
                >
                  {item}
                </span>
              ))}
            </div>
            {/* Custom integrations: in this card because it applies to every
                tier and implies none. Same copy and form as the landing block. */}
            <p className="mt-6 text-sm leading-relaxed text-muted-foreground">
              {CUSTOM_INTEGRATION.heading} {CUSTOM_INTEGRATION.short}{" "}
              <Link
                href={CUSTOM_INTEGRATION.from.pricing}
                data-ph-capture-attribute-cta="custom_integration_request"
                className="font-medium text-primary underline-offset-4 hover:underline"
              >
                {CUSTOM_INTEGRATION.action}
              </Link>
            </p>
          </div>

          {/* The questions that decide a plan, before the ask that follows.
              Left-aligned inside a centered column: these are read, not
              scanned, and centered prose at this length is harder to read. */}
          <div className="mx-auto mt-14 max-w-3xl">
            {siteFaqGroups("/pricing").map((group) => (
              <FaqSection
                key={group.title}
                title={group.title}
                faqs={group.faqs}
                variant="section"
                className=""
              />
            ))}
          </div>

          <div className="mx-auto mt-14 max-w-2xl text-center">
            <h2 className="font-display text-2xl font-bold text-foreground">
              Not sure where you fit?
            </h2>
            <p className="mt-4 text-base leading-relaxed text-muted-foreground">
              Tell us what you&apos;re running and you&apos;ll get a straight
              answer for your usage, not a sales funnel.
            </p>
            <Link
              href={CONTACT_HREF}
              className="mt-8 inline-block rounded-[var(--radius)] bg-primary px-8 py-3 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/90"
            >
              Talk to us
            </Link>
          </div>
        </div>
      </main>
    </>
  );
}
