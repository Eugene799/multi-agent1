import type { Metadata } from 'next';
import { LegalPage, LegalSection, LEGAL_CONTACT_EMAIL } from '@/components/forgepilot/LegalPage';

export const metadata: Metadata = {
  title: 'Refund and Cancellation Policy',
  description:
    'How to cancel a ForgePilot plan, how credit packs work, and when refunds are available.',
  alternates: { canonical: '/refunds' },
};

export default function RefundAndCancellationPolicyPage() {
  return (
    <LegalPage
      title="Refund and Cancellation Policy"
      summary="How to cancel a ForgePilot subscription, how credit packs work, and when refunds are available."
      current="/refunds"
    >
      <LegalSection title="1. Scope">
        <p>
          This policy applies to paid ForgePilot plans and one-time credit packs bought through
          ForgePilot at{' '}
          <a href="https://network-x-ai.win">https://network-x-ai.win</a>. Payments are processed
          by Stripe. Questions about a charge or refund? Email{' '}
          <a href={`mailto:${LEGAL_CONTACT_EMAIL}`}>{LEGAL_CONTACT_EMAIL}</a>.
        </p>
      </LegalSection>

      <LegalSection title="2. Plans, billing and renewal">
        <p>
          Paid plans are monthly subscriptions billed in advance in US dollars. They renew
          automatically each month until you cancel. The price, included monthly credits and
          limits are shown in Account → Billing before you pay. Taxes may apply where required.
        </p>
        <p>
          Monthly plan credits renew each billing period and do not roll over. Credit pack
          credits carry over while your workspace exists. Each app build costs one credit.
        </p>
      </LegalSection>

      <LegalSection title="3. How to cancel a subscription">
        <p>
          A workspace owner can cancel in Account → Billing → Manage billing, which opens
          Stripe’s billing portal, and choose to cancel the plan. Cancellation normally takes
          effect at the end of the current paid period. Until then, the plan stays active and
          Stripe will not renew it afterward. You can also change your card or plan in that
          portal.
        </p>
        <p>
          Deleting your account immediately cancels active subscriptions on workspaces you solely
          own. You do not need to contact us to cancel.
        </p>
      </LegalSection>

      <LegalSection title="4. Credit packs">
        <p>
          Credit packs are one-time purchases added to an active paid plan. They do not renew
          automatically. Pack credits are added to the workspace after Stripe confirms the
          payment and carry over while the workspace exists.
        </p>
      </LegalSection>

      <LegalSection title="5. Refunds">
        <p>
          Except where the law requires otherwise, we do not refund:
        </p>
        <ul>
          <li>part of a billing period after you cancel or stop using a paid plan;</li>
          <li>unused monthly plan credits, including credits that reset at the end of a period;</li>
          <li>credit packs after the credits have been added to a workspace;</li>
          <li>a workspace or its credits after you delete it.</li>
        </ul>
        <p>
          We may approve a refund for a duplicate charge, a billing error, a charge you did not
          authorize, or where required by law. Approved refunds are sent through Stripe to the
          original payment method. Your bank may take several business days to show the refund.
        </p>
      </LegalSection>

      <LegalSection title="6. Refunds, chargebacks and credits">
        <p>
          If a credit pack payment is refunded, we revoke the credits from that purchase. For a
          partial refund, we revoke a proportional share. If you open a dispute or chargeback
          with your bank, we may pause the workspace and hold the disputed credits while the
          dispute is open. Credits for a disputed pack stay revoked unless the dispute is decided
          in your favor, in which case we restore them. Please contact us before opening a
          dispute so we can try to fix the problem.
        </p>
      </LegalSection>

      <LegalSection title="7. Account deletion">
        <p>
          In Account → Delete account, enter your password and type <code>DELETE</code>. We
          immediately cancel active subscriptions on workspaces you solely own and remove or
          anonymize your data as described in the{' '}
          <a href="/privacy">Privacy Policy</a>. Canceling this way does not create a refund for
          the unused part of the current period unless the law requires it.
        </p>
        <p>
          If you solely own a workspace that has other members, ownership passes to another
          member and the paid plan ends. Unused plan credits are cleared, and unused pack credits
          stay with that workspace for the remaining members. Other workspaces you belong to stay
          with their members, and their billing is not changed.
        </p>
      </LegalSection>

      <LegalSection title="8. Your consumer rights">
        <p>
          Nothing in this policy limits rights you have under mandatory consumer law, including
          statutory cancellation or withdrawal rights. Where you have a right to withdraw from a
          purchase, you may lose it once a digital service or digital content has begun to be
          supplied with your consent and acknowledgment, to the extent the law allows. If you
          think a statutory right applies to you, contact us.
        </p>
      </LegalSection>

      <LegalSection title="9. How to request a refund or ask a question">
        <p>
          Email <a href={`mailto:${LEGAL_CONTACT_EMAIL}`}>{LEGAL_CONTACT_EMAIL}</a> with your
          account email, the plan or credit pack, the charge date and the Stripe receipt or
          invoice if you have it. Tell us what went wrong. We may ask for more details to verify
          the account and payment, and we will reply by email.
        </p>
      </LegalSection>

      <LegalSection title="10. Changes to this policy">
        <p>
          We may update this policy as the service or the law changes. We will post the new
          version here and update the date above. Changes apply to purchases made after the
          updated policy takes effect, unless the law requires otherwise.
        </p>
      </LegalSection>
    </LegalPage>
  );
}
