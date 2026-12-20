const DAY_MS = 86_400_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function localWallTime(format: Intl.DateTimeFormat, instant: number) {
  const values = new Map(format.formatToParts(instant).map(({ type, value }) => [type, value]));
  return Date.UTC(
    Number(values.get('year')),
    Number(values.get('month')) - 1,
    Number(values.get('day')),
    Number(values.get('hour')),
    Number(values.get('minute'))
  );
}

function dateMatches(prefix: string | undefined, day: Date) {
  if (!prefix) return true;
  if (prefix === 'tomorrow') return true;
  const monthDay = /^([a-z]{3,9})\s+(\d{1,2})$/.exec(prefix);
  if (monthDay?.[1] && monthDay[2]) {
    return (
      MONTHS[day.getUTCMonth()] === monthDay[1].slice(0, 3) &&
      day.getUTCDate() === Number(monthDay[2])
    );
  }
  const weekday = WEEKDAYS[day.getUTCDay()];
  return prefix === weekday || prefix === weekday?.slice(0, 3);
}

function resolveWallTime(format: Intl.DateTimeFormat, wall: number, hitAtMs: number) {
  // Comparing both adjacent offsets handles daylight saving changes and
  // verifies that the reported wall time actually exists in that zone.
  const matches = [-DAY_MS, DAY_MS]
    .map((offset) => {
      const probe = wall + offset;
      return wall + probe - localWallTime(format, probe);
    })
    .filter((instant) => instant >= hitAtMs - 59_999 && localWallTime(format, instant) === wall);
  return matches.length ? Math.min(...matches) : null;
}

function findReset(
  format: Intl.DateTimeFormat,
  prefix: string | undefined,
  time: number,
  hitAtMs: number
) {
  const hitDay = new Date(localWallTime(format, hitAtMs)).setUTCHours(0, 0, 0, 0);
  const start = prefix === 'tomorrow' ? 1 : 0;
  const end = !prefix || prefix === 'tomorrow' ? 1 : 7;
  for (let offset = start; offset <= end; offset++) {
    const day = hitDay + offset * DAY_MS;
    if (!dateMatches(prefix, new Date(day))) continue;
    const instant = resolveWallTime(format, day + time, hitAtMs);
    if (instant !== null) return instant;
  }
  return null;
}

/** Older Claude versions only report a wall clock and an IANA zone in the failure message. */
export function claudeLimitReset(message: string, hitAtMs: number): number | null {
  const reset = /·\s*resets\s+([^·()]{1,48})\s+\(([\w./+-]{1,64})\)(?:\s*·|\s*$)/i.exec(message);
  if (!reset?.[1] || !reset[2]) return null;
  const clock = /^(?:(.+?)[,\s]+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/.exec(
    reset[1].trim().toLowerCase()
  );
  if (!clock) return null;
  const hour = Number(clock[2]);
  const minute = Number(clock[3] ?? 0);
  if (hour < 1 || hour > 12 || minute >= 60) return null;
  try {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: reset[2],
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    });
    const time = ((hour % 12) + (clock[4] === 'pm' ? 12 : 0)) * 3_600_000 + minute * 60_000;
    return findReset(format, clock[1], time, hitAtMs);
  } catch {
    return null;
  }
}
