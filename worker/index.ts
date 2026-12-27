import { DurableObject } from 'cloudflare:workers';
import { isAdminEmail } from '../src/lib/admin';
import type { ShadowLegLog } from '../src/types';
import { VALID_EID_RE } from './closingLogic';
import {
  getClosingMetricsSummaryWorker,
  getSnapshotsWorker,
  pollClosingOddsWorker,
  setClosingBudgetWorker,
  syncResearchStateWorker,
} from './closingOdds';
import { constantTimeEqual, encryptUserSecret } from './crypto';
import {
  claimAndRecordNotificationDedupeKey,
  clearClosingUserAuth,
  clearWorkerUserRegistration,
  upsertClosingUserAuth,
  upsertWorkerUserRegistration,
} from './d1';
import {
  getExpectedFirebaseDatabaseId,
  getExpectedFirebaseProjectId,
  queryUserSubscriptionsWithIdToken,
  verifyFirebaseIdToken,
} from './firestore';
import { handleHistoryApiRequest } from './history';
import { handleModelLabApiRequest } from './modelLab';
import {
  clearUserOddsKeyWorker,
  fetchLiveOddsWorker,
  getQuotaForKeyWorker,
  OddsWorkerError,
  refreshUserQuotaWorker,
  resolveUserOddsKeyWorker,
  TEAM_NAME_RE,
  verifyAndSaveUserOddsKeyWorker,
} from './odds';
import {
  getBackgroundCronReadiness,
  getVapidConfig,
  resolveUserTestPushSubscriptions,
  runBackgroundNotificationsCycle,
  sendCustomPushToSubscriptions,
  sendTestPushToSubscriptions,
  type TestSubscriptionInput,
} from './pushEngine';
import { isAllowedWebPushEndpoint } from './webpush';
import type {
  PushMessagePayload,
  PushSubscriptionDoc,
  WorkerDurableObjectState,
  WorkerEnv,
  WorkerExecutionContext,
  WorkerScheduledController,
  WorkerSubrequestBudget,
} from './types';

const DEFAULT_TEST_DELAY_SECONDS = 10;
const MAX_TEST_DELAY_SECONDS = 300;
const PENDING_TEST_KEY = 'pendingTest';

interface ScheduledPushTestJob {
  uid: string;
  subs: PushSubscriptionDoc[];
  idToken?: string;
  delaySeconds: number;
  scheduledAt: number;
  sendAt: number;
}

export class PushTestScheduler extends DurableObject<WorkerEnv> {
  constructor(ctx: WorkerDurableObjectState, env: WorkerEnv) {
    super(ctx, env);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/schedule' && request.method === 'POST') {
      const job = (await request.json()) as ScheduledPushTestJob;
      await this.ctx.storage.put(PENDING_TEST_KEY, job);
      await this.ctx.storage.setAlarm(job.sendAt);
      return jsonResponse({
        ok: true,
        scheduled: true,
        delaySeconds: job.delaySeconds,
        scheduledFor: job.sendAt,
        totalSubs: job.subs.length,
        sent: 0,
        failed: 0,
      });
    }
    if (url.pathname === '/status' && request.method === 'GET') {
      const lastResult = await this.ctx.storage.get('lastResult');
      return jsonResponse({ ok: true, lastResult: lastResult || null });
    }
    return jsonResponse({ error: 'Not found' }, 404);
  }

  async alarm(): Promise<void> {
    const job = await this.ctx.storage.get<ScheduledPushTestJob>(PENDING_TEST_KEY);
    await this.ctx.storage.delete(PENDING_TEST_KEY);
    if (!job || !job.subs?.length) return;
    try {
      const result = await sendTestPushToSubscriptions({
        env: this.env,
        uid: job.uid,
        subs: job.subs,
        idToken: job.idToken,
        delaySeconds: job.delaySeconds,
      });
      await this.ctx.storage.put('lastResult', {
        timestamp: Date.now(),
        delaySeconds: job.delaySeconds,
        ...result,
      });
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      console.error('Scheduled push test alarm failed:', errMessage);
      await this.ctx.storage.put('lastResult', {
        timestamp: Date.now(),
        delaySeconds: job.delaySeconds,
        error: errMessage,
      });
    }
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    },
  });
}

function extractBearerToken(request: Request): string {
  const auth = request.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

function parseDelaySeconds(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_TEST_DELAY_SECONDS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_TEST_DELAY_SECONDS;
  return Math.max(0, Math.min(MAX_TEST_DELAY_SECONDS, Math.round(n)));
}

async function readJsonBodySafe<T>(request: Request): Promise<Partial<T>> {
  try {
    const text = await request.text();
    if (!text) return {};
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Partial<T>;
    }
  } catch {
    // Ignore malformed body
  }
  return {};
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/push/public-key' && request.method === 'GET') {
      const publicKey = (env.VAPID_PUBLIC_KEY || '').trim();
      const { vapidConfigured, cronConfigured } = getBackgroundCronReadiness(env);
      return jsonResponse({
        publicKey,
        configured: vapidConfigured,
        cronConfigured,
      });
    }

    if (url.pathname === '/api/push/register' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        const decoded = await verifyFirebaseIdToken(idToken, projectId);
        if (!decoded.emailVerified) {
          return jsonResponse({ error: 'Verified email required' }, 403);
        }
        const body = await readJsonBodySafe<{ uid?: unknown; refreshToken?: unknown }>(request);

        if (body.uid !== undefined && String(body.uid) !== decoded.uid) {
          return jsonResponse({ error: 'Authenticated UID mismatch' }, 403);
        }

        const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
        if (!refreshToken || refreshToken.length > 4096) {
          return jsonResponse({ error: 'Valid Firebase refresh token is required' }, 400);
        }

        if (!env.DB) {
          return jsonResponse({ error: 'Cloudflare D1 binding (DB) is not configured' }, 500);
        }
        const encryptionKey = (env.TOKEN_ENCRYPTION_KEY || '').trim();
        if (!encryptionKey) {
          return jsonResponse({ error: 'TOKEN_ENCRYPTION_KEY secret is not configured' }, 500);
        }

        const [encryptedRefreshToken, encryptedIdToken] = await Promise.all([
          encryptUserSecret(refreshToken, encryptionKey, decoded.uid),
          encryptUserSecret(idToken, encryptionKey, decoded.uid),
        ]);

        await upsertWorkerUserRegistration(env.DB, {
          uid: decoded.uid,
          encryptedRefreshToken,
          encryptedIdToken,
          idTokenExpiresAt: decoded.expMs,
          nowMs: Date.now(),
        });

        return jsonResponse({ ok: true, registered: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Push registration failed';
        const status = /token|issuer|audience|expired|signature|malformed/i.test(message)
          ? 401
          : 500;
        return jsonResponse(
          { error: status === 401 ? 'Invalid or expired auth token' : 'Push registration failed' },
          status
        );
      }
    }

    if (url.pathname === '/api/push/unregister' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        const databaseId = getExpectedFirebaseDatabaseId(env);
        const decoded = await verifyFirebaseIdToken(idToken, projectId);
        if (!decoded.emailVerified) {
          return jsonResponse({ error: 'Verified email required' }, 403);
        }
        const body = await readJsonBodySafe<{
          uid?: unknown;
          subId?: unknown;
          reason?: unknown;
          unregisterAll?: unknown;
        }>(request);

        if (body.uid !== undefined && String(body.uid) !== decoded.uid) {
          return jsonResponse({ error: 'Authenticated UID mismatch' }, 403);
        }

        if (!env.DB) {
          return jsonResponse({ error: 'Cloudflare D1 binding (DB) is not configured' }, 500);
        }

        const reason =
          typeof body.reason === 'string' && body.reason.trim()
            ? body.reason.trim().slice(0, 32)
            : 'disabled';
        const subId = typeof body.subId === 'string' ? body.subId.trim() : '';
        const forceUnregister = body.unregisterAll === true || reason === 'signout';

        if (!forceUnregister) {
          try {
            const subDocs = await queryUserSubscriptionsWithIdToken(
              projectId,
              databaseId,
              decoded.uid,
              idToken
            );
            const remaining = subDocs.filter((s) => {
              if (subId && s.id === subId) return false;
              const ep = String(s.data.endpoint || '').trim();
              return isAllowedWebPushEndpoint(ep);
            });
            if (remaining.length > 0) {
              return jsonResponse({
                ok: true,
                unregistered: false,
                remainingDevices: remaining.length,
              });
            }
          } catch {
            // Fail-safe: if subscription lookup fails during unregister, clear D1 credentials anyway
          }
        }

        await clearWorkerUserRegistration(env.DB, decoded.uid, reason, Date.now());
        if (forceUnregister) {
          await clearClosingUserAuth(env.DB, decoded.uid, reason, Date.now());
        }
        return jsonResponse({ ok: true, unregistered: true, remainingDevices: 0 });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Push unregistration failed';
        const status = /token|issuer|audience|expired|signature|malformed/i.test(message)
          ? 401
          : 500;
        return jsonResponse(
          { error: status === 401 ? 'Invalid or expired auth token' : 'Push unregistration failed' },
          status
        );
      }
    }

    if (url.pathname === '/api/push/test' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        const decoded = await verifyFirebaseIdToken(idToken, projectId);
        if (!decoded.emailVerified) {
          return jsonResponse({ error: 'Verified email required' }, 403);
        }
        if (!getVapidConfig(env)) {
          return jsonResponse(
            { error: 'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be configured in Cloudflare Secrets' },
            500
          );
        }

        const body = await readJsonBodySafe<{
          delaySeconds?: unknown;
          subscription?: TestSubscriptionInput;
        }>(request);

        const delaySeconds = parseDelaySeconds(body.delaySeconds);
        const subs = await resolveUserTestPushSubscriptions({
          env,
          uid: decoded.uid,
          idToken,
          fallbackSub: body.subscription,
        });

        if (!subs.length) {
          return jsonResponse({
            ok: true,
            scheduled: false,
            delaySeconds: 0,
            totalSubs: 0,
            sent: 0,
            failed: 0,
            removed: 0,
          });
        }

        if (delaySeconds > 0) {
          const now = Date.now();
          const sendAt = now + delaySeconds * 1000;
          if (env.PUSH_TEST_SCHEDULER) {
            const doId = env.PUSH_TEST_SCHEDULER.idFromName(decoded.uid);
            const stub = env.PUSH_TEST_SCHEDULER.get(doId);
            const job: ScheduledPushTestJob = {
              uid: decoded.uid,
              subs,
              idToken,
              delaySeconds,
              scheduledAt: now,
              sendAt,
            };
            return await stub.fetch('https://push-test-scheduler/schedule', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(job),
            });
          }

          if (delaySeconds <= 25) {
            ctx.waitUntil(
              new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000)).then(() =>
                sendTestPushToSubscriptions({
                  env,
                  uid: decoded.uid,
                  subs,
                  idToken,
                  delaySeconds,
                })
              )
            );
            return jsonResponse({
              ok: true,
              scheduled: true,
              delaySeconds,
              scheduledFor: sendAt,
              totalSubs: subs.length,
              sent: 0,
              failed: 0,
            });
          }
        }

        const result = await sendTestPushToSubscriptions({
          env,
          uid: decoded.uid,
          subs,
          idToken,
          delaySeconds: 0,
        });
        return jsonResponse({
          ok: true,
          scheduled: false,
          delaySeconds: 0,
          ...result,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Push test failed';
        const status = /token|issuer|audience|expired|signature|malformed/i.test(message) ? 401 : 500;
        return jsonResponse(
          { error: status === 401 ? 'Invalid or expired auth token' : 'Push test failed' },
          status
        );
      }
    }

    if (url.pathname === '/api/push/test/status' && request.method === 'GET') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        const decoded = await verifyFirebaseIdToken(idToken, projectId);
        if (!decoded.emailVerified) {
          return jsonResponse({ error: 'Verified email required' }, 403);
        }
        if (env.PUSH_TEST_SCHEDULER) {
          const doId = env.PUSH_TEST_SCHEDULER.idFromName(decoded.uid);
          const stub = env.PUSH_TEST_SCHEDULER.get(doId);
          const res = await stub.fetch('https://push-test-scheduler/status');
          const data = await res.json().catch(() => ({}));
          return jsonResponse(data);
        }
        return jsonResponse({ ok: true, lastResult: null });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to fetch test status';
        const status = /token|issuer|audience|expired|signature|malformed/i.test(message) ? 401 : 500;
        return jsonResponse(
          { error: status === 401 ? 'Invalid or expired auth token' : 'Failed to fetch test status' },
          status
        );
      }
    }

    if (url.pathname === '/api/push/send' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        const decoded = await verifyFirebaseIdToken(idToken, projectId);
        if (!decoded.emailVerified) {
          return jsonResponse({ error: 'Verified email required' }, 403);
        }
        if (!getVapidConfig(env)) {
          return jsonResponse(
            { error: 'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be configured in Cloudflare Secrets' },
            500
          );
        }

        const body = await readJsonBodySafe<{
          type?: unknown;
          title?: unknown;
          body?: unknown;
          url?: unknown;
          tag?: unknown;
          dedupeKey?: unknown;
          betId?: unknown;
          pid?: unknown;
          eid?: unknown;
          renotify?: unknown;
          ttlSeconds?: unknown;
          subscription?: TestSubscriptionInput;
        }>(request);

        const allowedTypes = new Set<PushMessagePayload['type']>([
          'target',
          'all_hit',
          'unavailable',
          'won',
          'lost',
          'void',
          'weekly_review',
          'test',
        ]);
        const rawType = String(body.type || '') as PushMessagePayload['type'];
        if (!allowedTypes.has(rawType)) {
          return jsonResponse({ error: 'Invalid notification type' }, 400);
        }
        const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
        const messageBody = typeof body.body === 'string' ? body.body.trim().slice(0, 300) : '';
        if (!title || !messageBody) {
          return jsonResponse({ error: 'Notification title and body are required' }, 400);
        }

        const dedupeKey =
          typeof body.dedupeKey === 'string' ? body.dedupeKey.trim().slice(0, 160) : '';
        if (dedupeKey && env.DB) {
          const claim = await claimAndRecordNotificationDedupeKey(
            env.DB,
            decoded.uid,
            dedupeKey,
            Date.now()
          );
          if (claim.alreadySent) {
            return jsonResponse({
              ok: true,
              deduped: true,
              sent: 0,
              failed: 0,
              removed: 0,
              totalSubs: 0,
            });
          }
        }

        const subs = await resolveUserTestPushSubscriptions({
          env,
          uid: decoded.uid,
          idToken,
          fallbackSub: body.subscription,
        });
        if (!subs.length) {
          return jsonResponse({
            ok: true,
            deduped: false,
            sent: 0,
            failed: 0,
            removed: 0,
            totalSubs: 0,
          });
        }

        const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
        const safeUrl =
          rawUrl.startsWith('/') && !rawUrl.startsWith('//')
            ? rawUrl.slice(0, 200)
            : rawType === 'weekly_review'
              ? '/?tab=home&type=weekly_review'
              : '/?tab=bets';

        const betIdNum = Number(body.betId);
        const ttlRaw = Number(body.ttlSeconds);
        const ttlSeconds =
          Number.isFinite(ttlRaw) && ttlRaw >= 60 ? Math.min(86400, Math.round(ttlRaw)) : 3600;

        const payload: PushMessagePayload = {
          title,
          body: messageBody,
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          tag:
            typeof body.tag === 'string' && body.tag.trim()
              ? body.tag.trim().slice(0, 120)
              : `${rawType}-${decoded.uid}-${Date.now()}`,
          url: safeUrl,
          betId: Number.isFinite(betIdNum) && betIdNum > 0 ? betIdNum : undefined,
          pid: typeof body.pid === 'string' && body.pid.trim() ? body.pid.trim().slice(0, 40) : undefined,
          eid: typeof body.eid === 'string' && body.eid.trim() ? body.eid.trim().slice(0, 40) : undefined,
          type: rawType,
          renotify: typeof body.renotify === 'boolean' ? body.renotify : undefined,
        };

        const result = await sendCustomPushToSubscriptions({
          env,
          uid: decoded.uid,
          subs,
          payload,
          ttlSeconds,
          idToken,
        });
        return jsonResponse({ ok: true, deduped: false, ...result });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Push dispatch failed';
        const status = /token|issuer|audience|expired|signature|malformed/i.test(message) ? 401 : 500;
        return jsonResponse(
          { error: status === 401 ? 'Invalid or expired auth token' : 'Push dispatch failed' },
          status
        );
      }
    }

    if (url.pathname === '/api/push/cron' && request.method === 'POST') {
      const cronSecret = (env.CRON_SECRET || '').trim();
      if (!cronSecret) {
        return jsonResponse({ error: 'Manual cron trigger is not enabled' }, 403);
      }
      const provided = extractBearerToken(request);
      if (!provided || !constantTimeEqual(provided, cronSecret)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      const now = Date.now();
      const budget: WorkerSubrequestBudget = { used: 0, limit: 44 };
      const closingSummary = await pollClosingOddsWorker(env, now, {
        budget,
        reserveForPush: true,
      });
      const summary = await runBackgroundNotificationsCycle(env, now, { budget });
      return jsonResponse({ ok: true, summary, closingSummary });
    }

    if (url.pathname === '/api/live/odds/status' && request.method === 'GET') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        decoded = await verifyFirebaseIdToken(idToken, projectId);
      } catch {
        return jsonResponse({ error: 'Invalid or expired auth token' }, 401);
      }
      if (!decoded.emailVerified) {
        return jsonResponse({ error: 'Verified email required' }, 403);
      }
      const resolved = await resolveUserOddsKeyWorker(env, {
        uid: decoded.uid,
        email: decoded.email,
        idToken,
      });
      const quota = await getQuotaForKeyWorker(env, resolved.keyId, resolved.keyScope, resolved.keyLast4, {
        status: resolved.status,
        errorMessage: resolved.errorMessage,
      });
      return jsonResponse({
        configured: Boolean(resolved.apiKey),
        quota,
        isAdmin: isAdminEmail(decoded.email, env.ADMIN_EMAILS, decoded.emailVerified),
      });
    }

    if (url.pathname === '/api/live/odds/key' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        decoded = await verifyFirebaseIdToken(idToken, projectId);
      } catch {
        return jsonResponse({ error: 'Invalid or expired auth token' }, 401);
      }
      if (!decoded.emailVerified) {
        return jsonResponse({ error: 'Verified email required' }, 403);
      }

      const body = await readJsonBodySafe<{ apiKey?: unknown; refreshToken?: unknown }>(request);
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      const refreshToken =
        typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
      try {
        const result = await verifyAndSaveUserOddsKeyWorker(env, {
          uid: decoded.uid,
          idToken,
          apiKey,
        });
        const encryptionKey = (env.TOKEN_ENCRYPTION_KEY || '').trim();
        if (env.DB && encryptionKey) {
          try {
            const [encId, encRefresh] = await Promise.all([
              encryptUserSecret(idToken, encryptionKey, decoded.uid),
              refreshToken && refreshToken.length <= 4096
                ? encryptUserSecret(refreshToken, encryptionKey, decoded.uid)
                : Promise.resolve(null),
            ]);
            await upsertClosingUserAuth(env.DB, {
              uid: decoded.uid,
              encryptedRefreshToken: encRefresh,
              encryptedIdToken: encId,
              idTokenExpiresAt: decoded.expMs,
              nowMs: Date.now(),
            });
          } catch {
            // Non-fatal: key itself is already persisted in Firestore
          }
        }
        return jsonResponse({ ok: true, ...result });
      } catch (err) {
        if (err instanceof OddsWorkerError) {
          return jsonResponse({ error: err.message, quota: err.quota }, err.status);
        }
        return jsonResponse({ error: 'Failed to save Odds API key' }, 500);
      }
    }

    if (url.pathname === '/api/live/odds/key' && request.method === 'DELETE') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        decoded = await verifyFirebaseIdToken(idToken, projectId);
      } catch {
        return jsonResponse({ error: 'Invalid or expired auth token' }, 401);
      }
      if (!decoded.emailVerified) {
        return jsonResponse({ error: 'Verified email required' }, 403);
      }

      try {
        const result = await clearUserOddsKeyWorker(env, {
          uid: decoded.uid,
          email: decoded.email,
          idToken,
        });
        return jsonResponse({ ok: true, ...result });
      } catch {
        return jsonResponse({ error: 'Failed to remove Odds API key' }, 500);
      }
    }

    if (url.pathname === '/api/live/odds/quota/refresh' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        decoded = await verifyFirebaseIdToken(idToken, projectId);
      } catch {
        return jsonResponse({ error: 'Invalid or expired auth token' }, 401);
      }
      if (!decoded.emailVerified) {
        return jsonResponse({ error: 'Verified email required' }, 403);
      }

      try {
        const result = await refreshUserQuotaWorker(env, {
          uid: decoded.uid,
          email: decoded.email,
          idToken,
        });
        return jsonResponse({ ok: true, ...result });
      } catch (err) {
        if (err instanceof OddsWorkerError) {
          return jsonResponse({ error: err.message, quota: err.quota }, err.status);
        }
        return jsonResponse({ error: 'Failed to refresh quota' }, 502);
      }
    }

    if (url.pathname === '/api/live/odds' && request.method === 'GET') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        decoded = await verifyFirebaseIdToken(idToken, projectId);
      } catch {
        return jsonResponse({ error: 'Invalid or expired auth token' }, 401);
      }
      if (!decoded.emailVerified) {
        return jsonResponse({ error: 'Verified email required' }, 403);
      }

      const home = (url.searchParams.get('home') || '').trim();
      const away = (url.searchParams.get('away') || '').trim();
      if (!TEAM_NAME_RE.test(home) || !TEAM_NAME_RE.test(away)) {
        return jsonResponse({ error: 'Invalid home/away team parameters' }, 400);
      }

      try {
        const result = await fetchLiveOddsWorker(env, {
          home,
          away,
          marketsParam: url.searchParams.get('markets'),
          uid: decoded.uid,
          email: decoded.email,
          idToken,
        });
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof OddsWorkerError) {
          return jsonResponse({ error: err.message, quota: err.quota }, err.status);
        }
        return jsonResponse({ error: 'Failed to fetch odds' }, 502);
      }
    }

    if (url.pathname === '/api/research/sync' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        decoded = await verifyFirebaseIdToken(idToken, projectId);
      } catch {
        return jsonResponse({ error: 'Invalid or expired auth token' }, 401);
      }
      if (!decoded.emailVerified) {
        return jsonResponse({ error: 'Verified email required' }, 403);
      }
      if (!env.DB) {
        return jsonResponse({ error: 'Cloudflare D1 binding (DB) is not configured' }, 500);
      }

      const body = await readJsonBodySafe<{
        watchedGames?: Array<{
          eid?: string;
          game?: string;
          start?: string;
          home?: string;
          away?: string;
          pendingBetsCount?: number;
          shadowLegsCount?: number;
          markets?: string[];
        }>;
        shadowLogs?: ShadowLegLog[];
        refreshToken?: unknown;
      }>(request);

      const isCallerAdmin = isAdminEmail(decoded.email, env.ADMIN_EMAILS, decoded.emailVerified);
      const watchedGames = Array.isArray(body.watchedGames) ? body.watchedGames : [];
      const shadowLogs = Array.isArray(body.shadowLogs) ? body.shadowLogs : [];
      const refreshToken =
        typeof body.refreshToken === 'string' ? body.refreshToken.trim() : undefined;

      try {
        const synced = await syncResearchStateWorker({
          env,
          db: env.DB,
          uid: decoded.uid,
          email: decoded.email,
          idToken,
          idTokenExpMs: decoded.expMs,
          isCallerAdmin,
          watchedGames,
          shadowLogs,
          refreshToken,
        });
        if (synced.triggerInWindowEids.length > 0) {
          const targetEids = synced.triggerInWindowEids.slice(0, 3);
          ctx.waitUntil(
            (async () => {
              const first = await pollClosingOddsWorker(env, Date.now(), { targetEids });
              if (first.lockActive) {
                await new Promise((resolve) => setTimeout(resolve, 2000));
                await pollClosingOddsWorker(env, Date.now(), { targetEids });
              }
            })().catch((err) => {
              console.error(
                'Research sync closing poll trigger failed:',
                err instanceof Error ? err.message : String(err)
              );
            })
          );
        }
        return jsonResponse({
          ok: true,
          updatedShadowLogs: synced.updatedShadowLogs,
        });
      } catch (err) {
        console.error('Research sync failed:', err instanceof Error ? err.message : String(err));
        return jsonResponse({ error: 'Failed to sync research state' }, 500);
      }
    }

    if (url.pathname === '/api/odds/snapshots' && request.method === 'GET') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        decoded = await verifyFirebaseIdToken(idToken, projectId);
      } catch {
        return jsonResponse({ error: 'Invalid or expired auth token' }, 401);
      }
      if (!decoded.emailVerified) {
        return jsonResponse({ error: 'Verified email required' }, 403);
      }
      if (!env.DB) {
        return jsonResponse({ error: 'Cloudflare D1 binding (DB) is not configured' }, 500);
      }

      const rawEids = url.searchParams.get('eids') || '';
      const eids = rawEids
        .split(',')
        .map((s) => s.trim())
        .filter((s) => VALID_EID_RE.test(s))
        .slice(0, 40);

      const encryptionKey = (env.TOKEN_ENCRYPTION_KEY || '').trim();
      if (encryptionKey) {
        ctx.waitUntil(
          encryptUserSecret(idToken, encryptionKey, decoded.uid)
            .then((encId) =>
              upsertClosingUserAuth(env.DB!, {
                uid: decoded.uid,
                encryptedIdToken: encId,
                idTokenExpiresAt: decoded.expMs,
                nowMs: Date.now(),
              })
            )
            .catch(() => {})
        );
      }

      try {
        const { snapshots, missingReasons, duePollEids } = await getSnapshotsWorker({
          db: env.DB,
          eids,
          nowMs: Date.now(),
        });
        if (duePollEids.length > 0) {
          ctx.waitUntil(
            pollClosingOddsWorker(env, Date.now(), {
              targetEids: duePollEids.slice(0, 3),
            }).catch((err) => {
              console.error('Snapshot read closing poll trigger failed:', err instanceof Error ? err.message : String(err));
            })
          );
        }
        return jsonResponse({ snapshots, missingReasons });
      } catch (err) {
        console.error('Failed to read closing snapshots:', err instanceof Error ? err.message : String(err));
        return jsonResponse({ error: 'Failed to load closing snapshots' }, 500);
      }
    }

    if (url.pathname === '/api/live/odds/budget' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        decoded = await verifyFirebaseIdToken(idToken, projectId);
      } catch {
        return jsonResponse({ error: 'Invalid or expired auth token' }, 401);
      }
      if (!decoded.emailVerified) {
        return jsonResponse({ error: 'Verified email required' }, 403);
      }
      if (!isAdminEmail(decoded.email, env.ADMIN_EMAILS, decoded.emailVerified)) {
        return jsonResponse({ error: 'Admin access required' }, 403);
      }
      if (!env.DB) {
        return jsonResponse({ error: 'Cloudflare D1 binding (DB) is not configured' }, 500);
      }

      const body = await readJsonBodySafe<{ limit?: unknown }>(request);
      const rawLimit = Number(body.limit);
      if (!Number.isFinite(rawLimit) || rawLimit < 0 || rawLimit > 200) {
        return jsonResponse({ error: 'Budget must be between 0 and 200 credits/day' }, 400);
      }
      const updated = await setClosingBudgetWorker({
        db: env.DB,
        limit: rawLimit,
        nowMs: Date.now(),
      });
      return jsonResponse(updated);
    }

    if (url.pathname === '/api/metrics/api-calls' && request.method === 'GET') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        decoded = await verifyFirebaseIdToken(idToken, projectId);
      } catch {
        return jsonResponse({ error: 'Invalid or expired auth token' }, 401);
      }
      if (!decoded.emailVerified) {
        return jsonResponse({ error: 'Verified email required' }, 403);
      }
      try {
        const isAdmin = isAdminEmail(decoded.email, env.ADMIN_EMAILS, decoded.emailVerified);
        if (env.DB) {
          const metrics = await getClosingMetricsSummaryWorker({
            env,
            db: env.DB,
            uid: decoded.uid,
            email: decoded.email,
            idToken,
            isCallerAdmin: isAdmin,
            nowMs: Date.now(),
          });
          return jsonResponse({
            ...metrics,
            isAdmin,
          });
        }
        const resolved = await resolveUserOddsKeyWorker(env, {
          uid: decoded.uid,
          email: decoded.email,
          idToken,
        });
        const oddsQuota = await getQuotaForKeyWorker(
          env,
          resolved.keyId,
          resolved.keyScope,
          resolved.keyLast4,
          { status: resolved.status, errorMessage: resolved.errorMessage }
        );
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(
          new Date()
        );
        return jsonResponse({
          today,
          days: {},
          isAdmin,
          oddsQuota,
        });
      } catch {
        return jsonResponse({ error: 'Failed to load API metrics' }, 500);
      }
    }

    if (url.pathname === '/api/history' || url.pathname.startsWith('/api/history/')) {
      const historyResponse = await handleHistoryApiRequest(request, env);
      if (historyResponse) return historyResponse;
    }

    if (url.pathname === '/api/model-lab' || url.pathname.startsWith('/api/model-lab/')) {
      const modelLabResponse = await handleModelLabApiRequest(request, env);
      if (modelLabResponse) return modelLabResponse;
    }

    if (url.pathname.startsWith('/api/')) {
      return jsonResponse({ error: 'API route not found' }, 404);
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(
    controller: WorkerScheduledController,
    env: WorkerEnv,
    ctx: WorkerExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const budget: WorkerSubrequestBudget = { used: 0, limit: 44 };
        await pollClosingOddsWorker(env, controller.scheduledTime, {
          budget,
          reserveForPush: true,
        }).catch((err) => {
          console.error('Scheduled closing odds cycle failed:', err instanceof Error ? err.message : String(err));
        });
        await runBackgroundNotificationsCycle(env, controller.scheduledTime, {
          budget,
        }).catch((err) => {
          console.error('Scheduled push worker cycle failed:', err instanceof Error ? err.message : String(err));
        });
      })()
    );
  },
};
