import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useDevice } from '../context/DeviceContext';
import { PairFirst } from '../components/EncryptionBadge';
import { uploadSealed } from '../e2e/upload';
import { useVault } from '../e2e/useVault';
import { isLockedName, plainSize } from '../e2e/vault';
import { FolderTree } from '../components/FolderTree';
import { VaultPanel } from '../components/VaultPanel';
import { NoPhone } from '../components/NoPhone';
import { FileBrowser, FileDetails, FileSkeleton, Crumbs, arrange, canPreview, hiddenCount } from '../components/FileBrowser';
import { Empty, formatBytes, toast } from '../components/ui';
import { Thumbs, thumbnail } from '../lib/thumbs';
import {
  Smartphone, Upload, Download, Trash2, RefreshCw, Search, Lock, Loader2, LayoutGrid, List, FolderOpen,
  Camera, Image as ImageIcon, FileText, ArrowDownToLine, ArrowLeft, Film, Music, PanelLeftClose, PanelLeftOpen,
} from 'lucide-react';

const PHONE_ROOT = '/storage/emulated/0';
const QUICK = [
  ['Downloads', ArrowDownToLine, `${PHONE_ROOT}/Download`],
  ['Camera photos', Camera, `${PHONE_ROOT}/DCIM/Camera`],
  ['Pictures', ImageIcon, `${PHONE_ROOT}/Pictures`],
  ['Videos', Film, `${PHONE_ROOT}/Movies`],
  ['Music', Music, `${PHONE_ROOT}/Music`],
  ['Documents', FileText, `${PHONE_ROOT}/Documents`],
];

/** Like useState, remembered in this browser. */
function useSaved(key, first) {
  const [value, setValue] = useState(() => localStorage.getItem(key) || first);
  return [value, (v) => { localStorage.setItem(key, v); setValue(v); }];
}

const shortPath = (path) => path.replace(PHONE_ROOT, '').replace(/^\//, '') || 'the phone';

const parentOf = (path) => confinePhonePath(path.slice(0, path.lastIndexOf('/')));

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
  const { selectedDeviceId, phoneOnline, notApproved, needsPairing, paired, sendRaw, addListener, e2e } = useDevice();

  // 'phone' = the phone's files, 'storage' = encrypted files kept on the server
  const [activeTab, setActiveTab] = useState(() =>
    ['storage', 'pc-cloud'].includes(sessionStorage.getItem('pr_files_tab')) ? 'storage' : 'phone');
  const [search, setSearch] = useState('');
  const [dragging, setDragging] = useState(false);
  const [view, setView] = useSaved('pr_files_view', 'grid');
  const [sort, setSort] = useSaved('pr_files_sort', 'modified');
  const [panel, setPanel] = useSaved('pr_files_panel', 'hide'); // the folder tree
  const [showHidden, setShowHidden] = useState(false);
  const [selected, setSelected] = useState(null); // path of the entry in the details panel
  const [preview, setPreview] = useState(null); // its picture
  const closeDetails = useCallback(() => setSelected(null), []);

  // The phone
  const nav = useNavigate();
  const location = useLocation();
  const [phonePath, setPhonePath] = useState(() => confinePhonePath(location.state?.path || sessionStorage.getItem('pr_phone_path')));
  const [folders, setFolders] = useState({}); // path -> the names of the folders in it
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

  // Every folder is a step in the browser's history, so Back goes to the one before.
  // The path is kept in the history's state, not in the address: nginx logs addresses.
  const goTo = (tab, path, replace = false) => nav('/files', { replace, state: { tab, path } });
  const handleTabChange = (tab) => goTo(tab, phonePath);
  const handlePhoneNavigate = (path) => {
    const safe = confinePhonePath(path);
    if (safe === phonePath) requestPhoneFiles(safe);
    else goTo('phone', safe);
  };

  useEffect(() => {
    const to = location.state;
    if (!to?.path) {
      goTo(activeTab, phonePath, true);
      return;
    }
    setSearch('');
    setSelected(null);
    if (to.tab !== activeTab) {
      setActiveTab(to.tab);
      sessionStorage.setItem('pr_files_tab', to.tab);
    }
    if (to.path !== phonePath) {
      setPhoneFiles([]);
      setPhonePath(to.path);
      sessionStorage.setItem('pr_phone_path', to.path);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);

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

  // For the folder tree.
  const needFolders = useCallback((path) => {
    if (!selectedDeviceId || !phoneOnline) return;
    sendRaw({ type: 'pf_list', path, id: `tree-${Math.random().toString(36).slice(2)}` });
  }, [selectedDeviceId, phoneOnline, sendRaw]);

  useEffect(() => setFolders({}), [selectedDeviceId]);

  // Backspace: up one folder.
  useEffect(() => {
    if (activeTab !== 'phone' || phonePath === PHONE_ROOT) return undefined;
    const up = (e) => {
      if (e.key !== 'Backspace' || e.target.closest('input, select, textarea, dialog')) return;
      goTo('phone', parentOf(phonePath));
    };
    document.addEventListener('keydown', up);
    return () => document.removeEventListener('keydown', up);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, phonePath]);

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
          setFolders((f) => ({ ...f, [msg.path]: (msg.entries || []).filter((e) => e.type === 'dir').map((e) => e.name) }));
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
            if (!dl.show) setDownloadProgress({ id: msg.id, name: dl.name, percent: pct });

            if (msg.done) {
              // A lost piece would save a broken file without saying so.
              for (let i = 0; i < dl.total; i++) {
                if (dl.parts[i]) continue;
                activeDownloadsRef.current.delete(msg.id);
                if (dl.show) return;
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
              activeDownloadsRef.current.delete(msg.id);
              if (dl.show) {
                dl.show(blob);
              } else {
                saveBlob(blob, dl.name);
                setDownloadProgress(null);
              }
            }
          }
          break;
        }

        case 'pf_error':
          if (String(msg.id).startsWith('up-')) break; // the transfer list shows it
          if (String(msg.id).startsWith('tree-')) break; // a folder that cannot be opened
          if (String(msg.id).startsWith('look-')) { // no preview, then
            activeDownloadsRef.current.delete(msg.id);
            break;
          }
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

  const fetchPcFile = useCallback(async (entry) => {
    const res = await api(`/api/files/download?path=${encodeURIComponent(entry.path)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!entry.locked) return res.blob();
    return vault.openFile(res.body, entry.name).catch(() => {
      throw new Error('This file was damaged or changed on the server.');
    });
  }, [api, vault]);

  const openPcFolder = (path) => {
    setPcFiles([]);
    setSearch('');
    setSelected(null);
    fetchPcFiles(path);
  };

  // Made in this browser from the decrypted pictures, and forgotten when the storage is locked.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const thumbs = useMemo(() => new Thumbs(), [vault]);
  useEffect(() => () => {
    thumbs.clear();
    setSelected(null);
  }, [thumbs]);
  const loadThumb = useCallback(
    (entry) => thumbs.get(`${entry.path}|${entry.modified}`, () => fetchPcFile(entry)),
    [thumbs, fetchPcFile],
  );

  // The details panel's picture: fetched from the phone, or from the storage.
  const looking = (activeTab === 'phone' ? phoneFiles : pcFiles).find((e) => e.path === selected);
  const lookAt = looking && canPreview(looking) && (!looking.locked || looking.readable) ? looking : null;
  useEffect(() => {
    if (!lookAt) return undefined;
    let here = true;
    const downloads = activeDownloadsRef.current;
    const id = `look-${Math.random().toString(36).slice(2)}`;
    let url = null;
    if (activeTab === 'storage') {
      loadThumb(lookAt).then((u) => { if (here) setPreview(u); });
    } else {
      const show = (blob) => thumbnail(blob).then((u) => {
        if (here) setPreview(url = u);
        else URL.revokeObjectURL(u);
      }).catch(() => {});
      downloads.set(id, { name: lookAt.name, parts: [], total: 1, show });
      sendRaw({ type: 'pf_download', path: lookAt.path, id });
    }
    return () => {
      here = false;
      if (downloads.delete(id)) sendRaw({ type: 'pf_download_cancel', id });
      if (url) URL.revokeObjectURL(url);
      setPreview(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookAt?.path, lookAt?.modified, activeTab, loadThumb, sendRaw]);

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
  const canUpload = onPhone ? paired && phoneOnline : !!vault && !pcUploading;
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

  const needsPassword = storage.status !== 'open' && storage.status !== 'loading';
  const phoneSegments = phonePath.replace(PHONE_ROOT, '').split('/').filter(Boolean);
  const pcSegments = pcPath.split('/').filter(Boolean);
  const sending = transfers.filter((t) => t.status === 'uploading').length;

  const all = onPhone ? phoneFiles : pcFiles;
  const hidden = hiddenCount(all);
  const entries = arrange(all, { search, sort, hidden: showHidden || !onPhone });
  // Only the places this phone has.
  const places = QUICK.filter(([, , path]) => !folders[PHONE_ROOT] || folders[PHONE_ROOT].includes(path.slice(PHONE_ROOT.length + 1).split('/')[0]));
  const showPanel = panel === 'show';
  const picked = all.find((e) => e.path === selected);
  const browsing = onPhone ? paired && phoneOnline : !needsPassword || !!pcPath;
  const loading = (onPhone ? loadingPhone : loadingPc || storage.status === 'loading') && all.length === 0;
  const open = (e) => (onPhone ? handlePhoneNavigate(e.path) : openPcFolder(e.path));
  const download = (e) => (onPhone ? handlePhoneDownload(e) : handlePcDownload(e));
  const remove = (e) => (onPhone ? handlePhoneDelete(e) : handlePcDelete(e));
  const refresh = () => (onPhone ? requestPhoneFiles(phonePath) : fetchPcFiles(pcPath));

  const browser = loading ? <FileSkeleton /> : (
    <FileBrowser
      entries={entries}
      view={view}
      selected={selected}
      onSelect={(e) => setSelected(e.path === selected ? null : e.path)}
      onOpen={open}
      onDownload={download}
      loadThumb={onPhone ? null : loadThumb}
      empty={search ? 'Nothing matches your search.'
        : onPhone ? 'This folder is empty. Drop files here to send them to the phone.'
        : 'Nothing here yet. Drop files here to keep an encrypted copy.'}
    />
  );

  return (
    <div className="files" {...dropHandlers}>
      <header className="files-head">
        <div className="files-title">
          <h1>Files</h1>
          <div className="segmented">
            <button aria-pressed={onPhone} onClick={() => handleTabChange('phone')}>Phone</button>
            <button aria-pressed={!onPhone} onClick={() => handleTabChange('storage')}>Server storage</button>
          </div>
          {browsing && (
            <>
              <div className="search">
                <Search size={15} />
                <input className="input" type="search" aria-label="Search this folder" placeholder="Search this folder" value={search} onChange={(e) => setSearch(e.target.value)} />
              </div>
              <button className="btn primary" disabled={!canUpload} onClick={() => fileInputRef.current?.click()}>
                <Upload size={16} /> {onPhone ? <span>Send<span className="wide-only"> to phone</span></span> : pcUploading ? 'Uploading…' : 'Upload'}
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
          )}
        </div>
        {browsing && (
          <div className="files-bar">
            {onPhone && (
              <button
                className="btn icon panel-toggle"
                title={showPanel ? 'Hide the folder list' : 'Show the folder list'}
                aria-label="Folder list"
                aria-expanded={showPanel}
                onClick={() => setPanel(showPanel ? 'hide' : 'show')}
              >
                {showPanel ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}
              </button>
            )}
            {onPhone && phonePath !== PHONE_ROOT && (
              <button className="btn icon up" title={`Back to ${phoneSegments.at(-2) || 'Phone'}`} aria-label={`Back to ${phoneSegments.at(-2) || 'Phone'}`} onClick={() => handlePhoneNavigate(parentOf(phonePath))}>
                <ArrowLeft size={16} />
              </button>
            )}
            {onPhone
              ? <Crumbs root="Phone" segments={phoneSegments} onGo={(n) => handlePhoneNavigate([PHONE_ROOT, ...phoneSegments.slice(0, n)].join('/'))} />
              : <Crumbs root="All files" segments={pcSegments} onGo={(n) => openPcFolder(pcSegments.slice(0, n).join('/'))} />}
            <label className="sort">
              <span>Sort by</span>
              <select value={sort} onChange={(e) => setSort(e.target.value)}>
                <option value="name">Name</option>
                <option value="modified">Newest</option>
                <option value="size">Largest</option>
              </select>
            </label>
            <div className="segmented icons">
              <button aria-pressed={view === 'grid'} title="Cards" aria-label="Show as cards" onClick={() => setView('grid')}><LayoutGrid size={16} /></button>
              <button aria-pressed={view === 'list'} title="List" aria-label="Show as a list" onClick={() => setView('list')}><List size={16} /></button>
            </div>
            <button className="btn ghost icon" title="Refresh" aria-label="Refresh" onClick={refresh} disabled={onPhone ? loadingPhone : loadingPc}>
              <RefreshCw size={16} className={(onPhone ? loadingPhone : loadingPc) ? 'spin' : ''} />
            </button>
          </div>
        )}
      </header>

      <div className="files-body">
        {onPhone && browsing && showPanel && (
          <FolderTree root={PHONE_ROOT} current={phonePath} places={places} folders={folders} hidden={showHidden} onOpen={handlePhoneNavigate} onNeed={needFolders} />
        )}
        <div className="files-list">
          {onPhone ? (
            !selectedDeviceId ? <NoPhone />
              : needsPairing ? <PairFirst />
              : !phoneOnline ? (notApproved
                ? <Empty icon={Smartphone} title="This browser is not paired">Pair it again to see the phone’s files.</Empty>
                : <Empty icon={Smartphone} title="The phone is offline">Open the app on the phone to connect it.</Empty>)
              : (
                <>
                  {phonePath === PHONE_ROOT && !search && (
                    <section className={showPanel ? 'narrow-only' : ''}>
                      <h2>Quick access</h2>
                      <div className="quick">
                        {places.map(([label, Icon, path]) => (
                          <button key={path} onClick={() => handlePhoneNavigate(path)}><Icon size={22} strokeWidth={1.75} /><b>{label}</b></button>
                        ))}
                      </div>
                    </section>
                  )}
                  {browser}
                </>
              )
          ) : (
            <>
              {storage.status !== 'open' && <VaultPanel vault={storage} />}
              {!needsPassword || pcPath || loading ? browser : pcFiles.length > 0 && (
                <details className="locked">
                  <summary>{pcFiles.length === 1 ? '1 item' : `${pcFiles.length} items`} in storage</summary>
                  {browser}
                </details>
              )}
            </>
          )}
        </div>

        {picked && (
          <FileDetails
            entry={picked}
            preview={preview}
            where={onPhone
              ? ['Phone', ...phoneSegments].join(' › ')
              : ['Server storage', ...pcSegments].join(' › ')}
            note={!onPhone && picked.type !== 'dir' && !picked.locked ? 'This file is not encrypted.' : null}
            onClose={closeDetails}
          >
            {picked.type === 'dir'
              ? <button className="btn primary" onClick={() => open(picked)}><FolderOpen size={16} /> Open</button>
              : (
                <button className="btn primary" disabled={!onPhone && (!!pcBusy || (picked.locked && !picked.readable))} onClick={() => download(picked)}>
                  {pcBusy === picked.path ? <Loader2 size={16} className="spin" /> : <Download size={16} />} Download
                </button>
              )}
            {!onPhone && picked.type !== 'dir' && !picked.locked && vault && (
              <button className="btn" disabled={!!pcBusy} onClick={() => handlePcEncrypt(picked)}><Lock size={16} /> Encrypt</button>
            )}
            <button className="btn danger" onClick={() => remove(picked)}><Trash2 size={16} /> Delete</button>
          </FileDetails>
        )}
      </div>

      {browsing && !loading && (
        <footer className="files-foot">
          <span>{entries.length === 1 ? '1 item' : `${entries.length} items`}</span>
          {onPhone && hidden > 0 && (
            <button className="link" onClick={() => setShowHidden(!showHidden)}>{showHidden ? 'Hide hidden items' : 'Show hidden items'}</button>
          )}
          {!onPhone && storage.status === 'open' && <VaultPanel vault={storage} />}
          {!onPhone && quota?.quota > 0 && (
            <div className="quota">
              <div className={`bar ${quota.used / quota.quota >= 0.9 ? 'full' : ''}`}>
                <i style={{ width: `${Math.min(100, (quota.used / quota.quota) * 100)}%` }} />
              </div>
              {formatBytes(quota.used)} of {formatBytes(quota.quota)} used
            </div>
          )}
        </footer>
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
