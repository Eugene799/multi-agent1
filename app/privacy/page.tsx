import type { Metadata } from 'next';
import { LegalPage, LegalSection, LEGAL_CONTACT_EMAIL } from '@/components/forgepilot/LegalPage';

export const metadata: Metadata = {
  title: 'Privacy Policy',
  description:
    'What personal data ForgePilot collects, how it is used and shared, and how to delete your account and data.',
  alternates: { canonical: '/privacy' },
};

export default function PrivacyPolicyPage() {
  return (
    <LegalPage
      title="Privacy Policy"
      summary="This policy explains what personal data ForgePilot collects, why we use it, who we share it with, and how you can delete your account and data."
      current="/privacy"
    >
      <LegalSection title="1. Overview">
        <p>
          ForgePilot is an AI software factory available at{' '}
          <a href="https://network-x-ai.win">https://network-x-ai.win</a>. This policy describes
          how we handle personal data when you use the site, create an account, join a workspace,
          pay for a plan or credit pack, or connect integrations. For privacy requests, email{' '}
          <a href={`mailto:${LEGAL_CONTACT_EMAIL}`}>{LEGAL_CONTACT_EMAIL}</a>.
        </p>
      </LegalSection>

      <LegalSection title="2. Data we collect">
        <p>
          <strong>Account data.</strong> Your email address, optional name, salted password hash,
          email verification status, two-step sign-in secret and recovery code hashes, session
          tokens, password reset and verification token hashes, and account creation time.
        </p>
        <p>
          <strong>Workspace and content data.</strong> Workspace names, memberships, roles and
          team invites; projects, prompts, generated files, agent settings, build checkpoints,
          preview checks, verification results, deployment records, GitHub repository links and
          push records, audit log entries, and related settings. Team members of a shared
          workspace can see workspace content and audit entries.
        </p>
        <p>
          <strong>Integration data.</strong> If you connect GitHub, we store your GitHub user ID,
          login, scopes, repository links and encrypted OAuth tokens so we can act on your
          instructions. For other integrations, connection details are handled by the integration
          provider and the data needed to perform the action you request is sent to that provider.
        </p>
        <p>
          <strong>Billing data.</strong> Stripe customer, subscription, checkout session and
          payment identifiers; plan and subscription status; billing period and cancellation
          status; credit balance; credit pack purchases; and refund or dispute status. Stripe
          handles card details and may collect billing name, address and tax information. We do
          not receive or store your full card number.
        </p>
        <p>
          <strong>Email and technical data.</strong> Delivery events and bounce or complaint
          records for account emails, invites and alerts (email address, message ID, event type,
          reason and related payload); email suppression records; rate-limit counters that use
          SHA-256 hashes of email addresses, account IDs and IP addresses; and server logs with
          request, error and operational details used to run and secure the service.
        </p>
        <p>
          <strong>Cookies.</strong> We use one essential session cookie, <code>fp_session</code>,
          to keep you signed in on a device for up to 30 days. When you connect GitHub, we set a
          short-lived <code>fp_github_oauth_state</code> cookie to protect the connection flow. To
          check that signup, verification resend and password reset requests come from people, we
          use Cloudflare Turnstile, which may receive your IP address and browser signals and set
          its own cookies or local storage. We do not use advertising cookies or sell personal
          data.
        </p>
      </LegalSection>

      <LegalSection title="3. How we use data">
        <ul>
          <li>Provide accounts, sign-in, two-step sign-in, password reset and email verification.</li>
          <li>Run workspaces, store projects, generate builds, verify output and support teams.</li>
          <li>Process payments, manage plans and credits, and handle refunds and disputes.</li>
          <li>Send account, invite and operational alert emails, and block addresses that bounce.</li>
          <li>Send prompts and project context to AI model providers to generate builds.</li>
          <li>Protect the service through rate limits, abuse prevention, security checks and logs.</li>
          <li>Respond to support and privacy requests, and meet legal and accounting duties.</li>
        </ul>
      </LegalSection>

      <LegalSection title="4. Legal bases">
        <p>
          Where data protection law requires a legal basis, we rely on: performance of a contract
          to provide ForgePilot; our legitimate interests in securing, operating and improving the
          service; legal obligations for billing, tax and lawful requests; and consent where we
          ask for it. You can object to processing based on legitimate interests, subject to
          applicable law.
        </p>
      </LegalSection>

      <LegalSection title="5. AI processing and third-party services">
        <p>
          When you run a build or use model features, prompts, files and related project context
          are sent to an AI model provider (such as Ollama Cloud or another provider configured
          for the service) to produce the response. Do not submit sensitive personal data,
          secrets or confidential information you are not allowed to share. AI output can be
          inaccurate; review it before use.
        </p>
        <p>
          We use service providers to run ForgePilot, including Cloudflare for hosting, runtime
          and Turnstile bot checks, Stripe for payments and the billing portal, Resend for email
          delivery, our
          hosted database provider, AI model providers, and GitHub or other integrations you
          choose to connect. These providers process data under their own terms and privacy
          policies.
        </p>
      </LegalSection>

      <LegalSection title="6. Sharing">
        <p>
          We share personal data with the service providers listed above as needed to run
          ForgePilot. In a shared workspace, other members can see workspace content, member
          email addresses, roles, invites and audit entries. We may disclose data if the law
          requires it, to protect rights and safety, or as part of a merger, acquisition or sale
          of assets with appropriate safeguards. We do not sell personal data and we do not share
          it for cross-context behavioral advertising.
        </p>
      </LegalSection>

      <LegalSection title="7. Retention">
        <p>
          We keep account and workspace data while your account is active and as needed to
          provide the service. We delete or anonymize data when you delete your account, as
          described below. Some records may be kept longer where the law requires it, such as
          payment, invoice and tax records held by Stripe, or where needed to resolve disputes
          and enforce agreements. Server logs and backups expire on a limited schedule.
        </p>
      </LegalSection>

      <LegalSection title="8. Deleting your account and data">
        <p>
          You can delete your account yourself in Account → Delete account. Enter your password
          and type <code>DELETE</code> to confirm. We cancel active Stripe subscriptions on
          workspaces you solely own immediately. If a Stripe customer is not used by another
          workspace, we delete it. If Stripe cannot be reached, we stop and do not delete your
          account until billing is closed.
        </p>
        <p>
          We also try to revoke GitHub access tokens, disconnect linked Composio accounts, and
          remove published preview Workers and their database schemas for deleted workspaces. An
          external provider may keep its own records, or an authorization may remain if the
          provider cannot be reached; you can remove those directly in that provider.
        </p>
        <p>When deletion succeeds, we remove or anonymize:</p>
        <ul>
          <li>
            Your profile, email address, password hash, two-step sign-in settings, sessions,
            password reset and verification tokens.
          </li>
          <li>
            Email delivery and suppression rows for your address, hashed rate-limit keys tied to
            your email or account, and GitHub connections and encrypted tokens.
          </li>
          <li>
            Workspaces where you are the only member, together with their projects, agents,
            settings, checkpoints, preview checks, audit entries, credits, credit purchase
            records, GitHub links, billing records and team invites.
          </li>
          <li>
            Your memberships, pending team invites sent to your email, and the link to your
            identity in shared-workspace audit entries and repository-link records. We replace
            your user ID with <code>deleted-account</code> and remove your email from audit
            details where it appears.
          </li>
        </ul>
        <p>What can remain after deletion:</p>
        <ul>
          <li>
            Payment, invoice, refund and tax records kept by Stripe as required by law. We do not
            use them to recreate your account.
          </li>
          <li>
            Content and anonymized audit entries in shared workspaces that stay with their
            remaining members. Team invites you created stay available to those members with
            your identity hidden, and credit pack purchase records stay so refunds and disputes
            can be handled. The workspace keeps its name, which may include your name or email
            prefix until a member renames it. If you solely owned a workspace with other
            members, ownership passes to another member, the paid plan ends, unused plan credits
            are cleared, and unused pack credits stay with that workspace.
          </li>
          <li>
            Published preview Workers on workspaces that remain with other members, code you
            pushed to GitHub or exported, and provider-side logs or backups not controlled by
            ForgePilot. Remove them in those services if you need them gone.
          </li>
          <li>Limited backup copies, logs and aggregated information that cannot identify you.</li>
        </ul>
        <p>
          You can also email{' '}
          <a href={`mailto:${LEGAL_CONTACT_EMAIL}`}>{LEGAL_CONTACT_EMAIL}</a> for help with a
          deletion or privacy request. We may need to verify that you control the account before
          we act.
        </p>
      </LegalSection>

      <LegalSection title="9. Security">
        <p>
          We protect passwords with salted scrypt hashes, encrypt GitHub OAuth tokens, keep
          session cookies HTTP-only, and rate-limit sensitive requests. No method of transmission
          or storage is completely secure, so we cannot promise absolute security. Use a strong,
          unique password and turn on two-step sign-in.
        </p>
      </LegalSection>

      <LegalSection title="10. Your rights and choices">
        <p>
          Depending on where you live, you may have the right to access, correct, delete, export
          or restrict processing of your personal data, to object to processing, and to withdraw
          consent. You can delete your account in the app, and you can contact us for other
          requests. You may also complain to your local data protection authority. We do not sell
          personal data or share it for cross-context behavioral advertising, and we do not
          discriminate against you for exercising privacy rights.
        </p>
      </LegalSection>

      <LegalSection title="11. International transfers">
        <p>
          ForgePilot and its providers may process data in countries other than the one where you
          live. Where required, we use appropriate safeguards for these transfers, such as
          standard contractual clauses offered by our providers.
        </p>
      </LegalSection>

      <LegalSection title="12. Children">
        <p>
          ForgePilot is not directed to children under 13. We do not knowingly collect personal
          data from children under 13. If the law where you live sets a higher age for digital
          consent, that age applies. Contact us if you believe a child has given us personal
          data, and we will take appropriate steps to remove it.
        </p>
      </LegalSection>

      <LegalSection title="13. Changes to this policy">
        <p>
          We may update this policy as the service or the law changes. We will post the new
          version here and update the date above. If a change is material, we will give
          reasonable notice by email or in the app before it takes effect.
        </p>
      </LegalSection>

      <LegalSection title="14. Contact">
        <p>
          For privacy questions or requests, email{' '}
          <a href={`mailto:${LEGAL_CONTACT_EMAIL}`}>{LEGAL_CONTACT_EMAIL}</a>. Please include the
          email address of your account so we can find it.
        </p>
      </LegalSection>
    </LegalPage>
  );
}
