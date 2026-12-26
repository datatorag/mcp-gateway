import type { Metadata } from "next";
import { db } from "@/lib/db";
import { publicRead, publicToolCountOrNull } from "@/lib/public-tools";
import { Navbar } from "@/components/navbar";
import { ShaderBackground } from "@/components/shader-background";
import { IntegrationCatalog } from "@/components/integration-catalog";
import { CasaBadge } from "@/components/casa-badge";
import { ConnectorComparison, heroGroups } from "@/components/connector-comparison";
import { DemoBento } from "@/components/demo/demo-bento";
import { DemoEmbed } from "@/components/demo/demo-embed";
import { FileMovesSection } from "@/components/file-moves";
import { DEMO_HEADING, DEMO_STANDFIRST } from "@/components/demo/demo-copy";
import { ComparisonHero } from "@/components/comparison-hero";
import { REPOSITORY_URL } from "@/components/github-mark";
import { ADD_TO_AGENT_ANCHOR, HomeHero } from "@/components/home-hero";
import { AddToAgent } from "@/components/add-to-agent";
import { PromoChip } from "@/components/promo-banner";
import { TrustedBy } from "@/components/trusted-by";
import { BUILT_IN_CHECKED_ON } from "@/lib/connector-verification";
import { SkillCard } from "@/components/skill-card";
import { getAllSkills } from "@/lib/skills";
import { getAllPersonas } from "@/lib/personas";
import { getSessionUserId } from "@/lib/session";
import Link from "next/link";
import { FaqSection } from "@/components/faq-section";
import { JsonLd } from "@/components/json-ld";
import { faqPageNode } from "@/lib/site-schema";
import { CUSTOM_INTEGRATION, siteFaqGroups, siteFaqs } from "@/lib/site-faq";
import { PUBLIC_CLIENTS_TEXT, PUBLIC_CONNECTORS_TEXT } from "@/lib/public-integrations";
import { SOCIAL_OPEN_GRAPH, SOCIAL_TWITTER } from "@/lib/social-card";
import { signInHref } from "@/lib/sign-in";

/** Read once at module scope: the answers are static, the page is not. */
const homeFaqs = siteFaqs("/");

/** The demo under the headline: one request answered from a work account and
 * a personal one. The grid further down leaves this script out. */
const HERO_DEMO_ID = "accounts";

export const dynamic = "force-dynamic";

/* LEADS WITH THE SEARCH TERM ON PURPOSE, changed 2026-08-24. The previous
   title, "Let Claude edit your Google Sheets - DataToRAG", is a better
   sentence and it cost us the category: asked to list hosted Google Workspace
   MCP servers, an agent returned Google's official servers and four
   self-hosted GitHub projects and did not reach us until we were named. Not an
   ad-placement problem and not a ranking problem — nothing on the front door
   matched the phrase at all. "MCP", "hosted" and "Google Workspace MCP" appear
   in no title on the site outside one blog post.

   THE H1 IS A DIFFERENT STRING ON PURPOSE (it is in HomeHero). A title is
   read by a search engine and by a model; an h1 is read by a person who
   already arrived. They do not have to be the same string, and trading a line
   that converts for a line that gets found would be the wrong half of the
   trade.

   2026-11-25: IT ENDED "with write access - DataToRAG" UNTIL TODAY. Writing
   no longer sets the product apart on this page (the comparison below shows
   the built-in connectors editing Docs, Sheets, and Slides), so the title now
   says what the hosted landing page's h1 says: several accounts, any client.
   The brand comes first, by the owner's choice, and the title keeps the
   several-accounts idea; "any client" gave up its place to the brand. It is a
   statement about DataToRAG alone. 52 characters, under the ~60 search results
   truncate at. */
const HOME_TITLE = "DataToRAG: Google Workspace MCP for several accounts";
/* Makes no quantity claim at all, which is why it cannot go stale. This string
   is static metadata, so unlike the body below it cannot read the live number,
   and every exact count we hard-coded drifted as the registry moved.
   `lib/tool-count-claims.test.ts` fails if a bare count comes back here.

   It is also the one piece of copy with a hard length budget: search results
   truncate around 160 characters, and this is 157. An earlier version listed
   services to avoid naming a number, which was the right instinct in the wrong
   string — the list ran to 226 and cut off "every write asks you first", the
   differentiator the rest of the sentence exists to set up. Keep additions
   inside the budget, and check what falls off the end rather than what reads
   well in the file.

   The last sentence names a dashboard Agent chat on purpose. Its approval gate
   is real, but a call from the reader's own client (Claude, ChatGPT, Cursor)
   goes straight to the tool, and that client decides whether to ask, and a
   skill run asks before it sends to someone else. "Every write asks you
   first" with no subject claimed the gate for all three. */
const HOME_DESCRIPTION =
  "Your agent works across Gmail, Docs, Sheets, Jira, and Notion on every account you connect, from any MCP client. A dashboard Agent chat asks before every write.";

/* Canonical is self-referencing and absolute, on the non-www origin: Search
   Console was reporting the four origin variants (http/https x www/non-www)
   as "Duplicate without user-selected canonical" because nothing on the page
   named which one is the real URL. Matches the origin the sitemap uses.
   Title/description are homepage-specific — the root layout default stays
   the fallback for pages without their own. */
export const metadata: Metadata = {
  title: HOME_TITLE,
  description: HOME_DESCRIPTION,
  alternates: { canonical: "https://datatorag.com" },
  openGraph: {
    ...SOCIAL_OPEN_GRAPH,
    title: HOME_TITLE,
    description: HOME_DESCRIPTION,
    type: "website",
    url: "https://datatorag.com",
  },
  twitter: {
    ...SOCIAL_TWITTER,
    title: HOME_TITLE,
    description: HOME_DESCRIPTION,
  },
};

export default async function HomePage() {
  const [totalTools, userId] = await Promise.all([
    publicToolCountOrNull(db),
    // Unreadable is treated as signed out: the page only picks its links by it.
    publicRead(getSessionUserId, null, "home session"),
  ]);
  const signedIn = userId !== null;
  const playgroundHref = signedIn ? "/dashboard" : signInHref();
  // Authored order, first three. Adding a skill file does not silently change
  // the home page beyond that, and /skills stays the complete list.
  const featuredSkills = (await getAllSkills()).slice(0, 3);
  // Same set as /skills/for/*, three of them for the grid. A subset, never
  // a card that exists only here.
  const homePersonas = getAllPersonas().slice(0, 3);
  const demoPromptLabel = signedIn
    ? "Open the Agent to run your own prompt"
    : "Sign in to run your own prompt";

  return (
    <>
      <Navbar />

      <main className="flex-1 overflow-x-hidden">
        {/* This page's own structured data. The Organization, WebSite, and
            SoftwareApplication nodes are the root layout's, once for every
            page, and are not repeated here. */}
        <JsonLd nodes={homeFaqs.length > 0 ? [faqPageNode(homeFaqs)] : []} />

        {/* Hero: the headline, the ask (add it to your agent first, then
            Google sign-in, then Talk to Us), the two-account demo directly
            under them, and who uses it, on the animated background under a
            veil dark enough for text to read. `pt-32` clears the fixed
            navbar (72px) and leaves room above the headline for the promo
            chip, which sits out of the flow so the headline does not move
            when the chip appears or the campaign ends. The copy and the layout are in HomeHero; the names in the
            row are in lib/trusted-by.ts.

            The demo is one window with its disclosure as the caption
            (DemoEmbed renders both). Its frame has a fixed height per width
            (demo-layout), in the server's HTML, so nothing above or below it
            moves when the playback loads. The window is never narrower here
            than in the grid, where those heights were measured. */}
        <ShaderBackground>
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-[linear-gradient(180deg,rgba(8,16,36,.62),rgba(8,16,36,.38)_55%,rgba(8,16,36,.55))]"
          />
          <div className="relative pb-16 pt-32 sm:pb-20">
            <HomeHero getStartedHref={playgroundHref} signedIn={signedIn} above={<PromoChip />} />
            <div data-hero-demo={HERO_DEMO_ID} className="mx-auto mt-8 w-full max-w-[720px] px-6 sm:mt-10">
              <DemoEmbed id={HERO_DEMO_ID} tone="dark" className="my-0" />
            </div>
            <TrustedBy className="mt-10 sm:mt-12" />
          </div>
        </ShaderBackground>

        {/* The comparison follows the hero directly, on the hero's own dark
            ground so the two read as one opening. The h2 predates the
            November 25, 2026 rewrite of the table beneath it: a built-in
            cell there now says "Not described" (on Anthropic's help page),
            never No, and the caption and footer of the table say so. Its rows come from the full table
            at #comparison and nowhere else; see heroGroups(). The heading is
            the table's own caption, said aloud. */}
        <section className="bg-[#0a1628]">
          <div className="mx-auto grid w-full max-w-7xl grid-cols-1 items-center gap-y-8 px-6 py-16 text-center sm:py-20 lg:grid-cols-[minmax(0,1fr)_520px] lg:gap-x-16 lg:text-left">
            <div>
              <h2 className="font-display text-2xl font-bold leading-tight text-white sm:text-3xl">
                What DataToRAG does that Claude&rsquo;s built-in connectors do
                not
              </h2>
              <p className="mx-auto mt-4 max-w-2xl text-base leading-relaxed text-white/60 sm:text-lg lg:mx-0">
                {/* No number at all when the count query failed: a fallback
                    figure is one nobody re-reads, and it went stale. Matches
                    the pricing page and the integrations section below. */}
                {totalTools ? `${totalTools} tools` : "Tools"} across{" "}
                {PUBLIC_CONNECTORS_TEXT} behind one URL, in Claude, Claude
                Code, Cursor, or your own app.
              </p>
              {/* No sign-in agreement line here (SCRUM-426, Manuel). Get
                  Started goes straight to Google, and the agreement is shown
                  on the first screen after sign-in, where a new account
                  lands; see playground.tsx. */}

              {/* Badge lockup, not fine print. Compact here, so it does not
                  compete with the table beside it. */}
              <CasaBadge
                className="mt-5 justify-center lg:justify-start"
                compact
                tone="dark"
              />
            </div>
            <div className="mx-auto w-full max-w-md lg:w-[520px] lg:max-w-[520px]">
              <ComparisonHero
                groups={heroGroups()}
                checkedOn={BUILT_IN_CHECKED_ON}
              />
            </div>
          </div>
        </section>

        {/* Scripted demo — its own band: the product working, not more hero.
            The grid, its copy and the sample-data disclosure live in
            DemoBento, shared with the lead page. What stays here is the CTA
            policy: the home page wants every route into the Agent it can get,
            which is the opposite of what a lead page wants.

            THE ANCHOR ID STAYS `playground` DELIBERATELY. Renaming it would
            break every inbound /#playground link with no way to fix them: a
            fragment never reaches the server, so there is nothing to redirect
            and the failure is silent, just a page that stops scrolling where
            it used to. Retiring the term is about the words a user READS; an
            id is plumbing. If it ever matters, the move is a new id plus an
            empty legacy anchor, not a rename. */}
        {/* The client step (SCRUM-503), for a visitor who already has an
            agent: add DataToRAG to it, and sign in when the client asks.
            The same block the dashboard and the docs render. The hero's
            first button goes here, so the id is the hero's constant. */}
        <section id={ADD_TO_AGENT_ANCHOR} className="scroll-mt-28 bg-background">
          <div className="mx-auto max-w-3xl px-6 pt-16 sm:pt-20">
            <AddToAgent placement="site_home" signedIn={signedIn} />
          </div>
        </section>

        <section id="playground" className="scroll-mt-28 bg-background">
          <div className="mx-auto max-w-6xl px-6 py-16 sm:py-20">
            {/* One closing call to action, not two: this replaced a plain
                "run it for real" link, and the rows already carry their own
                composer-shaped affordance, so the section closes once. The
                CTA itself lives in DemoBento so the lead page renders the
                identical thing. */}
            <DemoBento
              ctaHref={playgroundHref}
              heading={DEMO_HEADING}
              omit={[HERO_DEMO_ID]}
              promptHref={playgroundHref}
              promptLabel={demoPromptLabel}
              standfirst={DEMO_STANDFIRST}
            />
          </div>
        </section>

        {/* Moving files, named as a thing the product does. After the demo
            and before the skills: the demo shows edits, this says a file can
            go from one service to another. The copy is lib/site-faq.ts's
            FILE_MOVES, shared with the hosted landing page and the FAQ. */}
        <FileMovesSection />

        {/* Skills — the demo above shows the work being done; this is where a
            reader who now wants to do it themselves picks something up. Led by
            each skill's own `situation` line, so the section is browsable by
            problem rather than by feature. Sliced to three: the index carries
            the rest, and a fourth card would leave the grid ragged. */}
        {featuredSkills.length > 0 && (
          <section
            id="skills"
            className="scroll-mt-28 border-t border-border bg-background"
          >
            <div className="mx-auto max-w-6xl px-6 py-20">
              <div className="animate-fade-in-up max-w-2xl">
                <p className="text-sm font-semibold uppercase tracking-widest text-primary">
                  Skills
                </p>
                <h2 className="mt-3 font-display text-2xl font-bold text-foreground sm:text-3xl">
                  Start with a skill, not a blank prompt.
                </h2>
                <p className="mt-4 text-base leading-relaxed text-muted-foreground">
                  Each one is a file you paste into Claude. It runs against your
                  own accounts through the gateway.
                </p>
              </div>

              <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                {featuredSkills.map((skill) => (
                  <SkillCard key={skill.slug} skill={skill} />
                ))}
              </div>

              <div className="mt-10">
                <Link
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
                  href="/skills"
                >
                  See all skills
                  <span aria-hidden="true">&rarr;</span>
                </Link>
              </div>
            </div>
          </section>
        )}

        {/* Full comparison. Sits here on purpose: the hero makes a short claim
            with five rows, the playground above shows it working, and this is
            where someone who wants to check the claim goes. Rows and their
            constraints live in the component. */}
        <section id="comparison" className="scroll-mt-28 bg-background">
          <ConnectorComparison />
        </section>

        {/* Platform — three pillars */}
        <section
          id="platform"
          className="scroll-mt-28 border-y border-border bg-secondary/50"
        >
          <div className="mx-auto max-w-6xl px-6 py-20">
            <div className="animate-fade-in-up text-center">
              <p className="text-sm font-semibold uppercase tracking-widest text-primary">
                The platform
              </p>
              <h2 className="mt-3 font-display text-2xl font-bold text-foreground sm:text-3xl">
                Four ways to connect your data
              </h2>
              <p className="mx-auto mt-3 max-w-lg text-sm text-muted-foreground">
                Whether you want to plug in yourself, use a pre-built connector,
                need a custom integration, or run your own models, DataToRAG has
                you covered.
              </p>
            </div>

            <div
              className="animate-fade-in-up mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-4"
              style={{ animationDelay: "0.1s" }}
            >
              {[
                {
                  title: "Self-Serve Gateway",
                  desc: "Sign up, connect your data sources, and start querying through Claude or any MCP client. No engineering required.",
                  icon: (
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="2" y="3" width="20" height="14" rx="2" />
                      <path d="M8 21h8M12 17v4" />
                    </svg>
                  ),
                },
                {
                  title: "Pre-Built Connectors",
                  desc: `One connection for ${PUBLIC_CONNECTORS_TEXT}. We handle the auth and schema mapping.`,
                  icon: (
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
                    </svg>
                  ),
                },
                {
                  title: "Custom MCP Servers",
                  desc: "Our engineering team builds custom MCP servers for your proprietary databases, internal APIs, and legacy systems.",
                  icon: (
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M16 18l6-6-6-6M8 6l-6 6 6 6" />
                    </svg>
                  ),
                },
                {
                  title: "Custom Hosted LLMs",
                  desc: "We deploy and host cost-saving custom models on our secure infrastructure without sacrificing quality. Wire directly into the gateway, so your data and inference never go to Claude or OpenAI.",
                  icon: (
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="4" width="18" height="12" rx="2" />
                      <path d="M7 20h10M9 16v4M15 16v4M7 8h.01M11 8h.01" />
                    </svg>
                  ),
                },
              ].map((item) => (
                <div
                  key={item.title}
                  className="rounded-2xl border border-border bg-background p-6"
                >
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
                    {item.icon}
                  </div>
                  <h3 className="mt-4 font-display text-base font-semibold text-foreground">
                    {item.title}
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                    {item.desc}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Available integrations */}
        <section
          id="integrations"
          className="mx-auto max-w-6xl scroll-mt-28 px-6 py-20"
        >
          <div className="animate-fade-in-up">
            <p className="text-sm font-semibold uppercase tracking-widest text-primary">
              Integrations
            </p>
            <h2 className="mt-3 font-display text-2xl font-bold text-foreground sm:text-3xl">
              Pre-built MCP connectors
            </h2>
            <p className="mt-3 max-w-lg text-sm text-muted-foreground">
              {totalTools
                ? `${totalTools} tools, ready to use through the Model Context Protocol. `
                : "Ready-to-use integrations through the Model Context Protocol. "}
              Every integration works from one endpoint. Connect once, use
              them all.
            </p>
          </div>

          <div className="mt-10">
            <IntegrationCatalog />
          </div>

          {/* Differentiators */}
          <div
            className="animate-fade-in-up mt-10 grid gap-5 sm:grid-cols-2"
            style={{ animationDelay: "0.15s" }}
          >
            <div className="rounded-2xl border border-border bg-background p-6">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="9" cy="8" r="3" />
                  <circle cx="17" cy="10" r="2.5" />
                  <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" />
                  <path d="M14.5 20c0-2.5 1.8-4.5 4-4.5s4 2 4 4.5" />
                </svg>
              </div>
              <h3 className="mt-4 font-display text-base font-semibold text-foreground">
                Multi-account support
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                Connect personal, shared, and team Google accounts under one MCP
                endpoint. Claude can search across all of them in a single
                prompt, or target a specific account when you need to.
              </p>
            </div>
            <div className="rounded-2xl border border-border bg-background p-6">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
                </svg>
              </div>
              <h3 className="mt-4 font-display text-base font-semibold text-foreground">
                Optimized tools
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                Naive API wrappers dump everything into your context. DataToRAG
                tools are tuned for token efficiency, so the same Gmail thread
                read costs a fraction of the tokens, which means longer
                conversations and smarter agents.
              </p>
            </div>
          </div>

          {/* Custom integrations on request. The page has no CTA event of
              its own, so the click is PostHog's autocapture, named by the
              attribute; the form fires lead_submitted with form set. */}
          <div
            id="custom-integrations"
            className="animate-fade-in-up mt-5 flex flex-col gap-4 rounded-2xl border border-border bg-background p-6 sm:flex-row sm:items-center sm:justify-between"
            style={{ animationDelay: "0.2s" }}
          >
            <div>
              <h3 className="font-display text-base font-semibold text-foreground">
                {CUSTOM_INTEGRATION.heading}
              </h3>
              <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground">
                {CUSTOM_INTEGRATION.body}
              </p>
            </div>
            <Link
              href={CUSTOM_INTEGRATION.from.home}
              data-ph-capture-attribute-cta="custom_integration_request"
              className="inline-block shrink-0 self-start rounded-[var(--radius)] bg-primary px-6 py-3 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/90 sm:self-auto"
            >
              {CUSTOM_INTEGRATION.action}
            </Link>
          </div>

        </section>

        {/* Custom Hosted LLMs */}
        <section
          id="custom-hosted-llms"
          className="scroll-mt-28 border-y border-border bg-secondary/50"
        >
          <div className="mx-auto max-w-6xl px-6 py-20">
            <div className="animate-fade-in-up">
              <p className="text-sm font-semibold uppercase tracking-widest text-primary">
                Custom deployment
              </p>
              <h2 className="mt-3 font-display text-2xl font-bold text-foreground sm:text-3xl">
                Custom Hosted LLMs
              </h2>
              <p className="mt-4 max-w-xl text-sm leading-relaxed text-muted-foreground">
                Cut token usage costs while keeping the same efficiency? Try our custom
                hosted LLMs. We can assist in finding the right cost effective model for your workload.
              </p>
            </div>

            <div
              className="animate-fade-in-up mt-10 grid gap-5 sm:grid-cols-3"
              style={{ animationDelay: "0.1s" }}
            >
              <div className="rounded-2xl border border-border bg-background p-6">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 2L3 7v6c0 5 4 8 9 9 5-1 9-4 9-9V7l-9-5z" />
                  </svg>
                </div>
                <h3 className="mt-4 font-display text-base font-semibold text-foreground">
                  Secure LLMs For Your Most Sensitive Data
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                  Inference runs on our secure infrastructure. Nothing is
                  sent to a third-party model API. A perfect fit for regulated
                  industries and sensitive internal data.
                </p>
              </div>
              <div className="rounded-2xl border border-border bg-background p-6">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="4" width="18" height="12" rx="2" />
                    <path d="M7 20h10M9 16v4M15 16v4M7 8h.01M11 8h.01" />
                  </svg>
                </div>
                <h3 className="mt-4 font-display text-base font-semibold text-foreground">
                  Managed Infrastructure
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                  We handle deployment and ops for the model of your choice:
                  GLM, Gemma, DeepSeek, Qwen, and other families. Connect it to
                  your MCP gateway.
                </p>
              </div>
              <div className="rounded-2xl border border-border bg-background p-6">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 1v22M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6" />
                  </svg>
                </div>
                <h3 className="mt-4 font-display text-base font-semibold text-foreground">
                  Cost Savings
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                  Custom hosted models cut per-token costs versus commercial
                  APIs. Scale usage and experience real cost
                  savings without compromising on quality.
                </p>
              </div>
            </div>

            <div
              className="animate-fade-in-up mt-10"
              style={{ animationDelay: "0.2s" }}
            >
              <Link
                href="/contact"
                className="inline-block rounded-[var(--radius)] bg-primary px-6 py-3 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/90"
              >
                Talk to Us
              </Link>
            </div>
          </div>
        </section>

        {/* Built for — personas */}
        <section id="personas" className="border-y border-border bg-secondary/50">
          <div className="mx-auto max-w-6xl px-6 py-20">
            <div className="animate-fade-in-up text-center">
              <p className="text-sm font-semibold uppercase tracking-widest text-primary">
                Who it&apos;s for
              </p>
              <h2 className="mt-3 font-display text-2xl font-bold text-foreground sm:text-3xl">
                Built for the way you work
              </h2>
            </div>

            {/* Read from the personas collection, not a second hardcoded
                copy — the /skills/for/* pages are the same set, so the site
                sorts every reader by one taxonomy. Three here, all of them
                there; a card that exists only on this page would put the two
                taxonomies back. */}
            <div
              className="animate-fade-in-up mt-12 grid gap-6 sm:grid-cols-3"
              style={{ animationDelay: "0.1s" }}
            >
              {homePersonas.map((persona) => (
                <Link
                  key={persona.slug}
                  href={`/skills/for/${persona.slug}`}
                  className="group flex flex-col rounded-2xl border border-border bg-background p-6 transition-colors hover:border-foreground/20"
                >
                  <h3 className="font-display text-base font-semibold text-foreground">
                    {persona.title}
                  </h3>
                  <p className="mt-3 flex-1 text-sm leading-relaxed text-muted-foreground">
                    &ldquo;{persona.situation}&rdquo;
                  </p>
                  <span className="mt-5 inline-flex items-center gap-1.5 text-sm font-medium text-primary">
                    See the skills
                    <span
                      aria-hidden="true"
                      className="transition-transform group-hover:translate-x-0.5"
                    >
                      &rarr;
                    </span>
                  </span>
                </Link>
              ))}
            </div>
          </div>
        </section>

        {/* Custom Integration Services */}
        <section
          id="services"
          className="scroll-mt-28 mx-auto max-w-6xl px-6 py-20"
        >
          <div className="grid gap-12 sm:grid-cols-2 sm:items-center">
            <div className="animate-fade-in-up">
              <p className="text-sm font-semibold uppercase tracking-widest text-primary">
                Integration Services
              </p>
              <h2 className="mt-3 font-display text-2xl font-bold text-foreground sm:text-3xl">
                We build the bridge
                <br />
                to your data.
              </h2>
              <p className="mt-4 text-sm leading-relaxed text-muted-foreground">
                Not every data source has a pre-built connector. Our engineering
                team works directly with your infrastructure to build custom MCP
                servers that give your AI agents access to proprietary
                systems: databases, internal APIs, ERP platforms, data
                warehouses, and more.
              </p>
              <Link
                href="/contact"
                className="mt-6 inline-block rounded-[var(--radius)] bg-primary px-6 py-3 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/90"
              >
                Contact Us
              </Link>
            </div>

            <div
              className="animate-fade-in-up space-y-4"
              style={{ animationDelay: "0.1s" }}
            >
              {[
                {
                  label: "Discovery",
                  desc: "We audit your data landscape and identify which systems to connect.",
                },
                {
                  label: "Build",
                  desc: "Custom MCP server development, tested against your schemas and APIs.",
                },
                {
                  label: "Deploy",
                  desc: "Managed infrastructure or on-prem, hosted alongside your data.",
                },
                {
                  label: "Support",
                  desc: "Ongoing maintenance, monitoring, and schema evolution as your systems change.",
                },
              ].map((step, i) => (
                <div
                  key={step.label}
                  className="flex gap-4 rounded-2xl border border-border p-5"
                >
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
                    {i + 1}
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-foreground">
                      {step.label}
                    </p>
                    <p className="mt-0.5 text-sm text-muted-foreground">
                      {step.desc}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Developer quick-start */}
        <section className="mx-auto max-w-6xl px-6 py-20">
          <div className="grid gap-12 sm:grid-cols-2 sm:items-center">
            <div className="animate-fade-in-up">
              <p className="text-sm font-semibold uppercase tracking-widest text-primary">
                For developers
              </p>
              <h2 className="mt-3 font-display text-2xl font-bold text-foreground sm:text-3xl">
                One line to connect.
              </h2>
              <p className="mt-4 text-sm leading-relaxed text-muted-foreground">
                Add the DataToRAG gateway to any MCP-compatible client, your
                own application included. {PUBLIC_CLIENTS_TEXT} have
                step-by-step setup in the dashboard, and OAuth sign-in
                handles the rest.
              </p>
            </div>
            <div
              className="animate-fade-in-up"
              style={{ animationDelay: "0.1s" }}
            >
              <pre className="overflow-x-auto rounded-2xl border border-border bg-[#1C1917] p-6 font-mono text-sm leading-relaxed text-[#E7E5E4]">
{`{
  "mcpServers": {
    "datatorag": {
      "url": "https://datatorag.com/mcp"
    }
  }
}`}
              </pre>
            </div>
          </div>
        </section>

        {/* FAQ. Last thing before the ask, because these are the questions
            that stand between reading the page and clicking the button, and
            the answers are the page's own claims rather than new ones. The
            block, its anchors and its JSON-LD are the shared ones every other
            surface uses; the answers live in lib/site-faq.ts keyed by route,
            where one guard can walk them. */}
        <section className="mx-auto max-w-6xl px-6 pb-20">
          <div className="animate-fade-in-up mx-auto max-w-3xl">
            <p className="text-sm font-semibold uppercase tracking-widest text-primary">
              FAQ
            </p>
            {siteFaqGroups("/").map((group) => (
              <FaqSection
                key={group.title}
                title={group.title}
                faqs={group.faqs}
                variant="section"
                className="mt-3"
              />
            ))}
            <p className="mt-8 text-sm text-muted-foreground">
              More of them on the{" "}
              <Link href="/faq" className="underline hover:text-foreground">
                FAQ page
              </Link>
              .
            </p>
          </div>
        </section>

        {/* CTA */}
        <section className="border-t border-border bg-[#1C1917]">
          <div className="mx-auto max-w-6xl px-6 py-20 text-center">
            <h2 className="animate-fade-in-up font-display text-2xl font-bold text-white sm:text-3xl">
              Ready to make your data AI-ready?
            </h2>
            <p
              className="animate-fade-in-up mx-auto mt-4 max-w-md text-sm leading-relaxed text-[#A8A29E]"
              style={{ animationDelay: "0.08s" }}
            >
              Start with the self-serve gateway or talk to our team about a
              custom integration for your company.
            </p>
            <div
              className="animate-fade-in-up mt-8 flex flex-wrap justify-center gap-3"
              style={{ animationDelay: "0.16s" }}
            >
              <a
                href={playgroundHref}
                className="rounded-[var(--radius)] bg-primary px-6 py-3 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/90"
              >
                Start Free
              </a>
              <Link
                href="/contact"
                className="rounded-[var(--radius)] border border-white/20 px-6 py-3 text-sm font-medium text-white transition-all hover:border-white/40 hover:bg-white/5"
              >
                Contact Sales
              </Link>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-border py-8 text-center text-xs text-muted-foreground">
        <p>DataToRAG &middot; MCP Gateway &amp; Integration Services</p>
        <p className="mt-2">
          <Link
            href="/blog/casa-tier-2-verified"
            className="underline hover:text-foreground"
          >
            Security: Google-verified (CASA Tier 2)
          </Link>
          {" "}&middot;{" "}
          <a href="/pricing" className="underline hover:text-foreground">Pricing</a>
          {" "}&middot;{" "}
          <a href="/skills" className="underline hover:text-foreground">Skills</a>
          {" "}&middot;{" "}
          <a href="/use-cases" className="underline hover:text-foreground">Use cases</a>
          {" "}&middot;{" "}
          <a href="/faq" className="underline hover:text-foreground">FAQ</a>
          {" "}&middot;{" "}
          <a href="/privacy" className="underline hover:text-foreground">Privacy Policy</a>
          {" "}&middot;{" "}
          <a href="/terms" className="underline hover:text-foreground">Terms of Service</a>
          {" "}&middot;{" "}
          <a href="/changelog" className="underline hover:text-foreground">Changelog</a>
          {" "}&middot;{" "}
          <a href="/status" className="underline hover:text-foreground">Status</a>
          {" "}&middot;{" "}
          <a
            href={REPOSITORY_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="underline hover:text-foreground"
          >
            GitHub
          </a>
        </p>
      </footer>
    </>
  );
}
