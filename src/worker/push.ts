import {
  buildPushPayload,
  type PushMessage,
  type PushSubscription,
  type VapidKeys,
} from '@block65/webcrypto-web-push';
import { isGoneStatus, parseRetryAfterMs, shouldRetryStatus } from '../shared/schedule';
import type { Env } from './types';

export interface NotificationContent {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

export interface PushSendOptions {
  ttl?: number;
  urgency?: 'low' | 'normal' | 'high';
}

export const SAMPLE_NOTIFICATION: NotificationContent = {
  title: 'واژه‌ی امروز',
  body: 'آزرم: شرم و حیا',
  url: '/',
};

export interface SendPushResult {
  ok: boolean;
  status: number;
  expired: boolean;
  retryable: boolean;
  retryAfterMs: number | null;
  error?: string;
}

export function readVapidKeys(env: Env): VapidKeys | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  const subject = env.VAPID_SUBJECT?.trim();

  if (
    !publicKey ||
    !privateKey ||
    !subject ||
    publicKey.startsWith('REPLACE_WITH_') ||
    privateKey.startsWith('REPLACE_WITH_')
  ) {
    return null;
  }

  return { publicKey, privateKey, subject };
}

export async function sendWebPush(
  subscription: PushSubscription,
  content: NotificationContent,
  env: Env,
  options: PushSendOptions = {},
): Promise<SendPushResult> {
  const vapid = readVapidKeys(env);
  if (!vapid) {
    return {
      ok: false,
      status: 503,
      expired: false,
      retryable: false,
      retryAfterMs: null,
      error: 'کلیدهای VAPID در سرور تنظیم نشده‌اند.',
    };
  }

  const message: PushMessage = {
    data: JSON.stringify({
      title: content.title,
      body: content.body,
      url: content.url,
      ...(content.tag ? { tag: content.tag } : {}),
    }),
    options: {
      ttl: options.ttl ?? 3600,
      urgency: options.urgency ?? 'normal',
    },
  };

  const payload = await buildPushPayload(message, subscription, vapid);
  const response = await fetch(subscription.endpoint, {
    method: payload.method,
    headers: payload.headers,
    body: payload.body,
  });

  if (isGoneStatus(response.status)) {
    return {
      ok: false,
      status: response.status,
      expired: true,
      retryable: false,
      retryAfterMs: null,
      error: `اشتراک منقضی یا لغو شده است (${response.status}).`,
    };
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 240);
    const retryable = shouldRetryStatus(response.status);
    const retryAfterMs = retryable
      ? parseRetryAfterMs(response.headers.get('Retry-After'))
      : null;

    return {
      ok: false,
      status: response.status,
      expired: false,
      retryable,
      retryAfterMs,
      error: detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`,
    };
  }

  return {
    ok: true,
    status: response.status,
    expired: false,
    retryable: false,
    retryAfterMs: null,
  };
}
