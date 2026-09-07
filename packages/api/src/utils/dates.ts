/**
 * Datums in de tijdzone van de salon.
 *
 * De server draait in UTC, de salon werkt in Europe/Amsterdam. `new Date().toISOString()`
 * geeft daardoor tussen middernacht en 02:00 Nederlandse tijd nog de datum van gisteren -
 * dan telt "vandaag" op het dashboard de verkeerde dag. Alles wat met kalenderdagen te
 * maken heeft moet daarom door deze helpers.
 */

export const SALON_TIMEZONE = 'Europe/Amsterdam';

/** Datum als "2026-09-07" in de tijdzone van de salon. */
export function toDateString(date: Date = new Date(), timeZone = SALON_TIMEZONE): string {
  // en-CA levert precies het ISO-formaat jjjj-mm-dd
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** Vandaag in de salon, als "2026-09-07". */
export function today(timeZone = SALON_TIMEZONE): string {
  return toDateString(new Date(), timeZone);
}

/** Datumstring optellen/aftrekken in hele dagen, zonder tijdzone-verschuiving. */
export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/** Weekdag van een datumstring: 0=zondag ... 6=zaterdag. */
export function dayOfWeek(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Maandag en zondag van de week waarin deze datum valt (week begint maandag). */
export function weekRange(dateStr: string): { start: string; end: string } {
  const dow = dayOfWeek(dateStr);
  const offsetToMonday = dow === 0 ? -6 : 1 - dow;
  const start = addDays(dateStr, offsetToMonday);
  return { start, end: addDays(start, 6) };
}

/** Eerste en laatste dag van de kalendermaand waarin deze datum valt. */
export function monthRange(dateStr: string): { start: string; end: string } {
  const [y, m] = dateStr.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { start: `${y}-${mm}-01`, end: `${y}-${mm}-${String(lastDay).padStart(2, '0')}` };
}

/**
 * ISO-weeknummer (1-53). De week met de eerste donderdag van het jaar is week 1,
 * dat is de nummering die in Nederland gebruikt wordt.
 */
export function isoWeekNumber(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  // Naar de donderdag van deze week: dan bepaalt het jaar van die donderdag het weekjaar
  const dayNr = (dt.getUTCDay() + 6) % 7; // maandag=0 ... zondag=6
  dt.setUTCDate(dt.getUTCDate() - dayNr + 3);
  const firstThursday = new Date(Date.UTC(dt.getUTCFullYear(), 0, 4));
  const firstDayNr = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNr + 3);
  return 1 + Math.round((dt.getTime() - firstThursday.getTime()) / (7 * 24 * 3600 * 1000));
}

const MONTH_NAMES = [
  'januari', 'februari', 'maart', 'april', 'mei', 'juni',
  'juli', 'augustus', 'september', 'oktober', 'november', 'december',
];

/** "september 2026" voor een datumstring. */
export function monthLabel(dateStr: string): string {
  const [y, m] = dateStr.split('-').map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}
