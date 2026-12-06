import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { store } from './store';
import { Vault, createVault, openWithPassword, openWithRecovery, changePassword, importMaster } from './vault';

/**
 * This account's encrypted storage.
 * status: loading | error | none (no password chosen yet) | locked | open
 * `vault` is set when open.
 */
export function useVault(active) {
  const { api, email } = useAuth();
  const [state, setState] = useState({ status: 'loading', vault: null, meta: null });

  const load = useCallback(async () => {
    try {
      const saved = await store.vaultKey(email).catch(() => null);
      const res = await api('/api/files/vault');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { vault: meta } = await res.json();
      // A key we hold keeps working whatever the server says about the vault:
      // it must not be able to talk us into going without one.
      if (saved && (!meta || meta.id === saved.id)) setState({ status: 'open', vault: new Vault(saved.id, saved.master), meta });
      else setState({ status: meta ? 'locked' : 'none', vault: null, meta });
    } catch (e) {
      console.error('Could not load the storage vault:', e);
      setState((s) => (s.status === 'loading' ? { status: 'error', vault: null, meta: null } : s));
    }
  }, [api, email]);

  useEffect(() => { if (active) load(); }, [active, load]);

  const put = async (vault, replaces) => {
    const res = await api('/api/files/vault', { method: 'PUT', body: JSON.stringify({ vault, replaces }) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not save');
  };
  const keep = async (meta, raw) => {
    const master = await importMaster(raw);
    await store.saveVaultKey(email, { id: meta.id, master });
    setState({ status: 'open', vault: new Vault(meta.id, master), meta });
  };

  return {
    ...state,
    reload: load,
    /** Returns { recovery, finish }: show the code, and call finish once it is saved. */
    async setup(password) {
      const { vault, recovery, master } = await createVault(password);
      return { recovery, finish: async () => { await put(vault); await keep(vault, master); } };
    },
    async unlock(password) {
      await keep(state.meta, await openWithPassword(state.meta, password).catch(() => { throw new Error('Wrong password'); }));
    },
    async recover(code, password) {
      const raw = await openWithRecovery(state.meta, code).catch(() => { throw new Error('Wrong recovery code'); });
      const next = await changePassword(state.meta, raw, password);
      await put(next, state.meta.rev);
      await keep(next, raw);
    },
    async lock() {
      await store.forgetVaults();
      await load();
    },
  };
}
