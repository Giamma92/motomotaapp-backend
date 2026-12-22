const express = require('express');
const router = express.Router();
const db = require('../models/db'); // Your PostgreSQL connection pool
const jwt = require('jsonwebtoken');
const authMiddleware = require('../middleware/authMiddleware');
const { verifyPassword, hashPasswordFromDigest } = require('../utils/password');

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS_PER_USER_IP = 20;
const MAX_ATTEMPTS_PER_IP = 50;
const loginAttempts = new Map();

function pruneAttempts(now) {
    for (const [key, timestamps] of loginAttempts.entries()) {
        const recent = timestamps.filter(ts => now - ts < LOGIN_WINDOW_MS);
        if (recent.length === 0) {
            loginAttempts.delete(key);
        } else {
            loginAttempts.set(key, recent);
        }
    }
}

function getAttemptCount(key, now) {
    const timestamps = loginAttempts.get(key);
    if (!timestamps) return 0;
    const recent = timestamps.filter(ts => now - ts < LOGIN_WINDOW_MS);
    if (recent.length === 0) {
        loginAttempts.delete(key);
        return 0;
    }
    loginAttempts.set(key, recent);
    return recent.length;
}

function recordFailedAttempt(key, now) {
    const timestamps = loginAttempts.get(key) || [];
    timestamps.push(now);
    loginAttempts.set(key, timestamps);
}

// POST /api/login
router.post('/login', async (req, res) => {
    console.log("New login request");
    const { username, password, encoding } = req.body || {};

    if (!username || typeof username !== 'string' || !password || typeof password !== 'string') {
        return res.status(400).json({ error: 'Username and password are required' });
    }

    const now = Date.now();
    if (loginAttempts.size > 1000) {
        pruneAttempts(now);
    }

    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const ipKey = `ip:${ip}`;
    const userIpKey = `user:${ip}:${username}`;

    if (
        getAttemptCount(userIpKey, now) >= MAX_ATTEMPTS_PER_USER_IP ||
        getAttemptCount(ipKey, now) >= MAX_ATTEMPTS_PER_IP
    ) {
        return res.status(429).json({ error: 'Too many login attempts. Please try again later.' });
    }

    try {
        // 🔹 Query the user by username
        let { data: user, error } = await db
            .from('users')
            .select('*')
            .eq('id', username)
            .maybeSingle();

        if (error) {
            console.error('Login DB error:', error);
            return res.status(500).json({ error: 'Internal server error' });
        }

        if (!user) {
            recordFailedAttempt(userIpKey, now);
            recordFailedAttempt(ipKey, now);
            return res.status(401).json({ error: 'Invalid username or password' });
        }

        const isPlain = encoding === 'plain';
        const { valid, needsUpgrade, digest } = verifyPassword(password, user.password, isPlain);

        if (!valid) {
            recordFailedAttempt(userIpKey, now);
            recordFailedAttempt(ipKey, now);
            return res.status(401).json({ error: 'Invalid username or password' });
        }

        loginAttempts.delete(userIpKey);

        // 🔹 Fetch user roles
        const { data: roles, error: rolesError } = await db
            .from('user_roles')
            .select('user_id, role_id(id, description)')
            .eq('user_id', username);

        if (rolesError) {
            console.error("Error fetching user roles:", rolesError);
            return res.status(500).json({ error: 'Failed to fetch user roles' });
        }

        // 🔹 Update last_access timestamp (and transparently upgrade legacy hash to scrypt_v1)
        const userUpdate = { last_access: new Date().toISOString() };
        if (needsUpgrade && digest) {
            userUpdate.password = hashPasswordFromDigest(digest);
        }

        const { error: updateError } = await db
            .from('users')
            .update(userUpdate)
            .eq('id', username);

        if (updateError) {
            console.error("Error updating last_access:", updateError);
            return res.status(500).json({ error: 'Failed to update last_access' });
        }

        console.log(`Updated last_access for user: ${username}`);

        // 🔹 Fetch user settings (championship and preferred language)
        const { data: userSettings } = await db
            .from('user_settings')
            .select('championship_id, language')
            .eq('user_id', username)
            .maybeSingle();

        // 🔹 Generate a JWT token
        const token = jwt.sign(
            {
                userId: user.profile_id,
                username: user.id,
                email: user.email,
                firstName: user.first_name,
                lastName: user.last_name,
                roles: (roles || []).map(r => r.role_id?.description)
            },
            process.env.JWT_SECRET,
            { expiresIn: '1h' }
        );

        res.json({
            token,
            language: userSettings?.language || null,
            championship_id: userSettings?.championship_id || null
        });

    } catch (err) {
        console.error("Login error:", err);
        res.status(500).json({ error: 'Internal server error' });
    }
});



// POST /api/refresh-token
router.post('/refresh-token', authMiddleware, async (req, res) => {
    try {
        const username = req.username;
        let { data: user, error } = await db
            .from('users')
            .select('*')
            .eq('id', username)
            .maybeSingle();

        if (error || !user) {
            return res.status(401).json({ error: 'User not found' });
        }

        const { data: roles } = await db
            .from('user_roles')
            .select('user_id, role_id(id, description)')
            .eq('user_id', username);

        const token = jwt.sign(
            {
                userId: user.profile_id,
                username: user.id,
                email: user.email,
                firstName: user.first_name,
                lastName: user.last_name,
                roles: (roles || []).map(r => r.role_id?.description)
            },
            process.env.JWT_SECRET,
            { expiresIn: '1h' }
        );

        res.json({ token });
    } catch (err) {
        console.error('Refresh token error:', err);
        res.status(500).json({ error: 'Failed to refresh token' });
    }
});

module.exports = router;
