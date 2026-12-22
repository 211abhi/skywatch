'use client';

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { get, onSignedOut, post } from '@/lib/api';

type State = 'loading' | 'in' | 'out' | 'offline';

/** Shows the app only after sign-in. The API checks every request itself; this is just the form. */
export function Gate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>('loading');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const check = () =>
      get<{ signedIn: boolean }>('/session').then(
        (s) => setState(s.signedIn ? 'in' : 'out'),
        () => {
          setState('offline');
          timer = setTimeout(check, 3000);
        },
      );
    void check();
    const off = onSignedOut(() => setState('out'));
    return () => {
      clearTimeout(timer);
      off();
    };
  }, []);

  if (state === 'in') return children;
  if (state === 'loading') return null;
  if (state === 'offline') return <main className="gate"><p role="status">Can’t reach the server. Trying again…</p></main>;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await post('/session', { password });
      setPassword('');
      setState('in');
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <main className="gate">
      <form className="sheet form" onSubmit={submit}>
        <h1>Skywatch</h1>
        <label>
          Password
          <input type="password" autoComplete="current-password" autoFocus required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button className="primary">Sign in</button>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    </main>
  );
}
