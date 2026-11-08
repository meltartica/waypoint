/**
 * Five-field cron arithmetic for scheduled tasks.
 *
 * Written here rather than pulled from a package because the scheduler needs
 * exactly two things from a cron expression: "is this valid" and "what is the
 * next time after T". A dependency that also brings a timer engine, a job
 * store and a timezone database is three things this does not use.
 *
 * Fields are `minute hour day-of-month month day-of-week`, in the instance's
 * timezone (the server's local time). Standard cron rules apply:
 *
 * - `*` is every value, `a-b` a range, `a-b/n` a stepped range, `*\/n` every
 *   nth value, and `a,b,c` a list of any of those.
 * - Day-of-month and day-of-week are an OR when BOTH are restricted, not an
 *   AND. That is the historical behaviour every cron implementation keeps, and
 *   `0 9 1 * 1` meaning "the 1st, or any Monday" surprises people either way.
 * - When one of the two day fields is `*`, only the other one decides.
 * - Day-of-week accepts 0 or 7 for Sunday. Month names and day names are not
 *   accepted: an expression copied out of a random web page either works
 *   everywhere or fails loudly here.
 */

const FIELD_RANGES: { min: number; max: number }[] = [
  { min: 0, max: 59 }, // minute
  { min: 0, max: 23 }, // hour
  { min: 1, max: 31 }, // day of month
  { min: 1, max: 12 }, // month
  { min: 0, max: 6 }, // day of week (0 and 7 are Sunday)
];

export const CRON_FIELDS = ["minute", "hour", "day of month", "month", "day of week"];

export interface ParsedCron {
  /** For each of the five fields, the set of matching values. */
  values: Set<number>[];
  /** True when the field was written as `*`, which the day rules care about. */
  wildcard: boolean[];
}

/**
 * Parse one field into the set of values it matches.
 *
 * Returns null on anything malformed so the caller can report which field was
 * wrong; a partially valid parse would silently schedule the wrong time.
 */
function parseField(raw: string, index: number): Set<number> | null {
  const { min, max } = FIELD_RANGES[index];
  const out = new Set<number>();

  for (const part of raw.split(",")) {
    if (part === "") return null;

    // Split off the step first: `*/5` and `1-30/2` both end in `/n`.
    const slash = part.indexOf("/");
    const body = slash === -1 ? part : part.slice(0, slash);
    const stepText = slash === -1 ? null : part.slice(slash + 1);

    let step = 1;
    if (stepText !== null) {
      if (!/^\d+$/.test(stepText)) return null;
      step = Number(stepText);
      if (step < 1) return null;
    }

    let from: number;
    let to: number;

    if (body === "*") {
      from = min;
      to = max;
    } else if (body.includes("-")) {
      const [a, b] = body.split("-");
      if (!/^\d+$/.test(a ?? "") || !/^\d+$/.test(b ?? "")) return null;
      from = Number(a);
      to = Number(b);
    } else {
      if (!/^\d+$/.test(body)) return null;
      from = Number(body);
      // A bare number with a step is not cron; treat it as a single value.
      to = stepText === null ? from : max;
    }

    // Sunday may be written 7.
    if (index === 4) {
      if (from === 7) from = 0;
      if (to === 7) to = 0;
    }

    if (from < min || from > max || to < min || to > max || from > to) return null;
    for (let v = from; v <= to; v += step) out.add(v);
  }

  return out.size > 0 ? out : null;
}

/**
 * Parse a whole expression. Returns null when it is not five valid fields.
 */
export function parseCron(expression: string): ParsedCron | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return null;

  const values: Set<number>[] = [];
  const wildcard: boolean[] = [];

  for (let i = 0; i < 5; i += 1) {
    const parsed = parseField(parts[i], i);
    if (!parsed) return null;
    values.push(parsed);
    wildcard.push(parts[i] === "*");
  }

  return { values, wildcard };
}

/**
 * Human-readable description of a phrase people actually write.
 *
 * Only the shapes worth naming: an exact time, an interval, and the common
 * "every day at" forms. Anything else falls back to echoing the expression,
 * which is honest rather than confidently wrong.
 */
export function describeCron(expression: string): string {
  const parsed = parseCron(expression);
  if (!parsed) return "Not a valid schedule.";

  const [minute, hour] = expression.trim().split(/\s+/);
  const tail = expression.trim().split(/\s+/).slice(2).join(" ");

  const time = (h: string, m: string) => {
    const hh = Number(h);
    const mm = String(Number(m)).padStart(2, "0");
    const suffix = hh < 12 ? "AM" : "PM";
    const display = hh % 12 === 0 ? 12 : hh % 12;
    return `${display}:${mm} ${suffix}`;
  };

  if (/^\d+$/.test(minute) && /^\d+$/.test(hour)) {
    if (tail === "* * *") return `Every day at ${time(hour, minute)}`;
    if (tail === "* * 1-5") return `Every weekday at ${time(hour, minute)}`;
    if (/^\* \* \d+$/.test(tail)) return `Every day at ${time(hour, minute)}`;
  }

  const stepMatch = /^\*\/(\d+)$/.exec(minute);
  if (stepMatch && hour === "*" && tail === "* * *") {
    return `Every ${stepMatch[1]} minutes`;
  }

  return `On the schedule ${expression.trim()}`;
}

/**
 * Next time strictly after `from` that matches the expression.
 *
 * Walks minute by minute. A cron expression has at most 366 possible days to
 * consider and any valid field set matches within four years, so the bound is
 * generous but finite; a malformed expression returns null rather than looping.
 */
export function nextCronTime(expression: string, from: Date = new Date()): Date | null {
  const parsed = parseCron(expression);
  if (!parsed) return null;

  const { values, wildcard } = parsed;

  // Start at the next whole minute: a task scheduled for 09:00 created at
  // 09:00:30 should run tomorrow, not 30 seconds ago.
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const restDay = !wildcard[2] && !wildcard[4];

  // Four years of minutes. Bounded so a bug cannot spin forever.
  for (let step = 0; step < 60 * 24 * 366 * 4; step += 1) {
    if (cursor.getMinutes() > 59) {
      cursor.setMinutes(cursor.getMinutes() - 60);
      cursor.setHours(cursor.getHours() + 1);
    }

    const minuteOk = values[0].has(cursor.getMinutes());
    const hourOk = values[1].has(cursor.getHours());

    if (minuteOk && hourOk) {
      const domOk = values[2].has(cursor.getDate());
      const dowOk = values[4].has(cursor.getDay());
      const monthOk = values[3].has(cursor.getMonth() + 1);

      // Both day fields restricted means OR; otherwise the restricted one
      // decides, and a `*` field always matches.
      const dayOk = restDay
        ? domOk || dowOk
        : wildcard[2]
          ? wildcard[4] || dowOk
          : domOk;

      if (monthOk && dayOk) return cursor;
    }

    cursor.setMinutes(cursor.getMinutes() + 1);
  }

  return null;
}

/**
 * Validate an expression for the API, returning a message when it is wrong.
 */
export function cronError(expression: string): string | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    return "A schedule needs five fields: minute, hour, day of month, month, day of week.";
  }
  for (let i = 0; i < 5; i += 1) {
    if (!parseField(parts[i], i)) {
      return `The ${CRON_FIELDS[i]} field "${parts[i]}" is not a valid cron field.`;
    }
  }
  return null;
}
