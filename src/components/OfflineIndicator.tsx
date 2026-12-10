import React from 'react';
import { WifiOff } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div className="mb-3 flex items-center justify-center gap-2 rounded-2xl bg-amber-500/15 border border-amber-500/30 px-3.5 py-2 text-xs font-semibold text-amber-800 dark:text-amber-300">
      <WifiOff className="w-3.5 h-3.5 shrink-0" />
      <span>Offline — saved bets and stats remain available</span>
    </div>
  );
};
