import React from 'react';
import { Link } from 'react-router-dom';
import { Smartphone } from 'lucide-react';
import { Empty } from './ui';

/** For pages that need a phone when none is chosen. */
export function NoPhone() {
  return (
    <Empty icon={Smartphone} title="No phone yet" action={<Link className="btn" to="/dashboard">Go to overview</Link>}>
      Add a phone, or choose one, on the overview page.
    </Empty>
  );
}
