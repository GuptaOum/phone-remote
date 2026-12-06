import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, Folder, Smartphone } from 'lucide-react';

/** The phone's folders, beside the files: open any of them without going up and down. */
export function FolderTree({ root, current, places, folders, hidden, onOpen, onNeed }) {
  const [opened, setOpened] = useState(() => new Set([root]));
  const here = useRef(null);

  // Wherever you go, the tree unfolds down to there.
  useEffect(() => {
    const above = [root];
    for (const part of current.slice(root.length).split('/').filter(Boolean)) above.push(`${above.at(-1)}/${part}`);
    setOpened((was) => new Set([...was, ...above]));
    above.filter((path) => !folders[path]).forEach(onNeed);
    here.current?.scrollIntoView({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, root, onNeed]);

  const toggle = (path) => {
    const next = new Set(opened);
    if (!next.delete(path)) {
      next.add(path);
      if (!folders[path]) onNeed(path);
    }
    setOpened(next);
  };

  const branch = (path, name, depth) => {
    const inside = folders[path]?.filter((n) => hidden || !n.startsWith('.'));
    const open = opened.has(path);
    const Icon = path === root ? Smartphone : Folder;
    return (
      <li key={path}>
        <div className={path === current ? 'on' : ''} style={{ paddingLeft: depth * 14 }} ref={path === current ? here : null}>
          <button
            className="fold"
            aria-label={`${open ? 'Close' : 'Open'} ${name}`}
            aria-expanded={open}
            style={{ visibility: inside?.length === 0 ? 'hidden' : undefined }}
            onClick={() => toggle(path)}
          >
            <ChevronRight size={14} />
          </button>
          <button className="go" title={name} aria-current={path === current ? 'location' : undefined} onClick={() => onOpen(path)}>
            <Icon size={16} /><span>{name}</span>
          </button>
        </div>
        {open && inside?.length > 0 && <ul>{inside.map((n) => branch(`${path}/${n}`, n, depth + 1))}</ul>}
      </li>
    );
  };

  return (
    <nav className="tree" aria-label="Folders on the phone">
      <h2>Quick access</h2>
      <ul>
        {places.map(([label, Icon, path]) => (
          <li key={path}>
            <div className={path === current ? 'on' : ''}>
              <button className="go" onClick={() => onOpen(path)}><Icon size={16} /><span>{label}</span></button>
            </div>
          </li>
        ))}
      </ul>
      <h2>All folders</h2>
      <ul>{branch(root, 'Phone', 0)}</ul>
    </nav>
  );
}
