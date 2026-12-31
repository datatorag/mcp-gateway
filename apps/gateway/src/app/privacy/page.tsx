import { Navbar } from "@/components/navbar";
import type { Metadata } from "next";

export const dynamic = "force-static";

export const metadata: Metadata = {
  title: "Privacy Policy | DataToRAG",
  description: "DataToRAG privacy policy: how we handle your data.",
  alternates: { canonical: "https://datatorag.com/privacy" },
};

export default function PrivacyPage() {
  return (
    <>
      <Navbar />
      <main className="mx-auto max-w-3xl px-6 py-16 font-sans text-gray-800">
        <h1 className="font-display text-3xl font-bold tracking-tight sm:text-4xl">
          Privacy Policy
        </h1>
        <p className="mt-2 text-sm text-gray-500">Last updated: December 30, 2026</p>

        <section className="mt-10 space-y-6 text-[15px] leading-relaxed">
          <h2 className="text-xl font-semibold">1. Information We Collect</h2>
          <p>
            When you sign in with Google, we receive your name, email address, and profile
            picture. We store these to identify your account on DataToRAG.
          </p>
          <p>
            If you connect a service such as Google Workspace, we receive an OAuth access token
            scoped to the permissions you approve, and we record which permissions you granted. We
            use the token only to fulfil requests you make. We do not access your data outside an
            explicit tool invocation.
          </p>
          <p>
            <strong>Conversations.</strong> If you use the in-product agent, we store your
            messages, the agent&apos;s replies, and the tool calls and results from that
            conversation. We keep them so you can return to a thread, and they remain until you
            delete the thread or ask us to delete your account. Please do not paste anything into a
            conversation that you would not want stored, including other people&apos;s personal
            details.
          </p>
          <p>
            <strong>Usage records.</strong> For each tool call we record the tool name, the
            connected account it ran against, whether it succeeded, how long it took, the size
            of the response, and the names of the arguments it passed. A name the tool does not
            declare is recorded too. A name that does not look like a name, such as an email
            address, is only counted. We do not store the values of the arguments or the response
            body in these records. When a call fails we store the error message the upstream service
            returned, as received and capped in length, so you can diagnose it. That message can
            quote your own data, and the record is visible only to you. If you join a team, its
            owner and admins can see how many tool calls and agent runs you make, and nothing else
            from these records. Everyone on the team can see your name, your sign-in address, your
            role, and the day you joined. Before any error message reaches our analytics provider it
            is redacted for emails, identifiers and quoted content.
          </p>
          <p>
            <strong>Team invites.</strong> If someone invites you to a team, we store your email
            address to send the invite, and we delete the invite 90 days after it is accepted,
            canceled, or expires. Until you accept, the team&apos;s owner and admins can see the
            invite and the address it was sent to. If you invite someone, we show them your sign-in
            address, and their reply to the email goes to you.
          </p>
          <p>
            <strong>Server logs.</strong> Our servers keep logs so that we can find problems. A
            line can hold your email address, your account id, the name of a tool you called, and an
            error message from a connected service, which can quote your own data. The oldest lines
            are deleted as new ones arrive.
          </p>
          <p>
            <strong>How you found us.</strong> We record the marketing channel, campaign
            parameters, referring site and entry page associated with your sign-up, so we
            understand which channels bring people to DataToRAG.
          </p>
          <p>
            <strong>Billing.</strong> If you subscribe, Stripe processes your payment and we store
            the customer reference it returns. We never see or store your card details.
          </p>

          <h2 className="text-xl font-semibold">2. How We Use Your Information</h2>
          <p>
            To authenticate you and manage your account; to execute tool calls on your behalf using
            the services you have connected; to operate and improve the product, including
            diagnosing failures; to send transactional email about your account.
          </p>
          <p>
            We do not sell your personal information, and we do not use your conversations or your
            connected-service data to train models.
          </p>

          <h2 className="text-xl font-semibold">3. Data Storage and Security</h2>
          <p>
            Your data is stored in encrypted databases hosted in the United States. OAuth tokens
            are stored securely and are never exposed in client-side code. All traffic uses HTTPS.
            Access is scoped to your user account.
          </p>

          <h2 className="text-xl font-semibold">4. Third-Party Services</h2>
          <p>Two different kinds, and the difference matters.</p>
          <p>
            <strong>Services you connect.</strong> Google Workspace and similar integrations are
            used only after you explicitly connect them, and only to carry out requests you make.
          </p>
          <p>
            <strong>Providers we use to run DataToRAG.</strong> These process data without a
            connection step on your part:
          </p>
          <ul className="list-disc space-y-1 pl-6">
            <li>
              <strong>Anthropic</strong>, which receives your conversation content in order to
              generate the agent&apos;s replies
            </li>
            <li>
              <strong>PostHog</strong>, for product analytics tied to your account, including
              recordings of your dashboard sessions; a recording can show the conversation content
              we already store for you, and never shows what you type into a field or your invoice
              download links
            </li>
            <li>
              <strong>Stripe</strong>, for payments
            </li>
            <li>
              <strong>Slack</strong>, where our team gets alerts: your name, email address, and how
              you found us when you sign up; what you enter in our contact form and the page that
              sent you there; your email address, your comment, and up to 200 characters of the
              message you sent when you rate one of the dashboard Agent&apos;s replies; and your
              email address if one of our emails to you fails to send
            </li>
            <li>
              <strong>Google Ads</strong>, whose tag is on our website, including the dashboard. It
              sends Google the address and title of the pages you open and details of your browser
              and device, and it uses cookies. We use it to learn which ads lead to sign-ups and
              contact form messages, and Google may use what it collects to choose the ads you see
            </li>
            <li>
              <strong>Brevo</strong>, which sends our emails and receives what is in them, including
              the addresses of the people they name. When you sign up, we also add you there as a
              contact with your email address, first name, sign-up date, and plan. Brevo also
              records when an email is opened and which links in it are clicked
            </li>
            <li>
              <strong>Amazon Web Services</strong>, which runs our servers; <strong>Neon</strong>,
              which hosts our database; <strong>Cloudflare</strong>, which carries the traffic to
              our site and measures how pages load; <strong>Google</strong>, which hosts our own
              mailboxes and so receives what you email us; and <strong>YouTube</strong>, which plays
              the videos in our docs, only when you press play
            </li>
          </ul>
          <p>
            We do not sell or rent your personal information. Apart from Google Ads, we do not
            share it with third parties for marketing purposes.
          </p>

          <h2 className="text-xl font-semibold">5. Data Retention</h2>
          <p>We retain your account data for as long as your account is active.</p>
          <p>
            You can disconnect a service at any time from your dashboard, and you can delete an
            individual conversation at any time from the agent.
          </p>
          <p>
            <strong>
              To delete your account, email{" "}
              <a href="mailto:support@datatorag.com" className="text-blue-600 underline">
                support@datatorag.com
              </a>{" "}
              and we will remove your account, your stored tokens, your conversations and your
              personal data.
            </strong>{" "}
            We do not currently offer a self-serve delete button. We aim to complete a deletion
            request within 30 days. Some records may be retained where we are required to keep
            them, for example billing records.
          </p>

          <h2 className="text-xl font-semibold">6. Your Rights</h2>
          <p>
            You may request access to, correction of, or deletion of your personal data at any time
            by contacting{" "}
            <a href="mailto:support@datatorag.com" className="text-blue-600 underline">
              support@datatorag.com
            </a>
            .
          </p>

          <h2 className="text-xl font-semibold">7. Changes to This Policy</h2>
          <p>
            We may update this policy from time to time. We will notify you of significant changes
            by posting the new policy on this page with an updated date.
          </p>

          <h2 className="text-xl font-semibold">8. Contact</h2>
          <p>
            Questions? Reach us at{" "}
            <a href="mailto:support@datatorag.com" className="text-blue-600 underline">
              support@datatorag.com
            </a>
            .
          </p>
        </section>
      </main>
    </>
  );
}
