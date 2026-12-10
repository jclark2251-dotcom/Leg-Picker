import React, { useState } from 'react';
import { playerHeadshotUrl } from '../lib/espn';

interface PlayerPhotoProps {
  pid: string;
  name?: string;
  size?: number;
  enabled: boolean;
}

export const PlayerPhoto: React.FC<PlayerPhotoProps> = ({ pid, name = '', size = 30, enabled }) => {
  const [failed, setFailed] = useState(false);

  if (!pid || !enabled) return null;

  if (failed) {
    const initials = name
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .map((s) => s[0])
      .join('')
      .toUpperCase();
    return (
      <span
        className="inline-flex items-center justify-center rounded-full bg-slate-200 dark:bg-slate-800 text-[10px] font-bold text-slate-600 dark:text-slate-300 shrink-0"
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        {initials || '?'}
      </span>
    );
  }

  return (
    <img
      src={playerHeadshotUrl(pid)}
      width={size}
      height={size}
      alt={name}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="rounded-full object-cover object-[center_15%] bg-slate-100 dark:bg-slate-800 shrink-0 inline-block align-middle"
      style={{ width: size, height: size }}
    />
  );
};
