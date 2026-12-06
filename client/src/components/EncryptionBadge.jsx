import React, { useEffect, useId, useRef } from 'react';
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

/** Is the line to this phone encrypted? Click it to pair. */
export function EncryptionBadge() {
  const { selectedDeviceId, e2e, phoneInfo, startPairing, confirmPairing, cancelPairing, unpair } = useDevice();
  const dialogRef = useRef(null);
  const titleId = useId();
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
        <look.Icon size={16} />
        <span>{look.label}</span>
      </button>

      <dialog ref={dialogRef} aria-labelledby={titleId}>
        <h2 id={titleId}>End-to-end encryption</h2>

        {required ? (
          <>
            <p className={status === 'failed' ? 'bad' : ''} role="status">
              {status === 'on'
                ? `What this browser and your phone send each other, and your phone’s location, can be read only by the two of them.${phoneInfo.privateMode ? '' : ' To also block AI agents and a hacked server, turn on Private mode in the app.'}`
                : status === 'failed' ? (FAILED[reason] || FAILED.no_answer) : 'Waiting for the phone…'}
            </p>
            <div className="actions">
              <button className="btn danger" onClick={removePairing}>Remove pairing</button>
              <button className="btn" onClick={() => dialogRef.current?.close()}>Close</button>
            </div>
          </>
        ) : pairing?.step === 'compare' ? (
          <>
            <p>Check that your phone shows this same code:</p>
            <div className="e2e-code" aria-live="polite">{pairing.code.slice(0, 3)} {pairing.code.slice(3)}</div>
            <p>If it matches, tap “They match” on the phone <strong>and</strong> here. If it does not, someone may be intercepting the connection.</p>
            <div className="actions">
              <button className="btn" onClick={cancelPairing}>It’s different</button>
              <button className="btn primary" onClick={confirmPairing}>They match</button>
            </div>
          </>
        ) : pairing?.step === 'waiting' ? (
          <>
            <p role="status">Waiting for the phone…</p>
            <div className="actions"><button className="btn" onClick={cancelPairing}>Cancel</button></div>
          </>
        ) : (
          <>
            {pairing?.step === 'error' && <p className="bad" role="alert">{PAIR_FAILED[pairing.reason] || 'Pairing failed. Try again.'}</p>}
            <p>{phoneInfo.privateMode
              ? 'This phone is in Private mode: it only talks to browsers it is paired with.'
              : 'Right now the server can read what passes between this browser and your phone. Pair them so that it can’t.'}</p>
            <ol>
              <li>Open the app on your phone and tap the <strong>lock</strong> at the top.</li>
              <li>Tap <strong>Pair a browser</strong> there, then <strong>Pair</strong> here.</li>
              <li>Check that both show the same code.</li>
            </ol>
            <div className="actions">
              <button className="btn" onClick={() => dialogRef.current?.close()}>Close</button>
              <button className="btn primary" onClick={startPairing}>Pair</button>
            </div>
          </>
        )}
      </dialog>
    </>
  );
}
