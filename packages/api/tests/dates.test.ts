import { describe, it, expect } from 'vitest';
import {
  toDateString,
  addDays,
  dayOfWeek,
  weekRange,
  monthRange,
  isoWeekNumber,
  monthLabel,
} from '../src/utils/dates';

describe('Datums in de tijdzone van de salon', () => {
  it('geeft de Amsterdamse kalenderdag, niet de UTC-dag', () => {
    // 6 september 23:30 UTC is in Amsterdam al 7 september (zomertijd, UTC+2).
    // De server draait in UTC; zonder tijdzone zou "vandaag" hier de 6e zijn.
    expect(toDateString(new Date('2026-09-06T23:30:00Z'))).toBe('2026-09-07');

    // In de winter is het verschil een uur (UTC+1)
    expect(toDateString(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-01');

    // Overdag valt het samen
    expect(toDateString(new Date('2026-09-07T13:26:00Z'))).toBe('2026-09-07');
  });

  it('telt dagen op zonder te verschuiven over zomertijd heen', () => {
    // Laatste zondag van maart 2026: klok gaat vooruit
    expect(addDays('2026-03-28', 1)).toBe('2026-03-29');
    expect(addDays('2026-03-29', 1)).toBe('2026-03-30');
    // Laatste zondag van oktober: klok gaat terug
    expect(addDays('2026-10-24', 1)).toBe('2026-10-25');
    expect(addDays('2026-10-25', 1)).toBe('2026-10-26');
    // Over een maand- en jaargrens
    expect(addDays('2026-09-30', 1)).toBe('2026-10-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
  });

  it('kent de juiste weekdag', () => {
    expect(dayOfWeek('2026-09-07')).toBe(1); // maandag
    expect(dayOfWeek('2026-09-13')).toBe(0); // zondag
  });

  it('rekent de week van maandag tot en met zondag', () => {
    // Maandag zelf
    expect(weekRange('2026-09-07')).toEqual({ start: '2026-09-07', end: '2026-09-13' });
    // Midden in de week
    expect(weekRange('2026-09-10')).toEqual({ start: '2026-09-07', end: '2026-09-13' });
    // Zondag hoort bij de week die ervoor begon, niet bij de volgende
    expect(weekRange('2026-09-13')).toEqual({ start: '2026-09-07', end: '2026-09-13' });
    // Week die over de maandgrens loopt
    expect(weekRange('2026-10-01')).toEqual({ start: '2026-09-28', end: '2026-10-04' });
  });

  it('geeft de hele kalendermaand, niet de laatste 30 dagen', () => {
    expect(monthRange('2026-09-07')).toEqual({ start: '2026-09-01', end: '2026-09-30' });
    // 31 dagen
    expect(monthRange('2026-07-15')).toEqual({ start: '2026-07-01', end: '2026-07-31' });
    // Februari in een gewoon jaar en in een schrikkeljaar
    expect(monthRange('2026-02-10')).toEqual({ start: '2026-02-01', end: '2026-02-28' });
    expect(monthRange('2028-02-10')).toEqual({ start: '2028-02-01', end: '2028-02-29' });
  });

  it('nummert weken volgens de ISO-telling', () => {
    expect(isoWeekNumber('2026-09-07')).toBe(37);
    expect(isoWeekNumber('2026-09-13')).toBe(37); // zondag hoort bij dezelfde week
    expect(isoWeekNumber('2026-09-14')).toBe(38);
    // 1 januari 2026 valt op donderdag -> week 1
    expect(isoWeekNumber('2026-01-01')).toBe(1);
    // 1 januari 2027 valt op vrijdag -> nog week 53 van 2026
    expect(isoWeekNumber('2027-01-01')).toBe(53);
    // 1 januari 2025 valt op woensdag -> week 1
    expect(isoWeekNumber('2025-01-01')).toBe(1);
  });

  it('schrijft de maand voluit in het Nederlands', () => {
    expect(monthLabel('2026-09-07')).toBe('september 2026');
    expect(monthLabel('2026-01-31')).toBe('januari 2026');
    expect(monthLabel('2026-12-01')).toBe('december 2026');
  });
});
