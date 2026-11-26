/**
 * TRMNL MLS Plugin — Cloudflare Worker
 *
 * GET /mls?team={team_name_or_id}
 *
 * Returns MLS team stats, conference standing, last result, and next 3 upcoming games.
 * Uses public site-facing ESPN APIs (site.api.espn.com).
 *
 * ── Data sources (ESPN Site API, league slug `usa.1` = MLS) ──────────────────
 *   1. Standings (conference rank, W/D/L, points, record)
 *        GET https://site.api.espn.com/apis/v2/sports/soccer/usa.1/standings
 *        Note: use `/apis/v2/` — `/apis/site/v2/.../standings` only returns a stub.
 *   2. Team schedule — completed matches, newest first (used for last result)
 *        GET https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/teams/{id}/schedule
 *   3. Team fixtures — upcoming matches, soonest first (used for next 3 games)
 *        GET https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/teams/{id}/schedule?fixture=true
 *
 * ── Why not the Core API? ────────────────────────────────────────────────────
 *   `sports.core.api.espn.com` returns 403 Forbidden to requests from Cloudflare
 *   Workers, and it needs many chained `$ref` lookups. The Site API works from
 *   Workers and returns everything we need in 3 parallel requests.
 *
 * ── Reference ────────────────────────────────────────────────────────────────
 *   Unofficial ESPN endpoint docs: https://github.com/pseudo-r/Public-ESPN-API
 *   (soccer: https://github.com/pseudo-r/Public-ESPN-API/blob/main/docs/sports/soccer.md)
 *   These endpoints are undocumented and may change without notice.
 */

/** Base URL for ESPN's public site-facing API. */
const SITE_API = "https://site.api.espn.com";

interface TeamMeta {
  name: string;
  abbr: string;
  conf: "East" | "West";
}

const MLS_TEAMS_DATA: Record<string, TeamMeta> = {
  "18418": { name: "Atlanta United FC", abbr: "ATL", conf: "East" },
  "20906": { name: "Austin FC", abbr: "ATX", conf: "West" },
  "9720":  { name: "CF Montréal", abbr: "MTL", conf: "East" },
  "21300": { name: "Charlotte FC", abbr: "CLT", conf: "East" },
  "182":   { name: "Chicago Fire FC", abbr: "CHI", conf: "East" },
  "184":   { name: "Colorado Rapids", abbr: "COL", conf: "West" },
  "183":   { name: "Columbus Crew", abbr: "CLB", conf: "East" },
  "193":   { name: "D.C. United", abbr: "DC", conf: "East" },
  "18267": { name: "FC Cincinnati", abbr: "CIN", conf: "East" },
  "185":   { name: "FC Dallas", abbr: "DAL", conf: "West" },
  "6077":  { name: "Houston Dynamo FC", abbr: "HOU", conf: "West" },
  "20232": { name: "Inter Miami CF", abbr: "MIA", conf: "East" },
  "187":   { name: "LA Galaxy", abbr: "LA", conf: "West" },
  "18966": { name: "LAFC", abbr: "LAFC", conf: "West" },
  "17362": { name: "Minnesota United FC", abbr: "MIN", conf: "West" },
  "18986": { name: "Nashville SC", abbr: "NSH", conf: "East" },
  "189":   { name: "New England Revolution", abbr: "NE", conf: "East" },
  "17606": { name: "New York City FC", abbr: "NYC", conf: "East" },
  "190":   { name: "New York Red Bulls", abbr: "RBNY", conf: "East" },
  "12011": { name: "Orlando City SC", abbr: "ORL", conf: "East" },
  "10739": { name: "Philadelphia Union", abbr: "PHI", conf: "East" },
  "9723":  { name: "Portland Timbers", abbr: "POR", conf: "West" },
  "4771":  { name: "Real Salt Lake", abbr: "RSL", conf: "West" },
  "22529": { name: "San Diego FC", abbr: "SD", conf: "West" },
  "191":   { name: "San Jose Earthquakes", abbr: "SJ", conf: "West" },
  "9726":  { name: "Seattle Sounders FC", abbr: "SEA", conf: "West" },
  "186":   { name: "Sporting Kansas City", abbr: "SKC", conf: "West" },
  "21812": { name: "St. Louis CITY SC", abbr: "STL", conf: "West" },
  "7318":  { name: "Toronto FC", abbr: "TOR", conf: "East" },
  "9727":  { name: "Vancouver Whitecaps", abbr: "VAN", conf: "West" },
};

const DEFAULT_TEAM_ID = "20232"; // Inter Miami CF default

function resolveTeamId(param: string | null): string {
  if (!param) return DEFAULT_TEAM_ID;
  const trimmed = param.trim();
  if (!trimmed || trimmed.includes("{{") || trimmed.includes("}}")) {
    return DEFAULT_TEAM_ID;
  }
  if (/^\d+$/.test(trimmed) && MLS_TEAMS_DATA[trimmed]) {
    return trimmed;
  }
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const normalizedParam = normalize(trimmed);

  // 1. Exact name or abbreviation match
  const exactMatch = Object.entries(MLS_TEAMS_DATA).find(
    ([, meta]) => normalize(meta.name) === normalizedParam || normalize(meta.abbr) === normalizedParam
  );
  if (exactMatch) return exactMatch[0];

  // 2. Substring match
  const partialMatch = Object.entries(MLS_TEAMS_DATA).find(
    ([, meta]) => normalize(meta.name).includes(normalizedParam)
  );
  if (partialMatch) return partialMatch[0];

  return DEFAULT_TEAM_ID;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Fetch JSON from an ESPN endpoint. Sends a browser-like User-Agent, since ESPN
 * may reject default/unknown agents. Throws on any non-2xx response.
 */
async function get<T>(url: string): Promise<T> {
  const safeUrl = url.replace(/^http:\/\//, "https://");
  const res = await fetch(safeUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    },
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${safeUrl}`);
  return res.json() as Promise<T>;
}

function formatDate(isoDate: string): string {
  return new Date(isoDate).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "America/New_York",
  });
}

function formatTime(isoDate: string): string {
  return (
    new Date(isoDate).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZone: "America/New_York",
      hour12: true,
    }) + " ET"
  );
}

function formatUpdatedAt(): string {
  return new Date().toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "America/New_York",
  });
}

function parseGameItem(ev: any, teamId: string) {
  const comp = ev.competitions?.[0];
  const comps: any[] = comp?.competitors || [];
  const myComp = comps.find((c) => c.id === teamId);
  const oppComp = comps.find((c) => c.id !== teamId);
  const oppMeta = (oppComp?.id && MLS_TEAMS_DATA[oppComp.id]) || {
    name: oppComp?.team?.displayName || ev.name || "Opponent",
    abbr: oppComp?.team?.abbreviation || "?",
  };

  return {
    opponent: oppMeta.name,
    opponent_abbr: oppMeta.abbr,
    date: formatDate(ev.date),
    time: formatTime(ev.date),
    is_home: myComp?.homeAway === "home",
  };
}

function parseResultItem(ev: any, teamId: string) {
  const comp = ev.competitions?.[0];
  const comps: any[] = comp?.competitors || [];
  const myComp = comps.find((c) => c.id === teamId);
  const oppComp = comps.find((c) => c.id !== teamId);
  const oppMeta = (oppComp?.id && MLS_TEAMS_DATA[oppComp.id]) || {
    name: oppComp?.team?.displayName || ev.name || "Opponent",
    abbr: oppComp?.team?.abbreviation || "?",
  };

  const myScore = String(myComp?.score?.displayValue ?? myComp?.score?.value ?? "?");
  const oppScore = String(oppComp?.score?.displayValue ?? oppComp?.score?.value ?? "?");

  let outcome = "?";
  if (myComp?.winner === true) outcome = "W";
  else if (oppComp?.winner === true) outcome = "L";
  else if (myScore !== "?" && oppScore !== "?" && myScore === oppScore) outcome = "D";

  return {
    opponent: oppMeta.name,
    opponent_abbr: oppMeta.abbr,
    score: `${myScore}-${oppScore}`,
    outcome,
    date: formatDate(ev.date),
    is_home: myComp?.homeAway === "home",
    raw_date: ev.date,
  };
}

/**
 * MLS Round One is a best-of-3 series. ESPN lists every possible game up front,
 * including the "if necessary" Game 3 (sometimes with a real kickoff time).
 * Keep only games that are guaranteed to be played given the current series score:
 *
 *   winsNeeded = floor(total / 2) + 1
 *   guaranteed = winsNeeded - leaderWins
 *
 * e.g. best-of-3: 0-0 → 2 games, 1-0 → 1 game, 1-1 → 1 game (Game 3), 2-x → 0.
 * Single-game rounds (no `series`, or totalCompetitions <= 1) pass through untouched.
 */
function filterGuaranteedSeriesGames(upcoming: any[], allEvents: any[]): any[] {
  const seriesKey = (e: any) => {
    const comp = e.competitions?.[0];
    const ids = (comp?.competitors || []).map((c: any) => c.id).sort().join("-");
    return `${e.season?.slug ?? ""}|${ids}`;
  };

  // Remaining guaranteed games per series, computed lazily.
  const remaining = new Map<string, number>();

  const guaranteedFor = (e: any): number => {
    const key = seriesKey(e);
    const cached = remaining.get(key);
    if (cached !== undefined) return cached;

    const series = e.competitions?.[0]?.series;
    const total = Number(series?.totalCompetitions ?? 0);
    let result = Infinity;

    if (series?.completed) {
      result = 0;
    } else if (total > 1) {
      const winsNeeded = Math.floor(total / 2) + 1;

      // Leader's wins: prefer ESPN's note ("CLB leads series 1-0", "Series tied 1-1"),
      // otherwise count winners of completed games in the same series.
      let leaderWins = -1;
      const notes: any[] = e.competitions?.[0]?.notes || [];
      for (const n of notes) {
        const m = String(n?.headline ?? n?.text ?? "").match(/series.*?(\d+)\s*-\s*(\d+)/i);
        if (m) {
          leaderWins = Math.max(Number(m[1]), Number(m[2]));
          break;
        }
      }
      if (leaderWins < 0) {
        const wins: Record<string, number> = {};
        for (const done of allEvents) {
          if (seriesKey(done) !== key) continue;
          const comp = done.competitions?.[0];
          if (!(comp?.status?.type?.completed || comp?.status?.type?.state === "post")) continue;
          const winner = (comp?.competitors || []).find((c: any) => c.winner === true);
          if (winner) wins[winner.id] = (wins[winner.id] ?? 0) + 1;
        }
        leaderWins = Math.max(0, ...Object.values(wins));
      }

      result = Math.max(0, winsNeeded - leaderWins);
    }

    remaining.set(key, result);
    return result;
  };

  const used = new Map<string, number>();
  return upcoming.filter((e) => {
    const key = seriesKey(e);
    const limit = guaranteedFor(e);
    const count = used.get(key) ?? 0;
    if (count >= limit) return false;
    used.set(key, count + 1);
    return true;
  });
}

// ── Data Fetcher ──────────────────────────────────────────────────────────────

async function getTeamData(teamId: string) {
  const teamMeta = MLS_TEAMS_DATA[teamId] || {
    name: "Unknown FC",
    abbr: "MLS",
    conf: "East" as const,
  };

  let rank = "?";
  let points = "?";
  let wins = "?";
  let losses = "?";
  let draws = "?";
  let record = "?";
  let confName: string = teamMeta.conf;

  let lastResult: any = null;
  const nextGames: any[] = [];

  // Fetch standings, past schedule, upcoming fixtures, and team info concurrently.
  // All are ESPN Site API endpoints:
  //   [0] /apis/v2/.../usa.1/standings                       → conference tables (both East & West)
  //   [1] /apis/site/v2/.../usa.1/teams/{id}/schedule        → completed matches, newest first
  //   [2] /apis/site/v2/.../usa.1/teams/{id}/schedule?fixture=true → regular season upcoming fixtures
  //   [3] /apis/site/v2/.../usa.1/teams/{id}                 → team details & active nextEvent (e.g. playoffs)
  const [standingsRes, scheduleRes, fixturesRes, teamRes] = await Promise.allSettled([
    get<any>(`${SITE_API}/apis/v2/sports/soccer/usa.1/standings`),
    get<any>(`${SITE_API}/apis/site/v2/sports/soccer/usa.1/teams/${teamId}/schedule`),
    get<any>(`${SITE_API}/apis/site/v2/sports/soccer/usa.1/teams/${teamId}/schedule?fixture=true`),
    get<any>(`${SITE_API}/apis/site/v2/sports/soccer/usa.1/teams/${teamId}`),
  ]);

  // 1. Process Standings
  if (standingsRes.status === "fulfilled") {
    try {
      const standData = standingsRes.value;
      for (const conf of standData.children || []) {
        const cName = conf.name?.includes("Eastern")
          ? "East"
          : conf.name?.includes("Western")
          ? "West"
          : conf.name;

        for (const entry of conf.standings?.entries || []) {
          if (entry.team?.id === teamId) {
            confName = cName;
            const stats: Record<string, string> = {};
            for (const s of entry.stats || []) {
              stats[s.name] = String(s.displayValue ?? s.value ?? "");
              if (s.name === "overall" || s.id === "0") {
                stats.record = s.summary ?? s.displayValue;
              }
            }
            rank = stats.rank ?? "?";
            points = stats.points ?? "?";
            wins = stats.wins ?? "?";
            losses = stats.losses ?? "?";
            draws = stats.ties ?? "?";
            record = stats.record ?? `${wins}-${draws}-${losses}`;
            break;
          }
        }
      }
    } catch (err) {
      console.error("Standings parse error:", err);
    }
  } else {
    console.error("Standings fetch error:", standingsRes.reason);
  }

  // 2. Process Past Schedule (Last Completed Result)
  if (scheduleRes.status === "fulfilled") {
    try {
      const schedData = scheduleRes.value;
      const completedEvents = (schedData.events || []).filter((e: any) => {
        const comp = e.competitions?.[0];
        return comp?.status?.type?.completed || comp?.status?.type?.state === "post";
      });

      // Events are sorted newest first
      const lastEv = completedEvents[0];
      if (lastEv) {
        lastResult = parseResultItem(lastEv, teamId);
      }
    } catch (err) {
      console.error("Schedule parse error:", err);
    }
  } else {
    console.error("Schedule fetch error:", scheduleRes.reason);
  }

  // 3. Process Fixtures (Next Upcoming Matches - Regular Season)
  if (fixturesRes.status === "fulfilled") {
    try {
      const fixData = fixturesRes.value;

      // `?fixture=true` rolls over to NEXT season's fixtures once the current
      // season's schedule is finished (e.g. in late Oct it returns Feb–May of the
      // following year). Only accept fixtures from the same season as the schedule
      // endpoint.
      const scheduleYear =
        scheduleRes.status === "fulfilled" ? scheduleRes.value?.requestedSeason?.year : undefined;
      const fixtureYear = fixData?.requestedSeason?.year;
      const sameSeason = !scheduleYear || !fixtureYear || scheduleYear === fixtureYear;

      const upcomingEvents = !sameSeason
        ? []
        : (fixData.events || []).filter((e: any) => {
            const comp = e.competitions?.[0];
            return !comp?.status?.type?.completed && comp?.status?.type?.state !== "post";
          });

      for (const upEv of upcomingEvents.slice(0, 3)) {
        nextGames.push(parseGameItem(upEv, teamId));
      }
    } catch (err) {
      console.error("Fixtures parse error:", err);
    }
  } else {
    console.error("Fixtures fetch error:", fixturesRes.reason);
  }

  // 4. Process Playoff Matches (when regular season has ended or fixtures are empty)
  if (nextGames.length === 0 && teamRes.status === "fulfilled") {
    try {
      const teamData = teamRes.value?.team;
      const nextEv = teamData?.nextEvent?.[0];
      const scheduleYear =
        scheduleRes.status === "fulfilled" ? scheduleRes.value?.requestedSeason?.year : undefined;

      // Check if nextEvent belongs to the current season/playoffs:
      // Either event year matches scheduleYear, or seasonType indicates postseason/playoffs
      const isCurrentPlayoff =
        nextEv &&
        (new Date(nextEv.date).getFullYear() === scheduleYear ||
          /playoff|postseason|cup/i.test(nextEv.seasonType?.name ?? ""));

      if (isCurrentPlayoff) {
        const d = new Date(nextEv.date);
        const ym1 = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}`;
        const nextMonthDate = new Date(d.getFullYear(), d.getMonth() + 1, 1);
        const ym2 = `${nextMonthDate.getFullYear()}${String(nextMonthDate.getMonth() + 1).padStart(2, "0")}`;

        const [sb1, sb2] = await Promise.allSettled([
          get<any>(`${SITE_API}/apis/site/v2/sports/soccer/usa.1/scoreboard?dates=${ym1}`),
          get<any>(`${SITE_API}/apis/site/v2/sports/soccer/usa.1/scoreboard?dates=${ym2}`),
        ]);

        const allEvents: any[] = [
          ...(sb1.status === "fulfilled" ? sb1.value?.events || [] : []),
          ...(sb2.status === "fulfilled" ? sb2.value?.events || [] : []),
        ];

        const now = new Date().toISOString();

        // Check if there are any completed playoff matches newer than lastResult
        const completedPlayoffEvents = allEvents.filter((e: any) => {
          const comp = e.competitions?.[0];
          const isTeam = comp?.competitors?.some((c: any) => c.id === teamId);
          const isCompleted = comp?.status?.type?.completed || comp?.status?.type?.state === "post";
          return isTeam && isCompleted;
        });

        if (completedPlayoffEvents.length > 0) {
          completedPlayoffEvents.sort(
            (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
          );
          const newest = completedPlayoffEvents[0];
          if (
            !lastResult ||
            !lastResult.raw_date ||
            new Date(newest.date).getTime() > new Date(lastResult.raw_date).getTime()
          ) {
            lastResult = parseResultItem(newest, teamId);
          }
        }

        // Upcoming playoff matches
        // ESPN pre-creates "if necessary" games (e.g. Game 3 of a Best-of-3 series)
        // as placeholders with `timeValid: false` and a "TBD" status. They are not
        // confirmed fixtures, so skip them until ESPN assigns a real kickoff time.
        const teamUpcomingEvents = allEvents.filter((e: any) => {
          const comp = e.competitions?.[0];
          const isTeam = comp?.competitors?.some((c: any) => c.id === teamId);
          const isUpcoming =
            comp?.status?.type?.state !== "post" && !comp?.status?.type?.completed && e.date >= now;
          const isConfirmed = comp?.timeValid !== false;
          return isTeam && isUpcoming && isConfirmed;
        });

        // Deduplicate and sort by date ascending
        const seen = new Set<string>();
        const uniqueUpcoming: any[] = [];
        for (const e of teamUpcomingEvents.sort(
          (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
        )) {
          if (!seen.has(e.id)) {
            seen.add(e.id);
            uniqueUpcoming.push(e);
          }
        }

        // Drop "if necessary" games from best-of-N series (e.g. Round One best-of-3).
        const guaranteedUpcoming = filterGuaranteedSeriesGames(uniqueUpcoming, allEvents);

        if (guaranteedUpcoming.length > 0) {
          for (const ev of guaranteedUpcoming.slice(0, 3)) {
            nextGames.push(parseGameItem(ev, teamId));
          }
        } else if (uniqueUpcoming.length === 0 && nextEv.competitions?.[0]?.timeValid !== false) {
          // Fallback to nextEv directly if scoreboard didn't catch it
          nextGames.push(parseGameItem(nextEv, teamId));
        }
      }
    } catch (err) {
      console.error("Playoffs parse error:", err);
    }
  }

  // Strip raw_date from lastResult
  let cleanedLastResult = null;
  if (lastResult) {
    const { raw_date, ...rest } = lastResult;
    cleanedLastResult = rest;
  }

  return {
    team_name: teamMeta.name,
    team_abbr: teamMeta.abbr,
    record,
    wins,
    losses,
    draws,
    points,
    conference: confName,
    standing: rank,
    last_result: cleanedLastResult,
    next_game: nextGames[0] ?? null,
    next_game_2: nextGames[1] ?? null,
    next_game_3: nextGames[2] ?? null,
    next_games: nextGames,
    no_upcoming: nextGames.length === 0,
    season_complete: nextGames.length === 0 && cleanedLastResult !== null,
    updated_at: formatUpdatedAt(),
  };
}

// ── Main Handler ──────────────────────────────────────────────────────────────

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return new Response(JSON.stringify({ status: "ok", plugin: "TRMNL MLS" }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.pathname !== "/mls") {
      return new Response("Not Found", { status: 404 });
    }

    const rawTeam = url.searchParams.get("team");
    const teamId = resolveTeamId(rawTeam);

    try {
      const data = await getTeamData(teamId);

      const responsePayload = {
        ...data,
        merge_variables: data,
      };

      const cacheHeader =
        data.record === "?"
          ? "no-store, no-cache"
          : "public, max-age=1800";

      return new Response(JSON.stringify(responsePayload), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": cacheHeader,
        },
      });
    } catch (err: any) {
      console.error("ESPN fetch error:", err);
      return new Response(
        JSON.stringify({ error: "Failed to fetch MLS data", detail: err.message }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }
  },
};
