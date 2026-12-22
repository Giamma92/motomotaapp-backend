const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();
const port = process.env.PORT || 3000;

// Middleware
const allowedOrigins = new Set([
  'https://motomotagp.web.app',
  'https://motomotagp.firebaseapp.com',
  'https://motomota.web.app',
  'https://motomota.firebaseapp.com',
  ...(process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean) : [])
]);
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    if (
      allowedOrigins.has(origin) ||
      /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?$/.test(origin)
    ) {
      return callback(null, true);
    }
    return callback(null, false);
  }
}));
app.use(express.json({ limit: '2mb' }));

// route import (you can structure routes into separate files)
const authRoutes = require('./routes/auth');
const ridersRoutes = require('./routes/riders');
const betsRoutes = require('./routes/raceBets');
const userRoutes = require('./routes/user'); 
const userSettingsRoute = require('./routes/userSettings');
const standingsRoutes = require('./routes/standings'); 
const calendarRoutes = require('./routes/calendar'); 
const fantasyTeamRoutes = require('./routes/fantasyTeam');
const championshipRoutes = require('./routes/championship');
const lineupsRoutes = require('./routes/lineups');
const sprintBetRoutes = require('./routes/sprintBet');
const raceDetails = require('./routes/raceDetails');
const config = require('./routes/config');
const scrapeMotoGp = require('./routes/scrapeMotoGP');
const calcScores = require('./routes/calcScores');
const i18nRoutes = require('./routes/i18n');
const notificationsRoutes = require('./routes/notifications');
const notificationSettingsRoutes = require('./routes/notificationSettings');
const pushSubscriptionsRoutes = require('./routes/pushSubscriptions');
const autoScoreRoutes = require('./routes/autoScore');
const trophiesRoutes = require('./routes/trophies');
const autoScoreScheduler = require('./services/autoScoreScheduler');

// Keep auto-score scheduler active across both local server and serverless requests
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' && /^\/championship\/\d+\/standings$/.test(req.path)) {
    autoScoreScheduler.maybeTickOnRequest();
  }
  next();
});


// Define routes

// Public endpoint for authentication
app.use('/api', authRoutes);
// Protected endpoints
app.use('/api', userRoutes);
app.use('/api', ridersRoutes);
app.use('/api', standingsRoutes);
app.use('/api', calendarRoutes);
app.use('/api', fantasyTeamRoutes);
app.use('/api', championshipRoutes);
app.use('/api', lineupsRoutes);
app.use('/api', sprintBetRoutes);
app.use('/api', betsRoutes);
app.use('/api', raceDetails);
app.use('/api',userSettingsRoute);
app.use('/api', config); 
app.use('/api', scrapeMotoGp);
app.use('/api', calcScores);
app.use('/api', i18nRoutes);
app.use('/api', notificationsRoutes);
app.use('/api', notificationSettingsRoutes);
app.use('/api', pushSubscriptionsRoutes);
app.use('/api', autoScoreRoutes);
app.use('/api', trophiesRoutes);

// Health-check route
app.get('/', (req, res) => {
  res.send('MotoMota backend is running!');
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Centralized error handler
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  if (res.headersSent) {
    return next(err);
  }
  const status = Number(err.status || err.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return res.status(status).json({ error: status === 413 ? 'Payload too large' : (err.type === 'entity.parse.failed' ? 'Invalid JSON payload' : 'Bad request') });
  }
  res.status(500).json({ error: 'Internal server error' });
});

// Add more endpoints (teams, races, leaderboard) here...

// Start server when executed directly (local development)
if (require.main === module) {
  app.listen(port, () => {
    console.log(`Backend running on http://localhost:${port}`);
    // Start automatic scoring scheduler (checks every 10 minutes)
    autoScoreScheduler.start();
  });
}

module.exports = app;