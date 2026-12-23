import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  ChevronLeft,
  CircleDot,
  Home,
  Loader2,
  LogIn,
  Receipt,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  ApiMetricsSnapshot,
  Bookmaker,
  BoxScoreResult,
  CandidateLeg,
  GameContext,
  GameEvent,
  GameLogEntry,
  HotPlayer,
  HotScanData,
  HotScanGame,
  MultiSlip,
  NavTab,
  OddsQuotaInfo,
  RANGES,
  SavedBet,
  ShadowLegLog,
  Stage,
  STAT_KEYS,
  StatKey,
  TeamInfo,
  ThemeMode,
} from './types';
import { auDay, shiftDateStr } from './lib/dates';
import {
  fetchApiMetricsSummary,
  fetchGameContextWithCache,
  getBoxscoreWithCache,
  getGamesWithCache,
  getInjuriesWithCache,
  getTeamDayWithCache,
} from './lib/cacheService';
import {
  applyBookmakerPrices,
  BASE_MARKET_KEYS,
  fetchEventOdds,
  fetchOddsServerStatus,
  hasPendingWatchSync,
  refreshUserQuota,
  removeUserOddsApiKey,
  resetClosingSyncSession,
  saveUserOddsApiKey,
  syncClosingPricesForEvents,
  syncWatchGamesAndShadowLogs,
  updateDailyOddsBudgetServer,
} from './lib/odds';
import {
  AutoMultiBuildSummary,
  buildAutoMultis,
  buildBetsCsv,
  computeInsights,
  computePreMatchModelProb,
  confidenceOf,
  marginOf,
  oppDefRatio,
  recalculateBetOdds,
  streakOf,
} from './lib/analytics';
import { buildLegMissReview } from './lib/missReview';
import {
  downloadShadowLogCsv,
  getAllShadowLogs,
  getOverduePendingShadowEids,
  hasConfirmedBoxscoreStats,
  markShadowEventLookupFailed,
  recordShadowBetPlaced,
  recordShadowBuildOutcome,
  recordShadowLogs,
  settleShadowLogs,
  updateShadowLogOdds,
} from './lib/shadowLog';
import { evaluateGameDaySync } from './lib/gameDaySync';
import {
  clampMaxLegs,
  getAllBetsRaw,
  getHotScanData,
  getMaxLegs,
  getNtfyTopic,
  getSheetConfig,
  getStakePct,
  getStartingBankroll,
  getThemeMode,
  isAlertsOn,
  isConfSizeOn,
  isLearnOn,
  isPhotosOn,
  mergeBets,
  saveAllBetsRaw,
  saveHotScanData,
  setAlertsOn,
  setConfSizeOn,
  setLearnOn,
  setMaxLegs,
  setNtfyTopic,
  setPhotosOn,
  setSheetConfig,
  setStakePct,
  setStartingBankroll,
  setThemeMode,
} from './lib/storage';
import { sendNtfyTest, syncWithSheet } from './lib/sync';
import { clearAppBadge, resumeAudioContext, sendBrowserNotification, triggerAlert } from './lib/alerts';
import {
  disableBackgroundPush,
  enableBackgroundPush,
  fetchVapidConfig,
  flushPendingPushUnregister,
  getCurrentPushSubscription,
  getPushEnvironmentState,
  sendAppPushNotification,
  sendBackgroundPushTest,
  syncExistingPushSubscription,
  unregisterBackgroundOnSignOut,
  type PushTestResultDisplay,
} from './lib/push';
import {
  batchUpsertUserBetsToCloud,
  ensureUserProfile,
  saveUserBetToCloud,
  setAuthPersistence,
  signInWithGoogle,
  signOutUser,
  subscribeAuth,
  subscribeToUserBets,
  subscribeToUserProfile,
  updateUserProfilePatch,
  UserProfileSettings,
} from './lib/firebase';
import { isAdminEmail } from './lib/admin';
import {
  checkPlatformBiometricAvailable,
  clearLastAccount,
  disableBiometric,
  enrollBiometric,
  getBiometricLabel,
  getLastAccount,
  getRememberMePref,
  getStoredBiometric,
  LastAccountInfo,
  saveLastAccount,
  setRememberMePref,
  setStoredBiometricAutoLock,
  setStoredBiometricLockOnOpen,
  StoredBiometricConfig,
  verifyBiometric,
} from './lib/biometrics';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PWAInstallButton } from './components/PWAInstallButton';
import { SlipSheet } from './components/SlipSheet';
import { ShareSlipModal } from './components/ShareSlipModal';
import { AuthModal } from './components/AuthModal';
import { FirstLoginOddsModal } from './components/OddsSetupGuide';
import { LoginScreen } from './components/LoginScreen';
import { ConfigModal, ModalState } from './components/ConfigModal';
import { ShareableSlip } from './lib/shareSlip';
import { HomeScreen } from './screens/HomeScreen';
import { GamesScreen } from './screens/GamesScreen';
import { OutPlayersScreen } from './screens/OutPlayersScreen';
import { LegsScreen } from './screens/LegsScreen';
import { BetsScreen } from './screens/BetsScreen';
import { StatsScreen } from './screens/StatsScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { HelpScreen } from './screens/HelpScreen';
import { ResearchScreen } from './screens/ResearchScreen';
import { StatsLabScreen } from './screens/StatsLabScreen';

const STAGE_TITLES: Record<Stage, string> = {
  0: 'Home',
  1: 'Games',
  2: "Who's out",
  3: 'Legs',
  4: 'Bets',
  5: 'Settings',
  6: 'Help',
  7: 'Research',
  8: 'Stats Lab',
};

export default function App() {
  const [stage, setStage] = useState<Stage>(0);
  const [pickStage, setPickStage] = useState<Stage>(1);
  const [betsView, setBetsView] = useState<'bets' | 'stats'>('bets');
  const [statsLabReturnStage, setStatsLabReturnStage] = useState<0 | 4>(0);
  const [statsLabPlayerId, setStatsLabPlayerId] = useState<string | null>(null);
  const [statsLabGameId, setStatsLabGameId] = useState<string | null>(null);

  // Theme
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => getThemeMode());
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)').matches : false
  );
  const isDark = themeMode === 'dark' || (themeMode === 'system' && systemDark);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
  }, [isDark]);

  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [authOpen, setAuthOpen] = useState<boolean>(false);
  const [authLoading, setAuthLoading] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string>('');
  const [rememberMe, setRememberMe] = useState<boolean>(() => getRememberMePref());
  const rememberMeRef = useRef<boolean>(rememberMe);
  rememberMeRef.current = rememberMe;
  const [lastAccount, setLastAccount] = useState<LastAccountInfo | null>(() => getLastAccount());
  const [biometricAvailable, setBiometricAvailable] = useState<boolean>(false);
  const biometricLabel = useMemo(() => getBiometricLabel(), []);
  const [biometricConfig, setBiometricConfig] = useState<StoredBiometricConfig | null>(null);
  const [appLocked, setAppLocked] = useState<boolean>(false);
  const [biometricBusy, setBiometricBusy] = useState<boolean>(false);
  const [biometricError, setBiometricError] = useState<string>('');
  const [cloudError, setCloudError] = useState<Error | null>(null);
  const cloudBetIdsRef = useRef<Set<number>>(new Set());
  const initialAuthCheckRef = useRef<boolean>(true);
  const hiddenSinceRef = useRef<number | null>(null);

  // Persistent bets & settings state
  const [allBets, setAllBets] = useState<SavedBet[]>(() => getAllBetsRaw());
  const allBetsRef = useRef<SavedBet[]>(allBets);
  const setBetsAndRef = useCallback((next: SavedBet[]) => {
    allBetsRef.current = next;
    setAllBets(next);
  }, []);
  useEffect(() => {
    allBetsRef.current = allBets;
  }, [allBets]);

  const activeBets = useMemo(() => allBets.filter((x) => !x.del), [allBets]);

  const [oddsServerConfigured, setOddsServerConfigured] = useState<boolean>(false);
  const [serverIsAdmin, setServerIsAdmin] = useState<boolean>(false);
  const [oddsQuota, setOddsQuota] = useState<OddsQuotaInfo | null>(null);
  const [oddsSetupOpen, setOddsSetupOpen] = useState<boolean>(false);
  const [apiMetrics, setApiMetrics] = useState<ApiMetricsSnapshot | null>(null);
  const isAdmin = useMemo(
    () =>
      Boolean(
        authUser &&
          (serverIsAdmin ||
            isAdminEmail(
              authUser.email,
              import.meta.env.VITE_ADMIN_EMAILS as string | undefined,
              authUser.emailVerified !== false
            ))
      ),
    [authUser, serverIsAdmin]
  );
  const [learnOnState, setLearnOnState] = useState<boolean>(() => isLearnOn());
  const [confSizeState, setConfSizeState] = useState<boolean>(() => isConfSizeOn());
  const [maxLegsState, setMaxLegsState] = useState<number>(() => getMaxLegs());
  const [alertsOnState, setAlertsOnState] = useState<boolean>(() => isAlertsOn());
  const [notifyTargetReachedState, setNotifyTargetReachedState] = useState<boolean>(true);
  const [notifyAllLegsHitState, setNotifyAllLegsHitState] = useState<boolean>(true);
  const [notifyPlayerUnavailableState, setNotifyPlayerUnavailableState] = useState<boolean>(true);
  const [notifyBetWonState, setNotifyBetWonState] = useState<boolean>(true);
  const [notifyBetLostState, setNotifyBetLostState] = useState<boolean>(true);
  const [notifyBetVoidState, setNotifyBetVoidState] = useState<boolean>(true);
  const [notifyWeeklyReviewState, setNotifyWeeklyReviewState] = useState<boolean>(true);
  const [pushSubscribed, setPushSubscribed] = useState<boolean>(false);
  const [pushBusy, setPushBusy] = useState<boolean>(false);
  const [pushServerConfigured, setPushServerConfigured] = useState<boolean>(false);
  const [pushTestScheduledFor, setPushTestScheduledFor] = useState<number | null>(null);
  const [pushTestRemainingSec, setPushTestRemainingSec] = useState<number>(0);
  const [highlightedBetId, setHighlightedBetId] = useState<number | null>(null);
  const [ntfySaved, setNtfySaved] = useState<boolean>(() => Boolean(getNtfyTopic()));
  const [photosOnState, setPhotosOnState] = useState<boolean>(() => isPhotosOn());
  const [bankrollState, setBankrollState] = useState<number>(() => getStartingBankroll());
  const [stakePctState, setStakePctState] = useState<number>(() => getStakePct());
  const [, setSheetConnected] = useState<boolean>(() => Boolean(getSheetConfig().u));
  const [notifPerm, setNotifPerm] = useState<string>(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'Not supported';
    return Notification.permission === 'granted'
      ? 'Allowed'
      : Notification.permission === 'denied'
        ? 'Blocked'
        : 'Tap to allow';
  });

  if (cloudError) {
    throw cloudError;
  }

  useEffect(() => {
    if (!pushTestScheduledFor) {
      setPushTestRemainingSec(0);
      return;
    }
    const tick = () => {
      const rem = Math.max(0, Math.ceil((pushTestScheduledFor - Date.now()) / 1000));
      setPushTestRemainingSec(rem);
      if (rem <= 0) {
        setPushTestScheduledFor(null);
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [pushTestScheduledFor]);

  const refreshApiMetrics = useCallback(async () => {
    const snap = await fetchApiMetricsSummary();
    setApiMetrics(snap);
    if (snap.oddsQuota) setOddsQuota(snap.oddsQuota);
    if (typeof snap.isAdmin === 'boolean') setServerIsAdmin(snap.isAdmin);
  }, []);

  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [quotaRefreshMsg, setQuotaRefreshMsg] = useState<string | null>(null);

  const handleRefreshQuota = useCallback(async () => {
    if (refreshingQuota) return;
    setRefreshingQuota(true);
    setQuotaRefreshMsg('Checking...');
    try {
      const res = await refreshUserQuota();
      if (res.quota) setOddsQuota(res.quota);
      await refreshApiMetrics();
      setQuotaRefreshMsg('Successfully refreshed');
      setTimeout(() => setQuotaRefreshMsg(null), 3000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setQuotaRefreshMsg(msg);
    } finally {
      setRefreshingQuota(false);
    }
  }, [refreshingQuota, refreshApiMetrics]);

  const getLocalProfileDefaults = useCallback((): UserProfileSettings => {
    const cfg = getSheetConfig();
    return {
      startingBankroll: getStartingBankroll(),
      stakePct: getStakePct(),
      learnOn: isLearnOn(),
      confSizeOn: isConfSizeOn(),
      maxLegs: getMaxLegs(),
      alertsOn: isAlertsOn(),
      notifyTargetReached: true,
      notifyAllLegsHit: true,
      notifyPlayerUnavailable: true,
      notifyBetWon: true,
      notifyBetLost: true,
      notifyBetVoid: true,
      notifyWeeklyReview: true,
      photosOn: isPhotosOn(),
      themeMode: getThemeMode(),
      sheetUrl: cfg.u,
      sheetToken: cfg.t,
      ntfyTopic: getNtfyTopic(),
    };
  }, []);

  useEffect(() => {
    void checkPlatformBiometricAvailable().then((avail) => setBiometricAvailable(avail));
  }, []);

  useEffect(() => {
    return subscribeAuth((u) => {
      const isInitial = initialAuthCheckRef.current;
      initialAuthCheckRef.current = false;
      setAuthUser(u);
      if (u) {
        const info: LastAccountInfo = {
          uid: u.uid,
          email: u.email || '',
          displayName: u.displayName || u.email || 'Leg Picker User',
          photoURL: u.photoURL || undefined,
        };
        saveLastAccount(info);
        setLastAccount(info);
        const bio = getStoredBiometric(u.uid);
        setBiometricConfig(bio);
        if (isInitial && bio?.enabled && bio.lockOnOpen) {
          setAppLocked(true);
        }
      } else {
        const last = getLastAccount();
        if (last && !rememberMeRef.current) {
          clearLastAccount();
          setLastAccount(null);
        }
        setServerIsAdmin(false);
        setBiometricConfig(null);
        setAppLocked(false);
      }
      setAuthReady(true);
    });
  }, []);

  useEffect(() => {
    const onVisLock = () => {
      if (document.hidden) {
        hiddenSinceRef.current = Date.now();
      } else {
        const awayMs = hiddenSinceRef.current ? Date.now() - hiddenSinceRef.current : 0;
        hiddenSinceRef.current = null;
        if (awayMs > 60_000 && authUser && biometricConfig?.enabled && biometricConfig.autoLockOnHide) {
          setBiometricError('');
          setAppLocked(true);
        }
      }
    };
    document.addEventListener('visibilitychange', onVisLock);
    return () => document.removeEventListener('visibilitychange', onVisLock);
  }, [authUser, biometricConfig]);

  useEffect(() => {
    if (!authReady) return;
    if (!authUser || appLocked) {
      cloudBetIdsRef.current = new Set();
      if (!authUser) {
        setBetsAndRef(getAllBetsRaw());
        setOddsSetupOpen(false);
        setOddsQuota(null);
        setServerIsAdmin(false);
      }
      return;
    }

    let cancelled = false;
    let unsubProfile: (() => void) | null = null;
    let unsubBets: (() => void) | null = null;
    let firstBetsSnap = true;
    const uid = authUser.uid;

    void (async () => {
      try {
        await ensureUserProfile(authUser, getLocalProfileDefaults());
        if (cancelled) return;

        unsubProfile = subscribeToUserProfile(
          uid,
          (prof) => {
            setStartingBankroll(prof.startingBankroll);
            setBankrollState(prof.startingBankroll);
            setStakePct(prof.stakePct);
            setStakePctState(prof.stakePct);
            setLearnOn(prof.learnOn);
            setLearnOnState(prof.learnOn);
            setConfSizeOn(prof.confSizeOn);
            setConfSizeState(prof.confSizeOn);
            if (typeof prof.maxLegs === 'number') {
              const clampedMax = clampMaxLegs(prof.maxLegs);
              setMaxLegs(clampedMax);
              setMaxLegsState(clampedMax);
            }
            setAlertsOn(prof.alertsOn);
            setAlertsOnState(prof.alertsOn);
            setNotifyTargetReachedState(prof.notifyTargetReached !== false);
            setNotifyAllLegsHitState(prof.notifyAllLegsHit !== false);
            setNotifyPlayerUnavailableState(prof.notifyPlayerUnavailable !== false);
            setNotifyBetWonState(prof.notifyBetWon !== false);
            setNotifyBetLostState(prof.notifyBetLost !== false);
            setNotifyBetVoidState(prof.notifyBetVoid !== false);
            setNotifyWeeklyReviewState(prof.notifyWeeklyReview !== false);
            setPhotosOn(prof.photosOn);
            setPhotosOnState(prof.photosOn);
            setThemeMode(prof.themeMode);
            setThemeModeState(prof.themeMode);
            setSheetConfig(prof.sheetUrl || '', prof.sheetToken || '');
            setSheetConnected(Boolean((prof.sheetUrl || '').trim()));
            setNtfyTopic(prof.ntfyTopic || '');
            setNtfySaved(Boolean((prof.ntfyTopic || '').trim()));
          },
          (err) => setCloudError(err)
        );
        void fetchVapidConfig().then((cfg) => {
          if (!cancelled) setPushServerConfigured(cfg.configured);
        });
        void (async () => {
          const flushed = await flushPendingPushUnregister(uid);
          if (cancelled) return;
          if (flushed) {
            void refreshPushState();
          }
          const sub = await getCurrentPushSubscription();
          if (cancelled) return;
          setPushSubscribed(Boolean(sub));
          if (sub) {
            void syncExistingPushSubscription(uid);
          }
        })();
        void fetchOddsServerStatus().then((st) => {
          if (cancelled) return;
          setOddsServerConfigured(st.configured);
          setServerIsAdmin(Boolean(st.isAdmin));
          if (st.quota) setOddsQuota(st.quota);
          const adminUser =
            Boolean(st.isAdmin) ||
            isAdminEmail(
              authUser.email,
              import.meta.env.VITE_ADMIN_EMAILS as string | undefined,
              authUser.emailVerified !== false
            );
          const seenKey = `lp_odds_setup_seen_${uid}`;
          if (!adminUser || st.configured || st.quota?.keyScope === 'personal') {
            try {
              localStorage.setItem(seenKey, '1');
            } catch {
              // ignore storage errors
            }
          } else {
            let seen = false;
            try {
              seen = Boolean(localStorage.getItem(seenKey));
            } catch {
              seen = false;
            }
            if (!seen) {
              setOddsSetupOpen(true);
            }
          }
        });
        void refreshApiMetrics();

        unsubBets = subscribeToUserBets(
          uid,
          (cloudBets) => {
            cloudBetIdsRef.current = new Set(cloudBets.map((b) => b.id));
            if (firstBetsSnap) {
              firstBetsSnap = false;
              const guestLocal = getAllBetsRaw();
              const migratedOwner = localStorage.getItem('lp_migrated_owner');
              if (!cloudBets.length && guestLocal.length > 0 && !migratedOwner) {
                localStorage.setItem('lp_migrated_owner', uid);
                setBetsAndRef(guestLocal);
                void batchUpsertUserBetsToCloud(uid, guestLocal, new Set()).catch((err: Error) =>
                  setCloudError(err)
                );
                return;
              }
            }
            const now = Date.now();
            const localById = new Map(allBetsRef.current.map((b) => [b.id, b]));
            const reconciled = cloudBets.map((cb) => {
              const lb = localById.get(cb.id);
              if (lb && (lb.upd || 0) > (cb.upd || 0) && now - (lb.upd || 0) < 15000) {
                return lb;
              }
              return cb;
            });
            setBetsAndRef(reconciled);
            void syncWatchGamesAndShadowLogs(reconciled, getAllShadowLogs(), teamsByGameRef.current, eventsRef.current);
          },
          (err) => setCloudError(err)
        );
      } catch (err) {
        if (!cancelled) setCloudError(err as Error);
      }
    })();

    return () => {
      cancelled = true;
      unsubProfile?.();
      unsubBets?.();
    };
  }, [authReady, authUser, appLocked, getLocalProfileDefaults]);

  const persistProfilePatch = useCallback(
    (patch: Partial<UserProfileSettings>) => {
      if (authUser) {
        void updateUserProfilePatch(authUser.uid, patch).catch((err: Error) => setCloudError(err));
      }
    },
    [authUser]
  );

  const persistBetsState = useCallback(
    (next: SavedBet[], changedBets?: SavedBet[]) => {
      setBetsAndRef(next);
      if (authUser) {
        const list = changedBets || next;
        if (list.length === 1) {
          const single = list[0];
          const isExisting = cloudBetIdsRef.current.has(single.id);
          cloudBetIdsRef.current.add(single.id);
          void saveUserBetToCloud(authUser.uid, single, isExisting).catch((err: Error) =>
            setCloudError(err)
          );
        } else if (list.length > 1) {
          const existingSet = new Set(cloudBetIdsRef.current);
          list.forEach((b) => cloudBetIdsRef.current.add(b.id));
          void batchUpsertUserBetsToCloud(authUser.uid, list, existingSet).catch((err: Error) =>
            setCloudError(err)
          );
        }
      } else {
        saveAllBetsRaw(next);
      }
    },
    [authUser, setBetsAndRef]
  );

  const guestBetsToImport = useMemo(() => {
    if (!authUser) return [];
    const local = getAllBetsRaw().filter((b) => !b.del);
    const cloudIds = new Set(allBets.map((b) => b.id));
    return local.filter((b) => !cloudIds.has(b.id));
  }, [authUser, allBets]);

  const handleImportGuestBets = async () => {
    if (!authUser || !guestBetsToImport.length) return;
    setAuthLoading(true);
    setAuthError('');
    try {
      const merged = mergeBets(guestBetsToImport, allBets);
      localStorage.setItem('lp_migrated_owner', authUser.uid);
      persistBetsState(merged, guestBetsToImport);
      setSyncMsg(`Imported ${guestBetsToImport.length} local bet${guestBetsToImport.length > 1 ? 's' : ''}.`);
    } catch (e) {
      setAuthError((e as Error).message || 'Could not import local bets');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleToggleRememberMe = (next: boolean) => {
    setRememberMe(next);
    setRememberMePref(next);
    setAuthPersistence(next);
  };

  const handleSignInGoogle = async () => {
    setAuthLoading(true);
    setAuthError('');
    setBiometricError('');
    try {
      await signInWithGoogle(rememberMe);
      setAppLocked(false);
      setAuthOpen(false);
      setSyncMsg('Signed in and synced.');
    } catch (e) {
      const msg = (e as Error)?.message || 'Sign-in cancelled or failed';
      if (!/popup-closed-by-user|cancelled-popup-request/i.test(msg)) {
        setAuthError(msg);
      }
    } finally {
      setAuthLoading(false);
    }
  };

  useEffect(() => {
    const uid = authUser?.uid;
    if (!uid) return;
    const onOnline = () => {
      void flushPendingPushUnregister(uid);
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [authUser?.uid]);

  const handleSignOut = async () => {
    setAuthLoading(true);
    setAuthError('');
    setBiometricError('');
    try {
      let unregistered = true;
      if (authUser?.uid) {
        const res = await unregisterBackgroundOnSignOut(authUser.uid);
        unregistered = res.unregistered;
        setPushSubscribed(false);
        setPushTestScheduledFor(null);
      }
      await signOutUser();
      resetClosingSyncSession();
      setAppLocked(false);
      setAuthOpen(false);
      setSyncMsg(
        unregistered
          ? 'Signed out.'
          : 'Signed out locally. Could not reach the server to deactivate background alerts while offline.'
      );
    } catch (e) {
      setAuthError((e as Error)?.message || 'Could not sign out');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleEnableBiometric = async () => {
    if (!authUser) return;
    setBiometricBusy(true);
    setBiometricError('');
    try {
      const cfg = await enrollBiometric({
        uid: authUser.uid,
        email: authUser.email,
        displayName: authUser.displayName,
        photoURL: authUser.photoURL,
      });
      setBiometricConfig(cfg);
      setSyncMsg(`${biometricLabel} lock enabled.`);
    } catch (e) {
      const msg = (e as Error)?.message || 'Could not enable biometric lock.';
      setBiometricError(msg);
      showToast(msg);
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleDisableBiometric = () => {
    if (!authUser) return;
    disableBiometric(authUser.uid);
    setBiometricConfig(null);
    setBiometricError('');
    setAppLocked(false);
    setSyncMsg(`${biometricLabel} lock turned off.`);
  };

  const handleToggleBiometric = () => {
    if (biometricConfig?.enabled) {
      handleDisableBiometric();
    } else {
      void handleEnableBiometric();
    }
  };

  const handleToggleAutoLock = (next: boolean) => {
    if (!authUser) return;
    const updated = setStoredBiometricAutoLock(authUser.uid, next);
    if (updated) setBiometricConfig(updated);
  };

  const handleToggleLockOnOpen = (next: boolean) => {
    if (!authUser) return;
    const updated = setStoredBiometricLockOnOpen(authUser.uid, next);
    if (updated) setBiometricConfig(updated);
  };

  const handleUnlockBiometric = async () => {
    if (!authUser) return;
    setBiometricBusy(true);
    setBiometricError('');
    try {
      await verifyBiometric(authUser.uid);
      setAppLocked(false);
    } catch (e) {
      setBiometricError((e as Error)?.message || 'Biometric verification failed.');
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleLockNow = () => {
    if (!authUser || !biometricConfig?.enabled) return;
    setAuthOpen(false);
    setBiometricError('');
    setAppLocked(true);
  };

  // Toast, Banner, Sync message, Debug log
  const [toastMsg, setToastMsg] = useState<string>('');
  const [bannerState, setBannerState] = useState<{ title: string; body: string; kind: 'ok' | 'bad' } | null>(null);
  const [syncMsg, setSyncMsg] = useState<string>('');
  const [pushTestResult, setPushTestResult] = useState<PushTestResultDisplay | null>(null);
  const [pushTestBusy, setPushTestBusy] = useState<boolean>(false);
  const [logs, setLogs] = useState<string[]>([]);
  const toastTimer = useRef<number | null>(null);
  const bannerTimer = useRef<number | null>(null);

  const addLog = useCallback((m: string) => {
    setLogs((prev) => [...prev.slice(-150), m]);
  }, []);

  const showToast = useCallback(
    (m: string) => {
      addLog(m);
      setToastMsg(m);
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
      toastTimer.current = window.setTimeout(() => setToastMsg(''), 6000);
    },
    [addLog]
  );

  const showBanner = useCallback((title: string, body: string, kind: 'ok' | 'bad') => {
    setBannerState({ title, body, kind });
    if (bannerTimer.current) window.clearTimeout(bannerTimer.current);
    bannerTimer.current = window.setTimeout(() => setBannerState(null), 9000);
  }, []);

  const handleSaveOddsKey = useCallback(
    async (apiKey: string) => {
      if (authUser) {
        await ensureUserProfile(authUser, getLocalProfileDefaults());
      }
      const result = await saveUserOddsApiKey(apiKey);
      setOddsServerConfigured(result.configured);
      if (result.quota) setOddsQuota(result.quota);
      if (authUser) {
        try {
          localStorage.setItem(`lp_odds_setup_seen_${authUser.uid}`, '1');
        } catch {
          // ignore storage errors
        }
      }
      void refreshApiMetrics();
      showToast('Personal Odds API key saved.');
    },
    [authUser, getLocalProfileDefaults, refreshApiMetrics, showToast]
  );

  const handleRemoveOddsKey = useCallback(async () => {
    const result = await removeUserOddsApiKey();
    setOddsServerConfigured(result.configured);
    setOddsQuota(result.quota);
    void refreshApiMetrics();
    showToast('Personal Odds API key removed.');
  }, [refreshApiMetrics, showToast]);

  // Games & Today's games
  const [dateStr, setDateStr] = useState<string>(() => auDay(new Date()));
  const [games, setGames] = useState<GameEvent[]>([]);
  const [gamesLoading, setGamesLoading] = useState<boolean>(true);
  const [todayGames, setTodayGames] = useState<GameEvent[] | null>(null);
  const [todayGamesLoading, setTodayGamesLoading] = useState<boolean>(true);
  const eventsRef = useRef<GameEvent[]>([]);
  useEffect(() => {
    const merged = new Map<string, GameEvent>();
    for (const g of games) merged.set(g.id, g);
    for (const g of todayGames || []) {
      if (!merged.has(g.id)) merged.set(g.id, g);
    }
    eventsRef.current = Array.from(merged.values());
  }, [games, todayGames]);

  const loadGames = useCallback(
    async (targetDay: string, forceRefresh = false) => {
      let hadCache = false;
      setGamesLoading(true);
      try {
        const ev = await getGamesWithCache(targetDay, {
          forceRefresh,
          onCached: (cached) => {
            hadCache = true;
            setGames(cached);
            setGamesLoading(false);
            if (targetDay === auDay(new Date())) {
              setTodayGames(cached);
              setTodayGamesLoading(false);
            }
          },
        });
        setGames(ev);
        if (targetDay === auDay(new Date())) {
          setTodayGames(ev);
          setTodayGamesLoading(false);
        }
      } catch (e) {
        if (!hadCache) {
          setGames([]);
          showToast(`Could not load games (${(e as Error).message})`);
        }
      } finally {
        setGamesLoading(false);
      }
    },
    [showToast]
  );

  useEffect(() => {
    void loadGames(dateStr);
  }, [dateStr, loadGames]);

  useEffect(() => {
    const today = auDay(new Date());
    setTodayGamesLoading(true);
    let hadCached = false;
    getGamesWithCache(today, {
      onCached: (cached) => {
        hadCached = true;
        setTodayGames(cached);
        setTodayGamesLoading(false);
      },
    })
      .then((ev) => {
        setTodayGames(ev);
      })
      .catch((e) => {
        if (!hadCached) addLog(`Home games failed: ${(e as Error).message}`);
      })
      .finally(() => setTodayGamesLoading(false));
  }, [addLog]);

  // Hot Streaks Scanner (uses shared teamDay cache instead of per-player ESPN calls)
  const [hotData, setHotData] = useState<HotScanData | null>(() => getHotScanData());
  const [hotScanning, setHotScanning] = useState<boolean>(false);
  const [hotScanMsg, setHotScanMsg] = useState<string>('');
  const [hotN, setHotN] = useState<number>(10);

  const handleScanHot = async () => {
    const day = auDay(new Date());
    setHotScanning(true);
    setHotScanMsg('Finding games…');
    try {
      const ev = (await getGamesWithCache(day)).filter((e) => !e.completed);
      if (!ev.length) {
        setHotScanMsg('No games left to scan today.');
        setHotScanning(false);
        return;
      }

      const inj = new Set<string>();
      try {
        const injMap = await getInjuriesWithCache();
        injMap.forEach((st, pid) => {
          if (/out|susp/i.test(st)) inj.add(pid);
        });
      } catch (e) {
        addLog(`Injuries failed: ${(e as Error).message}`);
      }

      const scanGames: HotScanGame[] = [];
      const players: HotPlayer[] = [];

      for (let idx = 0; idx < ev.length; idx++) {
        const e = ev[idx];
        const t = e.teams.map((tm) => ({ ...tm, players: [] }));
        const gi = scanGames.push({ eid: e.id, start: e.date, name: e.shortName, t }) - 1;
        setHotScanMsg(`Loading team cache… ${idx + 1}/${ev.length}`);

        const docs = await Promise.all(
          t.map((tm) => getTeamDayWithCache(day, tm).catch(() => null))
        );

        docs.forEach((doc, k) => {
          if (!doc) return;
          const oppAbbr = t[1 - k]?.abbr || '';
          doc.roster.forEach((a) => {
            if (inj.has(a.id) || /out|susp/i.test(a.st)) return;
            const lg = doc.gamelogs[a.id];
            if (!lg) return;
            const m = lg.slice(0, 20);
            if (m.length >= 5 && m.reduce((sum, g) => sum + g.MIN, 0) / m.length >= 12) {
              const statVals = {} as Record<StatKey, number[]>;
              STAT_KEYS.forEach((s) => {
                statVals[s] = m.map((g) => g[s] || 0);
              });
              players.push({
                pid: a.id,
                name: a.name,
                team: doc.abbr || t[k].abbr,
                opp: oppAbbr,
                gi,
                v: statVals,
              });
            }
          });
        });

        setHotData({ day, ts: Date.now(), games: [...scanGames], players: [...players] });
      }

      const nextHot: HotScanData = { day, ts: Date.now(), games: scanGames, players };
      try {
        saveHotScanData(nextHot);
      } catch (e) {
        showToast(`Could not save scan: ${(e as Error).message}`);
      }
      setHotData(nextHot);
      setHotScanMsg('');
      void refreshApiMetrics();
    } catch (e) {
      setHotScanMsg('');
      showToast(`Scan failed: ${(e as Error).message}`);
    } finally {
      setHotScanning(false);
    }
  };

  // Current Game & Pick Flow State
  const [curGame, setCurGame] = useState<{ name: string; eid: string; start: string }>({
    name: '',
    eid: '',
    start: '',
  });
  const [teams, setTeams] = useState<TeamInfo[]>([]);
  const [rostersLoading, setRostersLoading] = useState<boolean>(false);
  const [rostersRefreshing, setRostersRefreshing] = useState<boolean>(false);
  const [outSet, setOutSet] = useState<Set<string>>(new Set());
  const [analysedOutSet, setAnalysedOutSet] = useState<Set<string>>(new Set());
  const [minWo, setMinWo] = useState<number>(3);
  const [minMin, setMinMin] = useState<number>(0);
  const [analyzing, setAnalyzing] = useState<boolean>(false);
  const [analyzeProgress, setAnalyzeProgress] = useState<string>('');
  const [gameCtx, setGameCtx] = useState<GameContext | null>(null);
  const activeCtxGameId = useRef<string>('');
  const teamDayGamelogsRef = useRef<Record<string, Record<string, GameLogEntry[]>>>({});

  // Candidates & Legs Screen State
  const [teamsByGame, setTeamsByGame] = useState<Record<string, TeamInfo[]>>({});
  const teamsByGameRef = useRef<Record<string, TeamInfo[]>>(teamsByGame);
  useEffect(() => {
    teamsByGameRef.current = teamsByGame;
  }, [teamsByGame]);
  const [ctxByGame, setCtxByGame] = useState<Record<string, GameContext>>({});
  const [pickedLegs, setPickedLegs] = useState<CandidateLeg[]>([]);
  const [cands, setCands] = useState<CandidateLeg[]>([]);
  const [diag, setDiag] = useState<{ n: number; short: number; mins: number }>({ n: 0, short: 0, mins: 0 });
  const [statTab, setStatTab] = useState<StatKey>('PTS');
  const [hotOnly, setHotOnly] = useState<boolean>(false);
  const [bookmakers, setBookmakers] = useState<Bookmaker[] | null>(null);
  const [selectedBkIdx, setSelectedBkIdx] = useState<number>(0);
  const [oddsMsg, setOddsMsg] = useState<string>('');
  const [oddsLoading, setOddsLoading] = useState<boolean>(false);
  const [injMsg, setInjMsg] = useState<string>('');
  const [injLoading, setInjLoading] = useState<boolean>(false);
  const [newOuts, setNewOuts] = useState<string[]>([]);

  // Multi Slip Sheet
  const [slipOpen, setSlipOpen] = useState<boolean>(false);
  const [slipMultis, setSlipMultis] = useState<MultiSlip[]>([]);
  const [slipReqCount, setSlipReqCount] = useState<number>(1);
  const [slipSkipped, setSlipSkipped] = useState<number>(0);
  const [slipBuildSummary, setSlipBuildSummary] = useState<AutoMultiBuildSummary | null>(null);
  const [shadowLogs, setShadowLogs] = useState<ShadowLegLog[]>(() => getAllShadowLogs());
  const refreshShadowLogs = useCallback(() => {
    setShadowLogs(getAllShadowLogs());
  }, []);

  // Modal State
  const [modal, setModal] = useState<ModalState>({ type: 'none' });
  const [shareSlip, setShareSlip] = useState<ShareableSlip | null>(null);

  // Live Boxscores & Settlement
  const [liveBoxes, setLiveBoxes] = useState<Record<string, BoxScoreResult>>({});
  const liveBoxesRef = useRef<Record<string, BoxScoreResult>>({});
  const [settling, setSettling] = useState<boolean>(false);
  const settlingRef = useRef<boolean>(false);
  const triedAutoSettle = useRef<Set<string>>(new Set());

  // Game Completion & Data Sync Verification State
  const [syncCheckDay, setSyncCheckDay] = useState<string>(() => auDay(new Date()));
  const [syncDayGames, setSyncDayGames] = useState<Record<string, GameEvent[]>>({});
  const [syncDayLoading, setSyncDayLoading] = useState<boolean>(false);
  const [syncDayErrorByDay, setSyncDayErrorByDay] = useState<Record<string, string | null>>({});
  const [syncBoxErrorsByEid, setSyncBoxErrorsByEid] = useState<Record<string, string | undefined>>({});
  const [lastSyncAtByDay, setLastSyncAtByDay] = useState<Record<string, number>>({});
  const syncCheckInFlightRef = useRef<Set<string>>(new Set());

  const navigate = useCallback((next: Stage) => {
    setStage(next);
    if (next >= 1 && next <= 3) setPickStage(next);
    window.scrollTo({ top: 0 });
  }, []);

  const openStatsLab = useCallback(
    (fromStage: 0 | 4) => {
      setStatsLabReturnStage(fromStage);
      setStatsLabPlayerId(null);
      setStatsLabGameId(null);
      navigate(8);
    },
    [navigate]
  );

  useEffect(() => {
    if (authReady && stage === 7 && !isAdmin) {
      setStage(5);
    }
  }, [authReady, isAdmin, stage]);

  useEffect(() => {
    if (authReady && stage === 7 && !isAdmin) {
      setStage(5);
    }
  }, [authReady, isAdmin, stage]);

  const refreshPushState = useCallback(async () => {
    const [cfg, sub] = await Promise.all([fetchVapidConfig(), getCurrentPushSubscription()]);
    setPushServerConfigured(cfg.configured);
    setPushSubscribed(Boolean(sub));
    if (typeof window !== 'undefined' && 'Notification' in window) {
      setNotifPerm(
        Notification.permission === 'granted'
          ? 'Allowed'
          : Notification.permission === 'denied'
            ? 'Blocked'
            : 'Tap to allow'
      );
    }
  }, []);

  useEffect(() => {
    const applyDeepLink = (searchStr: string) => {
      const params = new URLSearchParams(searchStr);
      const tab = params.get('tab');
      const notifType = params.get('type');
      const betIdParam = Number(params.get('betId'));
      if (tab === 'home' || notifType === 'weekly_review') {
        setStage(0);
        try {
          window.history.replaceState({}, '', window.location.pathname);
        } catch {
          // ignore history errors
        }
        return;
      }
      if (tab === 'bets' || (Number.isFinite(betIdParam) && betIdParam > 0)) {
        setBetsView('bets');
        setStage(4);
        if (Number.isFinite(betIdParam) && betIdParam > 0) {
          setHighlightedBetId(betIdParam);
        }
        try {
          window.history.replaceState({}, '', window.location.pathname);
        } catch {
          // ignore history errors
        }
      }
    };

    applyDeepLink(window.location.search);

    if (!('serviceWorker' in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const data = event.data as
        | { type?: string; betId?: number | string; url?: string; notifType?: string }
        | undefined;
      if (!data || data.type !== 'NOTIFICATION_CLICK') return;
      clearAppBadge();
      if (data.notifType === 'weekly_review') {
        setStage(0);
        return;
      }
      if (data.url) {
        try {
          const parsedUrl = new URL(data.url, window.location.origin);
          if (parsedUrl.origin === window.location.origin) {
            applyDeepLink(parsedUrl.search);
            if (parsedUrl.searchParams.get('tab') === 'home') return;
          }
        } catch {
          // ignore invalid url
        }
      }
      setBetsView('bets');
      setStage(4);
      const parsedId = Number(data.betId);
      if (Number.isFinite(parsedId) && parsedId > 0) {
        setHighlightedBetId(parsedId);
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
  }, []);

  useEffect(() => {
    if (!highlightedBetId) return;
    const t = window.setTimeout(() => setHighlightedBetId(null), 8000);
    return () => window.clearTimeout(t);
  }, [highlightedBetId]);

  const syncNow = useCallback(
    async (silent: boolean) => {
      const { u } = getSheetConfig();
      if (!u) {
        if (!silent) {
          const cfg = getSheetConfig();
          setModal({ type: 'sheet', url: cfg.u, token: cfg.t });
        }
        return;
      }
      if (!silent) setSyncMsg('Syncing…');
      try {
        const result = await syncWithSheet(silent, allBetsRef.current, Boolean(authUser));
        if (result) {
          const currentLatest = allBetsRef.current;
          const prevById = new Map(currentLatest.map((b) => [b.id, b]));
          const latest = mergeBets(currentLatest, result.merged);
          const changedBets = latest.filter((b) => {
            const prev = prevById.get(b.id);
            if (!prev) return true;
            return (
              (b.upd || 0) > (prev.upd || 0) ||
              b.stake !== prev.stake ||
              b.odds !== prev.odds ||
              b.status !== prev.status ||
              Boolean(b.del) !== Boolean(prev.del)
            );
          });
          if (changedBets.length > 0 || latest.length !== currentLatest.length) {
            persistBetsState(latest, changedBets);
          }
          if (!silent) setSyncMsg(`Synced at ${result.syncedAt}`);
        }
      } catch (e) {
        if (!silent) {
          setSyncMsg('');
          showToast(`Sync failed: ${(e as Error).message}`);
        } else {
          addLog(`Sync failed: ${(e as Error).message}`);
        }
      }
    },
    [addLog, authUser, persistBetsState, showToast]
  );

  const handlePickGame = useCallback(
    async (rawTeams: TeamInfo[], shortName: string, eid: string, start: string) => {
      const targetDay = auDay(start ? new Date(start) : new Date());
      setCurGame({ name: shortName, eid, start });
      setGameCtx(null);
      activeCtxGameId.current = eid;
      setBookmakers(null);
      setOddsMsg('');
      setInjMsg('');
      setNewOuts([]);
      setOutSet(new Set());
      setTeams(rawTeams);
      setTeamsByGame((prev) => ({ ...prev, [eid]: rawTeams }));
      setRostersLoading(true);
      setRostersRefreshing(true);
      navigate(2);

      void fetchGameContextWithCache(
        rawTeams,
        eid,
        start,
        (base) => {
          setCtxByGame((prev) => ({ ...prev, [eid]: base }));
          if (activeCtxGameId.current === eid) setGameCtx(base);
        },
        (full) => {
          setCtxByGame((prev) => ({ ...prev, [eid]: full }));
          if (activeCtxGameId.current === eid) setGameCtx(full);
        },
        addLog
      );

      try {
        const injuriesPromise = getInjuriesWithCache(eid).catch((e) => {
          addLog(`Injuries failed: ${(e as Error).message}`);
          return new Map<string, string>();
        });

        const progressiveTeams: TeamInfo[] = rawTeams.map((tm) => ({ ...tm }));
        const preOut = new Set<string>();

        const applyTeamDocToState = (idx: number, roster: TeamInfo['players'], gamelogs: Record<string, GameLogEntry[]>, injMap: Map<string, string>) => {
          const docId = `${targetDay}_${rawTeams[idx].id}`;
          teamDayGamelogsRef.current[docId] = gamelogs;
          const mergedPlayers = roster.map((p) => {
            const st = injMap.get(p.id) || p.st || '';
            if (/out|susp/i.test(st)) preOut.add(p.id);
            return { ...p, st };
          });
          progressiveTeams[idx] = { ...rawTeams[idx], players: mergedPlayers };
          if (activeCtxGameId.current === eid) {
            setTeams([...progressiveTeams]);
            setTeamsByGame((prev) => ({ ...prev, [eid]: [...progressiveTeams] }));
            setOutSet(new Set(preOut));
            setRostersLoading(false);
          }
        };

        const freshDocs = await Promise.all(
          rawTeams.map((tm, idx) =>
            getTeamDayWithCache(targetDay, tm, {
              onCached: (cachedDoc) => {
                applyTeamDocToState(idx, cachedDoc.roster, cachedDoc.gamelogs, new Map());
              },
            })
          )
        );

        const injMap = await injuriesPromise;
        preOut.clear();
        freshDocs.forEach((doc, idx) => {
          applyTeamDocToState(idx, doc.roster, doc.gamelogs, injMap);
        });
        void refreshApiMetrics();
      } catch (e) {
        showToast(`Could not load rosters (${(e as Error).message})`);
        navigate(1);
      } finally {
        setRostersLoading(false);
        setRostersRefreshing(false);
      }
    },
    [addLog, navigate, refreshApiMetrics, showToast]
  );

  const runAnalysis = useCallback(
    async (overrideOut?: Set<string>) => {
      const targetOut = overrideOut || outSet;
      const targetDay = auDay(curGame.start ? new Date(curGame.start) : new Date());
      setAnalysedOutSet(new Set(targetOut));
      setAnalyzing(true);
      setCands([]);
      setDiag({ n: 0, short: 0, mins: 0 });
      setAnalyzeProgress(`Loading team logs… 0/${teams.length}`);
      navigate(3);

      const allFound: CandidateLeg[] = [];
      const shadowEntries: ShadowLegLog[] = [];
      const diagCounter = { n: 0, short: 0, mins: 0 };
      const outNames = teams.flatMap((t) => t.players.filter((p) => targetOut.has(p.id)).map((p) => p.name));
      const hoursToTip = curGame.start
        ? Math.max(0, (new Date(curGame.start).getTime() - Date.now()) / 3600000)
        : 0;
      const activeCtx = (curGame.eid && ctxByGame[curGame.eid]) || gameCtx;
      let teamsDone = 0;

      try {
        await Promise.all(
          teams.map(async (tm) => {
            const docId = `${targetDay}_${tm.id}`;
            let logsMap = teamDayGamelogsRef.current[docId];
            const hasCompleteCoverage =
              logsMap &&
              Object.values(logsMap).some(
                (arr) => Array.isArray(arr) && arr.some((g) => typeof g.BLK === 'number' && typeof g.STL === 'number')
              );
            if (!logsMap || !Object.keys(logsMap).length || !hasCompleteCoverage) {
              try {
                const doc = await getTeamDayWithCache(targetDay, tm);
                logsMap = doc.gamelogs;
                teamDayGamelogsRef.current[docId] = logsMap;
              } catch {
                logsMap = {};
                addLog(`Team log failed: ${tm.abbr}`);
              }
            }

            const played: Record<string, Set<string>> = {};
            Object.keys(logsMap).forEach((id) => {
              played[id] = new Set(logsMap[id].map((g) => g.id));
            });

            const absent = [...targetOut].filter((id) => tm.players.some((p) => p.id === id));
            const missing = absent.some((id) => !logsMap[id]);
            if (missing) {
              showToast(`${tm.abbr}: an out player's log failed, so with-out split was skipped`);
            }

            tm.players
              .filter((p) => !targetOut.has(p.id) && logsMap[p.id])
              .forEach((p) => {
                const lg = logsMap[p.id];
                const n5 = lg.slice(0, 5);
                diagCounter.n++;
                if (n5.length < 5) {
                  diagCounter.short++;
                  return;
                }
                const avgMin5 = n5.reduce((a, g) => a + g.MIN, 0) / 5;
                if (avgMin5 < minMin) {
                  diagCounter.mins++;
                  return;
                }
                const useWo = absent.length > 0 && !missing;
                const wo = useWo
                  ? lg.filter((g) => absent.every((o) => !played[o]?.has(g.id))).slice(0, 5)
                  : n5;
                const small = useWo && wo.length < minWo;

                STAT_KEYS.forEach((s) => {
                  const [lo, hi] = RANGES[s];
                  const lines: number[] = [];
                  for (let t = lo; t <= hi; t++) {
                    if (n5.every((g) => (g[s] ?? 0) >= t) && wo.every((g) => (g[s] ?? 0) >= t)) {
                      lines.push(t);
                    }
                  }
                  if (lines.length) {
                    const selLine = lines[lines.length - 1];
                    const last5Vals = n5.map((g) => g[s] ?? 0);
                    const last10Vals = lg.slice(0, 10).map((g) => g[s] ?? 0);
                    const woVals = wo.map((g) => g[s] ?? 0);
                    const v20 = lg.slice(0, 20).map((g) => g[s] ?? 0);
                    const modelProb = computePreMatchModelProb({
                      v: v20,
                      last10: last10Vals,
                      last5: last5Vals,
                      withoutValues: woVals,
                      woOn: useWo,
                      line: selLine,
                    });
                    const cand: CandidateLeg = {
                      pid: p.id,
                      name: p.name,
                      team: tm.abbr,
                      stat: s,
                      lines,
                      sel: selLine,
                      n: last5Vals,
                      w: woVals,
                      woOn: useWo,
                      small,
                      inj: p.st || '',
                      v: v20,
                      odds: null,
                      avgMin5: +avgMin5.toFixed(1),
                      eid: curGame.eid,
                      game: curGame.name,
                      start: curGame.start,
                      modelProb,
                    };
                    allFound.push(cand);

                    if (curGame.eid) {
                      const avg5 = last5Vals.reduce((a, b) => a + b, 0) / last5Vals.length;
                      const defR = oppDefRatio(cand, teams, activeCtx);
                      const nowTs = Date.now();
                      shadowEntries.push({
                        id: `${curGame.eid}|${p.id}|${s}|${selLine}`,
                        pid: p.id,
                        name: p.name,
                        team: tm.abbr,
                        stat: s,
                        line: selLine,
                        odds: null,
                        modelProb,
                        implied: null,
                        edge: null,
                        streak: streakOf(cand),
                        last5: last5Vals,
                        last10: last10Vals,
                        withoutValues: woVals,
                        avgMin5,
                        spread: activeCtx?.spread ?? null,
                        b2b: Boolean(activeCtx?.b2b?.[tm.abbr]),
                        oppDef: defR != null ? Math.round((defR - 1) * 10000) / 100 : null,
                        outPlayers: outNames,
                        hoursToTip,
                        avgDivLine: selLine > 0 ? avg5 / selLine : 0,
                        game: curGame.name,
                        eid: curGame.eid,
                        start: curGame.start,
                        res: null,
                        act: null,
                        settled: false,
                        createdAt: nowTs,
                        selectionTs: nowTs,
                        marketChecked: false,
                        oddsStatus: 'not_checked',
                        schemaVersion: 2,
                      });
                    }
                  }
                });
              });

            teamsDone++;
            setCands([...allFound]);
            setDiag({ ...diagCounter });
            setStatTab((prev) =>
              allFound.some((c) => c.stat === prev)
                ? prev
                : STAT_KEYS.find((s) => allFound.some((c) => c.stat === s)) || 'PTS'
            );
            setAnalyzeProgress(
              teamsDone < teams.length
                ? `Loading team logs… ${teamsDone}/${teams.length} · ${allFound.length} legs ready`
                : ''
            );
          })
        );

        if (shadowEntries.length) {
          recordShadowLogs(shadowEntries);
          refreshShadowLogs();
          const mergedTeamsMap = curGame.eid ? { ...teamsByGame, [curGame.eid]: teams } : teamsByGame;
          void syncWatchGamesAndShadowLogs(allBetsRef.current, getAllShadowLogs(), mergedTeamsMap, eventsRef.current).then(() =>
            refreshShadowLogs()
          );
        }
        setStatTab(STAT_KEYS.find((s) => allFound.some((c) => c.stat === s)) || 'PTS');
        setAnalyzeProgress('');
        void refreshApiMetrics();
      } finally {
        setAnalyzing(false);
      }
    },
    [
      addLog,
      ctxByGame,
      curGame,
      gameCtx,
      minMin,
      minWo,
      navigate,
      outSet,
      refreshApiMetrics,
      refreshShadowLogs,
      showToast,
      teams,
      teamsByGame,
    ]
  );

  const syncPickedAndShadowOdds = useCallback(
    (updatedCands: CandidateLeg[], bkTitle?: string, bkKey?: string) => {
      const lookupTs = Date.now();
      updatedCands.forEach((c) => {
        const legEid = c.eid || curGame.eid;
        if (!legEid) return;
        const resolvedTitle = c.bookmakerTitle || bkTitle;
        const resolvedKey = c.bookmakerKey || bkKey;
        if (c.odds != null && c.odds > 0) {
          const pricingSource =
            c.pricingLineMatch === 'half_lower'
              ? 'bookmaker_half_lower'
              : c.pricingLineMatch === 'exact'
                ? 'bookmaker_exact'
                : 'manual';
          updateShadowLogOdds(legEid, c.pid, c.stat, c.sel, c.odds, resolvedTitle, true, {
            bookmakerKey: resolvedKey,
            buildMarketLine: c.buildMarketLine ?? c.sel,
            pricingSource,
            lookupTs,
          });
        } else if (resolvedTitle || resolvedKey || c.offered === false) {
          updateShadowLogOdds(legEid, c.pid, c.stat, c.sel, null, resolvedTitle, false, {
            bookmakerKey: resolvedKey,
            lookupTs,
          });
        }
      });
      refreshShadowLogs();
      setPickedLegs((prev) =>
        prev.map((p) => {
          const match = updatedCands.find(
            (c) =>
              c.pid === p.pid &&
              c.stat === p.stat &&
              (c.eid || curGame.eid) === (p.eid || curGame.eid)
          );
          if (!match) return p;
          const hasPrices = Boolean(match.prices && Object.keys(match.prices).length > 0);
          const rawLinePrice = match.prices ? match.prices[p.sel] : undefined;
          const nextOdds =
            rawLinePrice && rawLinePrice > 0
              ? rawLinePrice
              : hasPrices
                ? null
                : match.odds != null && match.odds > 0
                  ? match.odds
                  : p.odds;
          const nextOffered = nextOdds != null && nextOdds > 0 ? true : hasPrices ? false : match.offered ?? p.offered;
          return {
            ...p,
            prices: match.prices || p.prices,
            odds: nextOdds,
            offered: nextOffered,
            bookmakerKey: match.bookmakerKey ?? p.bookmakerKey,
            bookmakerTitle: match.bookmakerTitle ?? p.bookmakerTitle,
            buildMarketLine:
              match.sel === p.sel ? match.buildMarketLine ?? p.buildMarketLine : p.buildMarketLine,
            pricingLineMatch:
              match.sel === p.sel ? match.pricingLineMatch ?? p.pricingLineMatch : p.pricingLineMatch,
          };
        })
      );
    },
    [curGame.eid, refreshShadowLogs]
  );

  // Server-side Odds API actions (10-min shared cache, key stays on server, 500 credits/mo free tier)
  const handleGetOdds = async () => {
    if (!authUser) {
      setAuthOpen(true);
      setOddsMsg('Sign in with Google to load live odds.');
      return;
    }
    const matchedGame = [...(games || []), ...(todayGames || [])].find((g) => g.id === curGame.eid);
    if (matchedGame?.completed) {
      setOddsMsg('This game has already finished — skipping live odds fetch.');
      return;
    }
    setOddsLoading(true);
    setOddsMsg('');
    try {
      const neededStats = Array.from(new Set(cands.map((c) => c.stat)));
      const primaryRes = await fetchEventOdds(teams, neededStats, {
        eid: curGame.eid,
        game: curGame.name,
        start: curGame.start,
      });
      let bks = primaryRes.bookmakers;
      let totalCreditsUsed = primaryRes.creditsUsed;
      let anyFreshFetch = !primaryRes.cached;
      let finalStale = Boolean(primaryRes.stale);
      let finalQuota = primaryRes.quota;
      let finalWarning = primaryRes.warning;

      setOddsServerConfigured(true);
      if (finalQuota) setOddsQuota(finalQuota);
      setBookmakers(bks);
      if (!bks.length) {
        if (curGame.eid) {
          markShadowEventLookupFailed(curGame.eid);
          refreshShadowLogs();
        }
        setOddsMsg('No bookmakers returned for this game.');
        return;
      }
      const sbIdx = bks.findIndex((b) => /sportsbet/i.test(b.key));
      const idx = sbIdx >= 0 ? sbIdx : 0;
      setSelectedBkIdx(idx);

      let applied = applyBookmakerPrices(cands, bks[idx]);
      const existingSelectedMarketKeys = new Set(bks[idx].markets.map((m) => m.key));
      const unpricedStats = Array.from(
        new Set(
          applied.nextCands
            .filter((c) => !(c.odds != null && c.odds > 0))
            .map((c) => c.stat)
        )
      ).filter((s) => BASE_MARKET_KEYS[s] && !existingSelectedMarketKeys.has(BASE_MARKET_KEYS[s]));

      const canFallbackBase =
        unpricedStats.length > 0 &&
        (finalQuota?.remaining == null || finalQuota.remaining >= unpricedStats.length + 3);

      if (canFallbackBase) {
        try {
          const baseKeys = unpricedStats.map((s) => BASE_MARKET_KEYS[s]);
          const baseRes = await fetchEventOdds(teams, unpricedStats, {
            eid: curGame.eid,
            game: curGame.name,
            start: curGame.start,
            marketKeys: baseKeys,
          });
          totalCreditsUsed += baseRes.creditsUsed;
          if (!baseRes.cached) anyFreshFetch = true;
          if (baseRes.stale) finalStale = true;
          if (baseRes.quota) finalQuota = baseRes.quota;
          if (baseRes.warning && !finalWarning) finalWarning = baseRes.warning;

          if (baseRes.bookmakers.length) {
            const mergedByKey = new Map<string, Bookmaker>();
            bks.forEach((bk) => {
              mergedByKey.set(bk.key, { ...bk, markets: [...bk.markets] });
            });
            baseRes.bookmakers.forEach((bk) => {
              const prev = mergedByKey.get(bk.key);
              if (!prev) {
                mergedByKey.set(bk.key, bk);
                return;
              }
              const byMarketKey = new Map(prev.markets.map((m) => [m.key, m]));
              bk.markets.forEach((m) => byMarketKey.set(m.key, m));
              mergedByKey.set(bk.key, {
                ...prev,
                title: bk.title || prev.title,
                markets: Array.from(byMarketKey.values()),
              });
            });
            bks = Array.from(mergedByKey.values());
            setBookmakers(bks);
            if (finalQuota) setOddsQuota(finalQuota);
            const refreshedBk = bks[idx] || bks.find((b) => b.key === bks[idx]?.key);
            if (refreshedBk) {
              applied = applyBookmakerPrices(cands, refreshedBk);
            }
          }
        } catch {
          // Non-fatal: keep alternate-market pricing already resolved
        }
      }

      const { nextCands, pricedCount } = applied;
      const activeBk = bks[idx];
      setCands(nextCands);
      syncPickedAndShadowOdds(nextCands, activeBk.title, activeBk.key);
      void syncWatchGamesAndShadowLogs(allBetsRef.current, getAllShadowLogs(), teamsByGame, eventsRef.current).then(() =>
        refreshShadowLogs()
      );
      const creditNote = !anyFreshFetch
        ? finalStale
          ? 'cached · monthly limit reached'
          : 'shared cache · 0 credits'
        : `${totalCreditsUsed} credit${totalCreditsUsed === 1 ? '' : 's'} used`;
      const remNote =
        finalQuota?.remaining != null
          ? ` · ${finalQuota.remaining}${finalQuota.monthlyLimit != null ? `/${finalQuota.monthlyLimit}` : ''} left`
          : '';
      const adminCreditSuffix = isAdmin ? ` (${creditNote}${remNote})` : '';
      setOddsMsg(
        finalWarning
          ? `${finalWarning} (${pricedCount} of ${nextCands.length} legs priced by ${activeBk.title})`
          : `${pricedCount} of ${nextCands.length} legs priced by ${activeBk.title}${adminCreditSuffix}. Type any missing odds by hand.`
      );
      void refreshApiMetrics();
    } catch (e) {
      if (curGame.eid) {
        markShadowEventLookupFailed(curGame.eid);
        refreshShadowLogs();
      }
      const msg = (e as Error).message || 'Could not load odds';
      if (msg.includes('not configured')) {
        setOddsServerConfigured(false);
        showToast('Odds API is not configured on the server yet.');
      } else {
        if (msg.includes('limit reached')) void refreshApiMetrics();
        showToast(`Odds failed: ${msg}`);
      }
    } finally {
      setOddsLoading(false);
    }
  };

  const handleSelectBookmaker = (idx: number) => {
    setSelectedBkIdx(idx);
    if (!bookmakers || !bookmakers[idx]) return;
    const { nextCands, pricedCount } = applyBookmakerPrices(cands, bookmakers[idx]);
    setCands(nextCands);
    syncPickedAndShadowOdds(nextCands, bookmakers[idx].title, bookmakers[idx].key);
    void syncWatchGamesAndShadowLogs(allBetsRef.current, getAllShadowLogs(), teamsByGame, eventsRef.current).then(() =>
      refreshShadowLogs()
    );
    setOddsMsg(`${pricedCount} of ${nextCands.length} legs priced by ${bookmakers[idx].title}. Type any missing odds by hand.`);
  };

  // Injury recheck on Legs screen (3-min shared server cache)
  const handleRecheckInjuries = async () => {
    setInjLoading(true);
    setNewOuts([]);
    try {
      const st = await getInjuriesWithCache(curGame.eid);
      const teamIds = new Set(teams.flatMap((t) => t.players.map((p) => p.id)));
      const findName = (id: string) => {
        for (const t of teams) {
          const p = t.players.find((x) => x.id === id);
          if (p) return p.name;
        }
        return id;
      };
      const nowOut = [...st].filter(([id, v]) => teamIds.has(id) && /out|susp/i.test(v)).map(([id]) => id);
      const newlyOut = nowOut.filter((id) => !analysedOutSet.has(id));
      setNewOuts(newlyOut);
      setCands((prev) => prev.map((c) => ({ ...c, inj: st.get(c.pid) || '' })));
      const when = new Date().toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
      if (newlyOut.length) {
        setInjMsg(
          `${newlyOut.map(findName).join(', ')} ${newlyOut.length > 1 ? 'are' : 'is'} now ruled out. Checked ${when}.`
        );
      } else {
        setInjMsg(`No new players ruled out. Checked ${when}. Questionable players are tagged on their cards.`);
      }
      void refreshApiMetrics();
    } catch (e) {
      setInjMsg('Could not check injuries.');
      showToast(`Injury check failed: ${(e as Error).message}`);
    } finally {
      setInjLoading(false);
    }
  };

  const handleRerunWithoutNewOuts = async () => {
    const combined = new Set([...analysedOutSet, ...newOuts]);
    setOutSet(combined);
    setNewOuts([]);
    setInjMsg('Rebuilding legs…');
    await runAnalysis(combined);
    setInjMsg('Legs rebuilt without the new outs.');
  };

  // Build Multis
  const currentInsights = useMemo(() => computeInsights(activeBets), [activeBets]);

  const handleChangeMaxLegs = useCallback(
    (nextRaw: number) => {
      const next = clampMaxLegs(nextRaw);
      setMaxLegs(next);
      setMaxLegsState(next);
      persistProfilePatch({ maxLegs: next });
    },
    [persistProfilePatch]
  );

  const handleBuildAuto = () => {
    const buildTs = Date.now();
    const result = buildAutoMultis(cands, null, activeBets, currentInsights, {
      buildTimestamp: buildTs,
      maxLegs: maxLegsState,
    });
    setSlipMultis(result.multis);
    setSlipReqCount(result.multis.length);
    setSlipSkipped(result.skippedCount);
    setSlipBuildSummary(result.summary);
    recordShadowBuildOutcome(result.evaluations, result.multis, buildTs);
    refreshShadowLogs();
    void syncWatchGamesAndShadowLogs(allBetsRef.current, getAllShadowLogs(), teamsByGame, eventsRef.current).then(() =>
      refreshShadowLogs()
    );
    setSlipOpen(true);
  };

  const handleBuildManual = () => {
    if (!pickedLegs.length) return;
    const total = pickedLegs.reduce((a, c) => a * ((c.odds ?? 0) > 0 ? (c.odds ?? 1) : 1), 1);
    setSlipBuildSummary(null);
    setSlipMultis([
      {
        legs: pickedLegs,
        total,
        same: new Set(pickedLegs.map((c) => c.name)).size < pickedLegs.length,
        manual: true,
      },
    ]);
    setSlipReqCount(1);
    setSlipSkipped(0);
    setSlipOpen(true);
  };

  const handleTogglePick = (idx: number) => {
    const target = cands[idx];
    if (!target) return;
    const targetEid = target.eid || curGame.eid;
    setPickedLegs((prev) => {
      const exists = prev.some(
        (p) => p.pid === target.pid && p.stat === target.stat && (p.eid || '') === targetEid
      );
      if (exists) {
        return prev.filter(
          (p) => !(p.pid === target.pid && p.stat === target.stat && (p.eid || '') === targetEid)
        );
      }
      return [
        ...prev,
        {
          ...target,
          eid: targetEid,
          game: target.game || curGame.name,
          start: target.start || curGame.start,
          pick: true,
        },
      ];
    });
  };

  const handleRemovePickedLeg = (leg: CandidateLeg) => {
    const targetEid = leg.eid || curGame.eid;
    setPickedLegs((prev) =>
      prev.filter((p) => !(p.pid === leg.pid && p.stat === leg.stat && (p.eid || '') === targetEid))
    );
  };

  const handleClearPickedLegs = () => {
    setPickedLegs([]);
  };

  const handleUpdateManualLegOdds = (legIndex: number, odds: number | null) => {
    const currentLeg = pickedLegs[legIndex];
    if (!currentLeg) return;
    const cleanOdds = odds != null && odds > 0 ? odds : null;
    const nextOffered = cleanOdds != null ? true : currentLeg.offered;
    const nextPicked = pickedLegs.map((p, i) =>
      i === legIndex ? { ...p, odds: cleanOdds, offered: nextOffered } : p
    );
    setPickedLegs(nextPicked);

    const targetEid = currentLeg.eid || curGame.eid;
    setCands((prev) =>
      prev.map((c) =>
        c.pid === currentLeg.pid && c.stat === currentLeg.stat && (c.eid || curGame.eid) === targetEid
          ? { ...c, odds: cleanOdds, offered: nextOffered }
          : c
      )
    );
    if (cleanOdds != null) {
      updateShadowLogOdds(
        targetEid,
        currentLeg.pid,
        currentLeg.stat,
        currentLeg.sel,
        cleanOdds,
        bookmakers?.[selectedBkIdx]?.title,
        true,
        {
          bookmakerKey: bookmakers?.[selectedBkIdx]?.key,
          buildMarketLine: currentLeg.sel,
          pricingSource: 'manual',
          lookupTs: Date.now(),
        }
      );
      refreshShadowLogs();
    }

    const total = nextPicked.reduce((a, c) => a * ((c.odds ?? 0) > 0 ? (c.odds ?? 1) : 1), 1);
    setSlipMultis([
      {
        legs: nextPicked,
        total,
        same: new Set(nextPicked.map((c) => c.name)).size < nextPicked.length,
        manual: true,
      },
    ]);
  };

  const handleRemoveManualLeg = (legIndex: number) => {
    const nextPicked = pickedLegs.filter((_, i) => i !== legIndex);
    setPickedLegs(nextPicked);
    if (!nextPicked.length) {
      setSlipMultis([]);
      setSlipOpen(false);
      return;
    }
    const total = nextPicked.reduce((a, c) => a * ((c.odds ?? 0) > 0 ? (c.odds ?? 1) : 1), 1);
    setSlipMultis([
      {
        legs: nextPicked,
        total,
        same: new Set(nextPicked.map((c) => c.name)).size < nextPicked.length,
        manual: true,
      },
    ]);
  };

  const makeSavedBet = (m: MultiSlip, index: number, stake: number, actualOdds: number): SavedBet => {
    const legEids = Array.from(new Set(m.legs.map((c) => c.eid || curGame.eid).filter(Boolean)));
    const legGameNames = Array.from(new Set(m.legs.map((c) => c.game || curGame.name).filter(Boolean)));
    const isSingleGame = legEids.length <= 1;
    const rawGameTitle =
      legGameNames.length <= 1
        ? legGameNames[0] || curGame.name || 'Game'
        : `${legGameNames.slice(0, 2).join(' · ')}${legGameNames.length > 2 ? ` +${legGameNames.length - 2}` : ''}`;
    const earliestStart =
      m.legs
        .map((c) => c.start)
        .filter((s): s is string => Boolean(s))
        .sort()[0] || curGame.start;

    return {
      id: Date.now() + index,
      upd: Date.now(),
      game: rawGameTitle.slice(0, 80),
      eid: isSingleGame ? legEids[0] || curGame.eid || undefined : undefined,
      start: earliestStart ? earliestStart.slice(0, 40) : undefined,
      stake,
      odds: actualOdds || m.total,
      status: 'pending',
      calc: +m.total.toFixed(3),
      conf: Math.round(confidenceOf(m.legs, teams, gameCtx, currentInsights, teamsByGame, ctxByGame).score),
      legs: m.legs.map((c) => ({
        pid: c.pid,
        name: c.name,
        stat: c.stat,
        line: c.sel,
        odds: c.odds ?? 0,
        res: null,
        k: streakOf(c),
        m: +marginOf(c).toFixed(2),
        avgMin: c.avgMin5 != null ? +c.avgMin5.toFixed(1) : undefined,
        eid: c.eid || curGame.eid || undefined,
        game: c.game || curGame.name || undefined,
        start: c.start || curGame.start || undefined,
      })),
    };
  };

  const handleSaveBet = (index: number, stake: number, actualOdds: number) => {
    const m = slipMultis[index];
    if (!m) return;
    const bet = makeSavedBet(m, index, stake, actualOdds);
    const updated = [bet, ...allBetsRef.current];
    persistBetsState(updated, [bet]);
    const bookmakerByLegId: Record<string, { bookmaker?: string; bookmakerKey?: string | null }> = {};
    m.legs.forEach((leg) => {
      const legEid = leg.eid || bet.eid || curGame.eid;
      if (!legEid || (!leg.bookmakerTitle && !leg.bookmakerKey)) return;
      bookmakerByLegId[`${legEid}|${leg.pid}|${leg.stat}|${leg.sel}`] = {
        bookmaker: leg.bookmakerTitle || undefined,
        bookmakerKey: leg.bookmakerKey || null,
      };
    });
    recordShadowBetPlaced(bet, curGame.eid, { bookmakerByLegId });
    refreshShadowLogs();
    void syncWatchGamesAndShadowLogs(updated, getAllShadowLogs(), teamsByGameRef.current, eventsRef.current).then(() =>
      refreshShadowLogs()
    );
    if (m.manual) {
      setPickedLegs([]);
      setCands((prev) => prev.map((c) => ({ ...c, pick: false })));
    }
    if (slipMultis.length === 1) {
      setSlipOpen(false);
      setBetsView('bets');
      navigate(4);
      void syncNow(true);
    } else {
      void syncNow(true);
    }
  };

  const handleSaveAllMultis = (entries: Array<{ index: number; stake: number; actualOdds: number }>) => {
    const created = entries
      .map((e) => {
        const m = slipMultis[e.index];
        return m ? makeSavedBet(m, e.index, e.stake, e.actualOdds) : null;
      })
      .filter((v): v is SavedBet => Boolean(v));
    if (!created.length) return;
    const orderedCreated = [...created].reverse();
    const updated = [...orderedCreated, ...allBetsRef.current];
    persistBetsState(updated, created);
    created.forEach((b, idx) => {
      const entry = entries[idx];
      const slip = entry ? slipMultis[entry.index] : undefined;
      const bookmakerByLegId: Record<string, { bookmaker?: string; bookmakerKey?: string | null }> = {};
      slip?.legs.forEach((leg) => {
        const legEid = leg.eid || b.eid || curGame.eid;
        if (!legEid || (!leg.bookmakerTitle && !leg.bookmakerKey)) return;
        bookmakerByLegId[`${legEid}|${leg.pid}|${leg.stat}|${leg.sel}`] = {
          bookmaker: leg.bookmakerTitle || undefined,
          bookmakerKey: leg.bookmakerKey || null,
        };
      });
      recordShadowBetPlaced(b, curGame.eid, { bookmakerByLegId });
    });
    refreshShadowLogs();
    void syncWatchGamesAndShadowLogs(updated, getAllShadowLogs(), teamsByGameRef.current, eventsRef.current).then(() =>
      refreshShadowLogs()
    );
    setSlipOpen(false);
    setBetsView('bets');
    navigate(4);
    void syncNow(true);
  };

  // Settlement & Live Polling
  const settleOverduePendingShadowLogs = useCallback(
    async (alreadyCheckedEids?: Set<string>): Promise<number> => {
      const overdueEids = getOverduePendingShadowEids(4).filter((eid) => !alreadyCheckedEids?.has(eid));
      if (!overdueEids.length) return 0;

      const settledShadowEids: string[] = [];
      for (const eid of overdueEids.slice(0, 25)) {
        try {
          const bx = await getBoxscoreWithCache(eid);
          if (hasConfirmedBoxscoreStats(bx)) {
            const changedCount = settleShadowLogs(eid, bx);
            if (changedCount > 0) {
              settledShadowEids.push(eid);
            }
          }
        } catch (e) {
          addLog(`Shadow settle failed (${eid}): ${(e as Error).message}`);
        }
      }

      if (settledShadowEids.length > 0) {
        await syncClosingPricesForEvents(settledShadowEids).catch(() => {});
        refreshShadowLogs();
        await syncWatchGamesAndShadowLogs(allBetsRef.current, getAllShadowLogs(), teamsByGame, eventsRef.current);
        refreshShadowLogs();
      }
      return settledShadowEids.length;
    },
    [addLog, refreshShadowLogs, teamsByGame]
  );

  useEffect(() => {
    if (!authReady || (authUser && appLocked)) return;
    const runDailyCheck = () => {
      const today = auDay(new Date());
      let lastDay = '';
      try {
        lastDay = localStorage.getItem('lp_shadow_daily_settle') || '';
      } catch {
        lastDay = '';
      }
      if (lastDay === today) return;
      void settleOverduePendingShadowLogs().then(() => {
        try {
          localStorage.setItem('lp_shadow_daily_settle', today);
        } catch {
          // ignore storage errors
        }
      });
    };
    runDailyCheck();
    const timer = window.setInterval(runDailyCheck, 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [appLocked, authReady, authUser, settleOverduePendingShadowLogs]);

  const handleSettle = useCallback(async () => {
    if (settlingRef.current) return;
    const currentAll = allBetsRef.current;
    const pend = currentAll.filter((x) => !x.del && x.status === 'pending');
    const overdueShadow = getOverduePendingShadowEids(4);
    if (!pend.length && !overdueShadow.length) {
      setSyncMsg('No pending bets or overdue shadow games to check.');
      return;
    }
    settlingRef.current = true;
    setSettling(true);
    setSyncMsg('Checking results…');
    try {
    const cache: Record<string, BoxScoreResult> = {};
    let won = 0;
    let lost = 0;
    let voided = 0;
    let notFinal = 0;
    let noId = 0;
    let failed = 0;

    const shadowAvgByEidPid = new Map<string, number>();
    const shadowAvgByPid = new Map<string, number>();
    getAllShadowLogs().forEach((sl) => {
      if (sl.avgMin5 > 0) {
        if (sl.eid) shadowAvgByEidPid.set(`${sl.eid}|${sl.pid}`, sl.avgMin5);
        shadowAvgByPid.set(sl.pid, sl.avgMin5);
      }
    });
    const settledEids = new Set<string>();
    const checkedEids = new Set<string>();

    const updatedAll = currentAll.map((b) => ({
      ...b,
      legs: b.legs.map((l) => ({ ...l })),
    }));
    const changedBets: SavedBet[] = [];

    for (const x of updatedAll) {
      if (x.del || x.status !== 'pending') continue;
      const legIds = x.legs.map((l) => l.eid || x.eid || '');
      if (legIds.some((id) => !id)) {
        noId++;
        continue;
      }
      const uniqueIds = [...new Set(legIds)];
      try {
        for (const eid of uniqueIds) {
          checkedEids.add(eid);
          if (!cache[eid]) {
            cache[eid] = await getBoxscoreWithCache(eid);
          }
          if (hasConfirmedBoxscoreStats(cache[eid])) {
            settledEids.add(eid);
            settleShadowLogs(eid, cache[eid]);
          }
        }
        if (uniqueIds.some((eid) => !hasConfirmedBoxscoreStats(cache[eid]))) {
          notFinal++;
          continue;
        }
        x.legs.forEach((l) => {
          const legEid = l.eid || x.eid || '';
          const bx = cache[legEid];
          const a = bx?.m[l.pid];
          if (!a || a.dnp) {
            l.res = 'void';
            l.act = null;
          } else {
            const actualVal = a[l.stat];
            if (typeof actualVal !== 'number' || !Number.isFinite(actualVal)) {
              l.res = null;
              l.act = null;
              return;
            }
            l.act = actualVal;
            const hit = actualVal >= l.line;
            l.res = hit;
            if (!hit) {
              const resolvedAvgMin =
                l.avgMin ??
                shadowAvgByEidPid.get(`${legEid}|${l.pid}`) ??
                shadowAvgByPid.get(l.pid);
              const rev = buildLegMissReview(actualVal, l.line, a, bx, resolvedAvgMin);
              l.missReason = rev.missReason;
              l.actMin = rev.actMin;
              if (rev.avgMin !== undefined) l.avgMin = rev.avgMin;
              if (rev.fouls !== undefined) l.fouls = rev.fouls;
              if (rev.gameMargin !== undefined) l.gameMargin = rev.gameMargin;
            }
          }
        });
        const liveLegs = x.legs.filter((l) => l.res !== 'void');
        const hasPendingLeg = liveLegs.some((l) => l.res == null);
        const hasVoid = liveLegs.length < x.legs.length;
        if (!liveLegs.length) {
          x.status = 'void';
          x.odds = 1.0;
        } else if (liveLegs.some((l) => l.res === false)) {
          x.status = 'lost';
        } else if (hasPendingLeg) {
          // Never mark a multi won while any live leg remains pending
          notFinal++;
          continue;
        } else {
          x.status = 'won';
          if (hasVoid) {
            x.odds = recalculateBetOdds(x.legs, x.odds);
          }
        }
        x.upd = Date.now();
        changedBets.push(x);
        if (x.status === 'won' || x.status === 'lost' || x.status === 'void') {
          const miss = x.legs
            .filter((l) => l.res === false)
            .map((l) => `${l.name} ${l.stat} ${l.line}+ (got ${l.act})`);
          const voidedNames = x.legs
            .filter((l) => l.res === 'void')
            .map((l) => l.name);

          let title = 'Bet won 💰';
          let body = `${x.game}${miss.length ? `: ${miss.join(', ')}` : ': every leg hit'}`;
          let kind: 'ok' | 'bad' = 'ok';

          if (x.status === 'lost') {
            title = 'Bet lost ❌';
            kind = 'bad';
          } else if (x.status === 'void') {
            title = 'Bet voided (Refund) ⚪';
            body = `${x.game}: ${voidedNames.join(', ')} did not play. Stake refunded.`;
            kind = 'ok';
          } else if (hasVoid) {
            title = 'Bet won (Void adjusted) 💰';
            body = `${x.game}: ${voidedNames.join(', ')} voided. Won at adjusted odds $${(+x.odds).toFixed(2)}.`;
            kind = 'ok';
          }

          const enabledMap = {
            won: notifyBetWonState,
            lost: notifyBetLostState,
            void: notifyBetVoidState,
          } as const;
          const settledStatus = x.status;

          triggerAlert(
            `${x.id}|final`,
            title,
            body,
            kind,
            showBanner,
            {
              enabled: enabledMap[settledStatus],
              useWebPush: pushSubscribed && pushServerConfigured,
              dispatchPush: () =>
                sendAppPushNotification({
                  type: settledStatus,
                  title,
                  body,
                  url: `/?tab=bets&betId=${x.id}&type=${settledStatus}`,
                  tag: `${settledStatus}-${x.id}`,
                  dedupeKey: `${settledStatus}|${x.id}`,
                  betId: x.id,
                  eid: x.eid,
                  renotify: true,
                  ttlSeconds: 86400,
                }),
            }
          );
        }
        if (x.status === 'won') won++;
        else if (x.status === 'lost') lost++;
        else voided++;
      } catch (e) {
        failed++;
        addLog(`Settle failed for ${x.game}: ${(e as Error).message}`);
        if (failed === 1) showToast(`Could not read results: ${(e as Error).message}`);
      }
    }

    if (changedBets.length > 0) {
      const latestMap = new Map(allBetsRef.current.map((b) => [b.id, b]));
      const reconciledChanged = changedBets.map((cb) => {
        const latest = latestMap.get(cb.id);
        if (latest && (latest.upd || 0) > (currentAll.find((o) => o.id === cb.id)?.upd || 0)) {
          return {
            ...cb,
            stake: latest.stake,
            odds: cb.status === 'void' ? cb.odds : latest.odds,
            del: latest.del,
          };
        }
        return cb;
      });
      const changedById = new Map(reconciledChanged.map((b) => [b.id, b]));
      const mergedAll = allBetsRef.current.map((b) => changedById.get(b.id) || b);
      persistBetsState(mergedAll, reconciledChanged);
    }

      const overdueShadowSettledCount = await settleOverduePendingShadowLogs(checkedEids);

      if (settledEids.size > 0) {
        const eidsArr = Array.from(settledEids);
        void syncClosingPricesForEvents(eidsArr).then(() => {
          refreshShadowLogs();
          return syncWatchGamesAndShadowLogs(updatedAll, getAllShadowLogs(), teamsByGame, eventsRef.current).then(() =>
            refreshShadowLogs()
          );
        });
      } else {
        refreshShadowLogs();
      }

      const parts: string[] = [];
      if (won || lost || voided)
        parts.push(`Settled ${won + lost + voided}: ${won} won, ${lost} lost${voided ? `, ${voided} void` : ''}.`);
      if (overdueShadowSettledCount > 0) {
        parts.push(`Settled overdue shadow logs for ${overdueShadowSettledCount} game${overdueShadowSettledCount > 1 ? 's' : ''}.`);
      }
      if (notFinal) parts.push(`${notFinal} bet${notFinal > 1 ? 's are' : ' is'} waiting for the game to finish.`);
      if (noId) parts.push(`${noId} older bet${noId > 1 ? 's' : ''} cannot be checked automatically. Tap Won, Lost, or Void.`);
      if (failed) parts.push(`${failed} could not be read from ESPN. See the debug log.`);
      if (updatedAll.some((x) => !x.del && x.legs.some((l) => l.res === 'void') && x.status === 'won')) {
        parts.push('Multis with voided legs were automatically recalculated under Sportsbet rules.');
      }
      setSyncMsg(parts.join(' ') || 'Nothing changed.');
      void syncNow(true);
      void refreshApiMetrics();
    } finally {
      settlingRef.current = false;
      setSettling(false);
    }
  }, [
    addLog,
    notifyBetLostState,
    notifyBetVoidState,
    notifyBetWonState,
    persistBetsState,
    pushServerConfigured,
    pushSubscribed,
    refreshApiMetrics,
    refreshShadowLogs,
    settleOverduePendingShadowLogs,
    showBanner,
    showToast,
    syncNow,
    teamsByGame,
  ]);

  const gameDaySyncReport = useMemo(
    () =>
      evaluateGameDaySync({
        day: syncCheckDay,
        games:
          syncDayGames[syncCheckDay] ??
          (syncCheckDay === auDay(new Date()) && todayGames ? todayGames : []),
        boxscoresByEid: liveBoxes,
        shadowLogs,
        bets: activeBets,
        syncingData: syncDayLoading,
        settlingBets: settling,
        syncError: syncDayErrorByDay[syncCheckDay] ?? null,
        boxscoreErrorsByEid: syncBoxErrorsByEid,
        lastSuccessfulSyncAt: lastSyncAtByDay[syncCheckDay] ?? null,
      }),
    [
      activeBets,
      lastSyncAtByDay,
      liveBoxes,
      settling,
      shadowLogs,
      syncBoxErrorsByEid,
      syncCheckDay,
      syncDayErrorByDay,
      syncDayGames,
      syncDayLoading,
      todayGames,
    ]
  );

  const runGameDaySyncCheck = useCallback(
    async (targetDay: string, options?: { forceRefresh?: boolean }) => {
      if (syncCheckInFlightRef.current.has(targetDay)) return;
      if (!options?.forceRefresh && (syncDayLoading || Date.now() - (lastSyncAtByDay[targetDay] || 0) < 20000)) return;
      syncCheckInFlightRef.current.add(targetDay);
      setSyncDayLoading(true);
      setSyncDayErrorByDay((prev) => ({ ...prev, [targetDay]: null }));

      try {
        const dayEvents = await getGamesWithCache(targetDay, {
          forceRefresh: options?.forceRefresh,
          onCached: (cached) => {
            setSyncDayGames((prev) => ({ ...prev, [targetDay]: cached }));
          },
        });
        setSyncDayGames((prev) => ({ ...prev, [targetDay]: dayEvents }));
        if (targetDay === auDay(new Date())) {
          setTodayGames(dayEvents);
        }

        const currentShadows = getAllShadowLogs();
        const currentBets = allBetsRef.current.filter((b) => !b.del);
        const touchedEids = new Set<string>();
        currentShadows.forEach((s) => {
          if (s.eid) touchedEids.add(s.eid);
        });
        currentBets.forEach((b) => {
          if (b.eid) touchedEids.add(b.eid);
          b.legs.forEach((l) => {
            if (l.eid) touchedEids.add(l.eid);
          });
        });

        const nowMs = Date.now();
        const eidsToCheck = dayEvents
          .filter((ev) => {
            const startMs = Date.parse(ev.date);
            const hasStarted = Number.isFinite(startMs) && startMs <= nowMs + 5 * 60_000;
            return ev.completed || ev.live || hasStarted || touchedEids.has(ev.id);
          })
          .map((ev) => ev.id);

        const nextBoxes: Record<string, BoxScoreResult> = {};
        const boxErrors: Record<string, string | undefined> = {};

        await Promise.all(
          eidsToCheck.map(async (eid) => {
            const cachedBox = liveBoxesRef.current[eid];
            const alreadyConfirmed = hasConfirmedBoxscoreStats(cachedBox);
            if (alreadyConfirmed && !options?.forceRefresh) {
              nextBoxes[eid] = cachedBox;
              boxErrors[eid] = undefined;
              return;
            }
            try {
              const bx = await getBoxscoreWithCache(eid, {
                forceRefresh: Boolean(options?.forceRefresh && !alreadyConfirmed),
              });
              nextBoxes[eid] = bx;
              boxErrors[eid] = undefined;
            } catch (e) {
              const msg = (e as Error)?.message || 'Boxscore request failed';
              boxErrors[eid] = msg;
              addLog(`Game sync boxscore failed (${eid}): ${msg}`);
            }
          })
        );

        const mergedBoxes = { ...liveBoxesRef.current, ...nextBoxes };
        liveBoxesRef.current = mergedBoxes;
        setLiveBoxes(mergedBoxes);
        setSyncBoxErrorsByEid((prev) => ({ ...prev, ...boxErrors }));

        // Settle shadow logs and pending placed bets once final player statistics are confirmed
        const settledShadowEids: string[] = [];
        let hasPendingPlacedBetOnConfirmedGame = false;
        const confirmedDayEids = new Set<string>();

        for (const eid of eidsToCheck) {
          const bx = mergedBoxes[eid];
          if (!hasConfirmedBoxscoreStats(bx)) continue;
          confirmedDayEids.add(eid);
          const changedCount = settleShadowLogs(eid, bx);
          if (changedCount > 0) {
            settledShadowEids.push(eid);
          }
        }

        if (confirmedDayEids.size > 0) {
          hasPendingPlacedBetOnConfirmedGame = currentBets.some(
            (b) =>
              b.status === 'pending' &&
              ((b.eid && confirmedDayEids.has(b.eid)) ||
                b.legs.some((l) => {
                  const legEid = l.eid || b.eid || '';
                  return Boolean(legEid && confirmedDayEids.has(legEid));
                }))
          );
        }

        if (settledShadowEids.length > 0) {
          await syncClosingPricesForEvents(settledShadowEids).catch(() => {});
          refreshShadowLogs();
          await syncWatchGamesAndShadowLogs(allBetsRef.current, getAllShadowLogs(), teamsByGame, eventsRef.current).catch(
            () => {}
          );
          refreshShadowLogs();
        } else {
          refreshShadowLogs();
        }

        if (hasPendingPlacedBetOnConfirmedGame) {
          await handleSettle();
        }

        const hasAnyBoxError = Object.values(boxErrors).some(Boolean);
        if (!hasAnyBoxError) {
          setLastSyncAtByDay((prev) => ({ ...prev, [targetDay]: Date.now() }));
        }
        void refreshApiMetrics();
      } catch (e) {
        const msg = (e as Error)?.message || 'Failed to retrieve scoreboard from ESPN';
        setSyncDayErrorByDay((prev) => ({ ...prev, [targetDay]: msg }));
        addLog(`Game day sync failed (${targetDay}): ${msg}`);
      } finally {
        syncCheckInFlightRef.current.delete(targetDay);
        setSyncDayLoading(false);
      }
    },
    [addLog, handleSettle, refreshApiMetrics, refreshShadowLogs, teamsByGame]
  );

  useEffect(() => {
    if (stage !== 4 || betsView !== 'stats') return;
    if (authUser && appLocked) return;
    if (syncDayGames[syncCheckDay] !== undefined) return;
    if (syncDayErrorByDay[syncCheckDay]) return;
    void runGameDaySyncCheck(syncCheckDay);
  }, [
    appLocked,
    authUser,
    betsView,
    runGameDaySyncCheck,
    stage,
    syncCheckDay,
    syncDayErrorByDay,
    syncDayGames,
  ]);

  const refreshLive = useCallback(async () => {
    if (document.hidden || (authUser && appLocked)) return;
    const now = Date.now();
    const pendBets = allBetsRef.current.filter((x) => {
      if (x.del || x.status !== 'pending') return false;
      const hasAnyId = Boolean(x.eid) || x.legs.some((l) => Boolean(l.eid));
      if (!hasAnyId) return false;
      if (stage === 4) return true;
      const times = [x.start, ...x.legs.map((l) => l.start)]
        .filter((s): s is string => Boolean(s))
        .map((s) => new Date(s).getTime())
        .filter((t) => Number.isFinite(t));
      return times.some((t) => t <= now + 300000 && t >= now - 8 * 36e5);
    });
    const ids = [
      ...new Set(
        pendBets.flatMap((x) => [x.eid, ...x.legs.map((l) => l.eid)]).filter((id): id is string => Boolean(id))
      ),
    ];

    if (ids.length > 0) {
      const nextBoxes: Record<string, BoxScoreResult> = {};
      await Promise.all(
        ids.map(async (id) => {
          try {
            nextBoxes[id] = await getBoxscoreWithCache(id);
          } catch (e) {
            addLog(`Live failed: ${(e as Error).message}`);
          }
        })
      );

      const merged = { ...liveBoxesRef.current, ...nextBoxes };
      liveBoxesRef.current = merged;
      setLiveBoxes(merged);

      // Check live leg & all-hit alerts outside state updater
      pendBets.forEach((x) => {
        let hit = 0;
        let startedCount = 0;
        const activeLegs = x.legs.filter((l) => l.res !== 'void');
        const allLegsDone =
          x.legs.length > 0 &&
          x.legs.every((l) => {
            const legEid = l.eid || x.eid;
            return Boolean(legEid && merged[legEid]?.done);
          });

        x.legs.forEach((l, i) => {
          if (l.res === 'void') return;
          const legEid = l.eid || x.eid;
          const lv = legEid ? merged[legEid] : undefined;
          if (!lv || lv.state === 'pre') return;
          startedCount++;
          const a = lv.m[l.pid];
          if (a && !a.dnp && a[l.stat] >= l.line) {
            hit++;
            const legGame = l.game || x.game;
            triggerAlert(
              `${x.id}|${i}`,
              'Leg hit ✅',
              `${l.name} ${l.stat} ${l.line}+ (now ${a[l.stat]})`,
              'ok',
              showBanner,
              {
                enabled: notifyTargetReachedState,
                useWebPush: pushSubscribed && pushServerConfigured,
                dispatchPush: () =>
                  sendAppPushNotification({
                    type: 'target',
                    title: 'Target reached ✅',
                    body: `${l.name} reached ${l.line}+ ${l.stat} (now ${a[l.stat]}) in ${legGame}.`,
                    url: `/?tab=bets&betId=${x.id}&pid=${encodeURIComponent(l.pid)}&type=target`,
                    tag: `target-${x.id}-${i}-${l.pid}`,
                    dedupeKey: `target|${x.id}|${i}|${l.pid}|${l.stat}|${l.line}`,
                    betId: x.id,
                    pid: l.pid,
                    eid: legEid,
                  }),
              }
            );
          }
        });

        if (!allLegsDone && startedCount > 0 && activeLegs.length > 0 && hit === activeLegs.length) {
          triggerAlert(
            `${x.id}|all`,
            'Every leg has hit 🎉',
            `${x.game} is looking good. Waiting for the final buzzer.`,
            'ok',
            showBanner,
            {
              enabled: notifyAllLegsHitState,
              useWebPush: pushSubscribed && pushServerConfigured,
              dispatchPush: () =>
                sendAppPushNotification({
                  type: 'all_hit',
                  title: 'Every leg has hit 🎉',
                  body: `${x.game} is looking good. Waiting for the final buzzer.`,
                  url: `/?tab=bets&betId=${x.id}&type=all_hit`,
                  tag: `allhit-${x.id}`,
                  dedupeKey: `allhit|${x.id}`,
                  betId: x.id,
                  eid: x.eid,
                  renotify: true,
                }),
            }
          );
        }
      });

      const todo = ids.filter((id) => hasConfirmedBoxscoreStats(nextBoxes[id]) && !triedAutoSettle.current.has(id));
      if (todo.length) {
        todo.forEach((id) => triedAutoSettle.current.add(id));
        await handleSettle();
      }
    }

    // Reuse this same 45s loop to recheck Stats Game Day Sync when incomplete
    if (stage === 4 && betsView === 'stats' && gameDaySyncReport.overallStatus !== 'complete' && !syncDayLoading && Date.now() - (lastSyncAtByDay[syncCheckDay] || 0) >= 45000) {
      const hasStartedOrActiveOrPending =
        gameDaySyncReport.summary.gamesInProgress > 0 ||
        gameDaySyncReport.summary.gamesAwaitingFinalResults > 0 ||
        gameDaySyncReport.summary.pendingShadowSelections > 0 ||
        gameDaySyncReport.summary.actualBetsPending > 0 ||
        gameDaySyncReport.games.some((g) => {
          const t = Date.parse(g.startIso);
          return Number.isFinite(t) && t <= now;
        }) ||
        gameDaySyncReport.summary.lastSuccessfulSyncAt == null;

      if (hasStartedOrActiveOrPending) {
        void runGameDaySyncCheck(syncCheckDay);
      }
    }
  }, [
    addLog,
    appLocked,
    authUser,
    betsView,
    gameDaySyncReport,
    handleSettle,
    notifyAllLegsHitState,
    notifyTargetReachedState,
    pushServerConfigured,
    pushSubscribed,
    runGameDaySyncCheck,
    showBanner,
    stage,
    syncCheckDay,
  ]);

  useEffect(() => {
    void refreshLive();
    const id = window.setInterval(() => void refreshLive(), 45000);
    const onVis = () => {
      if (!document.hidden) {
        clearAppBadge();
        void refreshLive();
        if (hasPendingWatchSync()) {
          void syncWatchGamesAndShadowLogs(
            allBetsRef.current,
            getAllShadowLogs(),
            teamsByGameRef.current,
            eventsRef.current
          ).then(() => refreshShadowLogs());
        }
      }
    };
    const onOnline = () => {
      if (hasPendingWatchSync()) {
        void syncWatchGamesAndShadowLogs(
          allBetsRef.current,
          getAllShadowLogs(),
          teamsByGameRef.current,
          eventsRef.current
        ).then(() => refreshShadowLogs());
      }
    };
    const onFirstClick = () => resumeAudioContext();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', onOnline);
    document.addEventListener('click', onFirstClick, { once: true });
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', onOnline);
    };
  }, [refreshLive, refreshShadowLogs]);

  useEffect(() => {
    if (stage === 4 && betsView === 'stats' && authUser?.emailVerified) {
      void refreshApiMetrics();
    }
  }, [stage, betsView, authUser?.uid, authUser?.emailVerified, refreshApiMetrics]);

  const updateBet = useCallback(
    (id: number, fn: (bet: SavedBet) => void) => {
      let changedBet: SavedBet | undefined;
      const next = allBetsRef.current.map((b) => {
        if (b.id !== id) return b;
        const copy: SavedBet = { ...b, legs: b.legs.map((l) => ({ ...l })) };
        fn(copy);
        copy.upd = Date.now();
        changedBet = copy;
        return copy;
      });
      persistBetsState(next, changedBet ? [changedBet] : undefined);
      void syncNow(true);
    },
    [persistBetsState, syncNow]
  );

  const handleToggleLegVoid = useCallback(
    (betId: number, legPid: string) => {
      updateBet(betId, (bet) => {
        let found = false;
        bet.legs.forEach((l) => {
          if (l.pid === legPid) {
            found = true;
            if (l.res === 'void') {
              l.res = null;
              l.act = null;
            } else {
              l.res = 'void';
              l.act = null;
            }
          }
        });
        if (!found) return;

        const liveLegs = bet.legs.filter((l) => l.res !== 'void');
        if (liveLegs.length === 0) {
          bet.status = 'void';
          bet.odds = 1.0;
        } else {
          bet.odds = recalculateBetOdds(bet.legs, bet.odds);
          const anyLost = liveLegs.some((l) => l.res === false);
          const allWon = liveLegs.length > 0 && liveLegs.every((l) => l.res === true);
          if (anyLost) {
            bet.status = 'lost';
          } else if (allWon) {
            bet.status = 'won';
          } else {
            bet.status = 'pending';
          }
        }
      });
    },
    [updateBet]
  );

  // Bottom bar helpers for Legs screen
  const pricedCount = useMemo(() => cands.filter((c) => (c.odds ?? 0) >= 1.2).length, [cands]);
  const manualTotalOdds = pickedLegs.reduce((a, c) => a * ((c.odds ?? 0) > 0 ? (c.odds ?? 1) : 1), 1);
  const manualAllPriced = pickedLegs.length > 0 && pickedLegs.every((c) => (c.odds ?? 0) > 0);
  const distinctPickedGames = useMemo(
    () => new Set(pickedLegs.map((p) => p.eid || p.game || curGame.eid)).size,
    [pickedLegs, curGame.eid]
  );

  const activeNavTab: NavTab =
    stage === 0
      ? 'home'
      : stage < 4
        ? 'picks'
        : stage === 4
          ? betsView === 'stats'
            ? 'stats'
            : 'bets'
          : stage === 8
            ? statsLabReturnStage === 4
              ? 'stats'
              : 'home'
            : 'set';

  const handleTabClick = (t: NavTab) => {
    setSyncMsg('');
    if (t === 'home') navigate(0);
    else if (t === 'picks') navigate(pickStage);
    else if (t === 'set') {
      navigate(5);
      void refreshApiMetrics();
      void fetchOddsServerStatus().then((st) => {
        setOddsServerConfigured(st.configured);
        setServerIsAdmin(Boolean(st.isAdmin));
        if (st.quota) setOddsQuota(st.quota);
      });
    } else {
      setBetsView(t === 'stats' ? 'stats' : 'bets');
      navigate(4);
      void syncNow(true);
      void refreshLive();
      if (t === 'stats') {
        refreshShadowLogs();
        void refreshApiMetrics();
        void runGameDaySyncCheck(syncCheckDay);
        const recentEids = Array.from(
          new Set(
            getAllShadowLogs()
              .filter((l) => l.eid && (l.closingPrice == null || !l.closingMatchType))
              .slice(-250)
              .map((l) => l.eid)
          )
        ).slice(0, 40);
        if (recentEids.length > 0) {
          void syncClosingPricesForEvents(recentEids).then(() => refreshShadowLogs());
        }
      }
    }
  };

  const handleExportCsv = async () => {
    const csv = buildBetsCsv(activeBets);
    if (!csv) {
      setSyncMsg('No bets to export yet.');
      return;
    }
    try {
      const f = new File([csv], 'leg-picker-bets.csv', { type: 'text/csv' });
      if (navigator.canShare && navigator.canShare({ files: [f] })) {
        await navigator.share({ files: [f], title: 'Leg Picker bets' });
        return;
      }
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
    }
    // Download fallback + clipboard
    try {
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'leg-picker-bets.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setSyncMsg('CSV downloaded.');
    } catch {
      try {
        await navigator.clipboard.writeText(csv);
        setSyncMsg('CSV copied. Paste it into Sheets or Numbers.');
      } catch {
        setModal({ type: 'backup', json: csv });
      }
    }
  };

  const headerTitle =
    stage === 4
      ? betsView === 'stats'
        ? 'Stats'
        : 'Bets'
      : stage === 8 && statsLabPlayerId !== null
        ? 'Player Profile'
        : stage === 8 && statsLabGameId !== null
          ? 'Game Details'
          : STAGE_TITLES[stage];
  const showBack = stage === 2 || stage === 3 || stage === 6 || stage === 7 || stage === 8;

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-900 dark:text-[#eef1f7] flex flex-col items-center justify-center gap-3 px-4">
        <img
          src="/assets/aistudio/IMG_7144_daba7416.png"
          alt="Leg Picker"
          className="w-14 h-14 rounded-2xl shadow-md shadow-[#ff5a1f]/20 object-cover"
        />
        <div className="flex items-center gap-2 text-sm font-bold text-slate-700 dark:text-slate-200">
          <Loader2 className="w-4 h-4 animate-spin text-[#ff5a1f]" />
          <span>Loading Leg Picker…</span>
        </div>
      </div>
    );
  }

  if (authUser && appLocked) {
    const savedBioForLast = Boolean(lastAccount && getStoredBiometric(lastAccount.uid)?.enabled);
    return (
      <LoginScreen
        mode="lock"
        user={authUser}
        lastAccount={lastAccount}
        rememberMe={rememberMe}
        biometricLabel={biometricLabel}
        biometricAvailable={biometricAvailable}
        hasSavedBiometricForLastAccount={savedBioForLast}
        loading={authLoading || biometricBusy}
        error={biometricError || authError}
        onToggleRememberMe={handleToggleRememberMe}
        onSignInGoogle={() => void handleSignInGoogle()}
        onUnlockBiometric={() => void handleUnlockBiometric()}
        onSwitchAccount={() => void handleSignOut()}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#f4f5f8] dark:bg-[#0b0e14] text-slate-900 dark:text-[#eef1f7]">
      {/* Sticky Top Header (Compact <= 56px + safe area) */}
      <header className="sticky top-0 z-30 bg-[#f4f5f8]/90 dark:bg-[#0b0e14]/90 backdrop-blur-md pt-safe border-b border-slate-200/70 dark:border-slate-800/80">
        <div className="max-w-5xl mx-auto px-4 h-[54px] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            {showBack && (
              <button
                onClick={() => {
                  if (stage === 8 && statsLabPlayerId !== null) {
                    setStatsLabPlayerId(null);
                    return;
                  }
                  if (stage === 8 && statsLabGameId !== null) {
                    setStatsLabGameId(null);
                    return;
                  }
                  navigate(
                    stage === 8
                      ? statsLabReturnStage
                      : stage === 6 || stage === 7
                        ? 5
                        : ((stage - 1) as Stage)
                  );
                }}
                className="min-w-[40px] min-h-[40px] -ml-1 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141922] flex items-center justify-center text-slate-800 dark:text-slate-100 active:scale-95 transition-transform"
                aria-label="Back"
              >
                <ChevronLeft className="w-5 h-5" />
              </button>
            )}
            <h1 className="text-2xl font-extrabold tracking-tight truncate">{headerTitle}</h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {stage === 0 && <PWAInstallButton variant="compact" />}
            {stage === 1 && (
              <button
                onClick={() => void loadGames(dateStr, true)}
                className="min-w-[40px] min-h-[40px] rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141922] flex items-center justify-center text-slate-800 dark:text-slate-100 active:scale-95 transition-transform"
                aria-label="Refresh games"
              >
                <RefreshCw className={`w-4 h-4 ${gamesLoading ? 'animate-spin' : ''}`} />
              </button>
            )}
            {authReady && (
              <button
                type="button"
                onClick={() => setAuthOpen(true)}
                aria-label={authUser ? 'Account and sync settings' : 'Sign in'}
                className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#141922] flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100 active:scale-95 transition-transform"
              >
                {authUser ? (
                  <>
                    {authUser.photoURL ? (
                      <img
                        src={authUser.photoURL}
                        alt={authUser.displayName || 'Account'}
                        referrerPolicy="no-referrer"
                        className="w-6 h-6 rounded-full object-cover"
                      />
                    ) : (
                      <span className="w-6 h-6 rounded-full bg-[#ff5a1f]/15 text-[#ff5a1f] font-extrabold flex items-center justify-center">
                        {(authUser.displayName || authUser.email || 'U').slice(0, 1).toUpperCase()}
                      </span>
                    )}
                    <span className="hidden sm:inline max-w-[110px] truncate">
                      {authUser.displayName?.split(' ')[0] || 'Account'}
                    </span>
                  </>
                ) : (
                  <>
                    <LogIn className="w-4 h-4 text-[#ff5a1f]" />
                    <span>Sign in</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Error Toast */}
      {toastMsg && (
        <div
          onClick={() => setToastMsg('')}
          className="fixed left-4 right-4 max-w-lg mx-auto top-[calc(66px+env(safe-area-inset-top))] z-50 rounded-2xl bg-rose-600 text-white px-4 py-3 text-sm font-medium shadow-xl cursor-pointer"
        >
          {toastMsg}
        </div>
      )}

      {/* Live Alert Banner */}
      {bannerState && (
        <div
          onClick={() => setBannerState(null)}
          className={`fixed left-4 right-4 max-w-lg mx-auto top-[calc(12px+env(safe-area-inset-top))] z-50 rounded-2xl px-4 py-3 text-sm text-white shadow-2xl cursor-pointer ${
            bannerState.kind === 'bad' ? 'bg-rose-600' : 'bg-emerald-600'
          }`}
        >
          <div className="font-bold">{bannerState.title}</div>
          <div className="text-xs opacity-95 mt-0.5">{bannerState.body}</div>
        </div>
      )}

      {/* Main Content */}
      <main
        className={`max-w-5xl mx-auto px-4 pt-3.5 ${
          stage === 3
            ? 'pb-[calc(190px+env(safe-area-inset-bottom))]'
            : (stage === 1 || stage === 2) && pickedLegs.length > 0
              ? 'pb-[calc(150px+env(safe-area-inset-bottom))]'
              : 'pb-[calc(92px+env(safe-area-inset-bottom))]'
        }`}
      >
        <OfflineIndicator />

        {syncMsg && (
          <div className="text-center text-xs text-slate-500 dark:text-slate-400 mb-3 font-medium">{syncMsg}</div>
        )}

        {stage === 0 && (
          <HomeScreen
            bets={activeBets}
            todayGames={todayGames}
            todayGamesLoading={todayGamesLoading}
            hotData={hotData}
            hotScanning={hotScanning}
            hotScanMsg={hotScanMsg}
            hotN={hotN}
            photosOn={photosOnState}
            isDark={isDark}
            onSetHotN={setHotN}
            onScanHot={() => void handleScanHot()}
            onPickGame={(t, n, eid, d) => void handlePickGame(t, n, eid, d)}
            onGoToBets={() => {
              setBetsView('bets');
              navigate(4);
              void syncNow(true);
              void refreshLive();
            }}
            onOpenStatsLab={() => openStatsLab(0)}
            onOpenBankrollSetup={() => setModal({ type: 'bankroll', initial: bankrollState })}
            onMondayReviewReady={(wsKey, body) =>
              triggerAlert(
                `wk|${wsKey}`,
                'Your weekly review is ready',
                body,
                'ok',
                showBanner,
                {
                  enabled: notifyWeeklyReviewState,
                  useWebPush: pushSubscribed && pushServerConfigured,
                  dispatchPush: () =>
                    sendAppPushNotification({
                      type: 'weekly_review',
                      title: 'Your weekly review is ready',
                      body,
                      url: '/?tab=home&type=weekly_review',
                      tag: `wk-${wsKey}`,
                      dedupeKey: `wk|${wsKey}`,
                      renotify: true,
                      ttlSeconds: 86400,
                    }),
                }
              )
            }
          />
        )}

        {stage === 1 && (
          <GamesScreen
            dateStr={dateStr}
            games={games}
            loading={gamesLoading}
            isDark={isDark}
            onChangeDate={(d) => setDateStr(d)}
            onShiftDate={(offset) => setDateStr((d) => shiftDateStr(d, offset))}
            onPickGame={(t, n, eid, d) => void handlePickGame(t, n, eid, d)}
          />
        )}

        {stage === 2 && (
          <OutPlayersScreen
            gameName={curGame.name}
            teams={teams}
            outSet={outSet}
            rostersLoading={rostersLoading}
            rostersRefreshing={rostersRefreshing}
            minWo={minWo}
            minMin={minMin}
            analyzing={analyzing}
            analyzeProgress={analyzeProgress}
            isDark={isDark}
            photosOn={photosOnState}
            onToggleOut={(id) =>
              setOutSet((prev) => {
                const next = new Set(prev);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              })
            }
            onSetMinWo={setMinWo}
            onSetMinMin={setMinMin}
            onAnalyse={() => void runAnalysis()}
          />
        )}

        {stage === 3 && (
          <LegsScreen
            curGameId={curGame.eid}
            cands={cands}
            pickedLegs={pickedLegs}
            stat={statTab}
            hotOnly={hotOnly}
            hotN={hotN}
            minMin={minMin}
            diag={diag}
            teams={teams}
            ctx={gameCtx}
            bets={activeBets}
            bookmakers={bookmakers}
            selectedBkIndex={selectedBkIdx}
            oddsMsg={oddsMsg}
            oddsLoading={oddsLoading}
            oddsQuota={oddsQuota}
            oddsConfigured={oddsServerConfigured}
            isAdmin={isAdmin}
            injMsg={injMsg}
            injLoading={injLoading}
            newOutsCount={newOuts.length}
            analyzing={analyzing}
            analyzeProgress={analyzeProgress}
            photosOn={photosOnState}
            isDark={isDark}
            onSelectStat={setStatTab}
            onToggleHotOnly={() => setHotOnly((v) => !v)}
            onSelectLine={(idx, line) => {
              const target = cands[idx];
              if (!target) return;
              const hasBookmakerPrices = Boolean(target.prices && Object.keys(target.prices).length > 0);
              const rawLinePrice = target.prices ? target.prices[line] : undefined;
              const nextOdds =
                rawLinePrice && rawLinePrice > 0
                  ? rawLinePrice
                  : hasBookmakerPrices
                    ? null
                    : target.odds;
              const nextOffered =
                nextOdds != null && nextOdds > 0 ? true : hasBookmakerPrices ? false : target.offered;
              const targetEid = target.eid || curGame.eid;
              const nextModelProb = computePreMatchModelProb({
                v: target.v,
                last10: target.v.slice(0, 10),
                last5: target.n,
                withoutValues: target.w,
                woOn: target.woOn,
                line,
              });
              const activeBk = bookmakers?.[selectedBkIdx];
              const lineDetail = target.priceDetails?.[line];
              const marketLine =
                lineDetail?.rawPoint ??
                (line === target.sel && nextOdds != null ? target.buildMarketLine ?? line : nextOdds != null ? line : null);
              const pricingMatch: 'exact' | 'half_lower' | 'manual' | null =
                nextOdds != null
                  ? lineDetail?.matchType ??
                    (line === target.sel && target.pricingLineMatch
                      ? target.pricingLineMatch
                      : hasBookmakerPrices
                        ? 'exact'
                        : 'manual')
                  : null;
              setCands((prev) =>
                prev.map((c, i) =>
                  i === idx
                    ? {
                        ...c,
                        sel: line,
                        odds: nextOdds,
                        offered: nextOffered,
                        modelProb: nextModelProb,
                        buildMarketLine: marketLine,
                        pricingLineMatch: pricingMatch,
                      }
                    : c
                )
              );
              setPickedLegs((prev) =>
                prev.map((p) =>
                  p.pid === target.pid && p.stat === target.stat && (p.eid || curGame.eid) === targetEid
                    ? {
                        ...p,
                        sel: line,
                        odds: nextOdds,
                        offered: nextOffered,
                        modelProb: nextModelProb,
                        buildMarketLine: marketLine,
                        pricingLineMatch: pricingMatch,
                      }
                    : p
                )
              );
              if (targetEid && line !== target.sel) {
                const nowTs = Date.now();
                const avg5 = target.n.length
                  ? target.n.reduce((a, b) => a + b, 0) / target.n.length
                  : 0;
                const defR = oppDefRatio(target, teams, (targetEid && ctxByGame[targetEid]) || gameCtx, teamsByGame, ctxByGame);
                recordShadowLogs([
                  {
                    id: `${targetEid}|${target.pid}|${target.stat}|${line}`,
                    pid: target.pid,
                    name: target.name,
                    team: target.team,
                    stat: target.stat,
                    line,
                    odds: null,
                    modelProb: nextModelProb,
                    implied: null,
                    edge: null,
                    streak: streakOf({ ...target, sel: line }),
                    last5: target.n,
                    last10: target.v.slice(0, 10),
                    withoutValues: target.w,
                    avgMin5: target.avgMin5 ?? 0,
                    spread: ((targetEid && ctxByGame[targetEid]) || gameCtx)?.spread ?? null,
                    b2b: Boolean(((targetEid && ctxByGame[targetEid]) || gameCtx)?.b2b?.[target.team]),
                    oppDef: defR != null ? Math.round((defR - 1) * 10000) / 100 : null,
                    outPlayers: teams.flatMap((t) => t.players.filter((p) => outSet.has(p.id)).map((p) => p.name)),
                    hoursToTip: target.start
                      ? Math.max(0, (new Date(target.start).getTime() - nowTs) / 3600000)
                      : 0,
                    avgDivLine: line > 0 ? avg5 / line : 0,
                    game: target.game || curGame.name,
                    eid: targetEid,
                    start: target.start || curGame.start,
                    res: null,
                    act: null,
                    settled: false,
                    createdAt: nowTs,
                    selectionTs: nowTs,
                    marketChecked: false,
                    oddsStatus: 'not_checked',
                    schemaVersion: 2,
                  },
                ]);
              }
              if (nextOdds != null && nextOdds > 0) {
                updateShadowLogOdds(
                  targetEid,
                  target.pid,
                  target.stat,
                  line,
                  nextOdds,
                  activeBk?.title || target.bookmakerTitle || undefined,
                  true,
                  {
                    bookmakerKey: activeBk?.key || target.bookmakerKey,
                    buildMarketLine: marketLine,
                    pricingSource:
                      pricingMatch === 'half_lower'
                        ? 'bookmaker_half_lower'
                        : pricingMatch === 'exact'
                          ? 'bookmaker_exact'
                          : 'manual',
                    lookupTs: Date.now(),
                  }
                );
                refreshShadowLogs();
              } else if (hasBookmakerPrices) {
                updateShadowLogOdds(
                  targetEid,
                  target.pid,
                  target.stat,
                  line,
                  null,
                  activeBk?.title || target.bookmakerTitle || undefined,
                  false,
                  {
                    bookmakerKey: activeBk?.key || target.bookmakerKey,
                    lookupTs: Date.now(),
                  }
                );
                refreshShadowLogs();
              }
            }}
            onUpdateOdds={(idx, odds) => {
              const target = cands[idx];
              if (!target) return;
              const cleanOdds = odds != null && odds > 0 ? odds : null;
              const nextOffered = cleanOdds != null ? true : target.offered;
              const targetEid = target.eid || curGame.eid;
              const activeBk = bookmakers?.[selectedBkIdx];
              setCands((prev) =>
                prev.map((c, i) => (i === idx ? { ...c, odds: cleanOdds, offered: nextOffered } : c))
              );
              setPickedLegs((prev) =>
                prev.map((p) =>
                  p.pid === target.pid && p.stat === target.stat && (p.eid || curGame.eid) === targetEid
                    ? { ...p, odds: cleanOdds, offered: nextOffered }
                    : p
                )
              );
              if (cleanOdds != null) {
                updateShadowLogOdds(
                  targetEid,
                  target.pid,
                  target.stat,
                  target.sel,
                  cleanOdds,
                  activeBk?.title,
                  true,
                  {
                    bookmakerKey: activeBk?.key,
                    buildMarketLine: target.sel,
                    pricingSource: 'manual',
                    lookupTs: Date.now(),
                  }
                );
                refreshShadowLogs();
              }
            }}
            onTogglePick={handleTogglePick}
            onRemovePickedLeg={handleRemovePickedLeg}
            onClearPickedLegs={handleClearPickedLegs}
            onSwitchGame={() => navigate(1)}
            onSelectBookmaker={handleSelectBookmaker}
            onGetOdds={() => void handleGetOdds()}
            onRecheckInjuries={() => void handleRecheckInjuries()}
            onRerunWithoutNewOuts={() => void handleRerunWithoutNewOuts()}
            onOpenHelp={() => navigate(6)}
          />
        )}

        {stage === 4 && betsView === 'bets' && (
          <BetsScreen
            bets={activeBets}
            liveBoxes={liveBoxes}
            settling={settling}
            photosOn={photosOnState}
            isDark={isDark}
            highlightedBetId={highlightedBetId}
            onSettle={() => void handleSettle()}
            onMarkStatus={(id, status) => {
              if (status === 'won') {
                const targetBet = allBetsRef.current.find((b) => b.id === id);
                if (targetBet && targetBet.legs.some((l) => l.res !== 'void' && l.res == null)) {
                  showToast('Cannot mark a multi as won while any leg is still pending.');
                  return;
                }
              }
              updateBet(id, (x) => {
                x.status = status;
                if (status === 'void') {
                  x.legs.forEach((l) => (l.res = 'void'));
                  x.odds = 1.0;
                }
              });
            }}
            onToggleLegVoid={handleToggleLegVoid}
            onEditBet={(bet) => setModal({ type: 'editBet', bet })}
            onDeleteBet={(bet) => setModal({ type: 'deleteBet', bet })}
            onShareBet={(slip) => setShareSlip(slip)}
          />
        )}

        {stage === 4 && betsView === 'stats' && (
          <StatsScreen
            bets={activeBets}
            shadowLogs={shadowLogs}
            apiMetrics={apiMetrics}
            isDark={isDark}
            onExportShadowLog={() => downloadShadowLogCsv()}
            onRefreshApiMetrics={() => void refreshApiMetrics()}
            refreshingQuota={refreshingQuota}
            quotaRefreshMsg={quotaRefreshMsg}
            onRefreshQuota={handleRefreshQuota}
            syncReport={gameDaySyncReport}
            syncDay={syncCheckDay}
            onSelectSyncDay={(nextDay) => {
              setSyncCheckDay(nextDay);
              void runGameDaySyncCheck(nextDay);
            }}
            syncingDayData={syncDayLoading}
            settling={settling}
            onRecheckSyncDay={() => void runGameDaySyncCheck(syncCheckDay, { forceRefresh: true })}
            onOpenStatsLab={() => openStatsLab(4)}
          />
        )}

        {stage === 5 && (() => {
          const pushEnv = getPushEnvironmentState();
          const pushStatusLabel = pushSubscribed
            ? 'Subscribed ✓'
            : pushEnv.isIOS && !pushEnv.isStandalone
              ? 'Add to Home Screen'
              : !pushEnv.supported
                ? 'Not supported'
                : pushEnv.permission === 'denied'
                  ? 'Blocked'
                  : !pushServerConfigured
                    ? 'Needs server keys'
                    : 'Tap to enable';

          return (
            <SettingsScreen
              user={authUser}
              isAdmin={isAdmin}
              biometricAvailable={biometricAvailable}
              biometricLabel={biometricLabel}
              biometricEnabled={Boolean(biometricConfig?.enabled)}
              biometricLockOnOpen={Boolean(biometricConfig?.lockOnOpen)}
              biometricBusy={biometricBusy}
              oddsServerConfigured={oddsServerConfigured}
              apiMetrics={apiMetrics}
              learnOn={learnOnState}
              confSizeOn={confSizeState}
              maxLegs={maxLegsState}
              alertsOn={alertsOnState}
              notifyTargetReached={notifyTargetReachedState}
              notifyAllLegsHit={notifyAllLegsHitState}
              notifyPlayerUnavailable={notifyPlayerUnavailableState}
              notifyBetWon={notifyBetWonState}
              notifyBetLost={notifyBetLostState}
              notifyBetVoid={notifyBetVoidState}
              notifyWeeklyReview={notifyWeeklyReviewState}
              pushSubscribed={pushSubscribed}
              pushBusy={pushBusy}
              pushStatusLabel={pushStatusLabel}
              pushServerConfigured={pushServerConfigured}
              pushTestRemainingSec={pushTestRemainingSec}
              pushTestBusy={pushTestBusy}
              pushTestResult={pushTestResult}
              ntfySaved={ntfySaved}
              notifStatus={notifPerm}
              photosOn={photosOnState}
              themeMode={themeMode}
              bankroll={bankrollState}
              stakePct={stakePctState}
              onOpenAuth={() => setAuthOpen(true)}
              onToggleBiometric={handleToggleBiometric}
              onLockNow={handleLockNow}
              onOpenHelp={() => navigate(6)}
              onRefreshApiMetrics={() => void refreshApiMetrics()}
              onToggleLearn={() => {
                const next = !learnOnState;
                setLearnOn(next);
                setLearnOnState(next);
                persistProfilePatch({ learnOn: next });
              }}
              onToggleConfSize={() => {
                const next = !confSizeState;
                setConfSizeOn(next);
                setConfSizeState(next);
                persistProfilePatch({ confSizeOn: next });
              }}
              onChangeMaxLegs={handleChangeMaxLegs}
              onToggleAlerts={() => {
                const next = !alertsOnState;
                setAlertsOn(next);
                setAlertsOnState(next);
                persistProfilePatch({ alertsOn: next });
              }}
              onToggleBackgroundPush={async () => {
                if (!authUser) {
                  setAuthOpen(true);
                  return;
                }
                setPushBusy(true);
                try {
                  if (pushSubscribed) {
                    await disableBackgroundPush(authUser.uid);
                    setPushSubscribed(false);
                    setSyncMsg('Background push turned off for this device.');
                  } else {
                    await enableBackgroundPush(authUser.uid);
                    setPushSubscribed(true);
                    setNotifPerm('Allowed');
                    setSyncMsg('Background push enabled on this device.');
                  }
                } catch (e) {
                  showToast((e as Error).message || 'Could not update background push');
                } finally {
                  setPushBusy(false);
                  void refreshPushState();
                }
              }}
              onToggleNotifyTargetReached={() => {
                const next = !notifyTargetReachedState;
                setNotifyTargetReachedState(next);
                persistProfilePatch({ notifyTargetReached: next });
              }}
              onToggleNotifyAllLegsHit={() => {
                const next = !notifyAllLegsHitState;
                setNotifyAllLegsHitState(next);
                persistProfilePatch({ notifyAllLegsHit: next });
              }}
              onToggleNotifyPlayerUnavailable={() => {
                const next = !notifyPlayerUnavailableState;
                setNotifyPlayerUnavailableState(next);
                persistProfilePatch({ notifyPlayerUnavailable: next });
              }}
              onToggleNotifyBetWon={() => {
                const next = !notifyBetWonState;
                setNotifyBetWonState(next);
                persistProfilePatch({ notifyBetWon: next });
              }}
              onToggleNotifyBetLost={() => {
                const next = !notifyBetLostState;
                setNotifyBetLostState(next);
                persistProfilePatch({ notifyBetLost: next });
              }}
              onToggleNotifyBetVoid={() => {
                const next = !notifyBetVoidState;
                setNotifyBetVoidState(next);
                persistProfilePatch({ notifyBetVoid: next });
              }}
              onToggleNotifyWeeklyReview={() => {
                const next = !notifyWeeklyReviewState;
                setNotifyWeeklyReviewState(next);
                persistProfilePatch({ notifyWeeklyReview: next });
              }}
              onTestImmediatePush={async () => {
                setPushTestBusy(true);
                setPushTestResult(null);
                try {
                  const res = await sendBackgroundPushTest(0);
                  const resultDisplay: PushTestResultDisplay = {
                    timestamp: Date.now(),
                    totalSubs: res.totalSubs,
                    sent: res.sent,
                    failed: res.failed,
                    attempts: res.attempts || [],
                    error: res.error,
                  };
                  setPushTestResult(resultDisplay);
                  if (res.totalSubs === 0) {
                    setSyncMsg('No active push subscription found on the server yet.');
                  } else {
                    setSyncMsg(
                      `Immediate test push: ${res.sent} sent, ${res.failed} failed (${res.totalSubs} subs found).`
                    );
                  }
                } catch (e) {
                  const errMessage = (e as Error).message || 'Could not send immediate test push';
                  setPushTestResult({
                    timestamp: Date.now(),
                    totalSubs: 0,
                    sent: 0,
                    failed: 1,
                    attempts: [],
                    error: errMessage,
                  });
                  showToast(errMessage);
                } finally {
                  setPushTestBusy(false);
                }
              }}
              onDismissPushTestResult={() => setPushTestResult(null)}
              onTestBackgroundPush={async () => {
                setPushBusy(true);
                try {
                  const res = await sendBackgroundPushTest(10);
                  if (res.totalSubs === 0) {
                    setPushTestScheduledFor(null);
                    setSyncMsg('No active push subscription found on the server yet.');
                  } else if (res.scheduled) {
                    const targetMs = res.scheduledFor || Date.now() + (res.delaySeconds || 10) * 1000;
                    setPushTestScheduledFor(targetMs);
                    setSyncMsg(
                      `Test push scheduled for 10 seconds from now (${res.totalSubs} device${res.totalSubs > 1 ? 's' : ''}). You can lock your phone or exit the app now.`
                    );
                  } else {
                    setPushTestScheduledFor(null);
                    setSyncMsg(
                      res.sent > 0
                        ? `Background test push sent (${res.sent} device${res.sent > 1 ? 's' : ''}).`
                        : 'Could not deliver background test push.'
                    );
                  }
                } catch (e) {
                  showToast((e as Error).message || 'Could not send background test push');
                } finally {
                  setPushBusy(false);
                }
              }}
              onOpenNtfy={() => setModal({ type: 'ntfy', initial: getNtfyTopic() })}
              onAskNotify={async () => {
                if (!('Notification' in window)) {
                  setSyncMsg('Phone notifications are not supported here. Add the app to your Home Screen first.');
                  return;
                }
                try {
                  const res = await Notification.requestPermission();
                  setNotifPerm(res === 'granted' ? 'Allowed' : res === 'denied' ? 'Blocked' : 'Tap to allow');
                  setSyncMsg(
                    res === 'granted' ? 'Phone notifications allowed.' : 'Phone notifications were not allowed.'
                  );
                } catch (e) {
                  showToast(`Could not ask: ${(e as Error).message}`);
                }
              }}
              onTestNotify={async () => {
                if (pushSubscribed && pushServerConfigured) {
                  const pushRes = await sendAppPushNotification({
                    type: 'test',
                    title: 'Leg Picker test',
                    body: 'Notifications via Web Push are working.',
                    url: '/?tab=bets',
                    tag: `manual-test-${Date.now()}`,
                    renotify: true,
                    ttlSeconds: 300,
                  });
                  if (pushRes.sent > 0) {
                    setSyncMsg('Test notification sent via Web Push.');
                    return;
                  }
                }
                const sent = await sendBrowserNotification(
                  'Leg Picker test',
                  'Built-in phone notifications are working.'
                );
                setSyncMsg(
                  sent
                    ? 'Test notification sent.'
                    : 'Could not show a browser notification here. Try opening from your Home Screen app.'
                );
              }}
              onTogglePhotos={() => {
                const next = !photosOnState;
                setPhotosOn(next);
                setPhotosOnState(next);
                persistProfilePatch({ photosOn: next });
              }}
              onCycleTheme={() => {
                const next: ThemeMode = themeMode === 'system' ? 'light' : themeMode === 'light' ? 'dark' : 'system';
                setThemeMode(next);
                setThemeModeState(next);
                persistProfilePatch({ themeMode: next });
              }}
              onOpenBankroll={() => setModal({ type: 'bankroll', initial: bankrollState })}
              onOpenStakePct={() => setModal({ type: 'stakePct', initial: stakePctState })}
              onExportCsv={() => void handleExportCsv()}
              onExportShadowLog={() => downloadShadowLogCsv()}
              onOpenResearch={() => navigate(7)}
              onUpdateDailyBudget={(limit) => {
                void updateDailyOddsBudgetServer(limit)
                  .then(() => refreshApiMetrics())
                  .catch((e) => showToast((e as Error).message || 'Could not update daily credit budget'));
              }}
              onSaveOddsKey={handleSaveOddsKey}
              onRemoveOddsKey={handleRemoveOddsKey}
            />
          );
        })()}

        {stage === 6 && <HelpScreen isAdmin={isAdmin} logs={logs} onClearLogs={() => setLogs([])} />}

        {stage === 7 && isAdmin && <ResearchScreen onToast={showToast} />}

        {stage === 8 && (
          <StatsLabScreen
            user={authUser}
            isDark={isDark}
            photosOn={photosOnState}
            selectedPlayerId={statsLabPlayerId}
            onSelectPlayer={setStatsLabPlayerId}
            selectedGameId={statsLabGameId}
            onSelectGame={setStatsLabGameId}
            onOpenAuth={() => setAuthOpen(true)}
            onToast={showToast}
          />
        )}
      </main>

      {/* Sticky Cross-Game Basket Bar (Stages 1 & 2) */}
      {(stage === 1 || stage === 2) && pickedLegs.length > 0 && (
        <div className="fixed left-0 right-0 bottom-[calc(58px+env(safe-area-inset-bottom))] z-20 bg-white/95 dark:bg-[#141922]/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 px-4 py-2.5">
          <div className="max-w-5xl mx-auto flex items-center justify-between gap-2.5">
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                {pickedLegs.length} custom {pickedLegs.length === 1 ? 'leg' : 'legs'}
                {distinctPickedGames > 1 ? ` · ${distinctPickedGames} games` : ''}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono-num truncate">
                {manualAllPriced ? `Simple: $${manualTotalOdds.toFixed(2)}` : 'Pick more legs or open slip to add odds'}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleClearPickedLegs}
                className="min-h-[40px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={handleBuildManual}
                className="min-h-[40px] px-4 rounded-xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-sm shadow-md shadow-[#ff5a1f]/20 active:scale-[0.98] transition-transform"
              >
                View slip
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Sticky Build Bar (only on Legs screen) */}
      {stage === 3 && (
        <div className="fixed left-0 right-0 bottom-[calc(58px+env(safe-area-inset-bottom))] z-20 bg-white/90 dark:bg-[#141922]/90 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 px-4 py-2.5">
          <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-center gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400 font-mono-num">
              {pricedCount} priced
            </span>
            <select
              aria-label="Max legs per multi"
              value={maxLegsState}
              onChange={(e) => handleChangeMaxLegs(Number(e.target.value))}
              className="h-[44px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0b0e14] px-2.5 text-xs font-semibold text-slate-800 dark:text-slate-100 focus:outline-2 focus:outline-[#ff5a1f]"
            >
              {[3, 4, 5, 6, 7, 8].map((n) => (
                <option key={n} value={n}>
                  Max {n} legs
                </option>
              ))}
            </select>
            <button
              onClick={handleBuildAuto}
              className="flex-1 max-w-xs min-h-[44px] rounded-xl bg-linear-to-br from-[#ff5a1f] to-[#ff8a3d] text-white font-bold text-base shadow-md shadow-[#ff5a1f]/25 active:scale-[0.98] transition-transform"
            >
              Build
            </button>
            <button
              type="button"
              onClick={() => navigate(1)}
              className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0b0e14] text-xs font-semibold text-slate-800 dark:text-slate-200 hover:border-[#ff5a1f] whitespace-nowrap"
            >
              + Another game
            </button>
            {pickedLegs.length > 0 && (
              <button
                onClick={handleBuildManual}
                className="w-full sm:w-auto sm:px-5 min-h-[42px] rounded-xl border-2 border-[#ff5a1f] bg-white dark:bg-[#141922] text-[#ff5a1f] font-bold text-sm active:scale-[0.98] transition-transform"
              >
                Build from my {pickedLegs.length} pick{pickedLegs.length > 1 ? 's' : ''}
                {distinctPickedGames > 1 ? ` (${distinctPickedGames} games)` : ''} ·{' '}
                {manualAllPriced ? `$${manualTotalOdds.toFixed(2)}` : 'add odds'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Fixed Bottom Tab Bar */}
      <nav
        className="fixed left-0 right-0 bottom-0 z-30 h-[calc(58px+env(safe-area-inset-bottom))] pb-safe bg-white/90 dark:bg-[#141922]/90 backdrop-blur-lg border-t border-slate-200 dark:border-slate-800 flex items-start justify-around px-2 pt-1"
        aria-label="Primary navigation"
      >
        {(
          [
            { key: 'home', label: 'Home', Icon: Home },
            { key: 'picks', label: 'Picks', Icon: CircleDot },
            { key: 'bets', label: 'Bets', Icon: Receipt },
            { key: 'stats', label: 'Stats', Icon: BarChart3 },
            { key: 'set', label: 'Settings', Icon: SlidersHorizontal },
          ] as const
        ).map(({ key, label, Icon }) => {
          const active = activeNavTab === key;
          return (
            <button
              key={key}
              onClick={() => handleTabClick(key)}
              className={`flex-1 max-w-[110px] min-h-[46px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold transition-colors ${
                active ? 'text-[#ff5a1f]' : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              <Icon className="w-5 h-5" strokeWidth={active ? 2.3 : 1.9} />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Multi Slip Bottom Sheet */}
      <SlipSheet
        open={slipOpen}
        multis={slipMultis}
        requestedCount={slipReqCount}
        skippedCount={slipSkipped}
        buildSummary={slipBuildSummary}
        cands={cands}
        bets={activeBets}
        teams={teams}
        ctx={gameCtx}
        teamsByGame={teamsByGame}
        ctxByGame={ctxByGame}
        insights={currentInsights}
        photosOn={photosOnState}
        gameName={curGame.name}
        gameStart={curGame.start}
        onClose={() => setSlipOpen(false)}
        onSaveBet={handleSaveBet}
        onSaveAll={handleSaveAllMultis}
        onShareSlip={(slip) => setShareSlip(slip)}
        onUpdateManualLegOdds={handleUpdateManualLegOdds}
        onRemoveManualLeg={handleRemoveManualLeg}
      />

      <ShareSlipModal slip={shareSlip} defaultDark={isDark} onClose={() => setShareSlip(null)} />

      {/* Config / Edit / Backup Modals */}
      <ConfigModal
        modal={modal}
        onClose={() => setModal({ type: 'none' })}
        onSaveSheet={(url, token) => {
          try {
            setSheetConfig(url, token);
            const cleanUrl = url.trim();
            setSheetConnected(Boolean(cleanUrl));
            persistProfilePatch({ sheetUrl: cleanUrl, sheetToken: token.trim() });
            void syncNow(false);
          } catch (e) {
            showToast((e as Error).message || 'Invalid Google Sheet URL');
          }
        }}
        onSaveBankroll={(amount) => {
          setStartingBankroll(amount);
          const nextBankroll = getStartingBankroll();
          setBankrollState(nextBankroll);
          persistProfilePatch({ startingBankroll: nextBankroll });
        }}
        onSaveStakePct={(pctVal) => {
          setStakePct(pctVal);
          const nextPct = getStakePct();
          setStakePctState(nextPct);
          persistProfilePatch({ stakePct: nextPct });
        }}
        onSaveNtfy={async (topic) => {
          try {
            setNtfyTopic(topic);
            const cleanTopic = topic.trim();
            setNtfySaved(Boolean(cleanTopic));
            persistProfilePatch({ ntfyTopic: cleanTopic });
            if (cleanTopic) {
              try {
                await sendNtfyTest(cleanTopic);
                setSyncMsg('Test alert sent. Check your phone.');
              } catch (e) {
                showToast(`Could not send the test: ${(e as Error).message}`);
              }
            }
          } catch (e) {
            showToast((e as Error).message || 'Invalid ntfy topic');
          }
        }}
        onSaveEditBet={(id, stake, odds) => {
          updateBet(id, (x) => {
            x.stake = stake;
            x.odds = odds;
          });
        }}
        onConfirmDeleteBet={(id) => {
          updateBet(id, (x) => {
            x.del = true;
          });
        }}
        onRestoreBackup={(json) => {
          try {
            const raw = JSON.parse(json) as unknown;
            if (!Array.isArray(raw)) throw new Error('Invalid');
            const allowedStats = new Set<StatKey>(['PTS', 'AST', 'REB', '3PM', 'BLK', 'STL']);
            const allowedStatuses = new Set<SavedBet['status']>(['pending', 'won', 'lost', 'void']);
            const validated: SavedBet[] = [];
            for (const entry of raw.slice(0, 1000)) {
              if (!entry || typeof entry !== 'object') throw new Error('Invalid');
              const b = entry as Record<string, unknown>;
              const idNum = Number(b.id);
              const stakeNum = Number(b.stake);
              const oddsNum = Number(b.odds);
              if (
                !Number.isFinite(idNum) ||
                idNum <= 0 ||
                typeof b.game !== 'string' ||
                !b.game.trim() ||
                !Number.isFinite(stakeNum) ||
                stakeNum < 0 ||
                stakeNum > 1000000 ||
                !Number.isFinite(oddsNum) ||
                oddsNum < 0 ||
                oddsNum > 100000 ||
                !allowedStatuses.has(b.status as SavedBet['status']) ||
                !Array.isArray(b.legs) ||
                b.legs.length < 1 ||
                b.legs.length > 12
              ) {
                throw new Error('Invalid');
              }
              const cleanLegs = b.legs.map((rawLeg) => {
                if (!rawLeg || typeof rawLeg !== 'object') throw new Error('Invalid');
                const l = rawLeg as Record<string, unknown>;
                const lineNum = Number(l.line);
                const legOddsNum = Number(l.odds);
                if (
                  typeof l.pid !== 'string' ||
                  !l.pid.trim() ||
                  typeof l.name !== 'string' ||
                  !l.name.trim() ||
                  !allowedStats.has(l.stat as StatKey) ||
                  !Number.isFinite(lineNum) ||
                  lineNum <= 0 ||
                  !Number.isFinite(legOddsNum) ||
                  legOddsNum < 0
                ) {
                  throw new Error('Invalid');
                }
                return {
                  pid: l.pid.trim().slice(0, 40),
                  name: l.name.trim().slice(0, 80),
                  stat: l.stat as StatKey,
                  line: lineNum,
                  odds: legOddsNum,
                  res: (l.res === true || l.res === false || l.res === 'void' || l.res === null
                    ? l.res
                    : null) as SavedBet['legs'][number]['res'],
                  act: typeof l.act === 'number' && Number.isFinite(l.act) ? l.act : undefined,
                  k: typeof l.k === 'number' && Number.isFinite(l.k) ? l.k : undefined,
                  m: typeof l.m === 'number' && Number.isFinite(l.m) ? l.m : undefined,
                  avgMin:
                    typeof l.avgMin === 'number' && Number.isFinite(l.avgMin) ? l.avgMin : undefined,
                  eid: typeof l.eid === 'string' ? l.eid.slice(0, 40) : undefined,
                  game: typeof l.game === 'string' ? l.game.slice(0, 80) : undefined,
                  start: typeof l.start === 'string' ? l.start.slice(0, 40) : undefined,
                };
              });
              validated.push({
                id: Math.round(idNum),
                upd: typeof b.upd === 'number' && Number.isFinite(b.upd) ? b.upd : Date.now(),
                game: b.game.trim().slice(0, 80),
                eid: typeof b.eid === 'string' ? b.eid.slice(0, 40) : undefined,
                start: typeof b.start === 'string' ? b.start.slice(0, 40) : undefined,
                stake: stakeNum,
                odds: oddsNum,
                status: b.status as SavedBet['status'],
                calc: typeof b.calc === 'number' && Number.isFinite(b.calc) ? b.calc : undefined,
                conf: typeof b.conf === 'number' && Number.isFinite(b.conf) ? b.conf : undefined,
                del: Boolean(b.del),
                legs: cleanLegs,
              });
            }
            const merged = mergeBets(validated, allBets);
            persistBetsState(merged, validated);
            void syncNow(true);
            setSyncMsg('Backup restored.');
          } catch {
            showToast('That is not a valid backup');
          }
        }}
      />

      <AuthModal
        open={authOpen}
        user={authUser}
        authLoading={authLoading}
        authError={authError}
        rememberMe={rememberMe}
        guestBetsCount={guestBetsToImport.length}
        betsCount={activeBets.length}
        biometricAvailable={biometricAvailable}
        biometricLabel={biometricLabel}
        biometricConfig={biometricConfig}
        biometricBusy={biometricBusy}
        biometricError={biometricError}
        onClose={() => {
          setAuthOpen(false);
          setAuthError('');
          setBiometricError('');
        }}
        onToggleRememberMe={handleToggleRememberMe}
        onSignInGoogle={() => void handleSignInGoogle()}
        onSignOut={() => void handleSignOut()}
        onImportGuestBets={() => void handleImportGuestBets()}
        onEnableBiometric={() => void handleEnableBiometric()}
        onDisableBiometric={handleDisableBiometric}
        onToggleLockOnOpen={handleToggleLockOnOpen}
        onToggleAutoLock={handleToggleAutoLock}
        onLockNow={handleLockNow}
      />

      <FirstLoginOddsModal
        open={isAdmin && oddsSetupOpen}
        userEmail={authUser?.email}
        keyScope={oddsQuota?.keyScope || 'none'}
        onDismiss={() => {
          if (authUser) {
            try {
              localStorage.setItem(`lp_odds_setup_seen_${authUser.uid}`, '1');
            } catch {
              // ignore storage errors
            }
          }
          setOddsSetupOpen(false);
        }}
        onOpenSettings={() => {
          if (authUser) {
            try {
              localStorage.setItem(`lp_odds_setup_seen_${authUser.uid}`, '1');
            } catch {
              // ignore storage errors
            }
          }
          setOddsSetupOpen(false);
          navigate(5);
          void refreshApiMetrics();
        }}
      />
    </div>
  );
}
