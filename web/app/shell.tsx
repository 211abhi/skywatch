'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { usePush, type Alert } from '@/lib/api';

const PAGES = [['/', 'Monitor'], ['/events', 'Events'], ['/rules', 'Alert rules'], ['/chat', 'Ask'], ['/settings', 'Settings']] as const;

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const [online, setOnline] = useState(true);
  const [toasts, setToasts] = useState<Alert[]>([]);
  const dismiss = (id: string) => setToasts((t) => t.filter((a) => a.id !== id));

  usePush((p) => {
    if (p.type === 'connection') setOnline(p.data);
    if (p.type === 'alert') {
      setToasts((t) => [...t.slice(-3), p.data]);
      setTimeout(() => dismiss(p.data.id), 12_000);
    }
  });

  return (
    <>
      <nav className="nav" aria-label="Main">
        <div className="in">
          <div className="brand">
            <svg viewBox="4 4 24 24" aria-hidden><path d="M5 11V5h6M21 5h6v6M27 21v6h-6M11 27H5v-6" fill="none" stroke="currentColor" strokeWidth="2" /><rect x="12" y="12" width="8" height="8" fill="var(--accent)" /></svg>
            Skywatch
          </div>
          {PAGES.map(([href, name]) => (
            <Link key={href} href={href} aria-current={(href === '/' ? path === '/' : path.startsWith(href)) ? 'page' : undefined}>
              {name}
            </Link>
          ))}
          <div className={`link ${online ? 'on' : 'off'}`} role="status">{online ? 'Connected' : 'Reconnecting'}</div>
        </div>
      </nav>
      <main>{children}</main>
      <div className="toasts" role="alert">
        {toasts.map((a) => (
          <div className="toast" key={a.id}>
            <Link href={`/events/${a.event_id}`} onClick={() => dismiss(a.id)}>
              <strong>{a.rule_name}</strong>
              <br />
              {a.label} at {a.source_name}
            </Link>
            <button onClick={() => dismiss(a.id)} aria-label="Dismiss">×</button>
          </div>
        ))}
      </div>
    </>
  );
}
