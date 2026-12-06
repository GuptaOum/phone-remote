import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useDevice } from '../context/DeviceContext';
import { uploadSealed } from '../e2e/upload';
import { useVault } from '../e2e/useVault';
import { isLockedName, plainSize } from '../e2e/vault';
import { VaultPanel } from '../components/VaultPanel';
import { NoPhone } from '../components/NoPhone';
import { Empty, formatBytes, toast } from '../components/ui';
import {
  Smartphone, Upload, Folder, Download, Trash2, ArrowUp, ArrowDown, ChevronRight, RefreshCw, Search, FileText,
  Image as ImageIcon, Music, Video, FileArchive, Lock, Loader2,
} from 'lucide-react';

const PHONE_ROOT = '/storage/emulated/0';
const SHORTCUTS = [
  ['Download', `${PHONE_ROOT}/Download`],
  ['Camera', `${PHONE_ROOT}/DCIM/Camera`],
  ['Pictures', `${PHONE_ROOT}/Pictures`],
  ['Documents', `${PHONE_ROOT}/Documents`],
];

const shortPath = (path) => path.replace(PHONE_ROOT, '').replace(/^\//, '') || 'the phone';

function confinePhonePath(path) {
  let raw = (path || PHONE_ROOT).replace(/\\/g, '/').replace(/\/+/g, '/').trim();
  if (!raw.startsWith('/')) raw = '/' + raw;
  const parts = [];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  const abs = '/' + parts.join('/');
  return abs === PHONE_ROOT || abs.startsWith(PHONE_ROOT + '/') ? abs : PHONE_ROOT;
}

function joinPhonePath(base, name) {
  const safeBase = confinePhonePath(base).replace(/\/$/, '');
  const safeName = (name || 'file').replace(/[\\/]/g, '_').trim() || 'file';
  return safeBase + '/' + safeName;
}

function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Today, ${time}`;
  const year = d.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short', year })}, ${time}`;
}

function getFileIcon(name, isDir) {
  if (isDir) return <Folder size={18} />;
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) {
    return <ImageIcon size={18} />;
  }
  if (['mp4', 'mkv', 'avi', 'mov', 'webm', '3gp'].includes(ext)) {
    return <Video size={18} />;
  }
  if (['mp3', 'wav', 'aac', 'flac', 'ogg', 'm4a'].includes(ext)) {
    return <Music size={18} />;
  }
  if (['zip', 'rar', '7z', 'tar', 'gz', 'apk'].includes(ext)) {
    return <FileArchive size={18} />;
  }
  return <FileText size={18} />;
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export default function FilesPage() {
  const { token, api } = useAuth();
  const { selectedDeviceId, phoneOnline, sendRaw, addListener, e2e } = useDevice();

  // 'phone' = the phone's files, 'storage' = encrypted files kept on the server
  const [activeTab, setActiveTab] = useState(() =>
    ['storage', 'pc-cloud'].includes(sessionStorage.getItem('pr_files_tab')) ? 'storage' : 'phone');
  const [search, setSearch] = useState('');
  const [dragging, setDragging] = useState(false);

  // The phone
  const [phonePath, setPhonePath] = useState(() => confinePhonePath(sessionStorage.getItem('pr_phone_path')));
  const [phoneFiles, setPhoneFiles] = useState([]);
  const [loadingPhone, setLoadingPhone] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState(null); // { id, name, percent }

  const [transfers, setTransfers] = useState([]); // Array of { id, name, size, dest, progress, status, error, timestamp }
  const fileInputRef = useRef(null);

  // Server storage
  const [pcPath, setPcPath] = useState('');
  const [pcFiles, setPcFiles] = useState([]);
  const [loadingPc, setLoadingPc] = useState(false);
  const [pcUploading, setPcUploading] = useState(false);
  const [quota, setQuota] = useState(null); // { used, quota } in bytes
  const [pcBusy, setPcBusy] = useState(''); // path being downloaded or encrypted
  const storage = useVault(activeTab === 'storage');
  const vault = storage.vault;

  const activeDownloadsRef = useRef(new Map());
  const phonePathRef = useRef(phonePath);
  phonePathRef.current = phonePath;

  // Save active tab
  const handleTabChange = (tab) => {
    setActiveTab(tab);
    setSearch('');
    sessionStorage.setItem('pr_files_tab', tab);
  };

  // ── Phone File System Operations ──────────────────────────────────────────

  const requestPhoneFiles = useCallback((path) => {
    if (!selectedDeviceId || !phoneOnline) return;
    const safe = confinePhonePath(path);
    setLoadingPhone(true);
    const id = Math.random().toString(36).slice(2);
    sendRaw({ type: 'pf_list', path: safe, id });
  }, [selectedDeviceId, phoneOnline, sendRaw]);

  // Request phone files when tab becomes the phone's or path changes
  useEffect(() => {
    if (activeTab === 'phone') {
      requestPhoneFiles(phonePath);
    }
  }, [activeTab, phonePath, requestPhoneFiles]);

  const handlePhoneNavigate = (newPath) => {
    const safe = confinePhonePath(newPath);
    if (safe !== phonePath) setPhoneFiles([]);
    setSearch('');
    setPhonePath(safe);
    sessionStorage.setItem('pr_phone_path', safe);
    requestPhoneFiles(safe);
  };

  const handlePhoneDownload = (entry) => {
    const id = Math.random().toString(36).slice(2);
    activeDownloadsRef.current.set(id, { name: entry.name, parts: [], total: 1 });
    setDownloadProgress({ id, name: entry.name, percent: 0 });
    sendRaw({ type: 'pf_download', path: entry.path, id });
  };

  const handlePhoneDelete = (entry) => {
    if (!window.confirm(`Delete "${entry.name}" from the phone?`)) return;
    const id = Math.random().toString(36).slice(2);
    sendRaw({ type: 'pf_delete', path: entry.path, id });
  };

  // WebSocket message listener for phone file responses
  useEffect(() => {
    return addListener((msg) => {
      switch (msg.type) {
        case 'phone_connected':
          if (activeTab === 'phone') {
            requestPhoneFiles(phonePath);
          }
          break;

        case 'device_offline':
          if (msg.deviceId && msg.deviceId !== selectedDeviceId) break;
        // falls through
        case 'phone_disconnected':
        case '_ws_closed':
          setLoadingPhone(false);
          setPhoneFiles([]);
          setDownloadProgress(null);
          activeDownloadsRef.current.clear();
          break;

        case 'pf_list_result':
          if (msg.path === phonePath || msg.path === confinePhonePath(phonePath)) {
            setPhoneFiles(msg.entries || []);
            setLoadingPhone(false);
          }
          break;

        case 'pf_delete_ok':
          requestPhoneFiles(phonePath);
          break;

        case 'pf_chunk': {
          const dl = activeDownloadsRef.current.get(msg.id);
          if (dl) {
            dl.parts[msg.index] = msg.bytes || Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0));
            dl.total = msg.total || 1;
            const pct = Math.round(((msg.index + 1) / dl.total) * 100);
            setDownloadProgress({ id: msg.id, name: dl.name, percent: pct });

            if (msg.done) {
              // A lost piece would save a broken file without saying so.
              for (let i = 0; i < dl.total; i++) {
                if (dl.parts[i]) continue;
                activeDownloadsRef.current.delete(msg.id);
                setDownloadProgress(null);
                toast(`Part of "${dl.name}" was lost on the way. Download it again.`);
                return;
              }
              const totalLen = dl.parts.reduce((sum, p) => sum + (p ? p.length : 0), 0);
              const bytes = new Uint8Array(totalLen);
              let offset = 0;
              for (const p of dl.parts) {
                if (p) {
                  bytes.set(p, offset);
                  offset += p.length;
                }
              }
              const blob = new Blob([bytes]);
              saveBlob(blob, dl.name);

              activeDownloadsRef.current.delete(msg.id);
              setDownloadProgress(null);
            }
          }
          break;
        }

        case 'pf_error':
          if (String(msg.id).startsWith('up-')) break; // the transfer list shows it
          setLoadingPhone(false);
          if (activeDownloadsRef.current.has(msg.id)) {
            activeDownloadsRef.current.delete(msg.id);
            setDownloadProgress(null);
          }
          toast(`The phone says: ${msg.error || 'Operation failed'}`);
          break;

        default:
          break;
      }
    });
  }, [addListener, phonePath, activeTab, requestPhoneFiles, selectedDeviceId]);

  // Leaving the page: stop the phone from streaming downloads nobody will save.
  useEffect(() => {
    const downloads = activeDownloadsRef.current;
    return () => {
      for (const id of downloads.keys()) sendRaw({ type: 'pf_download_cancel', id });
      downloads.clear();
    };
  }, [sendRaw]);

  // ── Sending files to the phone ────────────────────────────────────────────

  const uploadFileToPhone = async (file, destDirectory) => {
    const destPath = joinPhonePath(destDirectory, file.name);
    const transferId = Math.random().toString(36).slice(2);

    const newTransfer = {
      id: transferId,
      name: file.name,
      size: file.size,
      dest: destPath,
      progress: 0,
      status: 'uploading',
      error: null,
      timestamp: Date.now(),
    };

    setTransfers((prev) => [newTransfer, ...prev]);

    const showProgress = (pct) => setTransfers((prev) =>
      prev.map((t) => (t.id === transferId ? { ...t, progress: pct } : t))
    );

    try {
      if (e2e.required) await uploadSealed({ file, path: destPath, send: sendRaw, addListener, onProgress: showProgress });
      else await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const url = `/api/phone-files/upload?deviceId=${encodeURIComponent(selectedDeviceId)}&path=${encodeURIComponent(destPath)}`;
        xhr.open('POST', url);
        // In a header, not the URL: nginx writes URLs to its access log.
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');

        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            showProgress(Math.round((e.loaded / e.total) * 100));
          }
        };

        xhr.onload = () => {
          let resJson = {};
          try {
            resJson = JSON.parse(xhr.responseText);
          } catch {}
          if (xhr.status === 200 && resJson.ok) {
            resolve(resJson);
          } else {
            reject(new Error(resJson.error || `HTTP ${xhr.status}`));
          }
        };

        xhr.onerror = () => reject(new Error('Network connection error'));
        xhr.send(file);
      });

      setTransfers((prev) =>
        prev.map((t) => (t.id === transferId ? { ...t, progress: 100, status: 'completed' } : t))
      );

      // Still looking at that folder? Show the new file.
      if (phonePathRef.current === destDirectory) requestPhoneFiles(destDirectory);
    } catch (err) {
      setTransfers((prev) =>
        prev.map((t) =>
          t.id === transferId ? { ...t, status: 'failed', error: err.message } : t
        )
      );
    }
  };

  // Android keeps the top of its storage tidy: files sent from there go to Download.
  const uploadDir = phonePath === PHONE_ROOT ? `${PHONE_ROOT}/Download` : phonePath;
  const sendToPhone = (files) => {
    for (const file of files) uploadFileToPhone(file, uploadDir);
  };

  const clearCompletedTransfers = () => {
    setTransfers((prev) => prev.filter((t) => t.status === 'uploading'));
  };

  // ── Server storage ────────────────────────────────────────────────────────

  const fetchPcFiles = useCallback(async (path = '') => {
    setLoadingPc(true);
    try {
      const res = await api(`/api/files?path=${encodeURIComponent(path)}`);
      const data = await res.json();
      // `title` is the real name; the server only knows the encrypted one.
      setPcFiles(await Promise.all((data.entries || []).map(async (e) => {
        if (!isLockedName(e.name)) return { ...e, title: e.name, locked: false };
        const title = await vault?.openName(e.name).catch(() => null);
        return { ...e, locked: true, readable: !!title, title: title || 'Encrypted file', size: plainSize(e.size) };
      })));
      setPcPath(data.path || path);
    } catch (e) {
      console.error('Failed to load PC files:', e);
    } finally {
      setLoadingPc(false);
    }
  }, [api, vault]);

  const fetchQuota = useCallback(async () => {
    try {
      const res = await api('/api/files/quota');
      if (res.ok) setQuota(await res.json());
    } catch (e) {
      console.error('Failed to load storage quota:', e);
    }
  }, [api]);

  useEffect(() => {
    if (activeTab === 'storage') {
      fetchPcFiles(pcPath);
      fetchQuota();
    }
  }, [activeTab, pcPath, fetchPcFiles, fetchQuota]);

  /** Encrypts a file here, then stores it. The server gets neither its contents nor its name. */
  const storeEncrypted = async (blob, name, dir) => {
    const locked = await vault.lockName(name);
    const formData = new FormData();
    formData.append('files', await vault.lockFile(blob, locked), locked);
    const res = await fetch(`/api/files/upload?path=${encodeURIComponent(dir)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });
    if (!res.ok) {
      // The server explains quota and disk refusals; show that, not a bare "failed".
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || 'Upload failed');
    }
  };

  const fetchPcFile = async (entry) => {
    const res = await api(`/api/files/download?path=${encodeURIComponent(entry.path)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!entry.locked) return res.blob();
    return vault.openFile(res.body, entry.name).catch(() => {
      throw new Error('This file was damaged or changed on the server.');
    });
  };

  const storeFiles = async (files) => {
    if (files.length === 0 || !vault) return;
    setPcUploading(true);
    try {
      for (const file of files) await storeEncrypted(file, file.name, pcPath);
    } catch (err) {
      toast(`Upload error: ${err.message}`);
    } finally {
      fetchPcFiles(pcPath);
      fetchQuota();
      setPcUploading(false);
    }
  };

  const handlePcDownload = async (entry) => {
    if (pcBusy || (entry.locked && !entry.readable)) return;
    setPcBusy(entry.path);
    try {
      saveBlob(await fetchPcFile(entry), entry.title);
    } catch (err) {
      toast(`Download error: ${err.message}`);
    } finally {
      setPcBusy('');
    }
  };

  /** For files stored before encryption: store an encrypted copy, then delete the plain one. */
  const handlePcEncrypt = async (entry) => {
    if (pcBusy || !vault) return;
    setPcBusy(entry.path);
    try {
      // A newer, encrypted file may have the same name: ask the server, not this
      // page, which may be out of date.
      const locked = await vault.lockName(entry.name);
      const list = await api(`/api/files?path=${encodeURIComponent(pcPath)}`);
      if (!list.ok) throw new Error(`HTTP ${list.status}`);
      if ((await list.json()).entries.some((e) => e.name === locked)) {
        throw new Error(`there is already an encrypted file called "${entry.name}". Delete the one you do not want first.`);
      }
      await storeEncrypted(await fetchPcFile(entry), entry.name, pcPath);
      const gone = await api(`/api/files?path=${encodeURIComponent(entry.path)}`, { method: 'DELETE' });
      if (!gone.ok) throw new Error('the encrypted copy is saved, but the old file could not be deleted. Delete it yourself.');
    } catch (err) {
      toast(`Could not encrypt it: ${err.message}`);
    } finally {
      setPcBusy('');
      fetchPcFiles(pcPath);
      fetchQuota();
    }
  };

  const handlePcDelete = async ({ path: filePath, title }) => {
    if (!window.confirm(`Delete "${title}" from your server storage?`)) return;
    try {
      await api(`/api/files?path=${encodeURIComponent(filePath)}`, { method: 'DELETE' });
      fetchPcFiles(pcPath);
      fetchQuota();
    } catch (err) {
      toast(`Delete error: ${err.message}`);
    }
  };

  // ── Dropping files anywhere on the page ───────────────────────────────────

  const onPhone = activeTab === 'phone';
  const canUpload = onPhone ? !!selectedDeviceId && phoneOnline : !!vault && !pcUploading;
  const upload = onPhone ? sendToPhone : storeFiles;
  const isFileDrag = (e) => e.dataTransfer.types.includes('Files');

  const dropHandlers = {
    onDragOver: (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      setDragging(true);
    },
    onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false); },
    onDrop: (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      setDragging(false);
      if (canUpload) upload([...e.dataTransfer.files]);
      else toast(onPhone ? 'The phone is offline.' : 'Enter your storage password first.');
    },
  };

  const uploadButton = (label) => (
    <>
      <button className="btn primary" disabled={!canUpload} onClick={() => fileInputRef.current?.click()}>
        <Upload size={15} /> {label}
      </button>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          upload([...e.target.files]);
          e.target.value = ''; // so the same file can be chosen again
        }}
      />
    </>
  );
  const searchBox = (
    <div className="search">
      <Search size={14} />
      <input className="input" type="search" aria-label="Search this folder" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
    </div>
  );
  const iconButton = (Icon, title, onClick, { danger = false, disabled = false, spin = false } = {}) => (
    <button className={`btn ghost icon ${danger ? 'danger' : ''}`} title={title} aria-label={title} onClick={onClick} disabled={disabled}>
      <Icon size={16} className={spin ? 'spin' : ''} />
    </button>
  );

  const needsPassword = storage.status !== 'open' && storage.status !== 'loading';
  const storageTable = (
    <FileTable
      entries={pcFiles}
      search={search}
      empty="Nothing here yet. Drop files here to keep an encrypted copy."
      onOpen={(e) => fetchPcFiles(e.path)}
      onDownload={handlePcDownload}
      actions={(e) => (
        <>
          {e.type !== 'dir' && !e.locked && vault && iconButton(Lock, 'Encrypt this file', () => handlePcEncrypt(e), { disabled: !!pcBusy })}
          {e.type !== 'dir' && iconButton(
            pcBusy === e.path ? Loader2 : Download,
            pcBusy === e.path ? 'Working…' : 'Download',
            () => handlePcDownload(e),
            { disabled: !!pcBusy || (e.locked && !e.readable), spin: pcBusy === e.path },
          )}
          {iconButton(Trash2, 'Delete', () => handlePcDelete(e), { danger: true })}
        </>
      )}
    />
  );

  const phoneSegments = phonePath.replace(PHONE_ROOT, '').split('/').filter(Boolean);
  const pcSegments = pcPath.split('/').filter(Boolean);
  const sending = transfers.filter((t) => t.status === 'uploading').length;

  return (
    <div className="files" {...dropHandlers}>
      <div className="files-head">
        <div className="tabs">
          <button className={onPhone ? 'active' : ''} aria-pressed={onPhone} onClick={() => handleTabChange('phone')}>Phone</button>
          <button className={onPhone ? '' : 'active'} aria-pressed={!onPhone} onClick={() => handleTabChange('storage')}>Server storage</button>
          {!onPhone && (
            <div className="storage-bar">
              {storage.status === 'open' && <VaultPanel vault={storage} />}
              {quota?.quota > 0 && (
                <div className="quota">
                  <div className={`bar ${quota.used / quota.quota >= 0.9 ? 'full' : ''}`}>
                    <i style={{ width: `${Math.min(100, (quota.used / quota.quota) * 100)}%` }} />
                  </div>
                  {formatBytes(quota.used)} of {formatBytes(quota.quota)} used
                </div>
              )}
            </div>
          )}
        </div>

        {onPhone && selectedDeviceId && (
          <>
            <div className="toolbar">
              <Crumbs
                root="Phone"
                segments={phoneSegments}
                onGo={(n) => handlePhoneNavigate([PHONE_ROOT, ...phoneSegments.slice(0, n)].join('/'))}
              />
              {searchBox}
              {iconButton(RefreshCw, 'Refresh', () => requestPhoneFiles(phonePath), { disabled: loadingPhone || !phoneOnline, spin: loadingPhone })}
              {uploadButton(phonePath === PHONE_ROOT ? 'Send to Download' : 'Send here')}
            </div>
            <div className="shortcuts">
              {SHORTCUTS.map(([label, path]) => (
                <button key={path} className={`chip ${phonePath === path ? 'active' : ''}`} disabled={!phoneOnline} onClick={() => handlePhoneNavigate(path)}>{label}</button>
              ))}
            </div>
          </>
        )}

        {!onPhone && (!needsPassword || pcPath) && (
          <div className="toolbar">
            <Crumbs root="All files" segments={pcSegments} onGo={(n) => fetchPcFiles(pcSegments.slice(0, n).join('/'))} />
            {searchBox}
            {iconButton(RefreshCw, 'Refresh', () => fetchPcFiles(pcPath), { disabled: loadingPc, spin: loadingPc })}
            {uploadButton(pcUploading ? 'Uploading…' : 'Upload')}
          </div>
        )}
      </div>

      {onPhone ? (
        <div className="files-list">
          {!selectedDeviceId ? <NoPhone />
            : !phoneOnline ? <Empty icon={Smartphone} title="The phone is offline">Open the app on the phone to connect it.</Empty>
            : loadingPhone && phoneFiles.length === 0 ? <Empty>Loading…</Empty>
            : (
              <FileTable
                entries={phoneFiles}
                search={search}
                empty="This folder is empty. Drop files here to send them to the phone."
                onOpen={(e) => handlePhoneNavigate(e.path)}
                onDownload={handlePhoneDownload}
                actions={(e) => (
                  <>
                    {e.type !== 'dir' && iconButton(Download, 'Save to this computer', () => handlePhoneDownload(e))}
                    {iconButton(Trash2, 'Delete', () => handlePhoneDelete(e), { danger: true })}
                  </>
                )}
              />
            )}
        </div>
      ) : (
        <div className="files-list">
          {storage.status !== 'open' && <VaultPanel vault={storage} />}
          {(loadingPc || storage.status === 'loading') && pcFiles.length === 0 ? <Empty>Loading…</Empty>
            : !needsPassword || pcPath ? storageTable
            : pcFiles.length > 0 && (
              <details className="locked">
                <summary>{pcFiles.length === 1 ? '1 item' : `${pcFiles.length} items`} in storage</summary>
                {storageTable}
              </details>
            )}
        </div>
      )}

      {dragging && <div className="drop">{onPhone ? `Drop to send to ${shortPath(uploadDir)}` : 'Drop to encrypt and upload'}</div>}

      {(downloadProgress || transfers.length > 0) && (
        <div className="transfers" role="status">
          <header>
            {sending || downloadProgress ? 'Transferring' : 'Transfers'}
            {transfers.length > sending
              ? <button className="btn ghost" onClick={clearCompletedTransfers}>Clear</button>
              : <span style={{ height: 34 }} />}
          </header>
          <ul>
            {downloadProgress && (
              <li>
                <div><b>{downloadProgress.name}</b><small>{downloadProgress.percent}%</small></div>
                <div className="bar"><i style={{ width: `${downloadProgress.percent}%` }} /></div>
                <small>From the phone</small>
              </li>
            )}
            {transfers.map((t) => (
              <li key={t.id}>
                <div><b title={t.name}>{t.name}</b><small>{t.status === 'uploading' ? `${t.progress}%` : formatBytes(t.size)}</small></div>
                {t.status === 'uploading' && <div className="bar"><i style={{ width: `${t.progress}%` }} /></div>}
                {t.status === 'failed'
                  ? <small className="bad">Failed: {t.error}</small>
                  : <small>{t.status === 'completed' ? 'Saved in' : 'To'} {shortPath(t.dest.slice(0, t.dest.lastIndexOf('/')))}</small>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** "Phone › DCIM › Camera": every part goes there. */
function Crumbs({ root, segments, onGo }) {
  return (
    <div className="crumbs">
      {[root, ...segments].map((name, i) => (
        <React.Fragment key={i}>
          {i > 0 && <ChevronRight size={14} />}
          <button onClick={() => onGo(i)}>{name}</button>
        </React.Fragment>
      ))}
    </div>
  );
}

function FileTable({ entries, search, empty, onOpen, onDownload, actions }) {
  const [sort, setSort] = useState({ by: 'name', dir: 1 });
  const nameOf = (e) => e.title || e.name;
  const shown = entries
    .filter((e) => nameOf(e).toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      if (sort.by === 'name') return nameOf(a).localeCompare(nameOf(b)) * sort.dir;
      return ((a[sort.by] || 0) - (b[sort.by] || 0)) * sort.dir;
    });
  if (shown.length === 0) return <Empty icon={Folder}>{search ? 'Nothing matches your search.' : empty}</Empty>;

  const header = (by, label, cls) => (
    <th className={cls} aria-sort={sort.by === by ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}>
      <button onClick={() => setSort((s) => ({ by, dir: s.by === by ? -s.dir : 1 }))}>
        {label}{sort.by === by && (sort.dir === 1 ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
      </button>
    </th>
  );
  return (
    <table>
      <thead>
        <tr>
          {header('name', 'Name', '')}
          {header('size', 'Size', 'c-size')}
          {header('modified', 'Changed', 'c-date')}
          <th className="c-act" aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {shown.map((e) => {
          const isDir = e.type === 'dir';
          return (
            <tr key={e.path} onDoubleClick={() => { if (!isDir) onDownload(e); }}>
              <td className="c-name">
                <div className={isDir ? 'dir' : ''}>
                  {getFileIcon(nameOf(e), isDir)}
                  {isDir ? <button onClick={() => onOpen(e)}>{nameOf(e)}</button> : <span title={nameOf(e)}>{nameOf(e)}</span>}
                  {!isDir && e.locked === false && <small>Not encrypted</small>}
                </div>
              </td>
              <td className="c-size">{isDir ? '' : formatBytes(e.size)}</td>
              <td className="c-date">{formatDate(e.modified)}</td>
              <td className="c-act" onDoubleClick={(ev) => ev.stopPropagation()}>{actions(e)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
