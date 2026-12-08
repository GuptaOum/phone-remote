import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useDevice } from '../context/DeviceContext';
import { toast } from '../components/ui';
import { Smartphone, RefreshCw, Trash2, CheckCircle2, XCircle, BellRing, Flashlight, Download } from 'lucide-react';

const APK = '/phone-remote.apk';

function timeAgo(ms) {
  if (!ms) return 'never seen';
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

const nameOf = (d) => d.name || d.model || 'Android phone';

export default function DashboardPage() {
  const { api, email } = useAuth();
  const { devices, selectedDeviceId, setSelectedDeviceId, refreshDevices, phoneOnline, notApproved, needsPairing, sendRaw } = useDevice();
  const [refreshing, setRefreshing] = useState(false);
  const navigate = useNavigate();

  const refresh = async () => {
    setRefreshing(true);
    await refreshDevices();
    setRefreshing(false);
  };

  const open = (id) => {
    setSelectedDeviceId(id);
    navigate('/mirror');
  };

  const remove = async (d) => {
    if (!window.confirm(`Remove ${nameOf(d)} from your account?`)) return;
    try {
      await api(`/api/devices/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
      await refreshDevices();
    } catch (err) {
      toast(`Could not remove it: ${err.message}`);
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Connected Devices</h1>
          <p>Select an Android phone to start screen mirroring and remote control.</p>
        </div>
        <button className="btn" onClick={refresh} disabled={refreshing}>
          <RefreshCw size={14} className={refreshing ? 'spin' : ''} /> Refresh
        </button>
      </div>

      {devices.length === 0 ? (
        <div className="no-devices">
          <Smartphone size={48} />
          <h3>No Phones Linked Yet</h3>
          <p>
            Install the <strong>Phone Remote</strong> app on your Android phone and sign in as <strong>{email}</strong>.
            Your phone will appear here automatically.
          </p>
          <a className="btn primary" href={APK}><Download size={15} /> Download the app</a>
        </div>
      ) : (
        <div className="devices-grid">
          {devices.map((d) => (
            <div
              key={d.id}
              className="device-card"
              role="button"
              tabIndex={0}
              onClick={() => open(d.id)}
              onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(d.id); }}
            >
              <div className="card-top">
                <div className="phone-icon-box"><Smartphone size={24} /></div>
                <div className={`status-badge ${d.online ? 'online' : ''}`}>
                  {d.online ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                  {d.online ? 'ONLINE' : 'OFFLINE'}
                </div>
              </div>

              <div className="card-body">
                <h4>{nameOf(d)}</h4>
                <div className="card-meta">
                  <span>{d.model || 'Unknown model'}</span>
                  <span>•</span>
                  <span>{d.online ? 'Connected now' : timeAgo(d.last_seen)}</span>
                </div>
              </div>

              <div className="card-footer">
                <span>{d.id === selectedDeviceId && (needsPairing || notApproved) ? 'Pair to control →' : 'Click to control →'}</span>
                <button
                  className="btn ghost danger icon"
                  title="Remove device"
                  aria-label={`Remove ${nameOf(d)}`}
                  onClick={(e) => { e.stopPropagation(); remove(d); }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {devices.some((d) => d.id === selectedDeviceId) && (
        <section className="find">
          <div>
            <h2>Can’t find your phone?</h2>
            <p>{phoneOnline ? 'Make it ring, even on silent, or blink its light.' : notApproved ? 'You can ring it once this browser is paired again.' : 'You can ring it when it is back online.'}</p>
          </div>
          <button className="btn" disabled={!phoneOnline} onClick={() => { if (sendRaw({ type: 'ring' })) toast('Ringing your phone'); }}>
            <BellRing size={16} /> Ring
          </button>
          <button className="btn" disabled={!phoneOnline} onClick={() => { if (sendRaw({ type: 'flash', count: 3 })) toast('Blinking its light'); }}>
            <Flashlight size={16} /> Flash
          </button>
        </section>
      )}
    </div>
  );
}
