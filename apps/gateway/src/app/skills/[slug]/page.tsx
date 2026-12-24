import { cache } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeftIcon, CircleCheckIcon } from "lucide-react";
import { Navbar } from "@/components/navbar";
import { CopySkill } from "@/components/copy-skill";
import { RunSkillCta } from "@/components/run-skill-cta";
import {
  connectorsFor,
  getAllSkills,
  getRelatedSkills,
  getSkillBySlug,
  publishedSkillFaqs,
} from "@/lib/skills";
import { FaqSection } from "@/components/faq-section";
import { JsonLd } from "@/components/json-ld";
import { getAllUseCases } from "@/lib/use-cases";
import { faqPageNode } from "@/lib/site-schema";
import { SOCIAL_OPEN_GRAPH, SOCIAL_TWITTER } from "@/lib/social-card";

type Props = { params: Promise<{ slug: string }> };

/** Cached for the request: the metadata and the page read the same skill. */
const publishedSkill = cache((slug: string) => getSkillBySlug(slug));

export async function generateStaticParams() {
  return (await getAllSkills()).map((skill) => ({ slug: skill.slug }));
}

/** Own metadata per page, query-shaped — never the root default. */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const skill = await publishedSkill(slug);
  if (!skill) return {};

  const title = `${skill.title} | DataToRAG`;
  const description = `${skill.situation} ${skill.produces}`;
  const url = `https://datatorag.com/skills/${slug}`;

  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: { ...SOCIAL_OPEN_GRAPH, title, description, type: "article", url },
    twitter: { ...SOCIAL_TWITTER, title, description },
  };
}

export default async function SkillPage({ params }: Props) {
  const { slug } = await params;
  const skill = await publishedSkill(slug);
  if (!skill) notFound();

  const related = await getRelatedSkills(slug);
  // The use cases that name this skill (SCRUM-514), linked from the body.
  const useCases = getAllUseCases().filter((u) => u.skill === skill.slug);
  const connectors = connectorsFor(skill.tools);
  // From the files, by slug, never off the row: this page always renders the
  // PUBLISHED skill, and the answers are page copy about it rather than part
  // of the artifact the copy button hands over.
  const faqs = publishedSkillFaqs(skill.slug);

  return (
    <>
      <Navbar />
      <main className="flex-1 bg-background">
        <JsonLd nodes={faqs.length > 0 ? [faqPageNode(faqs)] : []} />
        <article className="mx-auto max-w-3xl px-6 pb-16 pt-32 sm:pb-20 sm:pt-36">
          <Link
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
            href="/skills"
          >
            <ArrowLeftIcon aria-hidden="true" className="size-4" />
            Skills
          </Link>

          <h1 className="mt-6 font-display text-3xl font-bold leading-tight text-foreground sm:text-4xl">
            {skill.title}
          </h1>

          {/* Situation first: the reader should recognise their own problem
              before reading anything about tools. */}
          <p className="mt-5 font-display text-lg font-medium leading-relaxed text-muted-foreground">
            &ldquo;{skill.situation}&rdquo;
          </p>
          <p className="mt-4 flex items-start gap-2.5 text-base leading-relaxed text-foreground">
            <CircleCheckIcon
              aria-hidden="true"
              className="mt-1 size-5 shrink-0 text-primary"
            />
            <span>{skill.produces}</span>
          </p>

          <div className="mt-8 grid gap-4 rounded-2xl border border-border bg-secondary/40 p-5 sm:grid-cols-2">
            <div>
              <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Tools it uses
              </h2>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {skill.tools.map((tool) => (
                  <span
                    className="rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px] text-foreground/80"
                    key={tool}
                  >
                    {tool}
                  </span>
                ))}
              </div>
            </div>
            <div>
              <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                What it needs
              </h2>
              <ul className="mt-2 space-y-1 text-sm text-muted-foreground">
                <li>{connectors.join(" and ")} connected</li>
                <li>
                  {skill.accounts === "multiple"
                    ? "Works across several connected accounts"
                    : "Works with one connected account"}
                </li>
                <li>The gateway URL in your Claude client</li>
              </ul>
            </div>
          </div>

          <div
            className="prose mt-10"
            dangerouslySetInnerHTML={{ __html: skill.introHtml }}
          />

          <div className="mt-8">
            <CopySkill slug={skill.slug} source={skill.skillSource} />
            <p className="mt-3 text-xs text-muted-foreground">
              Paste this into your Claude client as a skill, then ask for it by
              name. It calls your connected accounts through the gateway, and
              your client's approval settings decide whether it asks before a
              write.
            </p>
          </div>

          <div
            className="prose mt-10"
            dangerouslySetInnerHTML={{ __html: skill.notesHtml }}
          />

          {/* Answers before the ask, and before "Other skills": someone who
              has read this far is deciding whether to paste it in, and the
              questions they have are about what it touches. Anything said
              here is bound by the rails in the skill above it, never wider. */}
          <FaqSection
            className="mt-14 border-t border-border pt-8"
            faqs={faqs}
          />

          {/* The CTA, never a wall: everything above reads signed-out. It is
              the deep link into the agent with this skill loaded (SCRUM-223),
              and the campaign's landing click. */}
          <RunSkillCta services={connectors} slug={skill.slug} />

          {useCases.length > 0 && (
            <p className="mt-8 text-sm leading-relaxed text-muted-foreground">
              See it as a request, step by step:{" "}
              {useCases.map((u, i) => (
                <span key={u.slug}>
                  {i > 0 && ", "}
                  <Link href={`/use-cases/${u.slug}`} className="font-medium text-primary underline underline-offset-2">
                    {u.title}
                  </Link>
                </span>
              ))}
              .
            </p>
          )}

          {related.length > 0 && (
            <div className="mt-14 border-t border-border pt-8">
              <h2 className="font-display text-base font-semibold text-foreground">
                Other skills
              </h2>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                {related.map((r) => (
                  <Link
                    className="rounded-xl border border-border p-4 transition-colors hover:border-foreground/20 hover:bg-secondary/50"
                    href={`/skills/${r.slug}`}
                    key={r.slug}
                  >
                    <p className="text-sm font-medium leading-snug text-foreground">
                      {r.title}
                    </p>
                    <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                      {r.produces}
                    </p>
                  </Link>
                ))}
              </div>
            </div>
          )}
        </article>
      </main>
    </>
  );
}
