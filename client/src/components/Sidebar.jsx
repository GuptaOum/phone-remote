import React, { useEffect, useRef } from 'react';
import { NavLink } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useDevice } from '../context/DeviceContext';
import { EncryptionBadge } from './EncryptionBadge';
import { toast } from './ui';
import {
  Smartphone, ScreenShare, Camera, Folder, MapPin, Plug, House, LogOut, ShieldOff, ChevronsUpDown, CircleUser,
} from 'lucide-react';

const PAGES = [
  ['/dashboard', House, 'Overview'],
  ['/mirror', ScreenShare, 'Mirror'],
  ['/camera', Camera, 'Camera'],
  ['/files', Folder, 'Files'],
  ['/location', MapPin, 'Location'],
  ['/mcp-test', Plug, 'AI agents'],
];

export function Sidebar() {
  return (
    <aside className="sidebar">
      <div className="brand"><Smartphone size={18} /> Phone Remote</div>
      <DeviceBlock />
      <nav className="nav" aria-label="Pages">
        {PAGES.map(([to, Icon, label]) => (
          <NavLink key={to} to={to}><Icon size={17} /> <span>{label}</span></NavLink>
        ))}
      </nav>
      <div className="side-foot">
        <EncryptionBadge />
        <Account />
      </div>
    </aside>
  );
}

function DeviceBlock() {
  const { devices, selectedDeviceId, setSelectedDeviceId, wsStatus, phoneOnline } = useDevice();
  const device = devices.find((d) => d.id === selectedDeviceId);
  const status = !device ? 'Not connected'
    : wsStatus === 'connecting' ? 'Connecting…'
    : wsStatus !== 'connected' ? 'Disconnected'
    : phoneOnline ? 'Online' : 'Offline';

  return (
    <div className="device">
      {(status === 'Offline' || status === 'Disconnected') && <span className="dot" />}
      <div>
        <b>{device ? device.name || device.model || 'Phone' : 'No phone'}</b>
        <small>{status}</small>
      </div>
      {devices.length > 1 && (
        <>
          <ChevronsUpDown size={15} />
          <select aria-label="Phone" value={selectedDeviceId || ''} onChange={(e) => setSelectedDeviceId(e.target.value)}>
            {devices.map((d) => (
              <option key={d.id} value={d.id}>{d.name || d.model || 'Phone'} ({d.online ? 'online' : 'offline'})</option>
            ))}
          </select>
        </>
      )}
    </div>
  );
}

function Account() {
  const { email, logout, api } = useAuth();
  const menuRef = useRef(null);

  // Like any menu: a click elsewhere or Escape closes it.
  useEffect(() => {
    const close = (e) => {
      const outside = e.type === 'keydown' ? e.key === 'Escape' : !menuRef.current?.contains(e.target);
      if (outside) menuRef.current?.removeAttribute('open');
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, []);

  const signOutEverywhere = async () => {
    if (!window.confirm('Sign out everywhere? This browser, your phones and connected AI agents will all have to sign in again.')) return;
    try {
      const res = await api('/api/logout-all', { method: 'POST' });
      if (!res.ok) throw new Error('Could not sign out everywhere');
      logout();
    } catch (e) {
      toast(e.message);
    }
  };

  return (
    <details className="account" ref={menuRef}>
      <summary aria-label="Account"><CircleUser size={16} /> <span>{email}</span></summary>
      <div className="account-menu">
        <p>{email}</p>
        <button onClick={signOutEverywhere}><ShieldOff size={15} /> Sign out everywhere</button>
        <button onClick={logout}><LogOut size={15} /> Sign out</button>
      </div>
    </details>
  );
}
