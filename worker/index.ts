import { DurableObject } from 'cloudflare:workers';
import { verifyFirebaseIdToken } from './firestore';
import {
  getExpectedFirebaseProjectId,
  getVapidConfig,
  resolveUserTestPushSubscriptions,
  runBackgroundNotificationsCycle,
  sendTestPushToSubscriptions,
  type TestSubscriptionInput,
} from './pushEngine';
import type {
  PushSubscriptionDoc,
  WorkerDurableObjectState,
  WorkerEnv,
  WorkerExecutionContext,
  WorkerScheduledController,
} from './types';

const DEFAULT_TEST_DELAY_SECONDS = 60;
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
    return jsonResponse({ error: 'Not found' }, 404);
  }

  async alarm(): Promise<void> {
    const job = await this.ctx.storage.get<ScheduledPushTestJob>(PENDING_TEST_KEY);
    await this.ctx.storage.delete(PENDING_TEST_KEY);
    if (!job || !job.subs?.length) return;
    try {
      await sendTestPushToSubscriptions({
        env: this.env,
        uid: job.uid,
        subs: job.subs,
        idToken: job.idToken,
        delaySeconds: job.delaySeconds,
      });
    } catch (err) {
      console.error('Scheduled push test alarm failed:', err);
    }
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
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

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/push/public-key' && request.method === 'GET') {
      const publicKey = (env.VAPID_PUBLIC_KEY || '').trim();
      const configured = Boolean(getVapidConfig(env));
      const cronConfigured = Boolean(configured && env.FIREBASE_SERVICE_ACCOUNT_JSON);
      return jsonResponse({ publicKey, configured, cronConfigured });
    }

    if (url.pathname === '/api/push/test' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        const decoded = await verifyFirebaseIdToken(idToken, projectId);
        if (!getVapidConfig(env)) {
          return jsonResponse(
            { error: 'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be configured in Cloudflare Secrets' },
            500
          );
        }

        let body: { delaySeconds?: unknown; subscription?: TestSubscriptionInput } = {};
        try {
          const text = await request.text();
          if (text) {
            body = JSON.parse(text) as { delaySeconds?: unknown; subscription?: TestSubscriptionInput };
          }
        } catch {
          body = {};
        }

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
        const status = /token|issuer|audience|expired|signature/i.test(message) ? 401 : 500;
        return jsonResponse({ error: message }, status);
      }
    }

    if (url.pathname === '/api/push/cron' && request.method === 'POST') {
      const cronSecret = (env.CRON_SECRET || '').trim();
      if (!cronSecret) {
        return jsonResponse({ error: 'Manual cron trigger is not enabled' }, 403);
      }
      const provided = extractBearerToken(request);
      if (!provided || provided !== cronSecret) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      const summary = await runBackgroundNotificationsCycle(env, Date.now());
      return jsonResponse({ ok: true, summary });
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
      runBackgroundNotificationsCycle(env, controller.scheduledTime).catch((err) => {
        console.error('Scheduled push worker cycle failed:', err);
      })
    );
  },
};
