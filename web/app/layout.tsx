import { GeistMono } from 'geist/font/mono';
import { GeistSans } from 'geist/font/sans';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Gate } from './gate';
import { Shell } from './shell';
import '@fontsource-variable/newsreader/wght.css';
import '@fontsource-variable/newsreader/wght-italic.css';
import './globals.css';

export const metadata: Metadata = { title: 'Skywatch', description: 'Events and alerts from drone footage' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body>
        <Gate><Shell>{children}</Shell></Gate>
      </body>
    </html>
  );
}
