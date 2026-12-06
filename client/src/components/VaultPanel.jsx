import React, { useState } from 'react';
import { Lock } from 'lucide-react';

const MIN_PASSWORD = 10;

/** The strip above PC Server Storage: choose, enter or recover the storage password. */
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
    <label>
      <span>{label}</span>
      <input type={type} value={value} onChange={(e) => set(e.target.value)} autoComplete={auto} required disabled={busy} />
    </label>
  );

  let body;
  if (vault.status === 'loading') return null;
  if (vault.status === 'error') {
    body = <p>Could not load your storage. <button className="vault-link" onClick={vault.reload}>Try again</button></p>;
  } else if (vault.status === 'open') {
    return (
      <div className="vault-open">
        <Lock size={13} /> Encrypted: only you can read these files
        <button className="vault-link" onClick={vault.lock}>Lock</button>
        <Style />
      </div>
    );
  } else if (created) {
    body = (
      <>
        <h3>Save your recovery code</h3>
        <p>If you forget the storage password, this code is the only way back to your files. Nobody can reset it for you.</p>
        <div className="vault-code">{created.recovery}</div>
        <div className="vault-actions">
          <button className="btn" onClick={() => navigator.clipboard?.writeText(created.recovery)}>Copy</button>
          <button className="btn primary" disabled={busy} onClick={run(async () => { await created.finish(); setCreated(null); })}>I’ve saved it</button>
        </div>
      </>
    );
  } else if (vault.status === 'none') {
    body = (
      <form onSubmit={run(async () => { checkNew(); setCreated(await vault.setup(password)); })}>
        <h3>Choose a storage password</h3>
        <p>Your files and their names are encrypted in this browser before they are uploaded, so the server cannot read them. Don’t reuse your sign-in password: the server sees that one.</p>
        {field('Storage password', password, setPassword, 'password', 'new-password')}
        {field('Type it again', again, setAgain, 'password', 'new-password')}
        <div className="vault-actions"><button className="btn primary" disabled={busy}>{busy ? 'Working…' : 'Continue'}</button></div>
      </form>
    );
  } else if (view === 'recover') {
    body = (
      <form onSubmit={run(async () => { checkNew(); await vault.recover(code, password); })}>
        <h3>Use your recovery code</h3>
        {field('Recovery code', code, setCode, 'text')}
        {field('New storage password', password, setPassword, 'password', 'new-password')}
        {field('Type it again', again, setAgain, 'password', 'new-password')}
        <div className="vault-actions">
          <button type="button" className="btn" onClick={() => { setView(null); setError(''); }}>Back</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Working…' : 'Set new password'}</button>
        </div>
      </form>
    );
  } else {
    body = (
      <form onSubmit={run(() => vault.unlock(password))}>
        <h3>Enter your storage password</h3>
        <p>Your files here are encrypted. This browser needs the password once, until you sign out.</p>
        {field('Storage password', password, setPassword)}
        <div className="vault-actions">
          <button type="button" className="vault-link" onClick={() => { setView('recover'); setError(''); setPassword(''); }}>Forgot it?</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Unlocking…' : 'Unlock'}</button>
        </div>
      </form>
    );
  }
  return (
    <div className="vault-panel">
      {body}
      {error && <p className="vault-error" role="alert">{error}</p>}
      <Style />
    </div>
  );
}

const Style = () => (
  <style>{`
    .vault-panel {
      max-width: 440px; margin: 16px auto; padding: 18px; font-size: 13.5px; line-height: 1.5;
      background: var(--bg2); border: 1px solid var(--border); border-radius: 14px;
    }
    .vault-panel h3 { font-size: 15px; margin-bottom: 8px; }
    .vault-panel p { color: var(--muted); margin-bottom: 12px; }
    .vault-panel label { display: block; margin-bottom: 10px; }
    .vault-panel label span { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .vault-panel input {
      width: 100%; padding: 8px 10px; background: var(--bg3); color: var(--text);
      border: 1px solid var(--border); border-radius: 8px; font: inherit;
    }
    .vault-panel .vault-error { color: var(--red); margin: 10px 0 0; }
    .vault-code {
      font-family: monospace; font-size: 16px; text-align: center; padding: 12px; margin-bottom: 12px;
      background: var(--bg3); border-radius: 8px; word-break: break-word; user-select: all;
    }
    .vault-actions { display: flex; justify-content: flex-end; align-items: center; gap: 10px; }
    .vault-open { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--green); padding: 8px 12px; }
    .vault-link { background: none; border: none; color: var(--muted); text-decoration: underline; cursor: pointer; font: inherit; font-size: 12.5px; }
  `}</style>
);
