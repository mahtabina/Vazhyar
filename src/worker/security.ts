import type { Env } from './types';
import { sha256Hex } from './validation';

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export function getClientIpKey(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP')?.trim() ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'local'
  );
}

// D1-backed fixed-window rate limiter; hashes identities so raw IPs/tokens are never stored.
export async function checkRateLimit(
  env: Env,
  scope: string,
  identity: string,
  maxRequests: number,
  windowMs: number,
  nowMs = Date.now(),
): Promise<RateLimitResult> {
  const windowStart = Math.floor(nowMs / windowMs) * windowMs;
  const resetAt = windowStart + windowMs;
  const identityHash = await sha256Hex(`${scope}:${identity}:${windowStart}`);
  const bucketKey = `${scope}:${identityHash.slice(0, 24)}`;

  try {
    const existing = await env.DB.prepare(
      'SELECT count, reset_at FROM rate_limits WHERE bucket_key = ?',
    )
      .bind(bucketKey)
      .first<{ count: number; reset_at: number }>();

    if (!existing) {
      await env.DB.prepare(
        'INSERT OR IGNORE INTO rate_limits (bucket_key, count, reset_at) VALUES (?, 1, ?)',
      )
        .bind(bucketKey, resetAt)
        .run();
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing.count >= maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.reset_at - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    await env.DB.prepare('UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?')
      .bind(bucketKey)
      .run();

    // Opportunistic light cleanup of expired buckets (~5% of requests)
    if (nowMs % 20 === 0) {
      await env.DB.prepare('DELETE FROM rate_limits WHERE reset_at < ?').bind(nowMs).run();
    }

    return { allowed: true, retryAfterSeconds: 0 };
  } catch {
    // Fail open on transient DB errors rather than locking out legitimate requests.
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export function rateLimitResponse(retryAfterSeconds: number): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: 'تعداد درخواست‌ها زیاد است. چند لحظه صبر کنید و دوباره امتحان کنید.',
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': String(retryAfterSeconds),
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}
