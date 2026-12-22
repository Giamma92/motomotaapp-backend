// routes/lineups.js
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const authMiddleware = require('../middleware/authMiddleware');
const authorizeRoles = require('../middleware/authorizeRoles');
const { getAlias, attachAliases } = require('../services/userMetaService');
const {
    DEFAULT_CHAMPIONSHIP_TIMEZONE,
    formatSqlTimestamp,
    getChampionshipWindow,
    normalizeTimeZone
} = require('../utils/championshipTime');

function getMotoGPPoints(position) {
    const table = {
        1: 25, 2: 20, 3: 16, 4: 13, 5: 11,
        6: 10, 7: 9, 8: 8, 9: 7, 10: 6,
        11: 5, 12: 4, 13: 3, 14: 2, 15: 1
    };
    return table[Number(position)] ?? 0;
}

/**
 * GET /api/championship/:championship_id/race-details/:calendar_id
 * Returns the lineups, sprint-bet, and bet results for the given race and championship.
 */
router.get('/championship/:championship_id/race-details/:calendar_id', authMiddleware, async (req, res) => {
    const championshipId = req.params.championship_id;
    const calendarId = req.params.calendar_id;
    const allCalendar = req.query.allCalendar == 'true';
    const allUsers = req.query.allUsers == 'true';
    const user_id = req.username;

    try {
        // Query lineups results for the given race and championship
        let queryLineups = db
            .from('lineups')
            .select()
            .eq('championship_id', championshipId)

        if (!allCalendar) {
            queryLineups = queryLineups.eq('calendar_id', calendarId);
        }

        if (!allUsers) {
            queryLineups = queryLineups.eq('user_id', user_id);
        }

        const { data: lineups, error: lineupsError } = await queryLineups.select(`
            id,
            championship_id,
            calendar_id(id,event_date,race_order,race_id(name,location)),
            user_id(id,first_name,last_name,profile_image),
            race_rider_id(id,first_name, last_name,number),
            qualifying_rider_id(id,first_name, last_name,number),
            inserted_at,modified_at,
            automatically_inserted`);
        
        if (lineupsError) {
            console.error('Error fetching lineups:', lineupsError);
            return res.status(500).json({ error: lineupsError.message });
        }

        // Query sprint-bet results for the given race and championship
        let querySprintBets = db
            .from('sprint_bets')
            .select()
            .eq('championship_id', championshipId);

        if (!allCalendar) {
            querySprintBets = querySprintBets.eq('calendar_id', calendarId);
        }

        if (!allUsers) {
            querySprintBets = querySprintBets.eq('user_id', user_id);
        }

        const { data: sprints, error: sprintsError } = await querySprintBets.select(`id,
                championship_id,
                calendar_id(id,event_date,race_order,race_id(name,location)),
                user_id(id,first_name,last_name,profile_image),
                rider_id(id,first_name, last_name,number),
                position,
                points,
                inserted_at,modified_at,
                outcome`
        );

        
        if (sprintsError) {
            console.error('Error fetching sprint bets:', sprintsError);
            return res.status(500).json({ error: sprintsError.message });
        }

        // Query bet results for the given race and championship
        let queryRaceBets = db
            .from('race_bets')
            .select()
            .eq('championship_id', championshipId);

        if (!allCalendar) {
            queryRaceBets = queryRaceBets.eq('calendar_id', calendarId);
        }

        if (!allUsers) {
            queryRaceBets = queryRaceBets.eq('user_id', user_id);
        }

        const { data: bets, error: betsError } = await queryRaceBets.select(`
                id,
                championship_id,
                calendar_id(id,event_date,race_order,race_id(name,location)),
                user_id(id,first_name,last_name,profile_image),
                rider_id(id,first_name, last_name,number),
                position,
                points,
                inserted_at,modified_at,
                outcome`);
        
        if (betsError) {
            console.error('Error fetching bet results:', betsError);
            return res.status(500).json({ error: betsError.message });
        }

        let queryMotoGp = db
            .from('motogp_results')
            .select(`
                id,
                championship_id,
                calendar_id,
                rider_id(id,first_name,last_name,number),
                qualifying_position,
                qualifying_points,
                qualifying_scoring_position,
                qualifying_scoring_points,
                qualifying_scoring_source,
                sprint_position,
                sprint_points,
                race_position,
                race_points
            `)
            .eq('championship_id', championshipId);

        if (!allCalendar) {
            queryMotoGp = queryMotoGp.eq('calendar_id', calendarId);
        }

        const { data: motogpResults, error: motogpResultsError } = await queryMotoGp
            .order('qualifying_position', { ascending: true, nullsFirst: false });

        if (motogpResultsError) {
            console.error('Error fetching MotoGP stored results:', motogpResultsError);
            return res.status(500).json({ error: motogpResultsError.message });
        }

        let filteredLineups = lineups || [];
        let filteredSprints = sprints || [];
        let filteredBets = bets || [];
        const isAdmin = Array.isArray(req.roles) && req.roles.includes('Admin');

        if (allUsers && !isAdmin) {
            const { data: configRow } = await db
                .from('configuration')
                .select('timezone')
                .eq('championship_id', championshipId)
                .maybeSingle();
            const tz = normalizeTimeZone(configRow?.timezone || DEFAULT_CHAMPIONSHIP_TIMEZONE);

            let calQuery = db
                .from('calendar')
                .select('id, event_date, qualifications_time, sprint_time, event_time')
                .eq('championship_id', championshipId);
            if (!allCalendar) {
                calQuery = calQuery.eq('id', calendarId);
            }
            const { data: calRows, error: calErr } = await calQuery;
            if (calErr) {
                console.error('Error fetching calendar rows for visibility check:', calErr);
                return res.status(500).json({ error: 'Internal server error' });
            }

            const windowByCalendarId = new Map();
            for (const row of (calRows || [])) {
                windowByCalendarId.set(Number(row.id), getChampionshipWindow(row, tz));
            }

            const now = new Date();
            const getCalId = (item) => Number(item?.calendar_id?.id ?? item?.calendar_id);

            filteredLineups = filteredLineups.filter(item => {
                if (item?.user_id?.id === user_id) return true;
                const win = windowByCalendarId.get(getCalId(item));
                return Boolean(win?.lineupsEnd && now > win.lineupsEnd);
            });

            filteredSprints = filteredSprints.filter(item => {
                if (item?.user_id?.id === user_id) return true;
                const win = windowByCalendarId.get(getCalId(item));
                return Boolean(win?.sprintBetEnd && now >= win.sprintBetEnd);
            });

            filteredBets = filteredBets.filter(item => {
                if (item?.user_id?.id === user_id) return true;
                const win = windowByCalendarId.get(getCalId(item));
                return Boolean(win?.raceBetEnd && now > win.raceBetEnd);
            });
        }

        await Promise.all([
            attachAliases(filteredLineups, l => l?.user_id?.id),
            attachAliases(filteredSprints, s => s?.user_id?.id),
            attachAliases(filteredBets, b => b?.user_id?.id)
        ]);

        // Return the combined results
        res.json({ lineups: filteredLineups, sprints: filteredSprints, bets: filteredBets, motogpResults });
        } 
        catch (err) {
            console.error('Unexpected error:', err);
            res.status(500).json({ error: 'Internal server error' });
        }
});

/**
 * GET / POST /api/championship/:championship_id/races/:calendar_id/fill-missing-lineups
 * Copy each missing user's latest available lineup before the current race
 * (falling back to their fantasy team's official riders if no prior lineup exists).
 */
async function handleFillMissingLineups(req, res) {
    try {
        const championshipId = req.params.championship_id;
        const calendarId = req.params.calendar_id;

        // 1) Current race date
        const { data: currRace, error: currErr } = await db
            .from('calendar')
            .select('id,event_date,cancelled')
            .eq('championship_id', championshipId)
            .eq('id', calendarId)
            .maybeSingle();
        if (currErr || !currRace) return res.status(404).json({ error: 'Current race not found' });
        if (currRace.cancelled) return res.status(400).json({ error: 'Race has been cancelled.' });

        // 2) Existing current race lineups (to avoid duplicates)
        const { data: currLineups, error: currLineupsErr } = await db
            .from('lineups')
            .select('user_id')
            .eq('championship_id', championshipId)
            .eq('calendar_id', calendarId);
        if (currLineupsErr) return res.status(500).json({ error: currLineupsErr.message });

        // 3) Only users participating in the championship need an automatic lineup.
        const { data: fantasyTeams, error: fantasyTeamsErr } = await db
            .from('fantasy_teams')
            .select('user_id,official_rider_1,official_rider_2')
            .eq('championship_id', championshipId);
        if (fantasyTeamsErr) return res.status(500).json({ error: fantasyTeamsErr.message });

        const existing = new Set((currLineups ?? []).map(r => r.user_id));
        const teamByUser = new Map((fantasyTeams ?? []).map(t => [t.user_id, t]));
        const missingUserIds = (fantasyTeams ?? [])
            .map(team => team.user_id)
            .filter(userId => userId && !existing.has(userId));

        if (!missingUserIds.length) {
            return res.status(200).json({
                inserted: 0,
                missingUsers: 0,
                withoutPreviousLineup: 0,
                message: 'All users already have lineups'
            });
        }

        // 4) Load all previous lineups for missing users and keep the latest per user.
        const { data: previousLineups, error: previousLineupsErr } = await db
            .from('lineups')
            .select('user_id,qualifying_rider_id,race_rider_id,calendar_id(id,event_date,cancelled)')
            .eq('championship_id', championshipId)
            .in('user_id', missingUserIds);
        if (previousLineupsErr) return res.status(500).json({ error: previousLineupsErr.message });

        const latestLineupByUser = new Map();
        const orderedPreviousLineups = (previousLineups ?? [])
            .filter(lineup =>
                lineup.calendar_id?.event_date &&
                !lineup.calendar_id?.cancelled &&
                lineup.calendar_id.event_date < currRace.event_date
            )
            .sort((left, right) => right.calendar_id.event_date.localeCompare(left.calendar_id.event_date));

        for (const lineup of orderedPreviousLineups) {
            if (!lineup.calendar_id || latestLineupByUser.has(lineup.user_id)) continue;
            latestLineupByUser.set(lineup.user_id, lineup);
        }

        const { data: config } = await db
            .from('configuration')
            .select('timezone')
            .eq('championship_id', championshipId)
            .maybeSingle();
        const championshipTimeZone = normalizeTimeZone(config?.timezone || DEFAULT_CHAMPIONSHIP_TIMEZONE);
        const modifiedAt = formatSqlTimestamp(new Date(), championshipTimeZone);

        // 5) Prepare inserts from each user's latest available lineup, or fallback to fantasy team official riders.
        const rows = missingUserIds
            .map(userId => {
                const prev = latestLineupByUser.get(userId);
                if (prev?.qualifying_rider_id && prev?.race_rider_id) {
                    return {
                        championship_id: championshipId,
                        calendar_id: calendarId,
                        user_id: userId,
                        qualifying_rider_id: prev.qualifying_rider_id,
                        race_rider_id: prev.race_rider_id,
                        modified_at: modifiedAt,
                        automatically_inserted: true
                    };
                }
                const team = teamByUser.get(userId);
                if (team?.official_rider_1 && team?.official_rider_2) {
                    return {
                        championship_id: championshipId,
                        calendar_id: calendarId,
                        user_id: userId,
                        qualifying_rider_id: team.official_rider_1,
                        race_rider_id: team.official_rider_2,
                        modified_at: modifiedAt,
                        automatically_inserted: true
                    };
                }
                return null;
            })
            .filter(Boolean);

        if (!rows.length) {
            return res.status(200).json({
                inserted: 0,
                missingUsers: missingUserIds.length,
                withoutPreviousLineup: missingUserIds.length,
                message: 'No previous lineups found for missing users'
            });
        }

        const { error: insertErr, count } = await db
            .from('lineups')
            .upsert(rows, { onConflict: 'championship_id,user_id,calendar_id', count: 'exact' });
        if (insertErr) return res.status(500).json({ error: insertErr.message });

        return res.status(200).json({
            inserted: count ?? rows.length,
            missingUsers: missingUserIds.length,
            withoutPreviousLineup: missingUserIds.length - rows.length,
            message: `Inserted ${count ?? rows.length} automatic lineups`
        });
    } catch (e) {
        console.error(e);
        return res.status(500).json({ error: 'Internal server error' });
    }
}

router.get('/championship/:championship_id/races/:calendar_id/fill-missing-lineups', authMiddleware, authorizeRoles('Admin'), handleFillMissingLineups);
router.post('/championship/:championship_id/races/:calendar_id/fill-missing-lineups', authMiddleware, authorizeRoles('Admin'), handleFillMissingLineups);

// GET /api/championship/:championship_id/races/:calendar_id/submission-status
// Detailed overview of who has and has not submitted lineups and bets for a round
router.get('/championship/:championship_id/races/:calendar_id/submission-status', authMiddleware, authorizeRoles('Admin'), async (req, res) => {
    try {
        const { championship_id, calendar_id } = req.params;

        const [teamsRes, lineupsRes, sprintBetsRes, raceBetsRes] = await Promise.all([
            db.from('fantasy_teams')
              .select('id, name, user_id, user:user_id(id, first_name, last_name, email, profile_image)')
              .eq('championship_id', championship_id),
            db.from('lineups')
              .select('id, user_id, qualifying_rider_id(id, number, first_name, last_name), race_rider_id(id, number, first_name, last_name), automatically_inserted')
              .eq('championship_id', championship_id)
              .eq('calendar_id', calendar_id),
            db.from('sprint_bets')
              .select('id, user_id, position, points, outcome, rider_id(id, number, first_name, last_name)')
              .eq('championship_id', championship_id)
              .eq('calendar_id', calendar_id),
            db.from('race_bets')
              .select('id, user_id, position, points, outcome, rider_id(id, number, first_name, last_name)')
              .eq('championship_id', championship_id)
              .eq('calendar_id', calendar_id)
        ]);

        if (teamsRes.error) return res.status(500).json({ error: teamsRes.error.message });
        if (lineupsRes.error) return res.status(500).json({ error: lineupsRes.error.message });
        if (sprintBetsRes.error) return res.status(500).json({ error: sprintBetsRes.error.message });
        if (raceBetsRes.error) return res.status(500).json({ error: raceBetsRes.error.message });

        const teams = teamsRes.data || [];
        const lineups = lineupsRes.data || [];
        const sprintBets = sprintBetsRes.data || [];
        const raceBets = raceBetsRes.data || [];

        const status = teams.map(t => {
            const lineup = lineups.find(l => l.user_id === t.user_id);
            const userSprintBets = sprintBets.filter(s => s.user_id === t.user_id);
            const userRaceBets = raceBets.filter(b => b.user_id === t.user_id);
            const sprintBet = userSprintBets[0] || null;
            const raceBet = userRaceBets[0] || null;

            return {
                userId: t.user_id,
                userName: t.user ? `${t.user.first_name || ''} ${t.user.last_name || ''}`.trim() : t.user_id,
                email: t.user?.email,
                teamName: t.name,
                hasLineup: !!lineup,
                lineup: lineup || null,
                hasSprintBet: userSprintBets.length > 0,
                sprintBet,
                sprintBets: userSprintBets,
                hasRaceBet: userRaceBets.length > 0,
                raceBet,
                raceBets: userRaceBets,
                isFullySubmitted: !!lineup && userSprintBets.length > 0 && userRaceBets.length > 0
            };
        });

        res.json({
            totalManagers: teams.length,
            fullySubmitted: status.filter(s => s.isFullySubmitted).length,
            missingLineup: status.filter(s => !s.hasLineup).length,
            missingSprintBet: status.filter(s => !s.hasSprintBet).length,
            missingRaceBet: status.filter(s => !s.hasRaceBet).length,
            managers: status
        });
    } catch (err) {
        console.error('Error fetching submission status:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/championship/:championship_id/races/:calendar_id/fill-missing-bets
// (Admin) Auto-fills missing sprint/race bets for participants who missed them by copying latest previous bets
router.post('/championship/:championship_id/races/:calendar_id/fill-missing-bets', authMiddleware, authorizeRoles('Admin'), async (req, res) => {
    try {
        const { championship_id, calendar_id } = req.params;

        const { data: currRace, error: raceErr } = await db
            .from('calendar')
            .select('id, event_date, cancelled')
            .eq('championship_id', championship_id)
            .eq('id', calendar_id)
            .maybeSingle();

        if (raceErr) return res.status(500).json({ error: 'Internal server error' });
        if (!currRace) return res.status(404).json({ error: 'Race not found' });
        if (currRace.cancelled) return res.status(400).json({ error: 'Race is cancelled' });

        const { data: teams, error: teamsErr } = await db
            .from('fantasy_teams')
            .select('user_id')
            .eq('championship_id', championship_id);
        if (teamsErr) return res.status(500).json({ error: 'Internal server error' });

        const allUserIds = (teams || []).map(t => t.user_id).filter(Boolean);

        const [existingSprintRes, existingRaceRes] = await Promise.all([
            db.from('sprint_bets').select('user_id').eq('championship_id', championship_id).eq('calendar_id', calendar_id),
            db.from('race_bets').select('user_id').eq('championship_id', championship_id).eq('calendar_id', calendar_id)
        ]);
        if (existingSprintRes.error || existingRaceRes.error) {
            console.error('Error fetching existing bets for fill-missing-bets:', existingSprintRes.error || existingRaceRes.error);
            return res.status(500).json({ error: 'Internal server error' });
        }

        const sprintUserIds = new Set((existingSprintRes.data || []).map(r => r.user_id));
        const raceUserIds = new Set((existingRaceRes.data || []).map(r => r.user_id));

        const missingSprintUsers = allUserIds.filter(u => !sprintUserIds.has(u));
        const missingRaceUsers = allUserIds.filter(u => !raceUserIds.has(u));

        let sprintInserted = 0;
        let raceInserted = 0;

        if (missingSprintUsers.length > 0) {
            const { data: prevSprint, error: prevSprintErr } = await db
                .from('sprint_bets')
                .select('user_id, rider_id, position, points, calendar_id(id, event_date)')
                .eq('championship_id', championship_id)
                .in('user_id', missingSprintUsers);

            if (prevSprintErr) {
                console.error('Error fetching previous sprint bets:', prevSprintErr);
                return res.status(500).json({ error: prevSprintErr.message });
            }

            const latestDateByUser = new Map();
            (prevSprint || [])
                .filter(b => b.calendar_id?.event_date && b.calendar_id.event_date < currRace.event_date)
                .forEach(b => {
                    const d = b.calendar_id.event_date;
                    const cur = latestDateByUser.get(b.user_id);
                    if (!cur || d > cur) {
                        latestDateByUser.set(b.user_id, d);
                    }
                });

            const rowsToInsert = (prevSprint || [])
                .filter(b => b.calendar_id?.event_date && b.calendar_id.event_date === latestDateByUser.get(b.user_id))
                .map(b => ({
                    championship_id: Number(championship_id),
                    calendar_id: Number(calendar_id),
                    user_id: b.user_id,
                    rider_id: b.rider_id?.id || b.rider_id,
                    position: b.position,
                    points: b.points
                }));

            if (rowsToInsert.length > 0) {
                const { error: insErr, count } = await db
                    .from('sprint_bets')
                    .upsert(rowsToInsert, { onConflict: 'championship_id,user_id,calendar_id,rider_id', count: 'exact' });
                if (insErr) {
                    console.error('Error auto-filling sprint bets:', insErr);
                    return res.status(500).json({ error: insErr.message });
                }
                sprintInserted = count ?? rowsToInsert.length;
            }
        }

        if (missingRaceUsers.length > 0) {
            const { data: prevRace, error: prevRaceErr } = await db
                .from('race_bets')
                .select('user_id, rider_id, position, points, calendar_id(id, event_date)')
                .eq('championship_id', championship_id)
                .in('user_id', missingRaceUsers);

            if (prevRaceErr) {
                console.error('Error fetching previous race bets:', prevRaceErr);
                return res.status(500).json({ error: prevRaceErr.message });
            }

            const latestDateByUser = new Map();
            (prevRace || [])
                .filter(b => b.calendar_id?.event_date && b.calendar_id.event_date < currRace.event_date)
                .forEach(b => {
                    const d = b.calendar_id.event_date;
                    const cur = latestDateByUser.get(b.user_id);
                    if (!cur || d > cur) {
                        latestDateByUser.set(b.user_id, d);
                    }
                });

            const rowsToInsert = (prevRace || [])
                .filter(b => b.calendar_id?.event_date && b.calendar_id.event_date === latestDateByUser.get(b.user_id))
                .map(b => ({
                    championship_id: Number(championship_id),
                    calendar_id: Number(calendar_id),
                    user_id: b.user_id,
                    rider_id: b.rider_id?.id || b.rider_id,
                    position: b.position,
                    points: b.points
                }));

            if (rowsToInsert.length > 0) {
                const { error: insErr, count } = await db
                    .from('race_bets')
                    .upsert(rowsToInsert, { onConflict: 'championship_id,user_id,calendar_id,rider_id', count: 'exact' });
                if (insErr) {
                    console.error('Error auto-filling race bets:', insErr);
                    return res.status(500).json({ error: insErr.message });
                }
                raceInserted = count ?? rowsToInsert.length;
            }
        }

        res.json({
            success: true,
            sprintInserted,
            raceInserted,
            missingSprintUsersCount: missingSprintUsers.length,
            missingRaceUsersCount: missingRaceUsers.length,
            message: `Inserted ${sprintInserted} sprint bets and ${raceInserted} race bets from previous rounds.`
        });
    } catch (err) {
        console.error('Error filling missing bets:', err);
        res.status(500).json({ error: err.message });
    }
});

    /**
   * POST /api/championship/:championship_id/races/:calendar_id/bets/:kind/outcome
   * Bulk set outcome (true/false) for sprint or race bets of the current race.
   * kind: "sprint" | "race"
   * body: { outcome: boolean | "true" | "false" }
   */
router.post('/championship/:championship_id/races/:calendar_id/bets/:kind/outcome', authMiddleware, authorizeRoles('Admin'), async (req, res) => {
    try {
        const championshipId = req.params.championship_id;
        const calendarId = req.params.calendar_id;
        const kind = String(req.params.kind || '').toLowerCase();
        const rawOutcome = req.body?.outcome;
        const betIds = Array.isArray(req.body?.betIds) ? req.body.betIds : undefined;

        if (!['sprint', 'race'].includes(kind)) {
            return res.status(400).json({ error: 'Invalid kind. Use "sprint" or "race".' });
        }

        const outcome =
        typeof rawOutcome === 'boolean'
            ? rawOutcome
            : String(rawOutcome).toLowerCase() === 'true';

        const table = kind === 'sprint' ? 'sprint_bets' : 'race_bets';

        let query = db
            .from(table)
            .update({ outcome: outcome ? 'true' : 'false' })
            .eq('championship_id', championshipId)
            .eq('calendar_id', calendarId)

        if (betIds?.length) {
            query = query.in('id', betIds);  // <-- only selected bets
        }

        const { data, error } = await query.select('id');

        if (error) return res.status(500).json({ error: error.message });

        return res.status(200).json({ updated: data?.length ?? 0 });
    } catch (e) {
        console.error(e);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

router.post('/championship/:championship_id/races/:calendar_id/qualifying-scoring', authMiddleware, authorizeRoles('Admin'), async (req, res) => {
    try {
        const championshipId = req.params.championship_id;
        const calendarId = req.params.calendar_id;
        const riderId = Number(req.body?.riderId);
        const scoringPosition = req.body?.qualifyingScoringPosition;

        if (!Number.isFinite(riderId)) {
            return res.status(400).json({ error: 'Invalid riderId' });
        }

        const resetRequested = scoringPosition === null || scoringPosition === undefined || String(scoringPosition).trim() === '';

        const { data: existing, error: existingError } = await db
            .from('motogp_results')
            .select('id, qualifying_position, qualifying_points')
            .eq('championship_id', championshipId)
            .eq('calendar_id', calendarId)
            .eq('rider_id', riderId)
            .maybeSingle();

        if (existingError) {
            return res.status(500).json({ error: existingError.message });
        }

        if (!existing) {
            return res.status(404).json({ error: 'MotoGP result not found for rider' });
        }

        const payload = resetRequested
            ? {
                qualifying_scoring_position: existing.qualifying_position,
                qualifying_scoring_points: existing.qualifying_points ?? 0,
                qualifying_scoring_source: 'raw_qualifying'
            }
            : {
                qualifying_scoring_position: Number(scoringPosition),
                qualifying_scoring_points: getMotoGPPoints(Number(scoringPosition)),
                qualifying_scoring_source: 'admin_override'
            };

        if (!resetRequested && (!Number.isFinite(payload.qualifying_scoring_position) || payload.qualifying_scoring_position <= 0)) {
            return res.status(400).json({ error: 'Invalid qualifyingScoringPosition' });
        }

        const { data, error } = await db
            .from('motogp_results')
            .update(payload)
            .eq('id', existing.id)
            .select(`
                id,
                championship_id,
                calendar_id,
                rider_id(id,first_name,last_name,number),
                qualifying_position,
                qualifying_points,
                qualifying_scoring_position,
                qualifying_scoring_points,
                qualifying_scoring_source
            `)
            .maybeSingle();

        if (error) {
            return res.status(500).json({ error: error.message });
        }

        return res.status(200).json({ result: data });
    } catch (e) {
        console.error(e);
        return res.status(500).json({ error: 'Internal server error' });
    }
});


module.exports = router;
