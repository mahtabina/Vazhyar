export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

export interface SubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  keys_hash: string;
  owner_token_hash: string;
  expiration_time: number | null;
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
