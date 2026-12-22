// routes/sprintBet.js
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const authMiddleware = require('../middleware/authMiddleware');
const {
  DEFAULT_CHAMPIONSHIP_TIMEZONE,
  canSubmitSprintBet,
  formatSqlTimestamp,
  normalizeTimeZone
} = require('../utils/championshipTime');


/**
 * PUT /api/championship/:championship_id/sprint_bet
 * Creates or updates a sprint bet.
 * Expected body: { calendar_id, rider_id, position, points }
 */
router.put('/championship/:championship_id/sprint_bet', authMiddleware, async (req, res) => {
  const { championship_id } = req.params;
  const user_id = req.username;
  let { position, points, rider_id, calendar_id } = req.body;

  calendar_id = Number(calendar_id);
  rider_id = Number(rider_id);
  position = Number(position);

  // Ensure points is a positive integer (no zeros allowed)
  points = parseInt(points, 10);
  if (!Number.isInteger(calendar_id) || !Number.isInteger(rider_id) || !Number.isInteger(position)) {
    return res.status(400).json({ error: 'calendar_id, rider_id and position must be integers.' });
  }
  if (position < 1 || position > 40) {
    return res.status(400).json({ error: 'Position must be between 1 and 40.' });
  }
  if (!Number.isInteger(points) || points < 1) {
    return res.status(400).json({ error: 'Points must be a positive integer.' });
  }

  try {
    const [{ data: teamRow, error: teamErr }, { data: riderRow, error: riderErr }] = await Promise.all([
      db.from('fantasy_teams').select('id').eq('championship_id', championship_id).eq('user_id', user_id).maybeSingle(),
      db.from('championship_riders').select('id').eq('championship_id', championship_id).eq('rider_id', rider_id).maybeSingle()
    ]);
    if (teamErr || riderErr) {
      return res.status(500).json({ error: 'Internal server error' });
    }
    if (!teamRow) {
      return res.status(403).json({ error: 'User does not have a fantasy team in this championship.' });
    }
    if (!riderRow) {
      return res.status(400).json({ error: 'Rider does not belong to this championship.' });
    }

    // Load sprint-specific bet limits from your configuration table
    const { data: config, error: configError } = await db
      .from('configuration')
      .select('bets_limit_sprint_points, bets_limit_sprint_race, bets_limit_sprint_driver, timezone')
      .eq('championship_id', championship_id)
      .single();
    if (configError) {
      console.error('Error fetching configuration:', configError);
      return res.status(500).json({ error: configError.message });
    }

    const championshipTimeZone = normalizeTimeZone(config.timezone || DEFAULT_CHAMPIONSHIP_TIMEZONE);
    const modifiedAt = formatSqlTimestamp(new Date(), championshipTimeZone);
    const { data: calendarRow, error: calendarError } = await db
      .from('calendar')
      .select('event_date, qualifications_time, sprint_time, event_time, cancelled')
      .eq('championship_id', championship_id)
      .eq('id', calendar_id)
      .maybeSingle();

    if (calendarError) {
      console.error('Error fetching calendar row for sprint bet window:', calendarError);
      return res.status(500).json({ error: calendarError.message });
    }

    if (!calendarRow) {
      return res.status(404).json({ error: 'Race calendar not found' });
    }

    if (calendarRow.cancelled) {
      return res.status(400).json({ error: 'Race has been cancelled.' });
    }

    if (!canSubmitSprintBet(calendarRow, championshipTimeZone)) {
      return res.status(400).json({
        error: 'Sprint bets are closed for this race.',
        details: {
          timezone: championshipTimeZone
        }
      });
    }

    // Fetch all sprint bets for this user and championship
    const { data: existingBets, error: betsError } = await db
      .from('sprint_bets')
      .select('calendar_id, rider_id, points')
      .eq('championship_id', championship_id)
      .eq('user_id', user_id);

    if (betsError) {
      console.error('Error fetching existing bets:', betsError);
      return res.status(500).json({ error: betsError.message });
    }

    const bets = existingBets || [];
    const currentBet = bets.find(
      bet => Number(bet.calendar_id) === calendar_id && Number(bet.rider_id) === rider_id
    );

    // Calculate total points already used in sprint bets
    const totalPoints = bets.reduce(
      (sum, bet) => (Number(bet.calendar_id) === calendar_id ? sum + Number(bet.points || 0) : sum),
      0
    ) - Number(currentBet?.points || 0);
    if (config.bets_limit_sprint_points && totalPoints + points > config.bets_limit_sprint_points) {
      return res.status(400).json({
        error: `Insufficient remaining points. You have ${config.bets_limit_sprint_points - totalPoints} points left.`
      });
    }

    // Check the number of sprint bets already placed on this race
    const betsThisRace = bets.filter(
      bet => Number(bet.calendar_id) === calendar_id && Number(bet.rider_id) !== rider_id
    );
    if (config.bets_limit_sprint_race && betsThisRace.length >= config.bets_limit_sprint_race) {
      return res.status(400).json({
        error: `Maximum number of sprint bets (${config.bets_limit_sprint_race}) reached for this race.`
      });
    }

    // Check the number of bets the user has placed on this rider
    const betsThisRider = bets.filter(
      bet => Number(bet.rider_id) === rider_id && Number(bet.calendar_id) !== calendar_id
    );
    if (config.bets_limit_sprint_driver && betsThisRider.length >= config.bets_limit_sprint_driver) {
      return res.status(400).json({
        error: `Maximum number of sprint bets (${config.bets_limit_sprint_driver}) reached for this rider.`
      });
    }

    // Everything checks out: upsert the sprint bet
    const { data, error } = await db
      .from('sprint_bets')
      .upsert({
        championship_id: championship_id,
        calendar_id: calendar_id,
        user_id: user_id,
        rider_id: rider_id,
        position: position,
        points: points,
        modified_at: modifiedAt
      }, { onConflict: 'championship_id, user_id, calendar_id, rider_id' })
      .select();

    if (error) {
      console.error('Error upserting sprint bet:', error);
      return res.status(500).json({ error: error.message });
    }

    res.status(201).json(data[0]);
  } catch (err) {
    console.error('Unexpected error in sprint bet endpoint:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


/**
 * GET /api/championship/:championship_id/sprint_bet
 * Retrieves a sprint bet for current user and calendar
 * Query params: calendar_id
 */
router.get('/championship/:championship_id/sprint_bet/:calendar_id', authMiddleware, async (req, res) => {
  const { championship_id, calendar_id } = req.params;
  const user_id = req.username;
  const allCalendar = req.query.allCalendar == 'true'
  
  try {
    let query = db
      .from('sprint_bets')
      .select()
      .eq('championship_id', championship_id)
      .eq('user_id', user_id);

      if (!allCalendar) {
        query = query.eq('calendar_id', calendar_id);
      }

      const { data, error } = await query;

    if (error) {
      if (error.message.includes('No rows found')) {
        return res.status(404).json({ error: 'Sprint bet not found' });
      }
      console.error("Error fetching sprint bet:", error);
      return res.status(500).json({ error: error.message });
    }
    
    res.status(200).json(data);
  } catch (err) {
    console.error("Unexpected error in sprint bet fetch:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * DELETE /api/championship/:championship_id/sprint_bet/:calendar_id/:rider_id
 * Deletes a sprint bet for current user and calendar
 * Query params: calendar_id, rider_id  
 */
router.delete('/championship/:championship_id/sprint_bet/:calendar_id/:rider_id',
  authMiddleware,
  async (req, res) => {
    const { championship_id, calendar_id, rider_id } = req.params;
    const user_id = req.username;

    try {
      const { data: config, error: configError } = await db
        .from('configuration')
        .select('timezone')
        .eq('championship_id', championship_id)
        .single();

      if (configError) {
        console.error('Error fetching configuration for sprint bet delete:', configError);
        return res.status(500).json({ error: configError.message });
      }

      const championshipTimeZone = normalizeTimeZone(config.timezone || DEFAULT_CHAMPIONSHIP_TIMEZONE);
      const { data: calendarRow, error: calendarError } = await db
        .from('calendar')
        .select('event_date, qualifications_time, sprint_time, event_time, cancelled')
        .eq('championship_id', championship_id)
        .eq('id', calendar_id)
        .maybeSingle();

      if (calendarError) {
        console.error('Error fetching calendar row for sprint bet delete window:', calendarError);
        return res.status(500).json({ error: calendarError.message });
      }

      if (!calendarRow) {
        return res.status(404).json({ error: 'Race calendar not found' });
      }

      if (calendarRow.cancelled) {
        return res.status(400).json({ error: 'Race has been cancelled.' });
      }

      if (!canSubmitSprintBet(calendarRow, championshipTimeZone)) {
        return res.status(400).json({
          error: 'Sprint bets are closed for this race.',
          details: {
            timezone: championshipTimeZone
          }
        });
      }

    const { error } = await db
      .from('sprint_bets')
      .delete()
      .eq('championship_id', championship_id)
      .eq('calendar_id', calendar_id)
      .eq('user_id', user_id)
      .eq('rider_id', rider_id);
    if (error) return res.status(500).json({ error: error.message });
    res.status(204).send();
    } catch (err) {
      console.error('Unexpected error in sprint bet delete:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
});

module.exports = router;
