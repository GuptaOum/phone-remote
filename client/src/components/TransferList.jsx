import React from 'react';
import { X } from 'lucide-react';
import { formatBytes } from './ui';

export const unfinished = (t) => t.status === 'running' || t.status === 'waiting';

const folderOf = (dest) => dest.slice(0, dest.lastIndexOf('/')).replace('/storage/emulated/0', '').replace(/^\//, '') || 'the phone';

export function TransferList({ transfers, onClear }) {
  if (!transfers.length) return null;
  const busy = transfers.filter(unfinished).length;
  return (
    <div className="transfers" role="status">
      <header>
        {busy ? 'Transferring' : 'Transfers'}
        {transfers.length > busy
          ? <button className="btn ghost" onClick={onClear}>Clear</button>
          : <span style={{ height: 34 }} />}
      </header>
      <ul>
        {transfers.map((t) => (
          <li key={t.id}>
            <div>
              <b title={t.name}>{t.name}</b>
              <small>{unfinished(t) ? `${t.progress}%` : formatBytes(t.size)}</small>
              {unfinished(t) && (
                <button className="btn ghost icon" title="Cancel" aria-label={`Cancel ${t.name}`} onClick={t.cancel}><X size={14} /></button>
              )}
            </div>
            {unfinished(t) && <div className="bar"><i style={{ width: `${t.progress}%` }} /></div>}
            {t.status === 'failed' ? <small className="bad">Failed: {t.error}</small>
              : t.status === 'waiting' ? <small>Connection lost. Will try again when the phone is back.</small>
              : !t.dest ? <small>{t.status === 'completed' ? 'Downloaded' : 'From the phone'}</small>
              : <small>{t.status === 'completed' ? 'Saved in' : 'To'} {folderOf(t.dest)}</small>}
          </li>
        ))}
      </ul>
    </div>
  );
}
