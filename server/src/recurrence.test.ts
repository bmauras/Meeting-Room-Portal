import { test } from 'node:test';
import assert from 'node:assert/strict';
import { graphRecurrence, MAX_OCCURRENCES, occurrenceDates, recurrenceLabel, validateRecurrence } from './recurrence.js';

// Lundi 23 novembre 2026.
const MONDAY = '2026-11-23';
const MAX_DATE = '2027-02-21';

test('chaque jour ouvré : du lundi au vendredi, week-ends sautés', () => {
  assert.deepEqual(occurrenceDates(MONDAY, { frequency: 'weekdays', until: '2026-12-01' }), [
    '2026-11-23',
    '2026-11-24',
    '2026-11-25',
    '2026-11-26',
    '2026-11-27',
    '2026-11-30',
    '2026-12-01',
  ]);
});

test('chaque semaine : jours choisis, date de fin incluse', () => {
  assert.deepEqual(occurrenceDates(MONDAY, { frequency: 'weekly', days: [1, 4], until: '2026-12-07' }), [
    '2026-11-23',
    '2026-11-26',
    '2026-11-30',
    '2026-12-03',
    '2026-12-07',
  ]);
});

test('toutes les 2 semaines : une semaine sur deux à partir de la première date', () => {
  assert.deepEqual(occurrenceDates('2026-11-25', { frequency: 'biweekly', days: [3], until: '2026-12-31' }), ['2026-11-25', '2026-12-09', '2026-12-23']);
});

test('chaque mois : même rang du jour dans le mois, ou le dernier', () => {
  // Mardi 8 décembre 2026 = 2e mardi.
  assert.deepEqual(occurrenceDates('2026-12-08', { frequency: 'monthly', until: '2027-02-28' }), ['2026-12-08', '2027-01-12', '2027-02-09']);
  // Lundi 30 novembre 2026 = 5e lundi : « le dernier lundi ».
  assert.deepEqual(occurrenceDates('2026-11-30', { frequency: 'monthly', until: '2027-01-31' }), ['2026-11-30', '2026-12-28', '2027-01-25']);
  assert.equal(recurrenceLabel('2026-11-30', { frequency: 'monthly', until: '2027-01-31' }), 'Chaque mois, le dernier lundi');
  assert.equal(recurrenceLabel('2026-12-08', { frequency: 'monthly', until: '2027-01-31' }), 'Chaque mois, le 2e mardi');
});

test('libellés en français', () => {
  assert.equal(recurrenceLabel(MONDAY, { frequency: 'weekdays', until: MAX_DATE }), 'Chaque jour ouvré');
  assert.equal(recurrenceLabel(MONDAY, { frequency: 'weekly', days: [4, 1], until: MAX_DATE }), 'Chaque semaine, le lundi et jeudi');
  assert.equal(recurrenceLabel(MONDAY, { frequency: 'biweekly', days: [1, 2, 5], until: MAX_DATE }), 'Toutes les 2 semaines, le lundi, mardi et vendredi');
});

test('validation : fin, jours, nombre de dates', () => {
  assert.equal(validateRecurrence(MONDAY, { frequency: 'weekly', days: [1], until: '2026-12-21' }, MAX_DATE, false), null);
  assert.match(validateRecurrence(MONDAY, { frequency: 'weekly', days: [1], until: MONDAY }, MAX_DATE, false)!, /après la première date/);
  assert.match(validateRecurrence(MONDAY, { frequency: 'weekly', days: [1], until: '2027-03-01' }, MAX_DATE, false)!, /au plus tard le 21\/02\/2027/);
  assert.match(validateRecurrence(MONDAY, { frequency: 'weekly', days: [], until: '2026-12-21' }, MAX_DATE, false)!, /au moins un jour/);
  assert.match(validateRecurrence(MONDAY, { frequency: 'weekly', days: [2], until: '2026-12-21' }, MAX_DATE, false)!, /jour de la première date \(lundi\)/);
  assert.match(validateRecurrence(MONDAY, { frequency: 'weekly', days: [1, 6], until: '2026-12-21' }, MAX_DATE, false)!, /invalide/);
  assert.match(validateRecurrence(MONDAY, { frequency: 'weekly', days: [1], until: '2026-11-27' }, MAX_DATE, false)!, /au moins 2 dates/);
  const long = validateRecurrence('2026-01-05', { frequency: 'weekdays', until: '2026-12-31' }, '2026-12-31', false);
  assert.equal(long, `Une série compte au plus ${MAX_OCCURRENCES} dates.`);
});

test('format Microsoft Graph', () => {
  assert.deepEqual(graphRecurrence(MONDAY, { frequency: 'biweekly', days: [4, 1], until: '2026-12-31' }, 'Europe/Paris', '2026-12-31'), {
    pattern: { type: 'weekly', interval: 2, daysOfWeek: ['monday', 'thursday'], firstDayOfWeek: 'monday' },
    range: { type: 'endDate', startDate: MONDAY, endDate: '2026-12-31', recurrenceTimeZone: 'Europe/Paris' },
  });
  assert.deepEqual(graphRecurrence('2026-12-08', { frequency: 'monthly', until: '2027-02-28' }, 'Europe/Paris').pattern, {
    type: 'relativeMonthly',
    interval: 1,
    daysOfWeek: ['tuesday'],
    index: 'second',
  });
});
