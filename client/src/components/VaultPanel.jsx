import React, { useState } from 'react';
import { Lock } from 'lucide-react';
import { copyText } from './ui';

const MIN_PASSWORD = 10;

/** The strip above Server storage: choose, enter or recover the storage password. */
export function VaultPanel({ vault }) {
  const [view, setView] = useState(null); // null | 'recover'
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [code, setCode] = useState('');
  const [created, setCreated] = useState(null); // { recovery, finish }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = (fn) => async (e) => {
    e?.preventDefault();
    setBusy(true);
    setError('');
    try {
      await fn();
      setPassword(''); setAgain(''); setCode(''); setView(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const checkNew = () => {
    if (password.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
    if (password !== again) throw new Error('The two passwords are different.');
  };
  const field = (label, value, set, type = 'password', auto = 'off') => (
    <label className="field">
      <span>{label}</span>
      <input className="input" type={type} value={value} onChange={(e) => set(e.target.value)} autoComplete={auto} required disabled={busy} />
    </label>
  );

  let body;
  if (vault.status === 'loading') return null;
  if (vault.status === 'error') {
    body = <p>Could not load your storage. <button className="link" onClick={vault.reload}>Try again</button></p>;
  } else if (vault.status === 'open') {
    return (
      <div className="vault-open">
        <Lock size={14} /> Only you can read these files
        <button className="link" onClick={vault.lock}>Lock</button>
      </div>
    );
  } else if (created) {
    body = (
      <>
        <h2>Save your recovery code</h2>
        <p>If you forget the storage password, this code is the only way back to your files. Nobody can reset it for you.</p>
        <div className="vault-code">{created.recovery}</div>
        <div className="actions">
          <button className="btn" onClick={() => copyText(created.recovery)}>Copy</button>
          <button className="btn primary" disabled={busy} onClick={run(async () => { await created.finish(); setCreated(null); })}>I’ve saved it</button>
        </div>
      </>
    );
  } else if (vault.status === 'none') {
    body = (
      <form onSubmit={run(async () => { checkNew(); setCreated(await vault.setup(password)); })}>
        <h2>Choose a storage password</h2>
        <p>Your files and their names are encrypted in this browser before they are uploaded, so the server cannot read them. Don’t reuse your sign-in password: the server sees that one.</p>
        {field('Storage password', password, setPassword, 'password', 'new-password')}
        {field('Type it again', again, setAgain, 'password', 'new-password')}
        <div className="actions"><button className="btn primary" disabled={busy}>{busy ? 'Working…' : 'Continue'}</button></div>
      </form>
    );
  } else if (view === 'recover') {
    body = (
      <form onSubmit={run(async () => { checkNew(); await vault.recover(code, password); })}>
        <h2>Use your recovery code</h2>
        {field('Recovery code', code, setCode, 'text')}
        {field('New storage password', password, setPassword, 'password', 'new-password')}
        {field('Type it again', again, setAgain, 'password', 'new-password')}
        <div className="actions">
          <button type="button" className="btn" onClick={() => { setView(null); setError(''); }}>Back</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Working…' : 'Set new password'}</button>
        </div>
      </form>
    );
  } else {
    body = (
      <form onSubmit={run(() => vault.unlock(password))}>
        <h2>Enter your storage password</h2>
        <p>Your files here are encrypted. This browser needs the password once, until you sign out.</p>
        {field('Storage password', password, setPassword)}
        <div className="actions">
          <button type="button" className="link" onClick={() => { setView('recover'); setError(''); setPassword(''); }}>Forgot it?</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Unlocking…' : 'Unlock'}</button>
        </div>
      </form>
    );
  }
  return (
    <div className="vault">
      {body}
      {error && <p className="bad" role="alert">{error}</p>}
    </div>
  );
}
