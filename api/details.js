const LEAGUES = {
  nba: { sitePath: "nba", coreLeague: "nba" },
  ncaa: { sitePath: "mens-college-basketball", coreLeague: "mens-college-basketball" }
};

export default async function handler(req, res) {
  const leagueKey = String(req.query?.league || "nba").toLowerCase();
  const league = LEAGUES[leagueKey];
  if (!league) {
    return res.status(400).json({ error: "Unsupported league. Use league=nba or league=ncaa." });
  }

  const eventIds = [...new Set(String(req.query?.events || "")
    .split(",")
    .map(value => value.trim())
    .filter(value => /^\d{1,20}$/.test(value)))].slice(0, 80);

  if (!eventIds.length) {
    res.setHeader("Cache-Control", "no-store, max-age=0, must-revalidate");
    return res.status(200).json({ source: "ESPN", league: leagueKey, details: {} });
  }

  const SITE_BASE = `https://site.api.espn.com/apis/site/v2/sports/basketball/${league.sitePath}`;

  async function getJson(url) {
    const response = await fetch(url, {
      headers: { Accept: "application/json", "Cache-Control": "no-cache" }
    });
    if (!response.ok) throw new Error(`ESPN request failed (${response.status})`);
    return response.json();
  }

  function getTeamStats(summary, teamId) {
    const team = (summary?.boxscore?.teams || [])
      .find(item => String(item.team?.id) === String(teamId));
    if (!team) return {};
    const stats = {};
    (team.statistics || []).forEach(stat => {
      const value = stat.displayValue ?? stat.value ?? null;
      [stat.name, stat.label, stat.abbreviation, stat.displayName]
        .filter(Boolean)
        .forEach(key => { stats[String(key).toLowerCase()] = value; });
    });
    return stats;
  }

  function mapPlay(play) {
    const numberOrNull = value => {
      if (value === null || value === undefined || value === "") return null;
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    };
    const participants = Array.isArray(play.participants) ? play.participants.map(participant => ({
      id: participant.athlete?.id || participant.id || null,
      name: participant.athlete?.displayName || participant.athlete?.shortName ||
        participant.displayName || participant.name || null,
      role: participant.type?.text || participant.type?.name ||
        participant.role || participant.type || ""
    })) : [];
    return {
      sequence: numberOrNull(play.sequenceNumber ?? play.sequence),
      period: numberOrNull(play.period?.number) || 0,
      clock: play.clock?.displayValue || "",
      homeScore: numberOrNull(play.homeScore),
      awayScore: numberOrNull(play.awayScore),
      teamId: play.team?.id || null,
      teamName: play.team?.displayName || null,
      possessionTeamId: play.possession?.team?.id || play.possession?.teamId || null,
      scoringPlay: !!play.scoringPlay,
      points: numberOrNull(play.scoreValue),
      type: play.type?.text || play.type?.name || null,
      typeId: play.type?.id || null,
      typeText: play.type?.text || play.type?.name || "",
      participants,
      description: play.text || ""
    };
  }

  async function mapWithConcurrency(items, concurrency, mapper) {
    const output = new Array(items.length);
    let next = 0;
    async function worker() {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        try { output[index] = await mapper(items[index]); }
        catch { output[index] = null; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    return output;
  }


function getPlayerStats(summary, teamId) {
  const team = (summary?.boxscore?.players || []).find(item => String(item.team?.id) === String(teamId));
  if (!team) return [];
  const players = [];
  for (const group of team.statistics || []) {
    const names = group.names || group.labels || [];
    for (const athlete of group.athletes || []) {
      const stats = {};
      (athlete.stats || []).forEach((value, index) => { if (names[index]) stats[names[index]] = value; });
      players.push({
        id: athlete.athlete?.id || athlete.id || null,
        name: athlete.athlete?.displayName || athlete.athlete?.shortName || athlete.athlete?.fullName || athlete.name || "Unknown player",
        starter: athlete.starter ?? null,
        active: athlete.active ?? null,
        stats
      });
    }
  }
  return players;
}
function buildLineup(players, plays, teamId) {
  const roster = players || [];
  const starters = roster.filter(player => (player.starter === true || String(player.starter).toLowerCase() === "true") && player.id);
  const playerIds = new Set(roster.map(player => String(player.id)));
  const onCourt = new Set(starters.map(player => String(player.id)));
  const orderedPlays = [...(plays || [])].sort((a,b) => (Number(a.sequenceNumber ?? a.sequence) || 0) - (Number(b.sequenceNumber ?? b.sequence) || 0));
  let substitutionsApplied = 0, substitutionsUnresolved = 0, substitutionsDetected = 0;
  for (const play of orderedPlays) {
    if (!/substitut|enters the game|leaves the game/i.test(play.text || "")) continue;
    if (play.team?.id && String(play.team.id) !== String(teamId)) continue;
    substitutionsDetected++;
    const participants = (play.participants || []).map(p => ({
      id: String(p.athlete?.id || p.id || ""),
      role: String(p.type?.text || p.type?.name || p.role || "").toLowerCase()
    })).filter(p => p.id && playerIds.has(p.id));
    const entering = participants.find(p => /in|enter|substitut.*in/.test(p.role));
    const leaving = participants.find(p => /out|leave|substitut.*out/.test(p.role));
    if (entering && leaving && entering.id !== leaving.id) {
      onCourt.delete(leaving.id); onCourt.add(entering.id); substitutionsApplied++;
    } else substitutionsUnresolved++;
  }
  const valid = starters.length === 5 && onCourt.size === 5 && substitutionsUnresolved === 0;
  return {
    available: valid,
    status: starters.length !== 5 ? "starting-five-unconfirmed" : substitutionsUnresolved ? "substitutions-unconfirmed" : onCourt.size === 5 ? "live-lineup-tracked" : "lineup-unconfirmed",
    starterCount: starters.length, substitutionsDetected, substitutionsApplied, substitutionsUnresolved,
    starters: starters.map(p => String(p.id)), onCourt: valid ? [...onCourt] : []
  };
}
function lineupData(summary, plays, homeId, awayId) {
  const homePlayers = getPlayerStats(summary, homeId), awayPlayers = getPlayerStats(summary, awayId);
  const home = buildLineup(homePlayers, plays, homeId), away = buildLineup(awayPlayers, plays, awayId);
  return {
    homePlayers, awayPlayers,
    lineupTracking: {
      available: home.available && away.available,
      status: home.available && away.available ? "live-lineup-tracked" : "lineup-unconfirmed",
      source: "ESPN live box-score starter flags + structured substitution events",
      home, away,
      confidence: home.available && away.available ? "starter-flags-and-structured-substitution-events" : "unconfirmed"
    }
  };
}

  function numberOrNull(value) {
    if (value === null || value === undefined || value === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function mapSituationTeam(timeouts, fouls) {
    return {
      timeouts: {
        used: numberOrNull(timeouts?.timeoutsCurrent),
        remaining: numberOrNull(timeouts?.timeoutsRemainingCurrent)
      },
      fouls: {
        teamFouls: numberOrNull(fouls?.teamFouls),
        teamFoulsCurrent: numberOrNull(fouls?.teamFoulsCurrent),
        foulsToGive: numberOrNull(fouls?.foulsToGive),
        bonusState: fouls?.bonusState ?? null
      }
    };
  }

  try {
    const gameData = await mapWithConcurrency(eventIds, 6, async eventId => {
      const [summary, situation] = await Promise.all([
        getJson(`${SITE_BASE}/summary?event=${encodeURIComponent(eventId)}`),
        getJson(`https://sports.core.api.espn.com/v2/sports/basketball/leagues/${league.coreLeague}/events/${encodeURIComponent(eventId)}/competitions/${encodeURIComponent(eventId)}/situation?lang=en&region=us`).catch(() => null)
      ]);
      return { summary, situation };
    });
    const details = {};
    eventIds.forEach((eventId, index) => {
      const summary = gameData[index]?.summary;
      const situation = gameData[index]?.situation;
      if (!summary) return;
      const competitors = summary.header?.competitions?.[0]?.competitors ||
        summary.boxscore?.teams?.map(team => ({
          id: team.team?.id,
          homeAway: team.homeAway
        })) || [];
      const home = competitors.find(team => team.homeAway === "home");
      const away = competitors.find(team => team.homeAway === "away");
      const plays = (summary.plays || []).map(mapPlay);

      const lineups = lineupData(summary, summary.plays || [], home?.id, away?.id);
      details[eventId] = {
        homeStats: getTeamStats(summary, home?.id),
        awayStats: getTeamStats(summary, away?.id),
        homePlayers: lineups.homePlayers,
        awayPlayers: lineups.awayPlayers,
        lineupTracking: lineups.lineupTracking,
        scoreboard: situation ? {
          home: mapSituationTeam(situation.homeTimeouts, situation.homeFouls),
          away: mapSituationTeam(situation.awayTimeouts, situation.awayFouls)
        } : null,
        scoringEvents: plays.filter(play => play.scoringPlay).slice(-500),
        playEvents: plays.slice(-300),
        updated: new Date().toISOString()
      };
    });

    res.setHeader("Cache-Control", "no-store, max-age=0, must-revalidate");
    return res.status(200).json({
      source: "ESPN",
      league: leagueKey,
      updated: new Date().toISOString(),
      details
    });
  } catch (error) {
    return res.status(502).json({
      error: "Game detail request failed",
      league: leagueKey,
      details: error.message
    });
  }
}
