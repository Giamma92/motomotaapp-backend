const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { runCheck, getStatus } = require('../services/autoScoreScheduler');

function safeCompareSecret(provided, expected) {
    if (!provided || !expected || typeof provided !== 'string' || typeof expected !== 'string') {
        return false;
    }
    const providedBuf = Buffer.from(provided, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (providedBuf.length !== expectedBuf.length) {
        return false;
    }
    return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

// Helper to verify authorization (CRON_SECRET header/Bearer OR Admin JWT)
function verifyCronAuth(req) {
    const cronSecret = process.env.CRON_SECRET;
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : null;

    // 1) Secret token via x-cron-secret header or Authorization: Bearer <CRON_SECRET>
    if (cronSecret) {
        if (safeCompareSecret(req.headers['x-cron-secret'], cronSecret)) {
            return true;
        }
        if (safeCompareSecret(bearerToken, cronSecret)) {
            return true;
        }
    }

    // 2) JWT token with Admin role (HS256 pinned)
    if (bearerToken) {
        try {
            const decoded = jwt.verify(bearerToken, process.env.JWT_SECRET, { algorithms: ['HS256'] });
            if (decoded && Array.isArray(decoded.roles) && decoded.roles.includes('Admin')) {
                return true;
            }
        } catch (_) {}
    }

    return false;
}

// GET /api/cron/auto-score
// Main webhook / Vercel cron entry point
router.get('/cron/auto-score', async (req, res) => {
    if (!verifyCronAuth(req)) {
        return res.status(401).json({ error: 'Unauthorized: invalid or missing cron secret/admin credentials' });
    }

    const force = String(req.query.force || '').toLowerCase() === 'true';
    const targetCalendarId = req.query.calendarId ? Number(req.query.calendarId) : undefined;

    try {
        const result = await runCheck({ force, targetCalendarId });
        return res.json(result);
    } catch (err) {
        console.error('[autoScore] Error executing cron check:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /api/cron/auto-score/run
// Admin on-demand trigger
router.post('/cron/auto-score/run', async (req, res) => {
    if (!verifyCronAuth(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    const force = req.body?.force === true || String(req.query.force || '').toLowerCase() === 'true';
    const targetCalendarId = req.body?.calendarId || (req.query.calendarId ? Number(req.query.calendarId) : undefined);

    try {
        const result = await runCheck({ force, targetCalendarId });
        return res.json(result);
    } catch (err) {
        console.error('[autoScore] Error executing manual run:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

// GET /api/cron/auto-score/status
// Status of the auto-score service
router.get('/cron/auto-score/status', (req, res) => {
    if (!verifyCronAuth(req)) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    const status = getStatus();
    return res.json(status);
});

module.exports = router;
