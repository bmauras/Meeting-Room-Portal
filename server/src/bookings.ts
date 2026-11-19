import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AuditLog } from './audit.js';
import type { SessionUser } from './authz.js';
import { GraphError, type GraphClient } from './graph.js';
import { overlaps, type RoomService } from './rooms.js';
import { normalizeAttendees, sanitizeSubject, validateSlot, validateVehicleSlot, type BookingRules } from './rules.js';
import type { BookingRecord, BookingStore } from './store.js';
import { formatLongDate, nowLocal } from './time.js';

export class BookingError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type BookingStatus = 'pending' | 'confirmed' | 'declined' | 'cancelled';

export type ResourceKind = 'room' | 'vehicle';

export interface BookingView {
  id: string;
  kind: ResourceKind;
  roomEmail: string;
  roomName: string;
  start: string;
  end: string;
  subject: string;
  attendees: string[];
  status: BookingStatus;
  joinUrl: string | null;
}

const bookingInput = z.object({
  kind: z.enum(['room', 'vehicle']).default('room'),
  roomEmail: z.string().max(320),
  start: z.string().max(16),
  end: z.string().max(16),
  subject: z.string().max(500),
  attendees: z.array(z.string().max(320)).max(50).default([]),
});

interface GraphEvent {
  id: string;
  isCancelled?: boolean;
  attendees?: { type: string; emailAddress: { address: string }; status?: { response?: string } }[];
  onlineMeeting?: { joinUrl?: string } | null;
  isOnlineMeeting?: boolean;
  onlineMeetingProvider?: string;
  body?: { contentType?: string; content?: string };
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function teamsBlock(joinUrl: string): string {
  return (
    `<p><b>Réunion Microsoft Teams</b><br>` +
    `<a href="${escapeHtml(joinUrl)}">Rejoindre la réunion</a></p>`
  );
}

export interface MeetingDetails {
  roomName: string;
  /** « mardi 1 décembre 2026, 14:15 – 15:15 » */
  when: string;
  subject: string;
  joinUrl: string | null;
}

/**
 * Corps de la réunion, seul message envoyé, identique pour tous les invités (réservant compris) :
 * les informations de la réunion et le lien Teams, sans lien de gestion.
 */
export function invitationBody(m: MeetingDetails): string {
  return (
    `<p>Bonjour,</p>` +
    `<p>Vous avez été invité(e) à participer à une réunion.</p>` +
    `<p><b>Quand :</b> ${escapeHtml(m.when)}<br>` +
    `<b>Salle :</b> ${escapeHtml(m.roomName)}<br>` +
    `<b>Objet :</b> ${escapeHtml(m.subject)}</p>` +
    // Avant le bloc Teams : Exchange ajoute le sien à la suite du texte, le portail n'a pas la main après.
    `<p>Bonne journée et à bientôt !</p>` +
    (m.joinUrl ? teamsBlock(m.joinUrl) : '')
  );
}

/**
 * Objet de la réunion : préfixe configuré (ex. « [VOLKSWIND] »), à défaut « [Réservation de salle – <partenaire>] ».
 * Le préfixe signale en interne une réunion créée par un partenaire via le portail.
 */
export function meetingSubject(subject: string, partnerDisplayName: string, prefix?: string): string {
  return `${prefix?.trim() || `[Réservation de salle – ${partnerDisplayName}]`} ${subject}`;
}

export interface VehicleDetails {
  vehicleName: string;
  /** « mercredi 25 novembre 2026, 08:00 » */
  departure: string;
  return: string;
  /** Motif ou destination ; vide si non renseigné. */
  reason: string;
}

/** Corps de la réservation d'un véhicule, reçue par le seul réservant : pas de réunion Teams. */
export function vehicleBookingBody(v: VehicleDetails): string {
  return (
    `<p>Bonjour,</p>` +
    `<p>Votre réservation de véhicule est enregistrée.</p>` +
    `<p><b>Véhicule :</b> ${escapeHtml(v.vehicleName)}<br>` +
    `<b>Départ :</b> ${escapeHtml(v.departure)}<br>` +
    `<b>Retour :</b> ${escapeHtml(v.return)}` +
    (v.reason ? `<br><b>Motif :</b> ${escapeHtml(v.reason)}` : '') +
    `</p>` +
    `<p>Bonne journée et à bientôt !</p>`
  );
}

/** Objet de la réservation d'un véhicule : « Véhicule <nom> – <motif> », avec le même préfixe que les réunions. */
export function vehicleSubject(vehicleName: string, reason: string, partnerDisplayName: string, prefix?: string): string {
  return meetingSubject(`Véhicule ${vehicleName}${reason ? ` – ${reason}` : ''}`, partnerDisplayName, prefix);
}

/** « mercredi 25 novembre 2026, 08:00 » à partir de 'YYYY-MM-DDTHH:mm'. */
function formatDateTime(value: string): string {
  return `${formatLongDate(value.slice(0, 10))}, ${value.slice(11)}`;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface BookingServiceDeps {
  graph: GraphClient;
  rooms: RoomService;
  store: BookingStore;
  audit: AuditLog;
  rules: BookingRules;
  organizer: string;
  partnerDisplayName: string;
  /** Préfixe de l'objet des réunions ; vide = « [Réservation de salle – <partenaire>] ». */
  subjectPrefix?: string;
  publicBaseUrl: string;
  maxActivePerUser: number;
}

export class BookingService {
  constructor(private readonly deps: BookingServiceDeps) {}

  private get eventsPath(): string {
    return `/users/${encodeURIComponent(this.deps.organizer)}/events`;
  }

  /**
   * Exchange n'ajoute une réunion Teams aux événements que si la boîte organisatrice l'autorise
   * (allowedOnlineMeetingProviders) : sinon isOnlineMeeting est ignoré sans erreur.
   */
  async checkOrganizerOnlineMeetings(): Promise<void> {
    try {
      const calendar = await this.deps.graph.request<{ allowedOnlineMeetingProviders?: string[]; defaultOnlineMeetingProvider?: string }>(
        'GET',
        `/users/${encodeURIComponent(this.deps.organizer)}/calendar?$select=allowedOnlineMeetingProviders,defaultOnlineMeetingProvider`,
      );
      const allowed = calendar.allowedOnlineMeetingProviders ?? [];
      const entry = { type: 'organizer_calendar', organizer: this.deps.organizer, allowedOnlineMeetingProviders: allowed, defaultOnlineMeetingProvider: calendar.defaultOnlineMeetingProvider ?? null };
      if (allowed.includes('teamsForBusiness')) console.log(JSON.stringify(entry));
      else console.warn(JSON.stringify({ ...entry, warning: 'Teams non disponible pour la boîte organisatrice : les réservations seront créées sans lien Teams.' }));
    } catch (err) {
      console.warn(JSON.stringify({ type: 'organizer_calendar_check_failed', message: (err as Error).message }));
    }
  }

  async create(user: SessionUser, body: unknown, ip: string): Promise<BookingView> {
    const { rules, rooms, store, graph, audit } = this.deps;
    const parsed = bookingInput.safeParse(body);
    if (!parsed.success) throw new BookingError(400, 'Requête invalide.');
    const input = parsed.data;
    if (input.kind === 'vehicle') return this.createVehicle(user, input, ip);

    const now = nowLocal(rules.timeZone);
    const slotError = validateSlot(input.start, input.end, rules, now);
    if (slotError) throw new BookingError(400, slotError);

    const subject = sanitizeSubject(input.subject);
    if (!subject.ok) throw new BookingError(400, subject.error);

    const attendees = normalizeAttendees(input.attendees, rules, user.email);
    if (!attendees.ok) throw new BookingError(400, attendees.error);

    const room = await rooms.getRoom(input.roomEmail);
    if (!room) throw new BookingError(400, 'Salle inconnue.');

    const upcoming = await store.listUpcoming(user.oid, now);
    if (upcoming.length >= this.deps.maxActivePerUser) {
      throw new BookingError(409, `Vous avez atteint le maximum de ${this.deps.maxActivePerUser} réservations à venir.`);
    }

    const busy = (await rooms.getBusySlots([room.email], input.start, input.end)).get(room.email);
    if (busy === null || busy === undefined) throw new BookingError(503, "La disponibilité de cette salle n'a pas pu être vérifiée.");
    if (overlaps(busy, input.start, input.end)) throw new BookingError(409, "Ce créneau n'est plus disponible.");
    // Créneau retenu dès maintenant : une demande concurrente sur le même créneau est refusée
    // sans attendre la création de la réunion (plusieurs secondes).
    if (!rooms.tryHold(room.email, input.start, input.end)) {
      throw new BookingError(409, 'Ce créneau vient d’être réservé par quelqu’un d’autre.');
    }
    let reserved = false;
    try {
      return await this.createEvent(user, input, subject.value, attendees.value, room, ip).then((view) => {
        reserved = true;
        return view;
      });
    } finally {
      if (!reserved) rooms.releaseHold(room.email, input.start, input.end);
    }
  }

  /**
   * Réservation d'un véhicule : plusieurs jours possibles, sans participants ni réunion Teams. Le
   * réservant est le seul invité ; le véhicule, en ressource, accepte ou refuse selon ses règles.
   */
  private async createVehicle(user: SessionUser, input: z.infer<typeof bookingInput>, ip: string): Promise<BookingView> {
    const { rules, rooms, store, graph, audit } = this.deps;
    const now = nowLocal(rules.timeZone);
    const slotError = validateVehicleSlot(input.start, input.end, rules, now);
    if (slotError) throw new BookingError(400, slotError);
    if (input.attendees.some((a) => a.trim())) throw new BookingError(400, 'Une réservation de véhicule ne comporte pas de participants.');

    // Motif facultatif ; s'il est saisi, mêmes règles que l'objet d'une réunion.
    let reason = '';
    if (input.subject.trim()) {
      const sanitized = sanitizeSubject(input.subject);
      if (!sanitized.ok) throw new BookingError(400, sanitized.error.replace(/l'objet/i, 'le motif').replace(/^le motif/, 'Le motif'));
      reason = sanitized.value;
    }

    const vehicle = rooms.getVehicle(input.roomEmail);
    if (!vehicle) throw new BookingError(400, 'Véhicule inconnu.');

    const upcoming = await store.listUpcoming(user.oid, now);
    if (upcoming.length >= this.deps.maxActivePerUser) {
      throw new BookingError(409, `Vous avez atteint le maximum de ${this.deps.maxActivePerUser} réservations à venir.`);
    }

    const busy = (await rooms.getBusySlots([vehicle.email], input.start, input.end)).get(vehicle.email);
    if (busy === null || busy === undefined) throw new BookingError(503, "La disponibilité de ce véhicule n'a pas pu être vérifiée.");
    if (overlaps(busy, input.start, input.end)) throw new BookingError(409, "Ce véhicule n'est pas disponible sur toute cette période.");
    if (!rooms.tryHold(vehicle.email, input.start, input.end)) {
      throw new BookingError(409, 'Ce véhicule vient d’être réservé par quelqu’un d’autre.');
    }

    const id = randomUUID();
    let event: GraphEvent;
    try {
      event = await graph.request<GraphEvent>('POST', this.eventsPath, {
        body: {
          subject: vehicleSubject(vehicle.name, reason, this.deps.partnerDisplayName, this.deps.subjectPrefix),
          body: {
            contentType: 'html',
            content: vehicleBookingBody({ vehicleName: vehicle.name, departure: formatDateTime(input.start), return: formatDateTime(input.end), reason }),
          },
          start: { dateTime: `${input.start}:00`, timeZone: rules.timeZone },
          end: { dateTime: `${input.end}:00`, timeZone: rules.timeZone },
          location: { displayName: vehicle.name, locationEmailAddress: vehicle.email },
          attendees: [
            { type: 'resource', emailAddress: { address: vehicle.email, name: vehicle.name } },
            { type: 'required', emailAddress: { address: user.email, name: user.name } },
          ],
          isOnlineMeeting: false,
          allowNewTimeProposals: false,
          responseRequested: false,
          transactionId: id,
        },
      });
    } catch (err) {
      rooms.releaseHold(vehicle.email, input.start, input.end);
      throw err;
    }

    const record: BookingRecord = {
      partitionKey: user.oid,
      rowKey: id,
      kind: 'vehicle',
      eventId: event.id,
      roomEmail: vehicle.email,
      roomName: vehicle.name,
      start: input.start,
      end: input.end,
      subject: reason,
      bookerEmail: user.email,
      attendees: '[]',
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    try {
      await store.create(record);
    } catch (err) {
      // Pas d'événement orphelin : sans trace en base, l'utilisateur ne pourrait pas l'annuler.
      await graph
        .request('POST', `${this.eventsPath}/${encodeURIComponent(event.id)}/cancel`, { body: { comment: 'Réservation annulée (erreur technique).' } })
        .catch(() => undefined);
      rooms.releaseHold(vehicle.email, input.start, input.end);
      throw err;
    }

    rooms.recordBooking(vehicle.email, input.start, input.end);
    await audit.write({
      action: 'booking.create',
      outcome: 'success',
      userOid: user.oid,
      userEmail: user.email,
      homeTenantId: user.homeTenantId,
      ip,
      details: { bookingId: id, kind: 'vehicle', vehicle: vehicle.email, start: input.start, end: input.end },
    });
    return toView(record, 'pending', null);
  }

  private async createEvent(
    user: SessionUser,
    input: z.infer<typeof bookingInput>,
    subjectText: string,
    attendeeList: string[],
    room: { email: string; name: string },
    ip: string,
  ): Promise<BookingView> {
    const { rules, rooms, store, graph, audit } = this.deps;
    const subject = { value: subjectText };
    const attendees = { value: attendeeList };
    const id = randomUUID();
    const when = `${formatLongDate(input.start.slice(0, 10))}, ${input.start.slice(11)} – ${input.end.slice(11)}`;
    const details: MeetingDetails = { roomName: room.name, when, subject: subject.value, joinUrl: null };

    // 1. Événement créé SANS participants : aucune invitation ne part encore, Exchange crée la
    //    réunion Teams. La salle sera ajoutée en ressource : c'est son Calendar Attendant qui
    //    accepte ou refuse, selon ses propres règles.
    const event = await graph.request<GraphEvent>('POST', this.eventsPath, {
      body: {
        subject: meetingSubject(subject.value, this.deps.partnerDisplayName, this.deps.subjectPrefix),
        body: { contentType: 'html', content: invitationBody(details) },
        start: { dateTime: `${input.start}:00`, timeZone: rules.timeZone },
        end: { dateTime: `${input.end}:00`, timeZone: rules.timeZone },
        location: { displayName: room.name, locationEmailAddress: room.email, locationType: 'conferenceRoom' },
        isOnlineMeeting: true,
        onlineMeetingProvider: 'teamsForBusiness',
        allowNewTimeProposals: false,
        responseRequested: true,
        transactionId: id,
      },
    });
    const eventPath = `${this.eventsPath}/${encodeURIComponent(event.id)}`;

    // 2. Lien Teams dans le corps (si Exchange ne l'y a pas déjà mis), puis 3. ajout des
    //    participants : les invitations partent une seule fois, avec le lien de la réunion.
    let joinUrl: string | null;
    try {
      const created = await this.withOnlineMeeting(eventPath, event);
      joinUrl = created.onlineMeeting?.joinUrl ?? null;
      const patch: Record<string, unknown> = {
        attendees: [
          { type: 'resource', emailAddress: { address: room.email, name: room.name } },
          { type: 'required', emailAddress: { address: user.email, name: user.name } },
          ...attendees.value.map((address) => ({ type: 'required', emailAddress: { address } })),
        ],
      };
      if (joinUrl && !(created.body?.content ?? '').includes(joinUrl.split('?')[0]!)) {
        patch.body = { contentType: 'html', content: invitationBody({ ...details, joinUrl }) };
      }
      if (!joinUrl) {
        console.warn(
          JSON.stringify({
            type: 'teams_link_missing',
            bookingId: id,
            isOnlineMeeting: created.isOnlineMeeting ?? null,
            onlineMeetingProvider: created.onlineMeetingProvider ?? null,
          }),
        );
      }
      await graph.request('PATCH', eventPath, { body: patch });
    } catch (err) {
      // Aucun participant n'a encore été invité : suppression silencieuse.
      await graph.request('DELETE', eventPath).catch(() => undefined);
      throw err;
    }

    const record: BookingRecord = {
      partitionKey: user.oid,
      rowKey: id,
      kind: 'room',
      eventId: event.id,
      roomEmail: room.email,
      roomName: room.name,
      start: input.start,
      end: input.end,
      subject: subject.value,
      bookerEmail: user.email,
      attendees: JSON.stringify(attendees.value),
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    try {
      await store.create(record);
    } catch (err) {
      // Pas d'événement orphelin : sans trace en base, l'utilisateur ne pourrait pas l'annuler.
      await graph.request('POST', `${this.eventsPath}/${encodeURIComponent(event.id)}/cancel`, { body: { comment: 'Réservation annulée (erreur technique).' } }).catch(() => undefined);
      throw err;
    }

    rooms.recordBooking(room.email, input.start, input.end);
    await audit.write({
      action: 'booking.create',
      outcome: 'success',
      userOid: user.oid,
      userEmail: user.email,
      homeTenantId: user.homeTenantId,
      ip,
      // Adresses invitées conservées : le portail envoie des invitations depuis notre domaine.
      details: { bookingId: id, room: room.email, start: input.start, end: input.end, attendees: attendees.value },
    });

    return toView(record, 'pending', joinUrl);
  }

  /** La réunion Teams est parfois rattachée à l'événement quelques instants après sa création. */
  private async withOnlineMeeting(eventPath: string, event: GraphEvent): Promise<GraphEvent> {
    let current = event;
    for (let attempt = 0; !current.onlineMeeting?.joinUrl && attempt < 5; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      current = await this.deps.graph.request<GraphEvent>('GET', `${eventPath}?$select=body,onlineMeeting,isOnlineMeeting,onlineMeetingProvider`);
    }
    return current;
  }

  async listUpcoming(user: SessionUser): Promise<BookingView[]> {
    const { store, graph, rules, rooms } = this.deps;
    const [stored, currentRooms] = await Promise.all([store.listUpcoming(user.oid, nowLocal(rules.timeZone)), rooms.listRooms().catch(() => [])]);
    // Nom actuel de la salle ou du véhicule (renommé depuis la réservation), à défaut celui enregistré.
    const names = new Map([...currentRooms, ...rooms.listVehicles()].map((r) => [r.email, r.name]));
    const records = stored.map((r) => ({ ...r, roomName: names.get(r.roomEmail) ?? r.roomName }));
    return Promise.all(
      records.map(async (record) => {
        try {
          const event = await graph.request<GraphEvent>(
            'GET',
            `${this.eventsPath}/${encodeURIComponent(record.eventId)}?$select=isCancelled,attendees,onlineMeeting`,
          );
          return toView(record, statusOf(event, record.roomEmail), event.onlineMeeting?.joinUrl ?? null);
        } catch (err) {
          if (err instanceof GraphError && err.status === 404) {
            await store.markCancelled(user.oid, record.rowKey);
            return toView(record, 'cancelled', null);
          }
          throw err;
        }
      }),
    );
  }

  async cancel(user: SessionUser, id: string, ip: string): Promise<void> {
    const { store, graph, rooms, audit } = this.deps;
    // La recherche se fait dans la partition de l'utilisateur : impossible d'annuler la réservation d'un autre.
    const record = ID.test(id) ? await store.get(user.oid, id) : undefined;
    if (!record || record.status !== 'active') {
      await audit.write({ action: 'booking.cancel', outcome: 'denied', userOid: user.oid, userEmail: user.email, homeTenantId: user.homeTenantId, ip, details: { bookingId: id.slice(0, 64) } });
      throw new BookingError(404, 'Réservation introuvable.');
    }

    try {
      await graph.request('POST', `${this.eventsPath}/${encodeURIComponent(record.eventId)}/cancel`, {
        body: {
          comment:
            record.kind === 'vehicle'
              ? `Réservation du véhicule annulée par ${user.name} via le portail de réservation.`
              : `Réunion annulée par ${user.name} via le portail de réservation.`,
        },
      });
    } catch (err) {
      if (!(err instanceof GraphError && err.status === 404)) throw err;
    }
    await store.markCancelled(user.oid, id);
    rooms.recordCancellation(record.roomEmail, record.start, record.end);
    await audit.write({
      action: 'booking.cancel',
      outcome: 'success',
      userOid: user.oid,
      userEmail: user.email,
      homeTenantId: user.homeTenantId,
      ip,
      details: { bookingId: id, room: record.roomEmail, start: record.start },
    });
  }
}

function statusOf(event: GraphEvent, roomEmail: string): BookingStatus {
  if (event.isCancelled) return 'cancelled';
  const response = event.attendees?.find((a) => a.emailAddress.address.toLowerCase() === roomEmail)?.status?.response;
  if (response === 'accepted') return 'confirmed';
  if (response === 'declined') return 'declined';
  return 'pending';
}

function toView(record: BookingRecord, status: BookingStatus, joinUrl: string | null): BookingView {
  return {
    id: record.rowKey,
    // Réservations antérieures aux véhicules : sans type, ce sont des salles.
    kind: record.kind ?? 'room',
    roomEmail: record.roomEmail,
    roomName: record.roomName,
    start: record.start,
    end: record.end,
    subject: record.subject,
    attendees: JSON.parse(record.attendees) as string[],
    status,
    joinUrl,
  };
}
