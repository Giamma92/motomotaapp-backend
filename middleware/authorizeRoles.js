// middleware/authorizeRoles.js
const db = require('../models/db');

const authorizeRoles = (...allowedRoles) => {
  return async (req, res, next) => {
    try {
      if (!req.username) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const { data: roleRows, error: rolesError } = await db
        .from('user_roles')
        .select('role_id(description)')
        .eq('user_id', req.username);

      if (rolesError) {
        console.error('Role lookup failed:', rolesError);
        return res.status(500).json({ error: 'Internal server error' });
      }

      const userRoleNames = (roleRows || [])
        .map((r) => r.role_id?.description)
        .filter(Boolean);
      req.roles = userRoleNames;

      const hasRole = userRoleNames.some((role) => allowedRoles.includes(role));

      if (!hasRole) {
        return res.status(403).json({ error: 'Insufficient privileges' });
      }

      console.warn("Admin action permitted!");

      next();
    } catch (err) {
      console.error('Role authorisation failed', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  };
};

module.exports = authorizeRoles;
