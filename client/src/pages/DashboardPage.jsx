import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useDevice } from '../context/DeviceContext';
import { EncryptionBadge } from '../components/EncryptionBadge';
import { copyText, formatBytes, toast } from '../components/ui';
import { ScreenShare, Camera, Folder, MapPin, RefreshCw, Trash2, Bell, Zap, Download, Copy } from 'lucide-react';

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
  const { devices, selectedDeviceId, setSelectedDeviceId, refreshDevices, phoneOnline, phoneInfo, lastLocation, sendRaw } = useDevice();
  const [refreshing, setRefreshing] = useState(false);
  const [quota, setQuota] = useState(null); // { used, quota } in bytes
  const device = devices.find((d) => d.id === selectedDeviceId);

  useEffect(() => {
    let here = true;
    api('/api/files/quota')
      .then((res) => (res.ok ? res.json() : null))
      .then((q) => { if (here) setQuota(q); })
      .catch(() => {});
    return () => { here = false; };
  }, [api]);

  const refresh = async () => {
    setRefreshing(true);
    await refreshDevices();
    setRefreshing(false);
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

  const refreshButton = (
    <button className="btn ghost" onClick={refresh} disabled={refreshing}>
      <RefreshCw size={15} className={refreshing ? 'spin' : ''} /> Refresh
    </button>
  );

  if (devices.length === 0) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <h1>Add your phone</h1>
            <p>It takes about a minute.</p>
          </div>
          {refreshButton}
        </div>
        <ol className="steps">
          <li><span>Download the app on your Android phone and install it.</span></li>
          <li><span>Open it and sign in as <strong>{email}</strong>.</span></li>
          <li><span>Your phone appears here by itself.</span></li>
        </ol>
        <div style={{ marginTop: 24 }}><a className="btn primary" href={APK}><Download size={15} /> Download the app</a></div>
      </div>
    );
  }

  const mcpUrl = `${window.location.origin}/mcp`;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{device ? nameOf(device) : 'Choose a phone'}</h1>
          {device && <p>{phoneOnline ? 'Online' : `Offline, last seen ${timeAgo(device.last_seen)}`}</p>}
        </div>
        {device && (
          <div className="tools">
            <button className="btn" disabled={!phoneOnline} onClick={() => { if (sendRaw({ type: 'ring' })) toast('Ringing your phone'); }}>
              <Bell size={15} /> Ring
            </button>
            <button className="btn" disabled={!phoneOnline} onClick={() => sendRaw({ type: 'flash', count: 3 })}>
              <Zap size={15} /> Flash
            </button>
          </div>
        )}
      </div>

      {device && (
        <>
          <div className="tiles">
            <Link className="tile" to="/mirror"><ScreenShare size={20} /><b>Mirror</b><span>See and control the screen</span></Link>
            <Link className="tile" to="/camera"><Camera size={20} /><b>Camera</b><span>Works with the screen off</span></Link>
            <Link className="tile" to="/files"><Folder size={20} /><b>Files</b><span>Browse, send and save</span></Link>
            <Link className="tile" to="/location">
              <MapPin size={20} /><b>Location</b>
              <span>{lastLocation?.timestamp ? `Updated ${timeAgo(lastLocation.timestamp)}` : 'Find it on a map'}</span>
            </Link>
          </div>

          <section className="section">
            <div className="rows">
              <div>
                <span className="k">Encryption</span>
                <span className="v">
                  {phoneInfo.privateMode ? 'Private mode is on' : 'Private mode is off'}
                  <small>{phoneInfo.privateMode ? 'Only paired browsers can reach this phone.' : 'You can turn it on in the app, under the lock.'}</small>
                </span>
                <EncryptionBadge />
              </div>
              {quota?.quota > 0 && (
                <div>
                  <span className="k">Server storage</span>
                  <span className="v">{formatBytes(quota.used)} of {formatBytes(quota.quota)} used</span>
                </div>
              )}
              <div>
                <span className="k">AI agents</span>
                <span className="v"><code>{mcpUrl}</code></span>
                <button className="btn ghost icon" title="Copy" aria-label="Copy the address for AI agents" onClick={() => copyText(mcpUrl)}><Copy size={15} /></button>
              </div>
              <div>
                <span className="k">Phone app</span>
                <span className="v">Latest version for Android</span>
                <a className="btn ghost" href={APK}><Download size={15} /> Download</a>
              </div>
            </div>
          </section>
        </>
      )}

      <section className="section">
        <div className="section-head"><h2>Your phones</h2>{refreshButton}</div>
        <ul className="rows">
          {devices.map((d) => (
            <li key={d.id}>
              <button className="pick" onClick={() => setSelectedDeviceId(d.id)} aria-current={d.id === selectedDeviceId}>
                {!d.online && <span className="dot" />}
                <b>{nameOf(d)}</b>
                <small>{d.online ? 'Online' : timeAgo(d.last_seen)}{devices.length > 1 && d.id === selectedDeviceId ? ', selected' : ''}</small>
              </button>
              <button className="btn ghost danger icon" title="Remove" aria-label={`Remove ${nameOf(d)}`} onClick={() => remove(d)}><Trash2 size={15} /></button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
