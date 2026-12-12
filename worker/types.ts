import type { BoxScoreResult, SavedBet, SavedLeg, StatKey } from '../src/types';

export interface WorkerAssetsBinding {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface WorkerDurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
}

export interface WorkerDurableObjectState {
  storage: WorkerDurableObjectStorage;
}

export interface WorkerDurableObjectStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface WorkerDurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): WorkerDurableObjectStub;
}

export interface WorkerEnv {
  ASSETS: WorkerAssetsBinding;
  PUSH_TEST_SCHEDULER?: WorkerDurableObjectNamespace;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_DATABASE_ID?: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  CRON_SECRET?: string;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface WorkerScheduledController {
  scheduledTime: number;
  cron: string;
  noRetry?(): void;
}

export interface PushSubscriptionDoc {
  subId: string;
  ownerId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  platform?: string;
  userAgent?: string;
}

export interface WorkerUserNotificationPrefs {
  uid: string;
  notifyTargetReached: boolean;
  notifyPlayerUnavailable: boolean;
  notifyBetWon: boolean;
}

export interface WorkerNotificationStateDoc {
  sentKeys: Record<string, number>;
  playerStatuses: Record<string, string>;
  updatedAt?: string;
}

export interface PushMessagePayload {
  title: string;
  body: string;
  icon: string;
  badge: string;
  tag: string;
  url: string;
  betId?: number;
  pid?: string;
  eid?: string;
  type: 'target' | 'unavailable' | 'won' | 'test';
  renotify?: boolean;
}

export interface WorkerPendingBet extends SavedBet {
  betDocId: string;
}

export interface EventInjuryInfo {
  leagueInjuries: Map<string, string>;
  eventInjuries: Map<string, Map<string, string>>;
  boxscores: Map<string, BoxScoreResult>;
}

export type WorkerStatKey = StatKey;
export type WorkerSavedLeg = SavedLeg;
