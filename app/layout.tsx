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

const TITLE = 'ForgePilot — From one prompt to a live product';
const DESCRIPTION =
  'ForgePilot is an AI software factory. It plans, builds, tests and deploys your app with a team of 55 AI agents. You stay in control at every gate.';
const OG_IMAGE = {
  url: '/og-image.png',
  width: 1200,
  height: 630,
  alt: 'ForgePilot — From one prompt to a live product.',
};

export const metadata: Metadata = {
  metadataBase: new URL(APP_URL),
  title: {
    default: TITLE,
    template: '%s · ForgePilot',
  },
  description: DESCRIPTION,
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    type: 'website',
    siteName: 'ForgePilot',
    images: [OG_IMAGE],
  },
  twitter: {
    card: 'summary_large_image',
    title: TITLE,
    description: DESCRIPTION,
    images: [OG_IMAGE],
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
