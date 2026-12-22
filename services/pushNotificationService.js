const webpush = require('web-push');
const db = require('../models/db');

function getVapidConfig() {
  return {
    publicKey: process.env.VAPID_PUBLIC_KEY,
    privateKey: process.env.VAPID_PRIVATE_KEY,
    subject: process.env.VAPID_SUBJECT || 'mailto:admin@motomota.app'
  };
}

function isPushEnabled() {
  return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

function initWebPush() {
  if (!isPushEnabled()) return false;

  const config = getVapidConfig();
  webpush.setVapidDetails(config.subject, config.publicKey, config.privateKey);
  return true;
}

initWebPush();

async function saveSubscription(userId, subscription) {
  const p256dh = subscription.keys?.p256dh || '';
  const auth = subscription.keys?.auth || '';

  // Remove any stale subscriptions for the same device endpoint owned by other users
  const { error: cleanupError } = await db
    .from('user_push_subscriptions')
    .delete()
    .eq('endpoint', subscription.endpoint)
    .neq('user_id', userId);
  if (cleanupError) {
    console.error('Error cleaning stale endpoint subscriptions:', cleanupError);
  }

  const { data: existing, error: existingError } = await db
    .from('user_push_subscriptions')
    .select('id')
    .eq('user_id', userId)
    .eq('endpoint', subscription.endpoint)
    .maybeSingle();

  if (existingError) {
    console.error('Error checking existing push subscription:', existingError);
    return null;
  }

  if (existing) {
    const { data: updated, error: updateError } = await db
      .from('user_push_subscriptions')
      .update({ p256dh, auth })
      .eq('id', existing.id)
      .select('id')
      .single();
    if (updateError) {
      console.error('Error updating push subscription keys:', updateError);
      return null;
    }
    return updated;
  }

  const { data, error } = await db
    .from('user_push_subscriptions')
    .insert({
      user_id: userId,
      endpoint: subscription.endpoint,
      p256dh,
      auth
    })
    .select('id')
    .single();

  if (error) {
    console.error('Error saving push subscription:', error);
    return null;
  }

  return data;
}

async function deleteSubscription(userId, endpoint) {
  const { error } = await db
    .from('user_push_subscriptions')
    .delete()
    .eq('user_id', userId)
    .eq('endpoint', endpoint);

  if (error) {
    console.error('Error deleting push subscription:', error);
    return false;
  }

  return true;
}

async function getSubscriptions(userId) {
  const { data, error } = await db
    .from('user_push_subscriptions')
    .select('endpoint, p256dh, auth')
    .eq('user_id', userId);

  if (error) {
    console.error('Error fetching push subscriptions:', error);
    return [];
  }

  return (data || []).map(sub => ({
    endpoint: sub.endpoint,
    keys: { p256dh: sub.p256dh, auth: sub.auth }
  }));
}

async function sendPushToUser(userId, payload) {
  if (!isPushEnabled()) return false;

  const subscriptions = await getSubscriptions(userId);
  if (subscriptions.length === 0) return false;

  const results = await Promise.allSettled(
    subscriptions.map(sub =>
      webpush.sendNotification(sub, JSON.stringify(payload)).catch(err => {
        // 410/404: subscription gone. 403 (FCM) and Apple's 400
        // VapidPkHashMismatch mean the subscription was created with a
        // different VAPID key pair: it can never succeed again, so drop it
        // and let the client re-subscribe with the current key.
        const appleKeyMismatch = err.statusCode === 400 && /VapidPkHashMismatch/i.test(err.body || '');
        if (err.statusCode === 410 || err.statusCode === 404 || err.statusCode === 403 || appleKeyMismatch) {
          return { expired: true, endpoint: sub.endpoint };
        }
        console.error('Push send error:', err.message);
        return null;
      })
    )
  );

  for (const result of results) {
    if (result.status === 'fulfilled' && result.value?.expired) {
      await deleteSubscription(userId, result.value.endpoint);
    }
  }

  return true;
}

async function sendPushToMultipleUsers(userIds, payload) {
  if (!isPushEnabled() || !userIds || userIds.length === 0) return false;

  const { data: rows, error } = await db
    .from('user_push_subscriptions')
    .select('user_id, endpoint, p256dh, auth')
    .in('user_id', userIds);

  if (error) {
    console.error('Error batch-fetching push subscriptions:', error);
    return false;
  }

  if (!rows || rows.length === 0) return false;

  const serializedPayload = JSON.stringify(payload);
  const results = await Promise.allSettled(
    rows.map(row => {
      const sub = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
      return webpush.sendNotification(sub, serializedPayload).catch(err => {
        const appleKeyMismatch = err.statusCode === 400 && /VapidPkHashMismatch/i.test(err.body || '');
        if (err.statusCode === 410 || err.statusCode === 404 || err.statusCode === 403 || appleKeyMismatch) {
          return { expired: true, userId: row.user_id, endpoint: row.endpoint };
        }
        console.error('Push send error:', err.message);
        return null;
      });
    })
  );

  const expiredCleanups = results
    .filter(r => r.status === 'fulfilled' && r.value?.expired)
    .map(r => deleteSubscription(r.value.userId, r.value.endpoint));

  if (expiredCleanups.length > 0) {
    await Promise.allSettled(expiredCleanups);
  }

  return true;
}

module.exports = {
  saveSubscription,
  deleteSubscription,
  sendPushToUser,
  sendPushToMultipleUsers,
  getVapidPublicKey: () => getVapidConfig().publicKey
};
