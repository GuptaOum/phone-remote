import React, { useEffect, useRef, useState } from 'react';
import {
  Folder, FileText, FileSpreadsheet, FileArchive, File, Image as ImageIcon, Film, Music, Package, ChevronRight,
  Download, EllipsisVertical, X,
} from 'lucide-react';
import { Empty, formatBytes } from './ui';

const KINDS = [
  ['image', ImageIcon, 'Image', 'jpg jpeg png gif webp bmp svg heic heif avif'],
  ['video', Film, 'Video', 'mp4 mkv avi mov webm 3gp m4v'],
  ['audio', Music, 'Audio', 'mp3 wav aac flac ogg opus m4a amr'],
  ['pdf', FileText, 'PDF', 'pdf'],
  ['doc', FileText, 'Document', 'doc docx odt rtf txt md'],
  ['sheet', FileSpreadsheet, 'Spreadsheet', 'xls xlsx ods csv'],
  ['doc', FileText, 'Presentation', 'ppt pptx odp'],
  ['archive', FileArchive, 'Archive', 'zip rar 7z tar gz'],
  ['apk', Package, 'Android app', 'apk'],
].map(([id, Icon, label, exts]) => ({ id, Icon, label, exts: exts.split(' ') }));
const OTHER = { id: 'other', Icon: File, label: 'File' };
const FOLDER = { id: 'folder', Icon: Folder, label: 'Folder' };

const nameOf = (e) => e.title || e.name;
const extOf = (e) => (nameOf(e).includes('.') ? nameOf(e).split('.').pop().toLowerCase() : '');
const kindOf = (e) => (e.type === 'dir' ? FOLDER : KINDS.find((k) => k.exts.includes(extOf(e))) || OTHER);
// The phone sends a number, the server a date as text.
const when = (e) => (e.modified ? new Date(e.modified).getTime() : 0);
const isHidden = (e) => e.name.startsWith('.');

/** Pictures the browser can draw, small enough to fetch just for a look. */
export const canPreview = (e) =>
  e.type !== 'dir' && e.size <= 12 * 1024 * 1024 && ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif'].includes(extOf(e));

export function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return `Today, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  const year = d.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year });
}

/** The entries to show, in order: folders first. */
export function arrange(entries, { search, sort, hidden }) {
  const q = search.trim().toLowerCase();
  const byName = (a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true });
  return entries
    .filter((e) => (hidden || !isHidden(e)) && nameOf(e).toLowerCase().includes(q))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      if (sort === 'name' || (sort === 'size' && a.type === 'dir')) return byName(a, b);
      return (sort === 'modified' ? when(b) - when(a) : (b.size || 0) - (a.size || 0)) || byName(a, b);
    });
}

export const hiddenCount = (entries) => entries.filter(isHidden).length;

/** "Phone › DCIM › Camera": every part goes there. */
export function Crumbs({ root, segments, onGo }) {
  return (
    <nav className="crumbs" aria-label="Folder">
      {[root, ...segments].map((name, i) => (
        <React.Fragment key={i}>
          {i > 0 && <ChevronRight size={15} />}
          <button onClick={() => onGo(i)} aria-current={i === segments.length ? 'location' : undefined}>{name}</button>
        </React.Fragment>
      ))}
    </nav>
  );
}

function KindIcon({ kind, size }) {
  return <kind.Icon className={`kind ${kind.id}`} size={size} strokeWidth={size > 24 ? 1.25 : 1.75} aria-hidden="true" />;
}

/** The picture itself once `loadThumb` has it; its kind's icon until then. */
function Thumb({ entry, loadThumb, size }) {
  const ref = useRef(null);
  const [url, setUrl] = useState(null);
  const { path, modified } = entry;
  const wanted = !!loadThumb && canPreview(entry) && (!entry.locked || entry.readable);

  useEffect(() => {
    setUrl(null);
    if (!wanted) return undefined;
    let here = true;
    // Only what is on screen: each picture is downloaded and decrypted for this.
    const seen = new IntersectionObserver((hits) => {
      if (!hits.some((h) => h.isIntersecting)) return;
      seen.disconnect();
      loadThumb(entry).then((u) => { if (here) setUrl(u); });
    }, { rootMargin: '120px' });
    seen.observe(ref.current);
    return () => { here = false; seen.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, modified, wanted, loadThumb]);

  return (
    <span className="thumb" ref={ref}>
      {url ? <img src={url} alt="" draggable="false" /> : <KindIcon kind={kindOf(entry)} size={size} />}
    </span>
  );
}

export function FileSkeleton() {
  return <div className="file-grid" aria-label="Loading">{Array.from({ length: 8 }, (_, i) => <div key={i} className="skeleton" />)}</div>;
}

/** A folder's contents, as cards or as a list. */
export function FileBrowser({ entries, view, selected, onSelect, onOpen, onDownload, loadThumb, empty }) {
  if (entries.length === 0) return <Empty icon={Folder}>{empty}</Empty>;
  const more = (e) => (
    <button className="btn ghost icon" title="More" aria-label={`More about ${nameOf(e)}`} onClick={() => onSelect(e)}><EllipsisVertical size={16} /></button>
  );
  const download = (e) => (
    <button className="btn ghost icon" title="Download" aria-label={`Download ${nameOf(e)}`} disabled={e.locked && !e.readable} onClick={() => onDownload(e)}><Download size={16} /></button>
  );
  const on = (e) => (selected === e.path ? 'on' : '');

  if (view === 'list') {
    return (
      <ul className="file-rows">
        <li className="head" aria-hidden="true"><span>Name</span><span className="date">Changed</span><span className="size">Size</span><span className="do" /></li>
        {entries.map((e) => {
          const dir = e.type === 'dir';
          return (
            <li key={e.path} className={on(e)}>
              <button className="name" onClick={() => (dir ? onOpen(e) : onSelect(e))} onDoubleClick={() => { if (!dir) onDownload(e); }}>
                <Thumb entry={e} loadThumb={loadThumb} size={20} />
                <span title={nameOf(e)}>{nameOf(e)}</span>
              </button>
              <span className="date">{formatDate(e.modified)}</span>
              <span className="size">{dir ? '' : formatBytes(e.size)}</span>
              <span className="do">{!dir && download(e)}{more(e)}</span>
            </li>
          );
        })}
      </ul>
    );
  }

  const dirs = entries.filter((e) => e.type === 'dir');
  const files = entries.filter((e) => e.type !== 'dir');
  return (
    <>
      {dirs.length > 0 && (
        <section>
          <h2>Folders</h2>
          <div className="folder-grid">
            {dirs.map((e) => (
              <div key={e.path} className={`folder-card ${on(e)}`}>
                <button onClick={() => onOpen(e)} title={nameOf(e)}><KindIcon kind={FOLDER} size={20} /><span>{nameOf(e)}</span></button>
                {more(e)}
              </div>
            ))}
          </div>
        </section>
      )}
      {files.length > 0 && (
        <section>
          <h2>Files</h2>
          <div className="file-grid">
            {files.map((e) => (
              <div key={e.path} className={`file ${on(e)}`}>
                <button onClick={() => onSelect(e)} onDoubleClick={() => onDownload(e)} title={nameOf(e)}>
                  <Thumb entry={e} loadThumb={loadThumb} size={40} />
                  <b>{nameOf(e)}</b>
                  <small>{formatBytes(e.size)}<span>{formatDate(e.modified)}</span></small>
                </button>
                {download(e)}
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

/** The panel about one file or folder, with everything you can do to it. */
export function FileDetails({ entry, preview, where, note, onClose, children }) {
  useEffect(() => {
    const close = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [onClose]);

  const kind = kindOf(entry);
  const ext = extOf(entry);
  return (
    <aside className="details" aria-label={`About ${nameOf(entry)}`}>
      <header>
        <h2>{nameOf(entry)}</h2>
        <button className="btn ghost icon" aria-label="Close" onClick={onClose}><X size={17} /></button>
      </header>
      <div className="look">{preview ? <img src={preview} alt="" /> : <KindIcon kind={kind} size={64} />}</div>
      <div className="do">{children}</div>
      <dl>
        <div><dt>Type</dt><dd>{kind.label}{kind.id === 'image' || kind === OTHER ? (ext && ` (${ext.toUpperCase()})`) : ''}</dd></div>
        {entry.type !== 'dir' && <div><dt>Size</dt><dd>{formatBytes(entry.size)}</dd></div>}
        {when(entry) > 0 && <div><dt>Changed</dt><dd>{formatDate(entry.modified)}</dd></div>}
        <div><dt>Where</dt><dd>{where}</dd></div>
      </dl>
      {note && <p>{note}</p>}
    </aside>
  );
}
