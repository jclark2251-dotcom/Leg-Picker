import React, { useEffect, useState } from 'react';
import { teamLogoUrl } from '../lib/espn';

interface TeamLogoProps {
  abbr: string;
  size?: number;
  isDark?: boolean;
}

export const TeamLogo: React.FC<TeamLogoProps> = ({ abbr, size = 20, isDark = false }) => {
  const [stage, setStage] = useState<'primary' | 'light' | 'fallback'>(isDark ? 'primary' : 'light');

  useEffect(() => {
    setStage(isDark ? 'primary' : 'light');
  }, [abbr, isDark]);

  if (!abbr) return null;

  if (stage === 'fallback') {
    return (
      <span
        className="inline-flex items-center justify-center rounded-md bg-slate-200 dark:bg-slate-800 text-[10px] font-bold text-slate-700 dark:text-slate-300 shrink-0"
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        {abbr.slice(0, 3)}
      </span>
    );
  }

  return (
    <img
      src={teamLogoUrl(abbr, stage === 'primary')}
      width={size}
      height={size}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setStage(stage === 'primary' ? 'light' : 'fallback')}
      className="object-contain shrink-0 inline-block align-middle"
      style={{ width: size, height: size }}
    />
  );
};

interface MatchupLabelProps {
  name: string;
  size?: number;
  isDark?: boolean;
}

export const MatchupLabel: React.FC<MatchupLabelProps> = ({ name, size = 20, isDark = false }) => {
  const parts = String(name || '').split(' @ ');
  if (parts.length !== 2) {
    return <span className="truncate">{name || ''}</span>;
  }
  return (
    <span className="inline-flex items-center gap-1.5 flex-wrap">
      <TeamLogo abbr={parts[0]} size={size} isDark={isDark} />
      <span>{parts[0]}</span>
      <span className="text-slate-400 dark:text-slate-500 font-medium mx-0.5">@</span>
      <TeamLogo abbr={parts[1]} size={size} isDark={isDark} />
      <span>{parts[1]}</span>
    </span>
  );
};
