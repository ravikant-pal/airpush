/**
 * AirChat Push Notification Server
 *
 * What this does:
 *  1. Stores device push subscriptions (from PWA)
 *  2. Subscribes to Nostr relays — listens for DMs addressed to registered pubkeys
 *  3. When a DM arrives → fires Web Push notification to that device
 *  4. /ping endpoint — keeps Render free tier awake via cron-job.org
 *
 * The server is completely BLIND to message content.
 * It only sees: "an event addressed to pubkey X arrived"
 * That's it. It never decrypts or stores any messages.
 *
 * Deploy: Render free tier (render.com)
 * Keep alive: cron-job.org → GET https://airpush.onrender.com/ping every 5 min
 */

import cors from 'cors';
import express from 'express';
import webpush from 'web-push';
import { WebSocket } from 'ws';

const app = express();
app.use(express.json());
app.use(cors());

// ─── VAPID setup ─────────────────────────────────────────────────────────────
// Generate once with: npx web-push generate-vapid-keys
// Then set as environment variables on Render dashboard
webpush.setVapidDetails(
  `mailto:${process.env.VAPID_EMAIL || 'notify@airchat.app'}`,
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

// ─── In-memory subscription store ────────────────────────────────────────────
// Map: nostrPubkey → [ webPushSubscription, ... ]
// On Render free tier, this resets on spin-down — devices re-subscribe on app open
// which is fine since PWA registers on every load anyway
const subscriptions = new Map();

// ─── Nostr relay connection ───────────────────────────────────────────────────
const RELAYS = [
  // ── Tier 1: Highest uptime, operator-backed, years of track record ─────
  'wss://relay.damus.io', // Damus team, North America, >99.9% uptime
  'wss://relay.primal.net', // Primal team, purpose-built infrastructure
  'wss://nos.lol', // consistently ranked among the most stable

  // ── Tier 2: Well established, global coverage ──────────────────────────
  'wss://relay.nostr.band', // search-focused, global, open access
  'wss://relay.snort.social', // Snort client team, Europe
  'wss://nostr.wine', // high quality, low spam (some events need payment)

  // ── Tier 3: Geographic diversity — censorship resistance ──────────────
  'wss://nostr.lu.ke', // Luxembourg, EU jurisdiction
  'wss://relay.nostr.bg', // Bulgaria, Eastern Europe
  'wss://nostr.oxtr.dev', // Asia-Pacific coverage
];

let relayConnections = [];

function connectToRelay(url) {
  const ws = new WebSocket(url);

  ws.on('open', () => {
    console.log(`[relay] connected: ${url}`);

    // Subscribe to all kind:4 DMs (NIP-04 encrypted direct messages)
    // We only care about the 'p' tag (recipient pubkey) — never the content
    ws.send(
      JSON.stringify([
        'REQ',
        'dm-sub',
        {
          kinds: [4],
          since: Math.floor(Date.now() / 1000), // only new events from now
        },
      ])
    );
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg[0] !== 'EVENT') return;

      const event = msg[2];
      if (event.kind !== 4) return;

      // Extract recipient pubkey from 'p' tag
      const pTag = event.tags?.find((t) => t[0] === 'p');
      if (!pTag) return;

      const recipientPubkey = pTag[1];

      // Check if this recipient has a registered device
      if (!subscriptions.has(recipientPubkey)) return;

      console.log(
        `[push] DM for ${recipientPubkey.slice(0, 8)} — firing notification`
      );
      sendPushToSubscribers(recipientPubkey);
    } catch (e) {
      // malformed event — ignore
    }
  });

  ws.on('close', () => {
    console.log(`[relay] disconnected: ${url} — reconnecting in 5s`);
    setTimeout(() => connectToRelay(url), 5000);
  });

  ws.on('error', (err) => {
    console.error(`[relay] error on ${url}:`, err.message);
  });

  relayConnections.push(ws);
  return ws;
}

async function sendPushToSubscribers(pubkey) {
  const subs = subscriptions.get(pubkey) || [];
  const failed = [];

  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        sub,
        JSON.stringify({
          title: 'AirChat',
          body: 'You have a new message',
          // No sender name, no content — server is blind
          // App reads actual message from Nostr relay on open
          tag: pubkey,
          data: { pubkey },
        })
      );
    } catch (err) {
      if (err.statusCode === 410 || err.statusCode === 404) {
        // Subscription expired — remove it
        failed.push(sub);
        console.log(
          `[push] removed expired subscription for ${pubkey.slice(0, 8)}`
        );
      }
    }
  }

  // Clean up expired subscriptions
  if (failed.length > 0) {
    const valid = subs.filter((s) => !failed.includes(s));
    if (valid.length === 0) subscriptions.delete(pubkey);
    else subscriptions.set(pubkey, valid);
  }
}

// ─── API Routes ───────────────────────────────────────────────────────────────

// Health check + Render keep-alive (ping with cron-job.org every 14 min)
app.get('/ping', (req, res) => {
  res.json({
    status: 'ok',
    subscribers: subscriptions.size,
    relays: relayConnections.filter((ws) => ws.readyState === WebSocket.OPEN)
      .length,
    uptime: Math.floor(process.uptime()),
  });
});

// PWA registers device on app open
// Called from: notificationService.js in your React app
app.post('/subscribe', (req, res) => {
  const { pubkey, subscription } = req.body;

  if (!pubkey || !subscription) {
    return res.status(400).json({ error: 'pubkey and subscription required' });
  }

  // Validate pubkey format (64 char hex)
  if (!/^[0-9a-f]{64}$/.test(pubkey)) {
    return res.status(400).json({ error: 'invalid pubkey' });
  }

  const existing = subscriptions.get(pubkey) || [];

  // Avoid duplicate subscriptions (same endpoint)
  const isDuplicate = existing.some(
    (s) => s.endpoint === subscription.endpoint
  );
  if (!isDuplicate) {
    existing.push(subscription);
    subscriptions.set(pubkey, existing);
    console.log(
      `[sub] registered device for ${pubkey.slice(0, 8)} (total: ${subscriptions.size} users)`
    );
  }

  res.json({ ok: true });
});

// PWA unregisters on logout / key change
app.post('/unsubscribe', (req, res) => {
  const { pubkey, endpoint } = req.body;
  if (!pubkey) return res.status(400).json({ error: 'pubkey required' });

  if (endpoint) {
    // Remove specific device
    const subs = subscriptions.get(pubkey) || [];
    subscriptions.set(
      pubkey,
      subs.filter((s) => s.endpoint !== endpoint)
    );
  } else {
    // Remove all devices for this pubkey
    subscriptions.delete(pubkey);
  }

  res.json({ ok: true });
});

// Expose VAPID public key to PWA (needed for subscription registration)
app.get('/vapid-public-key', (req, res) => {
  res.json({ key: process.env.VAPID_PUBLIC_KEY });
});

// ─── Start ────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`[server] running on port ${PORT}`);

  // Connect to Nostr relays
  for (const url of RELAYS) {
    connectToRelay(url);
  }
});
