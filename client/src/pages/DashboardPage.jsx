import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useDevice } from '../context/DeviceContext';
import { PairFirst } from '../components/EncryptionBadge';
import { Menu, toast } from '../components/ui';
import { ScreenShare, Camera, Folder, MapPin, RefreshCw, Trash2, BellRing, Flashlight, Download, Ellipsis, Smartphone } from 'lucide-react';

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
  const device = devices.find((d) => d.id === selectedDeviceId);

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

  if (devices.length === 0) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <h1>Add your phone</h1>
            <p>It takes about a minute.</p>
          </div>
          <button className="btn ghost" onClick={refresh} disabled={refreshing}>
            <RefreshCw size={15} className={refreshing ? 'spin' : ''} /> Refresh
          </button>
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

  if (!device) return <div className="page"><h1>Choose a phone</h1><Phones devices={devices} onPick={setSelectedDeviceId} /></div>;

  const others = devices.filter((d) => d.id !== selectedDeviceId);
  return (
    <div className="page home">
      <div className="page-head">
        <div>
          <h1>{nameOf(device)}</h1>
          <p>{phoneOnline ? (needsPairing ? 'Online. Pair this browser to use it.' : 'Connected and ready') : notApproved ? 'Online, but not paired with this browser.' : `Offline. Last seen ${timeAgo(device.last_seen)}.`}</p>
        </div>
        <Menu className="more" label="More" button={<Ellipsis size={18} />}>
          <button onClick={refresh}><RefreshCw size={15} /> Refresh</button>
          <button className="bad" onClick={() => remove(device)}><Trash2 size={15} /> Remove this phone</button>
        </Menu>
      </div>

      {needsPairing ? <PairFirst /> : (
        <div className="tiles">
          {TILES.map(([to, Icon, title, text]) => (
            <Link key={to} className="tile" to={to}><Icon size={26} strokeWidth={1.5} /><b>{title}</b><span>{text}</span></Link>
          ))}
        </div>
      )}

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

      {others.length > 0 && (
        <section className="section">
          <h2>Other phones</h2>
          <Phones devices={others} onPick={setSelectedDeviceId} />
        </section>
      )}
    </div>
  );
}

const TILES = [
  ['/mirror', ScreenShare, 'Mirror', 'See and use the screen'],
  ['/camera', Camera, 'Camera', 'Look through its camera'],
  ['/files', Folder, 'Files', 'Open, send and save files'],
  ['/location', MapPin, 'Location', 'See where it is'],
];

function Phones({ devices, onPick }) {
  return (
    <div className="phones">
      {devices.map((d) => (
        <button key={d.id} onClick={() => onPick(d.id)}>
          <Smartphone size={20} strokeWidth={1.5} />
          <b>{nameOf(d)}</b>
          {!d.online && <span className="dot" />}
          <small>{d.online ? 'Online' : timeAgo(d.last_seen)}</small>
        </button>
      ))}
    </div>
  );
}
