import type {Metadata} from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'ForgePilot — Standalone 16-Agent AI Coding Platform',
  description:
    'Standalone 16-agent AI coding platform with Ollama Cloud routing, DAG task orchestration, under-180s fast builds, and automated verification & repair.',
  openGraph: {
    title: 'ForgePilot — Standalone 16-Agent AI Coding Platform',
    description:
      'Standalone 16-agent AI coding platform with Ollama Cloud routing, DAG task orchestration, under-180s fast builds, and automated verification & repair.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'ForgePilot — Standalone 16-Agent AI Coding Platform',
    description:
      'Standalone 16-agent AI coding platform with Ollama Cloud routing, DAG task orchestration, under-180s fast builds, and automated verification & repair.',
  },
};

export default function RootLayout({children}: {children: React.ReactNode}) {
  return (
    <html lang="en">
      <body
        suppressHydrationWarning
        className="bg-slate-50 text-slate-900 font-sans antialiased selection:bg-blue-600 selection:text-white"
      >
        {children}
      </body>
    </html>
  );
}

