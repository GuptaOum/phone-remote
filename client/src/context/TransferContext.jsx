// File transfers with the selected phone. They live above the pages, so moving
// to another page does not stop them.
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useDevice } from './DeviceContext';
import { uploadSealed } from '../e2e/upload';
import { downloadFile, retrying } from '../e2e/transfer';
import { randomId } from '../e2e/crypto';
import { TransferList, unfinished } from '../components/TransferList';
import { saveBlob } from '../lib/saveBlob';

const TransferContext = createContext(null);

export function TransferProvider({ children }) {
  const { selectedDeviceId, phoneOnline, sendRaw, addListener } = useDevice();
  // { id, name, size, dest (uploads only), progress, status: running|waiting|completed|failed, error, cancel }
  const [transfers, setTransfers] = useState([]);
  const [arrived, setArrived] = useState(null); // { dest }: the last file that reached the phone
  const phoneOnlineRef = useRef(phoneOnline);
  phoneOnlineRef.current = phoneOnline;

  // Switching phones or signing out ends them: nothing may reach the wrong phone.
  const all = useRef(new AbortController());
  useEffect(() => {
    all.current = new AbortController();
    return () => {
      all.current.abort();
      setTransfers([]);
    };
  }, [selectedDeviceId]);

  /** One row in the list, tried again if the connection drops. */
  const run = useCallback(async (row, attempt, reached) => {
    const id = randomId();
    const patch = (changes) => setTransfers((prev) => prev.map((t) => (t.id === id ? { ...t, ...changes } : t)));
    const stop = new AbortController(); // the row's Cancel button
    const signal = AbortSignal.any([all.current.signal, stop.signal]);
    const cancel = () => {
      stop.abort();
      setTransfers((prev) => prev.filter((t) => t.id !== id));
    };
    setTransfers((prev) => [{ ...row, id, progress: 0, status: 'running', error: null, cancel }, ...prev]);
    try {
      await retrying(() => {
        patch({ status: 'running' });
        return attempt((progress) => patch({ progress }), signal);
      }, { isOnline: () => phoneOnlineRef.current, onWaiting: () => patch({ status: 'waiting' }), signal, reached });
      patch({ status: 'completed', progress: 100 });
      return true;
    } catch (err) {
      patch({ status: 'failed', error: err.message });
      return false;
    }
  }, []);

  /** Phone to this computer. */
  const download = useCallback((entry) => {
    const parts = []; // kept between tries, so a retry carries on where it stopped
    return run({ name: entry.name, size: entry.size }, async (onProgress, signal) => {
      saveBlob(await downloadFile({ path: entry.path, parts, send: sendRaw, addListener, onProgress, signal }), entry.name);
    }, () => parts.length);
  }, [run, sendRaw, addListener]);

  /** This computer to the phone. */
  const upload = useCallback(async (file, dest) => {
    const sent = await run({ name: file.name, size: file.size, dest }, (onProgress, signal) =>
      uploadSealed({ file, path: dest, send: sendRaw, addListener, onProgress, signal }));
    if (sent) setArrived({ dest });
  }, [run, sendRaw, addListener]);

  const clear = useCallback(() => setTransfers((prev) => prev.filter(unfinished)), []);

  return (
    <TransferContext.Provider value={{ download, upload, arrived }}>
      {children}
      <TransferList transfers={transfers} onClear={clear} />
    </TransferContext.Provider>
  );
}

export const useTransfers = () => useContext(TransferContext);
