import type { Metadata } from 'next';
import { ClientReviewView } from './client-review-view';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Client review',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
};

type PageProps = {
  params: Promise<{ token: string }>;
};

export default async function Page({ params }: PageProps) {
  const { token } = await params;
  return <ClientReviewView token={token} />;
}
