import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { Smartphone } from 'lucide-react';

export function LoginPage() {
  const [isRegister, setIsRegister] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const { login, register } = useAuth();
  const navigate = useNavigate();

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      if (isRegister) {
        await register(email, password);
      } else {
        await login(email, password);
      }
      // Return to where the user was sent from (e.g. the OAuth approval page
      // when connecting an AI client). Same-origin paths only — no open redirect.
      const next = new URLSearchParams(window.location.search).get('next') || '';
      // Parsed, not string-checked: browsers drop tabs and newlines, so
      // "/\t/evil.com" would otherwise become "//evil.com".
      let target = null;
      try {
        const u = new URL(next, window.location.origin);
        if (next.startsWith('/') && u.origin === window.location.origin) target = u.pathname + u.search + u.hash;
      } catch { /* not a URL */ }
      if (target) {
        window.location.assign(target);
      } else {
        navigate('/dashboard');
      }
    } catch (err) {
      setError(err.message || 'Authentication failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login">
      <div>
        <div className="brand"><Smartphone size={18} /> Phone Remote</div>
        <h1>{isRegister ? 'Create your account' : 'Sign in'}</h1>
        <p className="muted">See and control your Android phone from here.</p>

        <form onSubmit={handleSubmit}>
          <label className="field">
            <span>Email</span>
            <input className="input" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="field">
            <span>Password</span>
            <input
              className="input"
              type="password"
              autoComplete={isRegister ? 'new-password' : 'current-password'}
              required
              minLength={isRegister ? 8 : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          {error && <p className="bad" role="alert">{error}</p>}
          <button type="submit" className="btn primary" disabled={loading}>
            {loading ? 'Please wait…' : isRegister ? 'Create account' : 'Sign in'}
          </button>
        </form>

        <p className="muted">
          {isRegister ? 'Have an account?' : 'New here?'}{' '}
          <button type="button" className="link" onClick={() => { setIsRegister(!isRegister); setError(''); }}>
            {isRegister ? 'Sign in' : 'Create an account'}
          </button>
        </p>
      </div>
    </div>
  );
}

export default LoginPage;
