export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  REVIEW_SECRET?: string;
}

export interface SubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  keys_hash: string;
  owner_token_hash: string;
  expiration_time: number | null;
  levels_json: string;
  per_day: number;
  start_hour: number;
  end_hour: number;
  timezone: string;
  paused: number;
  next_send_at: number | null;
  next_slot_key: string | null;
  retry_count: number;
  last_sent_at: number | null;
  sent_count: number;
  failed_count: number;
  last_error: string | null;
  onboarding_done: number;
  created_at: number;
  updated_at: number;
}

export interface DueNotificationRow {
  id: string;
  subscription_id: string;
  title: string;
  body: string;
  url: string;
  send_at: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  expiration_time: number | null;
}

export interface ValidatedSubscriptionInput {
  endpoint: string;
  expirationTime: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}
