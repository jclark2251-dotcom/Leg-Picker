import React from 'react';

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('App error boundary caught:', error);
  }

  render() {
    if (this.state.error) {
      let friendly = 'Something went wrong while loading your data.';
      try {
        const parsed = JSON.parse(this.state.error.message) as { error?: string };
        if (parsed?.error) friendly = parsed.error;
      } catch {
        friendly = this.state.error.message || friendly;
      }

      return (
        <div className="min-h-screen bg-[#f4f5f8] dark:bg-[#0b0e14] flex items-center justify-center p-4">
          <div className="max-w-md w-full rounded-2xl bg-white dark:bg-[#141922] border border-slate-200 dark:border-slate-800 p-6 shadow-xl text-center space-y-4">
            <h1 className="text-lg font-extrabold text-slate-900 dark:text-white">Connection or sync error</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 break-words">{friendly}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="w-full min-h-[46px] rounded-xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-sm"
            >
              Reload app
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
