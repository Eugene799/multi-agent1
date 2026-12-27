import type { Metadata } from 'next';
import { LegalPage, LegalSection, LEGAL_CONTACT_EMAIL } from '@/components/forgepilot/LegalPage';

export const metadata: Metadata = {
  title: 'Terms of Service',
  description:
    'The terms for using ForgePilot: accounts, paid plans, credits, your content, AI output and acceptable use.',
  alternates: { canonical: '/terms' },
};

export default function TermsOfServicePage() {
  return (
    <LegalPage
      title="Terms of Service"
      summary="These Terms explain the rules for using ForgePilot at network-x-ai.win, including accounts, paid plans, your content and acceptable use."
      current="/terms"
    >
      <LegalSection title="1. Acceptance of these Terms">
        <p>
          These Terms of Service (“Terms”) apply when you create an account, sign in or use
          ForgePilot at{' '}
          <a href="https://network-x-ai.win">https://network-x-ai.win</a> (“ForgePilot”, “we”,
          “us”). By using ForgePilot, you agree to these Terms, our{' '}
          <a href="/privacy">Privacy Policy</a> and our{' '}
          <a href="/refunds">Refund and Cancellation Policy</a>. If you do not agree, do not use
          ForgePilot. If you use ForgePilot for an organization, you confirm that you may accept
          these Terms for it.
        </p>
        <p>
          These Terms do not take away rights you have under mandatory consumer law where you
          live.
        </p>
      </LegalSection>

      <LegalSection title="2. Accounts">
        <p>
          You need an account to use ForgePilot. Any valid email address works, including Gmail,
          Outlook, Yahoo and other personal email. Provide an address you control, keep your
          password secure, and use two-step sign-in if you want extra protection. You are
          responsible for activity under your account. Tell us promptly at{' '}
          <a href={`mailto:${LEGAL_CONTACT_EMAIL}`}>{LEGAL_CONTACT_EMAIL}</a> if you believe
          someone else has access to it.
        </p>
        <p>
          You must be at least 13 years old, or older if the law where you live sets a higher age
          for using online services or agreeing to a contract. If you are under 18, use ForgePilot
          only with permission from a parent or guardian.
        </p>
      </LegalSection>

      <LegalSection title="3. Free plan, paid plans and credits">
        <p>
          ForgePilot offers a free plan and paid monthly plans. Paid plans renew automatically
          each billing period until you cancel. You can also buy one-time credit packs on an
          active paid plan. Current plan and credit pack prices are shown in Account → Billing
          before you pay. Charges are in US dollars and may include taxes where they apply.
        </p>
        <p>
          Payments are processed by Stripe. We receive billing status and identifiers from
          Stripe, but we do not receive or store your full card number. Plan changes take effect
          at once and Stripe charges or credits the prorated difference. Monthly plan credits
          renew each billing period and do not roll over. Credit pack credits carry over while
          your workspace exists. Each app build costs one credit.
        </p>
        <p>
          We may change plans, credit amounts or prices for future billing periods. A change will
          not apply retroactively to a period you already paid for. If a payment fails, Stripe may
          retry it, and the paid plan may be limited or end as described in Account → Billing.
        </p>
      </LegalSection>

      <LegalSection title="4. Cancellation, refunds and account deletion">
        <p>
          A workspace owner can cancel a monthly plan at any time with Manage billing in Account →
          Billing, which opens Stripe’s billing portal. Cancellation normally takes effect at the
          end of the current paid period, and the plan does not renew after that. Deleting your
          account cancels active subscriptions on workspaces you solely own immediately. The{' '}
          <a href="/refunds">Refund and Cancellation Policy</a> explains refunds, credit packs and
          what happens when you cancel or delete your account.
        </p>
        <p>
          You can delete your account in Account → Delete account. We ask for your password and a
          typed confirmation. Workspaces where you are the only member are deleted with their
          data. If other members remain in a workspace you solely own, ownership passes to
          another member and any active paid plan on that workspace is canceled. We try to remove
          published preview Workers and their database schemas for deleted workspaces. Code you
          pushed to GitHub, exported copies, and previews on workspaces that stay with other
          members are not removed automatically; remove them first if you need them gone.
        </p>
      </LegalSection>

      <LegalSection title="5. Your content and AI-generated output">
        <p>
          You keep ownership of the content you submit to ForgePilot, such as prompts, project
          details, files and repository links. As between you and us, you may use the output
          ForgePilot generates for you, subject to these Terms and any third-party terms that
          apply. You give us a worldwide, non-exclusive, royalty-free license to host, copy,
          process, transmit, display and create derivative works from your content only as needed
          to provide, secure and support the service, and as described in our{' '}
          <a href="/privacy">Privacy Policy</a>.
        </p>
        <p>
          You are responsible for your content and for having the rights needed to use it and to
          share it with ForgePilot and connected services. AI output can be inaccurate,
          incomplete, insecure or similar to output generated for others. Review, test and check
          the rights and security of generated code before you rely on it or deploy it. You are
          responsible for the apps you build, publish, deploy or distribute with ForgePilot, and
          for complying with the laws and third-party terms that apply to them.
        </p>
      </LegalSection>

      <LegalSection title="6. Acceptable use">
        <p>You may not use ForgePilot to:</p>
        <ul>
          <li>break the law, infringe rights, or help others do so;</li>
          <li>
            create or distribute malware, phishing pages, spam, scams, or content that harasses,
            threatens or exploits others;
          </li>
          <li>
            access systems or data without permission, or probe, disrupt or overload ForgePilot or
            its providers;
          </li>
          <li>
            bypass usage limits, security controls, credit charges or billing, or resell the
            service without our written permission;
          </li>
          <li>
            violate the usage policies of AI model providers or other services connected to
            ForgePilot;
          </li>
          <li>
            develop weapons, surveillance that violates human rights, or other technology that
            causes serious harm;
          </li>
          <li>upload secrets, credentials or personal data you are not allowed to share.</li>
        </ul>
        <p>
          We may remove content or suspend access that breaks these rules or creates risk for
          other people, our providers or the service.
        </p>
      </LegalSection>

      <LegalSection title="7. Integrations, previews and deployments">
        <p>
          ForgePilot can connect with third-party services such as GitHub, Stripe, Cloudflare,
          Composio and AI model providers. Their services are governed by their own terms and
          privacy policies. When you connect GitHub, you authorize us to use the connection to
          read repositories, push code or open pull requests as you direct. Keep your own backup
          of important code and data.
        </p>
        <p>
          Preview Workers and deployed apps can be publicly reachable. Do not put secrets or
          sensitive personal data in a published preview or deployed app. We may remove published
          content that breaks these Terms, breaks the law, or creates a security or abuse risk.
        </p>
      </LegalSection>

      <LegalSection title="8. Service availability and changes">
        <p>
          We work to keep ForgePilot available and secure, but we do not promise that it will be
          uninterrupted, error-free or available at any particular time. Features depend on
          third-party providers and may change, be suspended or be discontinued. We may perform
          maintenance and apply updates. Any separate written service level agreement would apply
          only if we agree to one with you.
        </p>
      </LegalSection>

      <LegalSection title="9. Suspension and termination">
        <p>
          You may stop using ForgePilot at any time and may delete your account. We may suspend or
          terminate access if you materially breach these Terms, do not pay valid charges, create
          a security or abuse risk, or if the law requires it. Where reasonable and lawful, we
          will tell you why. Data is handled as described in our{' '}
          <a href="/privacy">Privacy Policy</a>.
        </p>
      </LegalSection>

      <LegalSection title="10. Disclaimers">
        <p>
          To the fullest extent permitted by law, ForgePilot is provided “as is” and “as
          available”. We disclaim implied warranties of merchantability, fitness for a particular
          purpose, non-infringement, accuracy, and uninterrupted or secure operation. Some
          places do not allow these disclaimers, so parts of this section may not apply to you.
          Nothing in these Terms limits rights that cannot be limited by law.
        </p>
      </LegalSection>

      <LegalSection title="11. Limitation of liability">
        <p>
          To the fullest extent permitted by law, we are not liable for indirect, incidental,
          special, consequential or punitive damages, or for loss of profits, revenue, data,
          goodwill or business interruption, even if we were advised that such loss was
          possible. Our total liability for all claims relating to ForgePilot is limited to the
          greater of the amount you paid us for ForgePilot in the 12 months before the claim or
          USD $50, or the minimum amount the law requires.
        </p>
        <p>
          These limits do not apply where the law does not allow them, including for fraud,
          willful misconduct, death or personal injury, or mandatory consumer rights.
        </p>
      </LegalSection>

      <LegalSection title="12. Changes to these Terms">
        <p>
          We may update these Terms as the service changes or the law changes. We will post the
          new version here and update the date above. If a change is material, we will give
          reasonable notice by email or in the app before it takes effect. If you do not agree to
          the updated Terms, stop using ForgePilot and delete your account. Continued use after
          the effective date means you accept the updated Terms.
        </p>
      </LegalSection>

      <LegalSection title="13. General">
        <p>
          These Terms are governed by the laws that apply to the operator of ForgePilot, without
          limiting mandatory consumer protections where you live. If any part of these Terms is
          unenforceable, the rest stays in force. If we do not enforce a provision, that is not a
          waiver. You may not assign these Terms without our consent; we may assign them in
          connection with a merger, acquisition, or sale of assets. These Terms, together with the
          Privacy Policy and Refund and Cancellation Policy, are the entire agreement between you
          and us about ForgePilot.
        </p>
      </LegalSection>

      <LegalSection title="14. Contact">
        <p>
          Questions about these Terms or legal notices? Email{' '}
          <a href={`mailto:${LEGAL_CONTACT_EMAIL}`}>{LEGAL_CONTACT_EMAIL}</a>. Include your
          account email and enough detail for us to understand your request.
        </p>
      </LegalSection>
    </LegalPage>
  );
}
