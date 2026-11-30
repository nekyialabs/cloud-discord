// Wall-clock helpers. Everything takes a timestamp and a tz name, so tests drive time with a fake
// clock and nothing here reads Date.now.

const clockFmts = new Map<string, Intl.DateTimeFormat>();
const zoneFmts = new Map<string, Intl.DateTimeFormat>();

function clockFmt(tz: string): Intl.DateTimeFormat {
  let f = clockFmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    clockFmts.set(tz, f);
  }
  return f;
}

/** Minutes since local midnight in tz. */
export function minutesOfDay(ts: number, tz: string): number {
  let h = 0;
  let m = 0;
  for (const p of clockFmt(tz).formatToParts(ts)) {
    if (p.type === 'hour') h = Number(p.value);
    if (p.type === 'minute') m = Number(p.value);
  }
  return (h % 24) * 60 + m;
}

/** "HH:MM" in tz. */
export function clock(ts: number, tz: string): string {
  const mins = minutesOfDay(ts, tz);
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

/** "GMT", "BST"... for the moment ts, in tz. */
export function tzShort(ts: number, tz: string): string {
  let f = zoneFmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: 'short' });
    zoneFmts.set(tz, f);
  }
  return f.formatToParts(ts).find(p => p.type === 'timeZoneName')?.value ?? tz;
}

/** "23:30" -> 1410. */
export function parseHM(s: string): number {
  const [h, m] = s.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}
