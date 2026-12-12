import { verifyFirebaseIdToken } from './firestore';
import {
  getExpectedFirebaseProjectId,
  getVapidConfig,
  runBackgroundNotificationsCycle,
  sendTestPushToUser,
} from './pushEngine';
import type { WorkerEnv, WorkerExecutionContext, WorkerScheduledController } from './types';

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

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    _ctx: WorkerExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/push/public-key' && request.method === 'GET') {
      const publicKey = (env.VAPID_PUBLIC_KEY || '').trim();
      const configured = Boolean(getVapidConfig(env) && env.FIREBASE_SERVICE_ACCOUNT_JSON);
      return jsonResponse({ publicKey, configured });
    }

    if (url.pathname === '/api/push/test' && request.method === 'POST') {
      const idToken = extractBearerToken(request);
      if (!idToken) {
        return jsonResponse({ error: 'Authentication required' }, 401);
      }
      try {
        const projectId = getExpectedFirebaseProjectId(env);
        const decoded = await verifyFirebaseIdToken(idToken, projectId);
        const result = await sendTestPushToUser(env, decoded.uid);
        return jsonResponse({ ok: true, ...result });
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
