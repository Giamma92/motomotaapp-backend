// routes/lineups.js
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const authMiddleware = require('../middleware/authMiddleware');
const { notifyLineupPlaced } = require('../services/telegramNotifier');
const { notifyChampionshipUsers } = require('../services/notificationService');
const {
  DEFAULT_CHAMPIONSHIP_TIMEZONE,
  canSubmitLineup,
  formatSqlTimestamp,
  normalizeTimeZone
} = require('../utils/championshipTime');

/**
 * GET /api/championship/:championship_id/lineups/:race_id
 * Gets lineup data for a specific race and user
 */
router.get('/championship/:championship_id/lineups/:race_id', authMiddleware, async (req, res) => {
  const { championship_id, race_id } = req.params;
  const user_id = req.username;
  const allCalendar = req.query.allCalendar == 'true'

  try {
    let query = db
      .from('lineups')
      .select(`id,
               race_rider_id(id,first_name, last_name, number),
               qualifying_rider_id(id,first_name, last_name, number),
               championship_id,
               user_id,
               calendar_id`)
      .eq('championship_id', championship_id)
      .eq('user_id', user_id);

    if (!allCalendar) {
      query = query.eq('calendar_id', race_id);
    }

    const { data, error } = await query;

    if (error) {
      console.error("Error fetching lineup:", error);
      return res.status(500).json({ error: error.message });
    }

    res.status(200).json(data || []);
  } catch (err) {
    console.error("Unexpected error in lineups endpoint:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * PUT /api/championship/:championship_id/lineups
 * Upserts a lineup record (insert or update if exists)
 * Expected body: { calendar_id, race_rider_id, qualifying_rider_id }
 */
router.put('/championship/:championship_id/lineups', authMiddleware, async (req, res) => {
  const championshipId = Number(req.params.championship_id);
  const userId = req.username; // attached by authMiddleware
  let { calendar_id, race_rider_id, qualifying_rider_id } = req.body;

  calendar_id = Number(calendar_id);
  race_rider_id = Number(race_rider_id);
  qualifying_rider_id = Number(qualifying_rider_id);

  if (!Number.isInteger(calendar_id) || !Number.isInteger(race_rider_id) || !Number.isInteger(qualifying_rider_id)) {
    return res.status(400).json({ error: 'calendar_id, race_rider_id and qualifying_rider_id must be integers.' });
  }
  
  try {
    // Get the formation_limit_driver from championship configuration
    const { data: configData, error: configError } = await db
      .from('configuration')
      .select('formation_limit_driver, timezone')
      .eq('championship_id', championshipId)
      .single();

    if (configError) {
      console.error("Error fetching championship configuration:", configError);
      return res.status(500).json({ error: configError.message });
    }

    if (!configData || !configData.formation_limit_driver) {
      console.error("No formation_limit_driver found in championship configuration");
      return res.status(500).json({ error: "Championship configuration not found" });
    }

    const formationLimit = configData.formation_limit_driver;
    const championshipTimeZone = normalizeTimeZone(configData.timezone || DEFAULT_CHAMPIONSHIP_TIMEZONE);
    const modifiedAt = formatSqlTimestamp(new Date(), championshipTimeZone);

    const { data: calendarRow, error: calendarError } = await db
      .from('calendar')
      .select('event_date, qualifications_time, sprint_time, event_time, cancelled')
      .eq('championship_id', championshipId)
      .eq('id', calendar_id)
      .maybeSingle();

    if (calendarError) {
      console.error('Error fetching calendar row for lineup window:', calendarError);
      return res.status(500).json({ error: calendarError.message });
    }

    if (!calendarRow) {
      return res.status(404).json({ error: 'Race calendar not found' });
    }

    if (calendarRow.cancelled) {
      return res.status(400).json({ error: 'Race has been cancelled.' });
    }

    if (!canSubmitLineup(calendarRow, championshipTimeZone)) {
      return res.status(400).json({
        error: 'Lineups are closed for this race.',
        details: {
          timezone: championshipTimeZone
        }
      });
    }

    // Check if qualifying rider and race rider are different
    if (qualifying_rider_id === race_rider_id) {
      return res.status(400).json({ 
        error: "Invalid lineup configuration", 
        details: {
          message: "Qualifying rider and race rider must be different"
        }
      });
    }

    // Verify user has a fantasy team in this championship and owns both riders
    const { data: fantasyTeam, error: teamError } = await db
      .from('fantasy_teams')
      .select('official_rider_1, official_rider_2, reserve_rider')
      .eq('championship_id', championshipId)
      .eq('user_id', userId)
      .maybeSingle();

    if (teamError) {
      console.error('Error fetching fantasy team for lineup validation:', teamError);
      return res.status(500).json({ error: 'Internal server error' });
    }

    if (!fantasyTeam) {
      return res.status(403).json({ error: 'User does not have a fantasy team in this championship.' });
    }

    const allowedRiders = new Set(
      [fantasyTeam.official_rider_1, fantasyTeam.official_rider_2, fantasyTeam.reserve_rider]
        .map(Number)
        .filter(Number.isInteger)
    );

    if (!allowedRiders.has(qualifying_rider_id) || !allowedRiders.has(race_rider_id)) {
      return res.status(400).json({ error: 'Selected riders must belong to your fantasy team.' });
    }

    // Get all lineups for the current championship to count rider appearances
    const { data: allLineups, error: lineupsError } = await db
      .from('lineups')
      .select('race_rider_id, qualifying_rider_id')
      .eq('championship_id', championshipId)
      .eq('user_id', userId)
      .neq('calendar_id', calendar_id);

    if (lineupsError) {
      console.error("Error fetching existing lineups:", lineupsError);
      return res.status(500).json({ error: lineupsError.message });
    }

    // Count how many times each rider appears in qualifying and race positions
    const riderCounts = new Map();

    // Count existing lineups
    allLineups.forEach(lineup => {
      // Count qualifying rider
      if (lineup.qualifying_rider_id) {
        const qId = Number(lineup.qualifying_rider_id);
        const currentCount = riderCounts.get(qId) || 0;
        riderCounts.set(qId, currentCount + 1);
      }
      
      // Count race rider
      if (lineup.race_rider_id) {
        const rId = Number(lineup.race_rider_id);
        const currentCount = riderCounts.get(rId) || 0;
        riderCounts.set(rId, currentCount + 1);
      }
    });

    // Add the new lineup riders to the count
    if (qualifying_rider_id) {
      const currentCount = riderCounts.get(qualifying_rider_id) || 0;
      riderCounts.set(qualifying_rider_id, currentCount + 1);
    }
    
    if (race_rider_id) {
      const currentCount = riderCounts.get(race_rider_id) || 0;
      riderCounts.set(race_rider_id, currentCount + 1);
    }

    // Check if any rider exceeds the formation limit
    const exceededRiders = [];
    riderCounts.forEach((count, riderId) => {
      if (count > formationLimit) {
        exceededRiders.push({ riderId, count });
      }
    });

    if (exceededRiders.length > 0) {
      return res.status(400).json({ 
        error: "Formation limit exceeded", 
        details: {
          exceededRiders,
          formationLimit,
          message: `The following riders exceed the formation limit of ${formationLimit}: ${exceededRiders.map(r => `Rider ${r.riderId} (${r.count} times)`).join(', ')}`
        }
      });
    }

    // Detect if this is a brand-new lineup (notifications only on first save,
    // so edits don't re-notify every participant over and over).
    const { data: existingLineup } = await db
      .from('lineups')
      .select('id')
      .eq('championship_id', championshipId)
      .eq('user_id', userId)
      .eq('calendar_id', calendar_id)
      .maybeSingle();

    // Proceed with the upsert if validation passes
    const { data, error } = await db
      .from('lineups')
      .upsert({
          championship_id: championshipId,
          calendar_id: calendar_id,
          user_id: userId,
          race_rider_id: race_rider_id,
          qualifying_rider_id: qualifying_rider_id,
          automatically_inserted: false,
          modified_at: modifiedAt
      }, { onConflict: 'championship_id, user_id, calendar_id' })
      .select();
      
    if (error) {
      console.error("Error inserting lineup:", error);
      return res.status(500).json({ error: error.message });
    }

    try {
      await notifyLineupPlaced({
        championshipId,
        userId,
        calendarId: calendar_id,
        qualifyingRiderId: qualifying_rider_id,
        raceRiderId: race_rider_id
      });
    } catch (notificationError) {
      console.error('Failed to send lineup Telegram notification:', notificationError);
    }

    // Notify the other participants (in-app bell + push), respecting their
    // notification settings. Only on first save, so edits don't spam everyone.
    // The link must use the calendar (race) id: /lineups/:id is guarded by
    // RaceAccessGuard which resolves that param as a calendar race.
    if (!existingLineup) {
      try {
        const { data: raceInfo } = await db
          .from('calendar')
          .select('race_id(name)')
          .eq('championship_id', championshipId)
          .eq('id', calendar_id)
          .maybeSingle();

        const raceName = (raceInfo?.race_id?.name || '').trim() || 'la prossima gara';

        await notifyChampionshipUsers({
          championshipId: Number(championshipId),
          excludeUserId: userId,
          category: 'lineup',
          title: 'Nuovo schieramento salvato',
          body: `Un utente ha salvato il proprio schieramento per ${raceName}.`,
          type: 'info',
          link: `/lineups/${calendar_id}`
        });
      } catch (err) {
        console.error('Failed to create lineup notifications:', err);
      }
    }
    
    res.status(201).json(data[0]);
  } catch (err) {
    console.error("Unexpected error in lineups endpoint:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

module.exports = router;
