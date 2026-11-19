import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invitationBody, meetingSubject, vehicleBookingBody, vehicleSubject, type MeetingDetails } from './bookings.js';

const details: MeetingDetails = {
  roomName: 'Boavista',
  when: 'mardi 1 décembre 2026, 14:15 – 15:15',
  subject: 'Test 3',
  joinUrl: 'https://teams.microsoft.com/l/meetup-join/abc',
};

test('invitation : texte, date, salle, objet et lien Teams, sans lien du portail', () => {
  const html = invitationBody(details);
  assert.match(html, /<p>Bonjour,<\/p><p>Vous avez été invité\(e\) à participer à une réunion\.<\/p>/);
  assert.match(html, /Quand :<\/b> mardi 1 décembre 2026, 14:15 – 15:15/);
  assert.match(html, /Salle :<\/b> Boavista/);
  assert.match(html, /Objet :<\/b> Test 3/);
  assert.match(html, /Rejoindre la réunion/);
  assert.doesNotMatch(html, /portail/i);
});

test('invitation sans réunion Teams : pas de bloc Teams', () => {
  assert.doesNotMatch(invitationBody({ ...details, joinUrl: null }), /Teams/);
});

test('invitation : objet saisi échappé', () => {
  const html = invitationBody({ ...details, subject: 'A & B <i>' });
  assert.match(html, /A &amp; B &lt;i&gt;/);
});

test('invitation : formule de fin avant le bloc Teams', () => {
  const html = invitationBody(details);
  assert.match(html, /Objet :<\/b> Test 3<\/p><p>Bonne journée et à bientôt !<\/p><p><b>Réunion Microsoft Teams/);
});

test('objet : préfixe configuré, à défaut le préfixe partenaire', () => {
  assert.equal(meetingSubject('Test 3', 'URBASOLAR', '[VOLKSWIND]'), '[VOLKSWIND] Test 3');
  assert.equal(meetingSubject('Test 3', 'URBASOLAR', '  '), '[Réservation de salle – URBASOLAR] Test 3');
  assert.equal(meetingSubject('Test 3', 'URBASOLAR'), '[Réservation de salle – URBASOLAR] Test 3');
});

test('véhicule : réservation sans Teams, motif facultatif', () => {
  const html = vehicleBookingBody({ vehicleName: 'Clio', departure: 'mercredi 25 novembre 2026, 08:00', return: 'jeudi 26 novembre 2026, 17:00', reason: 'Nîmes' });
  assert.match(html, /Votre réservation de véhicule est enregistrée/);
  assert.match(html, /Départ :<\/b> mercredi 25 novembre 2026, 08:00<br><b>Retour :<\/b> jeudi 26 novembre 2026, 17:00<br><b>Motif :<\/b> Nîmes/);
  assert.match(html, /Bonne journée et à bientôt !/);
  assert.doesNotMatch(html, /Teams/);
  assert.doesNotMatch(vehicleBookingBody({ vehicleName: 'Clio', departure: 'a', return: 'b', reason: '' }), /Motif/);
});

test('véhicule : objet', () => {
  assert.equal(vehicleSubject('Clio', 'Nîmes', 'URBASOLAR', '[VOLKSWIND]'), '[VOLKSWIND] Véhicule Clio – Nîmes');
  assert.equal(vehicleSubject('Clio', '', 'URBASOLAR', '[VOLKSWIND]'), '[VOLKSWIND] Véhicule Clio');
});
