import React, { useEffect, useId, useRef } from 'react';
import { Lock, LockOpen, ShieldAlert } from 'lucide-react';
import { useDevice } from '../context/DeviceContext';

const FAILED = {
  wrong_key: 'The device that answered is not the phone you paired with. Nothing was sent. If you reinstalled the app, remove this pairing and pair again. Otherwise, do not continue.',
  unknown_browser: 'The phone has not approved this browser. If it is still asking for the code, type it there. Otherwise remove this pairing and pair again.',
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
  rejected: 'The phone did not accept: pairing was cancelled there, or the code typed was wrong.',
  confirm_mismatch: 'The phone’s code was typed wrong three times, so nothing was paired. If it was typed exactly as shown, someone may be intercepting the connection.',
  busy: 'The phone is already pairing with another browser. Start again on the phone.',
  offline: 'This page is not connected. Try again in a moment.',
  no_key: FAILED.no_key,
};

const OPEN_PAIRING = 'open-pairing';

/** Shown on every page while the phone refuses this browser: nothing gets through. */
export function NotPairedNotice() {
  const { notApproved, unpair } = useDevice();
  if (!notApproved) return null;
  const again = async () => {
    if (!window.confirm('Remove the old pairing and pair again?')) return;
    await unpair();
    window.dispatchEvent(new Event(OPEN_PAIRING));
  };
  return (
    <div className="notice" role="alert">
      <ShieldAlert size={18} />
      <span>Your phone is online, but it does not recognise this browser, so nothing is being sent to it.</span>
      <button className="btn primary" onClick={again}>Pair again</button>
    </div>
  );
}

/** Stands where a phone page would be until this browser is paired. */
export function PairFirst() {
  return (
    <div className="pair-first">
      <Lock size={32} strokeWidth={1.5} />
      <h2>Pair this browser first</h2>
      <p>To use your phone here, type a code from this screen into the app. You only do it once.</p>
      <button className="btn primary" onClick={() => window.dispatchEvent(new Event(OPEN_PAIRING))}>Pair with phone</button>
    </div>
  );
}

/** A page that talks to the phone. */
export function PhoneOnly({ children }) {
  const { selectedDeviceId, paired, needsPairing } = useDevice();
  if (needsPairing) return <PairFirst />;
  return !selectedDeviceId || paired ? children : null;
}

/** Is the line to this phone encrypted? Click it to pair. */
export function EncryptionBadge() {
  const { selectedDeviceId, e2e, phoneInfo, startPairing, confirmPairing, cancelPairing, unpair } = useDevice();
  const dialogRef = useRef(null);
  const titleId = useId();
  const { status, required, reason, pairing } = e2e;

  // The banner on the page opens this dialog too.
  useEffect(() => {
    const open = () => { if (!dialogRef.current?.open) dialogRef.current?.showModal(); };
    window.addEventListener(OPEN_PAIRING, open);
    return () => window.removeEventListener(OPEN_PAIRING, open);
  }, []);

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
    : { cls: 'off', Icon: LockOpen, label: 'Not paired' };

  const removePairing = async () => {
    if (!window.confirm('Remove this pairing? You cannot use the phone from this browser until you pair again.')) return;
    if (await unpair()) return;
    // The phone could not be told, so it would keep trusting this browser.
    if (window.confirm('The phone is not connected, so it cannot be told to forget this browser. Remove it from this browser only? The phone keeps trusting this browser until you also remove it in the app.')) {
      unpair({ force: true });
    }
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
            <p>Type this code into your phone:</p>
            <div className="e2e-code" aria-live="polite">{pairing.code.slice(0, 3)} {pairing.code.slice(3)}</div>
            <form onSubmit={(e) => {
              e.preventDefault();
              const field = e.currentTarget.elements.confirm;
              confirmPairing(field.value).then((ok) => { if (!ok) field.select(); });
            }}>
              <label htmlFor={`${titleId}-confirm`}>Then type the code the phone shows:</label>
              <input id={`${titleId}-confirm`} name="confirm" className="e2e-code-input" inputMode="numeric"
                autoComplete="off" maxLength={7} required />
              {pairing.wrong && <p className="bad" role="alert">That is not the phone’s code. Check the phone and type it again.</p>}
              <p>If the phone refuses a correctly typed code, or shows no code, someone may be intercepting the connection.</p>
              <div className="actions">
                <button type="button" className="btn" onClick={cancelPairing}>Cancel</button>
                <button type="submit" className="btn primary">Finish</button>
              </div>
            </form>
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
              : 'Pair this browser with your phone to use it here. After that the server cannot read what they send each other.'}</p>
            <ol>
              <li>Open the app on your phone and tap the <strong>lock</strong> at the top.</li>
              <li>Tap <strong>Pair a browser</strong> there, then <strong>Pair</strong> here.</li>
              <li>Type the code shown here into the phone.</li>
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
