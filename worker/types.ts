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

export interface WorkerD1Result<T = Record<string, unknown>> {
  results?: T[];
  success: boolean;
  meta?: {
    changes?: number;
    rows_read?: number;
    rows_written?: number;
  };
}

export interface WorkerD1PreparedStatement {
  bind(...values: unknown[]): WorkerD1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<WorkerD1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<WorkerD1Result<T>>;
}

export interface WorkerD1Database {
  prepare(query: string): WorkerD1PreparedStatement;
  batch<T = Record<string, unknown>>(
    statements: WorkerD1PreparedStatement[]
  ): Promise<Array<WorkerD1Result<T>>>;
}

export interface WorkerEnv {
  ASSETS: WorkerAssetsBinding;
  DB?: WorkerD1Database;
  HISTORY_DB?: WorkerD1Database;
  HISTORY_DAILY_WRITE_CAP?: string;
  PUSH_TEST_SCHEDULER?: WorkerDurableObjectNamespace;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_DATABASE_ID?: string;
  FIREBASE_WEB_API_KEY?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  CRON_SECRET?: string;
  ODDS_API_KEY?: string;
  ODDS_API_KEYS?: string;
  ODDS_MONTHLY_LIMIT?: string;
  ADMIN_EMAILS?: string;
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
  notifyAllLegsHit: boolean;
  notifyPlayerUnavailable: boolean;
  notifyBetWon: boolean;
  notifyBetLost: boolean;
  notifyBetVoid: boolean;
  notifyWeeklyReview: boolean;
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
  type: 'target' | 'all_hit' | 'unavailable' | 'won' | 'lost' | 'void' | 'weekly_review' | 'test';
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

export interface WorkerSubrequestBudget {
  used: number;
  limit: number;
}

export type WorkerStatKey = StatKey;
export type WorkerSavedLeg = SavedLeg;
