import React, { useEffect, useRef } from 'react';
import { Lock, LockOpen, ShieldAlert } from 'lucide-react';
import { useDevice } from '../context/DeviceContext';

const FAILED = {
  wrong_key: 'The device that answered is not the phone you paired with. Nothing was sent. If you reinstalled the app, remove this pairing and pair again. Otherwise, do not continue.',
  unknown_browser: 'The phone has not approved this browser. If its screen still shows the code, tap “They match” there. Otherwise remove this pairing and pair again.',
  no_answer: 'The phone did not answer. Trying again…',
  no_session: 'Reconnecting securely…',
  unsupported: 'The app on this phone is too old for encryption, or it is offline. Trying again…',
  lost_key: 'This browser lost its key for this phone. Remove this pairing and pair again.',
  no_key: 'This browser could not create a key. Private windows may block that.',
};

const PAIR_FAILED = {
  not_pairing: 'The phone is not waiting to pair. Open the app, tap the lock at the top, then “Pair a browser”, and try again.',
  unsupported: 'The phone is offline, or its app is too old for encryption. Install the latest app from /phone-remote.apk',
  no_answer: 'The phone did not answer. Keep the app open on “Pair a browser” and try again.',
  rejected: 'Pairing was cancelled on the phone.',
  busy: 'The phone is already pairing with another browser. Start again on the phone.',
  offline: 'This page is not connected. Try again in a moment.',
  no_key: FAILED.no_key,
};

/** Header badge: is the line to this phone encrypted? Click it to pair. */
export function EncryptionBadge() {
  const { selectedDeviceId, e2e, phoneInfo, startPairing, confirmPairing, cancelPairing, unpair } = useDevice();
  const dialogRef = useRef(null);
  const { status, required, reason, pairing } = e2e;

  // The dialog element keeps its own open state; pairing must end with it.
  useEffect(() => {
    const d = dialogRef.current;
    const onClose = () => { if (pairing) cancelPairing(); };
    d?.addEventListener('close', onClose);
    return () => d?.removeEventListener('close', onClose);
  }, [pairing, cancelPairing]);

  if (!selectedDeviceId) return null;

  const look = status === 'on' ? { cls: 'on', Icon: Lock, label: 'Encrypted' }
    : required && status === 'failed' && reason === 'wrong_key' ? { cls: 'bad', Icon: ShieldAlert, label: 'Not secure' }
    : required ? { cls: 'wait', Icon: Lock, label: status === 'failed' ? 'Not connected' : 'Securing…' }
    : phoneInfo.privateMode ? { cls: 'wait', Icon: Lock, label: 'Pair to use' }
    : { cls: 'off', Icon: LockOpen, label: 'Not encrypted' };

  const removePairing = () => {
    if (window.confirm('Remove this pairing? This browser will talk to the phone without end-to-end encryption until you pair again.')) unpair();
  };

  return (
    <>
      <button className={`e2e-badge ${look.cls}`} onClick={() => dialogRef.current?.showModal()} title="End-to-end encryption">
        <look.Icon size={13} />
        <span>{look.label}</span>
      </button>

      <dialog ref={dialogRef} className="e2e-dialog" aria-labelledby="e2e-title">
        <h2 id="e2e-title">End-to-end encryption</h2>

        {required ? (
          <>
            <p className={status === 'failed' ? 'e2e-bad' : ''} role="status">
              {status === 'on'
                ? `What this browser and your phone send each other, and your phone’s location, can be read only by the two of them.${phoneInfo.privateMode ? '' : ' To also block AI agents and a hacked server, turn on Private mode in the app.'}`
                : status === 'failed' ? (FAILED[reason] || FAILED.no_answer) : 'Waiting for the phone…'}
            </p>
            <div className="e2e-actions">
              <button className="btn danger" onClick={removePairing}>Remove pairing</button>
              <button className="btn" onClick={() => dialogRef.current?.close()}>Close</button>
            </div>
          </>
        ) : pairing?.step === 'compare' ? (
          <>
            <p>Check that your phone shows this same code:</p>
            <div className="e2e-code" aria-live="polite">{pairing.code.slice(0, 3)} {pairing.code.slice(3)}</div>
            <p>If it matches, tap “They match” on the phone <strong>and</strong> here. If it does not, someone may be intercepting the connection.</p>
            <div className="e2e-actions">
              <button className="btn" onClick={cancelPairing}>It’s different</button>
              <button className="btn primary" onClick={confirmPairing}>They match</button>
            </div>
          </>
        ) : pairing?.step === 'waiting' ? (
          <>
            <p role="status">Waiting for the phone…</p>
            <div className="e2e-actions"><button className="btn" onClick={cancelPairing}>Cancel</button></div>
          </>
        ) : (
          <>
            {pairing?.step === 'error' && <p className="e2e-bad" role="alert">{PAIR_FAILED[pairing.reason] || 'Pairing failed. Try again.'}</p>}
            <p>{phoneInfo.privateMode
              ? 'This phone is in Private mode: it only talks to browsers it is paired with.'
              : 'Right now the server can read what passes between this browser and your phone. Pair them so that it can’t.'}</p>
            <ol>
              <li>Open the app on your phone and tap the <strong>lock</strong> at the top.</li>
              <li>Tap <strong>Pair a browser</strong> there, then <strong>Pair</strong> here.</li>
              <li>Check that both show the same code.</li>
            </ol>
            <div className="e2e-actions">
              <button className="btn" onClick={() => dialogRef.current?.close()}>Close</button>
              <button className="btn primary" onClick={startPairing}>Pair</button>
            </div>
          </>
        )}
      </dialog>

      <style>{`
        .e2e-badge {
          display: flex; align-items: center; gap: 5px; white-space: nowrap;
          background: var(--bg3); border: 1px solid var(--border); border-radius: 20px;
          color: var(--muted); font: inherit; font-size: 11.5px; padding: 4px 10px; cursor: pointer;
        }
        .e2e-badge:hover { color: var(--text); }
        .e2e-badge.on { color: var(--green); }
        .e2e-badge.wait { color: var(--amber); }
        .e2e-badge.bad { color: var(--red); border-color: var(--red); }
        .e2e-dialog {
          margin: auto; width: min(420px, calc(100vw - 32px)); padding: 22px;
          background: var(--bg2); color: var(--text); border: 1px solid var(--border);
          border-radius: 14px; box-shadow: var(--shadow); font-size: 13.5px; line-height: 1.55;
        }
        .e2e-dialog::backdrop { background: rgba(0, 0, 0, 0.6); }
        .e2e-dialog h2 { font-size: 16px; margin-bottom: 10px; }
        .e2e-dialog p { margin-bottom: 12px; }
        .e2e-dialog ol { margin: 0 0 14px 20px; }
        .e2e-dialog li { margin-bottom: 5px; }
        .e2e-bad { color: var(--red); }
        .e2e-code {
          font-size: 34px; font-weight: 700; letter-spacing: 4px; text-align: center;
          font-variant-numeric: tabular-nums; background: var(--bg3); border-radius: 10px;
          padding: 12px; margin-bottom: 12px;
        }
        .e2e-actions { display: flex; justify-content: flex-end; gap: 10px; }
      `}</style>
    </>
  );
}
