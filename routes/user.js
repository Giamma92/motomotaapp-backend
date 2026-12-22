const express = require('express');
const router = express.Router();
const authMiddleware = require('../middleware/authMiddleware');
const authorizeRoles = require('../middleware/authorizeRoles');
const db = require('../models/db');
const { getAlias, setAlias, setResetRequested, attachUserMeta } = require('../services/userMetaService');
const { createNotification } = require('../services/notificationService');
const { verifyPassword, hashPasswordFromPlain, hashPasswordFromDigest } = require('../utils/password');

// GET /api/user-info
router.get('/user-info', authMiddleware, async (req, res) => {
    console.log("New user info request for userId:", req.userId);

    // Query the user by profile_id
    let { data: userInfo, error } = await db
        .from('users')
        .select("id,profile_id,profile_image,first_name,last_name,last_access,email,pwd_reset")
        .eq('profile_id', req.userId)
        .single();

    if (error) return res.status(500).json({ error });

    if (!userInfo) {
        return res.status(404).json({ error: 'User not found' });
    }

    userInfo.alias = await getAlias(userInfo.id);
    res.json(userInfo);
});

// PUT /api/user-info
router.put('/user-info', authMiddleware, async (req, res) => {
    let { first_name, last_name, profile_image, alias } = req.body;
    try {
        // Query user first to know their username id
        const { data: currentUser, error: fetchErr } = await db
            .from('users')
            .select('id, profile_id')
            .eq('profile_id', req.userId)
            .single();

        if (fetchErr || !currentUser) {
            return res.status(404).json({ error: 'User not found' });
        }

        const updateData = {};
        if (first_name !== undefined) updateData.first_name = first_name.trim();
        if (last_name !== undefined) updateData.last_name = last_name.trim();

        // If profile_image is a base64 Data URL, validate MIME allowlist & upload to Supabase Storage 'avatars'
        const ALLOWED_AVATAR_MIMES = {
            'image/jpeg': 'jpg',
            'image/jpg': 'jpg',
            'image/png': 'png',
            'image/webp': 'webp'
        };
        if (profile_image && typeof profile_image === 'string' && profile_image.startsWith('data:')) {
            try {
                const matches = profile_image.match(/^data:([^;]+);base64,(.+)$/);
                if (!matches || matches.length !== 3) {
                    return res.status(400).json({ error: 'Formato immagine non valido' });
                }
                const mimeType = matches[1].toLowerCase().trim();
                const ext = ALLOWED_AVATAR_MIMES[mimeType];
                if (!ext) {
                    return res.status(400).json({ error: 'Formato immagine non supportato (ammessi solo JPG, PNG, WEBP)' });
                }
                const buffer = Buffer.from(matches[2], 'base64');
                if (buffer.length === 0) {
                    return res.status(400).json({ error: 'Immagine vuota o non valida' });
                }
                if (buffer.length > 2 * 1024 * 1024) {
                    return res.status(413).json({ error: 'Immagine troppo grande (massimo 2 MB)' });
                }
                const fileName = `avatar_${currentUser.id}_${Date.now()}.${ext}`;

                const { error: uploadError } = await db.storage
                    .from('avatars')
                    .upload(fileName, buffer, {
                        contentType: mimeType,
                        upsert: true
                    });

                if (uploadError) {
                    console.error('Failed to upload avatar to storage:', uploadError);
                    return res.status(500).json({ error: 'Impossibile caricare l\'immagine profilo nello storage' });
                }

                const { data: pubData } = db.storage.from('avatars').getPublicUrl(fileName);
                updateData.profile_image = pubData.publicUrl;
            } catch (imgErr) {
                console.error('Error processing base64 avatar:', imgErr);
                return res.status(400).json({ error: 'Formato immagine non valido' });
            }
        } else if (profile_image !== undefined) {
            if (typeof profile_image !== 'string') {
                return res.status(400).json({ error: 'URL immagine non valido' });
            }
            const trimmedUrl = profile_image.trim();
            if (trimmedUrl === '') {
                updateData.profile_image = '';
            } else {
                try {
                    const parsedUrl = new URL(trimmedUrl);
                    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
                        return res.status(400).json({ error: 'URL immagine non consentito (solo http/https)' });
                    }
                    updateData.profile_image = trimmedUrl;
                } catch {
                    return res.status(400).json({ error: 'URL immagine non valido' });
                }
            }
        }

        let updatedUser = null;
        if (Object.keys(updateData).length > 0) {
            const { data, error } = await db
                .from('users')
                .update(updateData)
                .eq('profile_id', req.userId)
                .select('id,profile_id,profile_image,first_name,last_name,last_access,email,pwd_reset')
                .single();

            if (error) {
                console.error('Error updating user info:', error);
                return res.status(500).json({ error: error.message });
            }
            updatedUser = data;
        } else {
            const { data } = await db
                .from('users')
                .select('id,profile_id,profile_image,first_name,last_name,last_access,email,pwd_reset')
                .eq('profile_id', req.userId)
                .single();
            updatedUser = data;
        }

        // Handle alias
        if (alias !== undefined) {
            await setAlias(currentUser.id, alias);
            updatedUser.alias = alias ? alias.trim() : null;
        } else {
            updatedUser.alias = await getAlias(currentUser.id);
        }

        return res.json(updatedUser);
    } catch (err) {
        console.error('Unexpected error updating user info:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

// PUT /api/user/password
router.put('/user/password', authMiddleware, async (req, res) => {
    const { password, currentPassword, encoding } = req.body || {};

    if (!password || typeof password !== 'string') {
        return res.status(400).json({ error: 'Missing or invalid password' });
    }

    const isPlain = encoding === 'plain';
    if (isPlain && password.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters long' });
    }
    if (!isPlain && !/^[0-9a-f]{64}$/i.test(password)) {
        return res.status(400).json({ error: 'Invalid password hash format' });
    }

    try {
        const { data: currentUser, error: fetchError } = await db
            .from('users')
            .select('id, password, pwd_reset')
            .eq('id', req.username)
            .maybeSingle();

        if (fetchError) {
            console.error('Error fetching user for password update:', fetchError);
            return res.status(500).json({ error: 'Internal server error' });
        }

        if (!currentUser) {
            return res.status(404).json({ error: 'User not found' });
        }

        if (currentUser.pwd_reset !== 1) {
            if (!currentPassword || typeof currentPassword !== 'string') {
                return res.status(400).json({ error: 'Current password is required' });
            }
            const { valid } = verifyPassword(currentPassword, currentUser.password, isPlain);
            if (!valid) {
                return res.status(401).json({ error: 'Current password is incorrect' });
            }
        }

        const hashedPassword = isPlain ? hashPasswordFromPlain(password) : hashPasswordFromDigest(password);

        // Update by username from JWT (req.username)
        const { data, error } = await db
            .from('users')
            .update({ password: hashedPassword, pwd_reset: 0 })
            .eq('id', req.username)
            .select('id');

        if (error) {
            console.error('Error updating password:', error);
            return res.status(500).json({ error: 'Internal server error' });
        }

        if (!data || data.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        // Clear any reset requested flag
        await setResetRequested(req.username, false);

        return res.json({ success: true });
    } catch (err) {
        console.error('Unexpected error updating password:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

// ==========================================
// ADMIN USER MANAGEMENT ENDPOINTS
// ==========================================

// GET /api/admin/users
// Returns all users with their pwd_reset status, alias, and pending reset requests
router.get('/admin/users', authMiddleware, authorizeRoles('Admin'), async (req, res) => {
    try {
        const { data: users, error } = await db
            .from('users')
            .select('id, profile_id, profile_image, first_name, last_name, last_access, email, pwd_reset')
            .order('first_name', { ascending: true });

        if (error) {
            console.error('Error fetching admin users:', error);
            return res.status(500).json({ error: error.message });
        }

        const withMeta = await attachUserMeta(users || []);
        res.json(withMeta);
    } catch (err) {
        console.error('Unexpected error fetching admin users:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// PUT /api/admin/users/:userId/enable-pwd-reset
// Admin enables password reset for a specific user.
// Optionally sets a temporary password if provided.
router.put('/admin/users/:userId/enable-pwd-reset', authMiddleware, authorizeRoles('Admin'), async (req, res) => {
    const { userId } = req.params;
    const { tempPassword, encoding } = req.body || {};

    try {
        const updateData = { pwd_reset: 1 };
        if (tempPassword && typeof tempPassword === 'string' && tempPassword.trim()) {
            const trimmedTemp = tempPassword.trim();
            if (encoding === 'sha256') {
                if (!/^[0-9a-f]{64}$/i.test(trimmedTemp)) {
                    return res.status(400).json({ error: 'Invalid temporary password hash format' });
                }
                updateData.password = hashPasswordFromDigest(trimmedTemp);
            } else {
                updateData.password = hashPasswordFromPlain(trimmedTemp);
            }
        }

        const { data, error } = await db
            .from('users')
            .update(updateData)
            .eq('id', userId)
            .select('id, first_name, last_name, pwd_reset')
            .single();

        if (error) {
            console.error('Error enabling pwd reset:', error);
            return res.status(500).json({ error: error.message });
        }

        if (!data) {
            return res.status(404).json({ error: 'User not found' });
        }

        // Clear requested flag once enabled
        await setResetRequested(userId, false);

        // Send confirmation in-app notification to the user
        try {
            await createNotification({
                userId: userId,
                category: 'password_reset',
                title: 'Reset Password Abilitato',
                body: 'L\'amministratore ha abilitato il reset della password. Al tuo prossimo accesso dovrai impostare una nuova password.',
                type: 'info',
                link: '/reset-password'
            });
        } catch (notifErr) {
            console.warn('Failed to notify user about reset enabled:', notifErr);
        }

        const displayName = `${data.first_name || ''} ${data.last_name || ''}`.trim() || data.id;

        res.json({
            success: true,
            message: `Reset password abilitato per ${displayName}. Al prossimo login dovrà impostare una nuova password.`,
            user: data
        });
    } catch (err) {
        console.error('Unexpected error enabling pwd reset:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// PUT /api/admin/users/:userId/disable-pwd-reset
// Admin disables password reset for a specific user (reverts to pwd_reset = 0)
router.put('/admin/users/:userId/disable-pwd-reset', authMiddleware, authorizeRoles('Admin'), async (req, res) => {
    const { userId } = req.params;

    try {
        const { data, error } = await db
            .from('users')
            .update({ pwd_reset: 0 })
            .eq('id', userId)
            .select('id, first_name, last_name, pwd_reset')
            .single();

        if (error) {
            console.error('Error disabling pwd reset:', error);
            return res.status(500).json({ error: error.message });
        }

        if (!data) {
            return res.status(404).json({ error: 'User not found' });
        }

        await setResetRequested(userId, false);

        const displayName = `${data.first_name || ''} ${data.last_name || ''}`.trim() || data.id;

        res.json({
            success: true,
            message: `Reset password disabilitato per ${displayName}.`,
            user: data
        });
    } catch (err) {
        console.error('Unexpected error disabling pwd reset:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

module.exports = router;
