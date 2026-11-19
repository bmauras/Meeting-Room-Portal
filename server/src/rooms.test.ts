import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphError, type GraphClient } from './graph.js';
import { RoomService, roomExclusion, roomNameShortener } from './rooms.js';

const room = 'room1@contoso.com';

/** Faux Graph : le calendrier de la salle n'a pas encore traité les changements faits via le portail. */
function fakeGraph(items: { start: string; end: string }[]): GraphClient {
  return {
    request: async () => ({
      value: [
        {
          scheduleId: room,
          scheduleItems: items.map((i) => ({
            status: 'busy',
            start: { dateTime: `${i.start}:00.0000000`, timeZone: 'Europe/Paris' },
            end: { dateTime: `${i.end}:00.0000000`, timeZone: 'Europe/Paris' },
          })),
        },
      ],
    }),
    getAll: async () => [],
  } as unknown as GraphClient;
}

test('une réservation récente apparaît avant son traitement par la salle', async () => {
  const rooms = new RoomService(fakeGraph([]), 'org@contoso.com', 'Europe/Paris');
  rooms.recordBooking(room, '2026-11-05T09:00', '2026-11-05T10:00');
  const busy = (await rooms.getBusySlots([room], '2026-11-05T08:00', '2026-11-05T19:00')).get(room);
  assert.deepEqual(busy, [{ start: '2026-11-05T09:00', end: '2026-11-05T10:00' }]);
  // Hors de la plage demandée : ignorée.
  const other = (await rooms.getBusySlots([room], '2026-11-06T08:00', '2026-11-06T19:00')).get(room);
  assert.deepEqual(other, []);
});

test('demandes simultanées sur le même créneau : une seule obtient la salle', () => {
  const rooms = new RoomService(fakeGraph([]), 'org@contoso.com', 'Europe/Paris');
  assert.equal(rooms.tryHold(room, '2026-11-05T09:00', '2026-11-05T10:00'), true);
  assert.equal(rooms.tryHold(room, '2026-11-05T09:30', '2026-11-05T10:30'), false, 'chevauchement');
  assert.equal(rooms.tryHold(room, '2026-11-05T10:00', '2026-11-05T11:00'), true, 'créneau contigu');
  assert.equal(rooms.tryHold('autre@contoso.com', '2026-11-05T09:00', '2026-11-05T10:00'), true, 'autre salle');
  // Échec de la première réservation : le créneau est libéré.
  rooms.releaseHold(room, '2026-11-05T09:00', '2026-11-05T10:00');
  assert.equal(rooms.tryHold(room, '2026-11-05T09:00', '2026-11-05T09:30'), true);
});

test('pas de doublon une fois la réservation traitée par la salle', async () => {
  const rooms = new RoomService(fakeGraph([{ start: '2026-11-05T09:00', end: '2026-11-05T10:00' }]), 'org@contoso.com', 'Europe/Paris');
  rooms.recordBooking(room, '2026-11-05T09:00', '2026-11-05T10:00');
  const busy = (await rooms.getBusySlots([room], '2026-11-05T08:00', '2026-11-05T19:00')).get(room);
  assert.equal(busy?.length, 1);
});

function placesGraph(places: { emailAddress: string; displayName: string; building?: string }[], fail = false): GraphClient {
  return {
    request: async () => ({ value: [] }),
    getAll: async (path: string) => {
      if (fail) throw new Error('Places indisponible');
      return path.startsWith('/places/microsoft.graph.room?') ? places : [];
    },
  } as unknown as GraphClient;
}

test('annuaire synchronisé : il fait foi, Places enrichit', async () => {
  const graph = placesGraph([
    { emailAddress: 'a@contoso.com', displayName: 'A (Places)', building: 'Siège' },
    { emailAddress: 'supprimee@contoso.com', displayName: 'Supprimée dans Exchange' },
  ]);
  const rooms = new RoomService(graph, 'org@contoso.com', 'Europe/Paris');
  rooms.setDirectory(
    [
      { email: 'a@contoso.com', name: 'Salle A', capacity: 6 },
      { email: 'nouvelle@contoso.com', name: 'Nouvelle salle', capacity: 4 },
    ],
    Date.now(),
  );
  const list = await rooms.listRooms();
  assert.deepEqual(
    list.map((r) => [r.email, r.name, r.building]),
    [
      ['nouvelle@contoso.com', 'Nouvelle salle', null],
      ['a@contoso.com', 'Salle A', 'Siège'],
    ],
  );
});

test('salle modifiée dans Exchange : les valeurs récentes priment sur Places, en retard', async () => {
  const graph = placesGraph([
    { emailAddress: 'a@contoso.com', displayName: 'Ancien nom', building: 'Siège', capacity: 4, floorLabel: '1', videoDeviceName: 'Surface Hub' } as never,
  ]);
  const rooms = new RoomService(graph, 'org@contoso.com', 'Europe/Paris');
  // Renommée, capacité passée à 10, déménagée au 3e étage ; équipements non transmis (Get-Place indisponible).
  rooms.setDirectory([{ email: 'a@contoso.com', name: 'Nouveau nom', capacity: 10, floor: '3' }], Date.now());
  const [room] = await rooms.listRooms();
  assert.deepEqual(
    { name: room?.name, capacity: room?.capacity, floor: room?.floor, building: room?.building, hasVideo: room?.hasVideo },
    { name: 'Nouveau nom', capacity: 10, floor: '3', building: 'Siège', hasVideo: true },
  );

  // Synchronisation suivante : visio retirée dans Exchange.
  rooms.setDirectory([{ email: 'a@contoso.com', name: 'Nouveau nom', capacity: 10, floor: '3', hasVideo: false }], Date.now());
  assert.equal((await rooms.listRooms())[0]?.hasVideo, false);
});

test('annuaire ancien : Places, complété par l’annuaire', async () => {
  const rooms = new RoomService(placesGraph([{ emailAddress: 'a@contoso.com', displayName: 'A' }]), 'org@contoso.com', 'Europe/Paris');
  rooms.setDirectory([{ email: 'b@contoso.com', name: 'B' }], Date.now() - 3 * 60 * 60 * 1000);
  assert.deepEqual((await rooms.listRooms()).map((r) => r.email), ['a@contoso.com', 'b@contoso.com']);
});

test('Places indisponible : l’annuaire suffit', async () => {
  const rooms = new RoomService(placesGraph([], true), 'org@contoso.com', 'Europe/Paris');
  rooms.setDirectory([{ email: 'a@contoso.com', name: 'A' }], Date.now());
  assert.deepEqual((await rooms.listRooms()).map((r) => r.email), ['a@contoso.com']);
});

test('une annulation récente libère le créneau avant son traitement par la salle', async () => {
  const graph = fakeGraph([
    { start: '2026-11-05T09:00', end: '2026-11-05T10:00' },
    { start: '2026-11-05T14:00', end: '2026-11-05T15:00' },
  ]);
  const rooms = new RoomService(graph, 'org@contoso.com', 'Europe/Paris');
  rooms.recordCancellation(room, '2026-11-05T09:00', '2026-11-05T10:00');
  const busy = (await rooms.getBusySlots([room], '2026-11-05T08:00', '2026-11-05T19:00')).get(room);
  assert.deepEqual(busy, [{ start: '2026-11-05T14:00', end: '2026-11-05T15:00' }]);
});

test('salles exclues : adresses exactes et motifs, ni listées ni réservables', async () => {
  const graph = placesGraph([
    { emailAddress: 'A@contoso.com', displayName: 'A' },
    { emailAddress: 'direction@contoso.com', displayName: 'Direction' },
    { emailAddress: 'salle1-labo@contoso.com', displayName: 'Labo 1' },
    { emailAddress: 'b@site-b.contoso.com', displayName: 'Site B' },
  ]);
  const rooms = new RoomService(graph, 'org@contoso.com', 'Europe/Paris', [], ['Direction@contoso.com', '*-labo@contoso.com', '*@site-b.contoso.com']);
  assert.deepEqual((await rooms.listRooms()).map((r) => r.email), ['a@contoso.com']);
  assert.equal(await rooms.getRoom('direction@contoso.com'), undefined);
});

test('exclusion : le point d’un motif n’est pas un joker', () => {
  const excluded = roomExclusion(['*@site.contoso.com']);
  assert.equal(excluded('x@site.contoso.com'), true);
  assert.equal(excluded('x@siteXcontoso.com'), false);
});

/** Faux Graph : getSchedule échoue pour les lots qui contiennent une salle « lente ». */
function scheduleGraph(slow: Set<string>): GraphClient {
  return {
    request: async (_m: string, _p: string, opts: { body: { schedules: string[] } }) => {
      if (opts.body.schedules.some((s) => slow.has(s))) throw new GraphError(504, 'timeout', 'no response');
      return { value: opts.body.schedules.map((s) => ({ scheduleId: s, scheduleItems: [] })) };
    },
    getAll: async () => [],
  } as unknown as GraphClient;
}

test('un lot getSchedule en échec : ses salles en disponibilité inconnue, les autres affichées', async () => {
  const emails = Array.from({ length: 25 }, (_, i) => `r${i}@contoso.com`);
  const rooms = new RoomService(scheduleGraph(new Set(['r3@contoso.com'])), 'org@contoso.com', 'Europe/Paris');
  const busy = await rooms.getBusySlots(emails, '2026-11-05T08:00', '2026-11-05T19:00');
  assert.equal(busy.get('r3@contoso.com'), null);
  assert.equal(busy.get('r0@contoso.com'), null, 'même lot que la salle lente');
  assert.deepEqual(busy.get('r10@contoso.com'), []);
  assert.deepEqual(busy.get('r24@contoso.com'), []);
});

test('tous les lots getSchedule en échec : erreur Graph remontée', async () => {
  const rooms = new RoomService(scheduleGraph(new Set(['r0@contoso.com'])), 'org@contoso.com', 'Europe/Paris');
  await assert.rejects(rooms.getBusySlots(['r0@contoso.com'], '2026-11-05T08:00', '2026-11-05T19:00'), GraphError);
});

test('liste des salles expirée : servie aussitôt, rechargée en arrière-plan', async (t) => {
  let calls = 0;
  let release!: () => void;
  const graph = {
    request: async () => ({ value: [] }),
    getAll: async (path: string) => {
      if (!path.startsWith('/places/microsoft.graph.room?')) return [];
      calls++;
      if (calls > 1) await new Promise<void>((r) => (release = r)); // rechargement lent
      return [{ emailAddress: `v${calls}@contoso.com`, displayName: `V${calls}` }];
    },
  } as unknown as GraphClient;
  const rooms = new RoomService(graph, 'org@contoso.com', 'Europe/Paris');
  assert.deepEqual((await rooms.listRooms()).map((r) => r.email), ['v1@contoso.com']);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60 * 60 * 1000 });
  assert.deepEqual((await rooms.listRooms()).map((r) => r.email), ['v1@contoso.com'], 'ancienne liste, sans attendre Places');
  release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual((await rooms.listRooms()).map((r) => r.email), ['v2@contoso.com'], 'nouvelle liste une fois rechargée');
});

test('planning : demandes simultanées sur la même date = un seul appel Graph', async () => {
  let calls = 0;
  const graph = {
    request: async (_m: string, _p: string, opts: { body: { schedules: string[] } }) => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return { value: opts.body.schedules.map((s) => ({ scheduleId: s, scheduleItems: [] })) };
    },
    getAll: async (path: string) => (path.startsWith('/places/microsoft.graph.room?') ? [{ emailAddress: 'a@contoso.com', displayName: 'A' }] : []),
  } as unknown as GraphClient;
  const rooms = new RoomService(graph, 'org@contoso.com', 'Europe/Paris');
  const results = await Promise.all([1, 2, 3].map(() => rooms.getDayAvailability('2026-11-05', '08:00', '19:00')));
  assert.equal(calls, 1);
  for (const r of results) assert.deepEqual(r.get('a@contoso.com'), []);
});

test('nom court : préfixe de la convention retiré, variantes de saisie tolérées', () => {
  const short = roomNameShortener('Meeting Room - ');
  assert.equal(short('Meeting Room - Lofoten'), 'Lofoten');
  assert.equal(short('meeting room – Huahine'), 'Huahine', 'casse et tiret long');
  assert.equal(short('Meeting Room-Elba'), 'Elba', 'sans espaces autour du tiret');
  assert.equal(short('Salle du conseil'), 'Salle du conseil', 'hors convention : inchangé');
  assert.equal(short('Meeting Room - '), 'Meeting Room - ', 'préfixe seul : inchangé');
  assert.equal(roomNameShortener('')('Meeting Room - Lofoten'), 'Meeting Room - Lofoten', 'sans préfixe configuré');
});

test('nom court : appliqué à la liste et au tri, salle trouvée par getRoom', async () => {
  const graph = placesGraph([
    { emailAddress: 'z@contoso.com', displayName: 'Meeting Room - Bora' },
    { emailAddress: 'a@contoso.com', displayName: 'Meeting Room - Zanzibar' },
    { emailAddress: 'c@contoso.com', displayName: 'Atelier' },
  ]);
  const rooms = new RoomService(graph, 'org@contoso.com', 'Europe/Paris', [], [], 'Meeting Room - ');
  assert.deepEqual((await rooms.listRooms()).map((r) => r.name), ['Atelier', 'Bora', 'Zanzibar']);
  assert.equal((await rooms.getRoom('a@contoso.com'))?.name, 'Zanzibar');
});

test('véhicules : boîtes équipement du préfixe uniquement, jamais parmi les salles', async () => {
  const rooms = new RoomService(placesGraph([{ emailAddress: 'salle@contoso.com', displayName: 'Salle' }]), 'org@contoso.com', 'Europe/Paris', [], [], '', 'vehicule.montpellier');
  rooms.setDirectory(
    [
      { email: 'salle@contoso.com', name: 'Salle', kind: 'room' },
      { email: 'vehicule.montpellier.clio@contoso.com', name: 'Clio', kind: 'vehicle' },
      { email: 'vehicule.montpellier.kangoo@contoso.com', name: 'Kangoo', kind: 'vehicle' },
      { email: 'vehicule.lyon.zoe@contoso.com', name: 'Zoé Lyon', kind: 'vehicle' },
      { email: 'projecteur@contoso.com', name: 'Projecteur', kind: 'vehicle' },
    ],
    Date.now(),
  );
  assert.deepEqual(rooms.listVehicles().map((v) => v.name), ['Clio', 'Kangoo']);
  assert.deepEqual((await rooms.listRooms()).map((r) => r.email), ['salle@contoso.com']);
  assert.equal(rooms.getVehicle('VEHICULE.MONTPELLIER.CLIO@contoso.com')?.name, 'Clio');
  assert.equal(rooms.getVehicle('vehicule.lyon.zoe@contoso.com'), undefined);
});

test('véhicules : aucun sans préfixe configuré', () => {
  const rooms = new RoomService(placesGraph([]), 'org@contoso.com', 'Europe/Paris');
  rooms.setDirectory([{ email: 'vehicule.montpellier.clio@contoso.com', name: 'Clio', kind: 'vehicle' }], Date.now());
  assert.deepEqual(rooms.listVehicles(), []);
});

test('véhicules : préfixe retiré du nom affiché, tri sur le nom court', () => {
  const rooms = new RoomService(placesGraph([]), 'org@contoso.com', 'Europe/Paris', [], [], '', 'vehicule.montpellier', 'Montpellier - ');
  rooms.setDirectory(
    [
      { email: 'vehicule.montpellier.zoe@contoso.com', name: 'Montpellier - Zoé', kind: 'vehicle' },
      { email: 'vehicule.montpellier.clio@contoso.com', name: 'montpellier – Clio', kind: 'vehicle' },
      { email: 'vehicule.montpellier.van@contoso.com', name: 'Utilitaire', kind: 'vehicle' },
    ],
    Date.now(),
  );
  assert.deepEqual(rooms.listVehicles().map((v) => v.name), ['Clio', 'Utilitaire', 'Zoé']);
  assert.equal(rooms.getVehicle('vehicule.montpellier.zoe@contoso.com')?.name, 'Zoé');
});
