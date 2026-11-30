import type {Metadata, Viewport} from 'next';
import localFont from 'next/font/local';
import './globals.css';

const inter = localFont({
  src: '../public/fonts/InterVariable.woff2',
  variable: '--font-inter',
  display: 'swap',
  weight: '100 900',
  fallback: ['system-ui', 'Segoe UI', 'sans-serif'],
});

const jetbrainsMono = localFont({
  src: [
    {path: '../public/fonts/JetBrainsMono-Regular.woff2', weight: '400', style: 'normal'},
    {path: '../public/fonts/JetBrainsMono-SemiBold.woff2', weight: '600', style: 'normal'},
  ],
  variable: '--font-jetbrains',
  display: 'swap',
  fallback: ['ui-monospace', 'SFMono-Regular', 'monospace'],
});

const APP_URL = process.env.APP_URL || 'http://localhost:3000';

export const metadata: Metadata = {
  metadataBase: new URL(APP_URL),
  title: {
    default: 'ForgePilot — AI Software Factory',
    template: '%s · ForgePilot',
  },
  description:
    'ForgePilot plans, generates and verifies production code with a multi-agent build pipeline: DAG orchestration, verification gates, automatic repair, and deployment tracking.',
  openGraph: {
    title: 'ForgePilot — AI Software Factory',
    description:
      'Multi-agent build pipelines with DAG task orchestration, verification gates, automatic repair and deployment tracking.',
    type: 'website',
    siteName: 'ForgePilot',
  },
  twitter: {
    card: 'summary',
    title: 'ForgePilot — AI Software Factory',
    description:
      'Multi-agent build pipelines with DAG task orchestration, verification gates, automatic repair and deployment tracking.',
  },
  robots: {index: false, follow: false},
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#14161a',
};

export default function RootLayout({children}: {children: React.ReactNode}) {
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable}`}>
      <body suppressHydrationWarning className="bg-canvas text-text font-sans antialiased">
        {children}
      </body>
    </html>
  );
}
