import React, { useEffect, useRef, useState } from 'react';

let push = () => {};

/** A short message at the bottom of the window. */
export const toast = (text) => push({ text, id: Math.random() });

export function Toaster() {
  const [items, setItems] = useState([]);
  useEffect(() => {
    push = (t) => {
      setItems((l) => [...l, t]);
      setTimeout(() => setItems((l) => l.filter((x) => x !== t)), 6000);
    };
    return () => { push = () => {}; };
  }, []);
  return (
    <div className="toasts" role="status">
      {items.map((t) => <div key={t.id} className="toast">{t.text}</div>)}
    </div>
  );
}

export function Empty({ icon: Icon, title, children, action }) {
  return (
    <div className="empty">
      {Icon && <Icon size={28} strokeWidth={1.5} />}
      {title && <h2>{title}</h2>}
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

/** A button that opens a small list. Choosing from it, a click elsewhere or Escape closes it. */
export function Menu({ className, label, button, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const close = (e) => {
      const outside = e.type === 'keydown' ? e.key === 'Escape' : !ref.current?.contains(e.target);
      if (outside) ref.current?.removeAttribute('open');
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, []);
  return (
    <details className={`menu ${className}`} ref={ref}>
      <summary aria-label={label}>{button}</summary>
      <div onClick={() => ref.current.removeAttribute('open')}>{children}</div>
    </details>
  );
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied');
  } catch {
    toast('Could not copy. Select the text and copy it yourself.');
  }
}

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '';
  if (bytes === 0) return '0 B';
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return parseFloat((bytes / 1024 ** i).toFixed(1)) + ' ' + sizes[i];
}
