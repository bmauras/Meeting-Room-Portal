import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAttendees, sanitizeSubject, validateSlot, validateVehicleSlot, type BookingRules } from './rules.js';
import { addDays, formatLongDate, nowLocal } from './time.js';

const rules: BookingRules = {
  timeZone: 'Europe/Paris',
  dayStart: '08:00',
  dayEnd: '19:00',
  slotMinutes: 15,
  maxDurationMinutes: 240,
  horizonDays: 30,
  allowWeekends: false,
  allowedAttendeeDomains: ['contoso.com', 'partner.com'],
};
// Lundi 2 novembre 2026, 10:00
const now = '2026-11-02T10:00';

test('créneau valide', () => {
  assert.equal(validateSlot('2026-11-03T09:00', '2026-11-03T10:30', rules, now), null);
});

test('créneaux refusés', () => {
  assert.match(validateSlot('2026-11-02T09:00', '2026-11-02T09:30', rules, now)!, /futur/);
  assert.match(validateSlot('2026-11-03T09:10', '2026-11-03T10:00', rules, now)!, /multiples/);
  assert.match(validateSlot('2026-11-03T10:00', '2026-11-03T09:00', rules, now)!, /après/);
  assert.match(validateSlot('2026-11-03T08:00', '2026-11-03T13:00', rules, now)!, /maximale/);
  assert.match(validateSlot('2026-11-03T07:00', '2026-11-03T08:00', rules, now)!, /réservables/);
  assert.match(validateSlot('2026-11-07T09:00', '2026-11-07T10:00', rules, now)!, /week-end/);
  assert.match(validateSlot('2026-12-15T09:00', '2026-12-15T10:00', rules, now)!, /jours/);
  assert.match(validateSlot('2026-11-03T09:00', '2026-11-04T10:00', rules, now)!, /même jour/);
  assert.match(validateSlot('2026-02-30T09:00', '2026-02-30T10:00', rules, now)!, /invalide/);
  assert.match(validateSlot('2026-11-03 09:00', '2026-11-03T10:00', rules, now)!, /Format/);
});

test('objet : nettoyage et rejet des liens', () => {
  assert.deepEqual(sanitizeSubject('  Revue   projet​ Q4 '), { ok: true, value: 'Revue projet Q4' });
  assert.equal(sanitizeSubject('Voir https://evil.example').ok, false);
  assert.equal(sanitizeSubject('www.evil.com').ok, false);
  assert.equal(sanitizeSubject('evil.com/login').ok, false);
  assert.equal(sanitizeSubject('<b>hi</b>').ok, false);
  assert.equal(sanitizeSubject('ab').ok, false);
  assert.equal(sanitizeSubject('x'.repeat(81)).ok, false);
});

test('participants : domaines autorisés uniquement', () => {
  assert.deepEqual(normalizeAttendees(['A@Contoso.com', 'a@contoso.com', ' ', 'me@partner.com'], rules, 'me@partner.com'), {
    ok: true,
    value: ['a@contoso.com'],
  });
  assert.equal(normalizeAttendees(['x@gmail.com'], rules, 'me@partner.com').ok, false);
  assert.equal(normalizeAttendees(['not-an-email'], rules, 'me@partner.com').ok, false);
});

test('participants : « * » accepte tout domaine, avec un maximum de 10', () => {
  const open = { ...rules, allowedAttendeeDomains: ['*'] };
  assert.deepEqual(normalizeAttendees(['x@gmail.com', 'y@other.org'], open, 'me@partner.com'), { ok: true, value: ['x@gmail.com', 'y@other.org'] });
  assert.equal(normalizeAttendees(['not-an-email'], open, 'me@partner.com').ok, false);
  const eleven = Array.from({ length: 11 }, (_, i) => `p${i}@example.com`);
  assert.equal(normalizeAttendees(eleven, open, 'me@partner.com').ok, false);
});

test('helpers de date', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(formatLongDate('2026-11-04'), 'mercredi 4 novembre 2026');
  assert.equal(nowLocal('Europe/Paris', new Date('2026-07-01T08:30:00Z')), '2026-07-01T10:30');
  assert.equal(nowLocal('Europe/Paris', new Date('2026-12-01T08:30:00Z')), '2026-12-01T09:30');
});

test('véhicule : plusieurs jours sans durée maximale, week-end traversé autorisé', () => {
  const now = '2026-11-02T09:00';
  // Lundi 9 → vendredi 13 : une semaine entière, au-delà de toute durée maximale des salles.
  assert.equal(validateVehicleSlot('2026-11-09T08:00', '2026-11-13T17:00', rules, now), null);
  // Vendredi → lundi suivant : le week-end est traversé.
  assert.equal(validateVehicleSlot('2026-11-13T14:00', '2026-11-16T10:00', rules, now), null);
  // Même journée.
  assert.equal(validateVehicleSlot('2026-11-09T08:00', '2026-11-09T12:00', rules, now), null);
});

test('véhicule : départ et retour un jour ouvré, dans les horaires', () => {
  const now = '2026-11-02T09:00';
  assert.match(validateVehicleSlot('2026-11-14T09:00', '2026-11-16T10:00', rules, now) ?? '', /jour ouvré/);
  assert.match(validateVehicleSlot('2026-11-13T09:00', '2026-11-15T10:00', rules, now) ?? '', /jour ouvré/);
  assert.match(validateVehicleSlot('2026-11-09T07:00', '2026-11-10T10:00', rules, now) ?? '', /départ/);
  assert.match(validateVehicleSlot('2026-11-09T09:00', '2026-11-10T20:00', rules, now) ?? '', /retour/);
  assert.match(validateVehicleSlot('2026-11-10T09:00', '2026-11-09T10:00', rules, now) ?? '', /après le départ/);
  assert.match(validateVehicleSlot('2026-11-02T08:00', '2026-11-03T10:00', rules, now) ?? '', /futur/);
  assert.match(validateVehicleSlot('2026-11-09T09:10', '2026-11-09T10:00', rules, now) ?? '', /multiples/);
});

test('véhicule : durée maximale et délai propres aux véhicules', () => {
  const now = '2026-11-02T09:00';
  const vehicleRules = { ...rules, vehicleMaxDurationDays: 14, vehicleHorizonDays: 180 };
  // 14 jours pile (lundi 9 09:00 → lundi 23 09:00) : accepté ; un quart d'heure de plus : refusé.
  assert.equal(validateVehicleSlot('2026-11-09T09:00', '2026-11-23T09:00', vehicleRules, now), null);
  assert.match(validateVehicleSlot('2026-11-09T09:00', '2026-11-23T09:15', vehicleRules, now) ?? '', /Durée maximale : 14 jours/);
  // Au-delà des 30 jours des salles, dans les 180 jours des véhicules.
  assert.equal(validateVehicleSlot('2027-03-01T08:00', '2027-03-02T17:00', vehicleRules, now), null);
  // Retour au-delà des 180 jours : refusé, comme le ferait le véhicule.
  assert.match(validateVehicleSlot('2027-04-27T08:00', '2027-05-03T17:00', vehicleRules, now) ?? '', /180 jours/);
  // Sans paramètre véhicule : délai des salles, pas de durée maximale.
  assert.match(validateVehicleSlot('2027-03-01T08:00', '2027-03-02T17:00', rules, now) ?? '', /30 jours/);
});
