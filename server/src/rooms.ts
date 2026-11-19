import type { GraphClient } from './graph.js';
import { addDays, graphToLocal } from './time.js';

export interface Room {
  email: string;
  name: string;
  capacity: number | null;
  building: string | null;
  floor: string | null;
  accessible: boolean;
  hasVideo: boolean;
  hasDisplay: boolean;
}

/** Plage occupée, en heure locale. Le sujet des réunions n'est jamais exposé. */
export interface BusySlot {
  start: string;
  end: string;
}

interface GraphRoom {
  emailAddress: string;
  displayName: string;
  capacity?: number | null;
  building?: string | null;
  floorLabel?: string | null;
  isWheelChairAccessible?: boolean;
  videoDeviceName?: string | null;
  displayDeviceName?: string | null;
  bookingType?: string;
}

interface GraphSchedule {
  scheduleId: string;
  scheduleItems?: { status: string; start: { dateTime: string; timeZone: string }; end: { dateTime: string; timeZone: string } }[];
  error?: { message?: string; responseCode?: string };
}

const ROOMS_TTL_MS = 60 * 60 * 1000;
// Liste expirée mais encore servie pendant son rechargement en arrière-plan ; au-delà, l'utilisateur attend.
const ROOMS_MAX_STALE_MS = 24 * 60 * 60 * 1000;
// Une liste vide est souvent transitoire (synchronisation Exchange → Places) : on la relit vite.
const EMPTY_ROOMS_TTL_MS = 2 * 60 * 1000;
const AVAILABILITY_TTL_MS = 30 * 1000;
// Petits lots interrogés en parallèle : une salle lente ne retient que son lot, et la durée totale
// reste celle du lot le plus lent.
const SCHEDULE_BATCH = 10;
const SCHEDULE_CONCURRENCY = 4;
const ROOM_LIST_CONCURRENCY = 4;
const BUSY_STATUSES = new Set(['busy', 'tentative', 'oof']);
// Largement au-delà du délai de traitement d'une salle (quelques secondes à une minute).
const RECENT_CHANGE_TTL_MS = 10 * 60 * 1000;

interface RecentChange {
  kind: 'booked' | 'cancelled';
  room: string;
  start: string;
  end: string;
  at: number;
}

/** Salle relevée dans Exchange (runbook de synchronisation, ou étape Exchange du déploiement). */
export interface DirectoryRoom {
  email: string;
  name: string;
  capacity?: number | null;
  // Détails lus par le runbook (Get-Place) ; absents si ce droit n'est pas disponible.
  building?: string | null;
  floor?: string | null;
  accessible?: boolean | null;
  hasVideo?: boolean | null;
  hasDisplay?: boolean | null;
  /** Type de boîte Exchange : salle (RoomMailbox) ou véhicule (EquipmentMailbox). Absent = salle. */
  kind?: 'room' | 'vehicle' | null;
}

const isVehicle = (d: DirectoryRoom) => d.kind === 'vehicle';

function placeToRoom(p: GraphRoom): Room {
  return {
    email: p.emailAddress.toLowerCase(),
    name: p.displayName,
    capacity: p.capacity ?? null,
    building: p.building ?? null,
    floor: p.floorLabel ?? null,
    accessible: p.isWheelChairAccessible ?? false,
    hasVideo: Boolean(p.videoDeviceName),
    hasDisplay: Boolean(p.displayDeviceName),
  };
}

/** Salle de l'annuaire Exchange : chaque valeur connue d'Exchange prime sur Places, qui peut être en retard. */
function directoryToRoom(d: DirectoryRoom, place: Room | undefined): Room {
  return {
    email: d.email,
    name: d.name,
    capacity: d.capacity ?? place?.capacity ?? null,
    building: d.building ?? place?.building ?? null,
    floor: d.floor ?? place?.floor ?? null,
    accessible: d.accessible ?? place?.accessible ?? false,
    hasVideo: d.hasVideo ?? place?.hasVideo ?? false,
    hasDisplay: d.hasDisplay ?? place?.hasDisplay ?? false,
  };
}

// Au-delà, le runbook (toutes les 15 min) est considéré en panne : retour à Places + annuaire.
const DIRECTORY_FRESH_MS = 2 * 60 * 60 * 1000;

/**
 * Salles exclues du portail : adresses exactes, ou motifs où « * » remplace n'importe quelle suite
 * de caractères (ex. « *-labo@contoso.com », « *@site-b.contoso.com »). Casse ignorée.
 */
export function roomExclusion(patterns: string[]): (email: string) => boolean {
  const exact = new Set<string>();
  const wildcards: RegExp[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    if (!pattern.includes('*')) exact.add(pattern);
    else wildcards.push(new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`));
  }
  return (email) => {
    const e = email.toLowerCase();
    return exact.has(e) || wildcards.some((w) => w.test(e));
  };
}

/**
 * Retire le préfixe commun des noms de salles (convention de nommage Exchange, ex. « Meeting Room - ») :
 * casse ignorée, espaces souples, tiret court ou long. Un nom qui ne commence pas par le préfixe,
 * ou qui ne contient que lui, est conservé tel quel.
 */
export function roomNameShortener(prefix: string): (name: string) => string {
  const trimmed = prefix.trim();
  if (!trimmed) return (name) => name;
  const pattern = [...trimmed]
    .map((c) => (/\s/.test(c) ? '\\s*' : /[-–—]/.test(c) ? '[-–—]' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('')
    .replace(/(\\s\*)+/g, '\\s*');
  const re = new RegExp(`^\\s*${pattern}\\s*`, 'i');
  return (name) => {
    const short = name.replace(re, '').trim();
    return short || name;
  };
}

/** Exécute `fn` sur chaque élément, au plus `limit` à la fois. */
async function forEachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export class RoomService {
  private rooms?: { at: number; value: Room[] };
  private loading?: Promise<Room[]>;
  private availability = new Map<string, { at: number; value: Map<string, BusySlot[] | null> }>();
  // Lectures du planning en cours, par date : plusieurs utilisateurs sur la même date = un seul appel Graph.
  private availabilityLoading = new Map<string, Promise<Map<string, BusySlot[] | null>>>();
  // Occupation des véhicules, par semaine (clé : premier jour affiché).
  private vehicleAvailability = new Map<string, { at: number; value: Map<string, BusySlot[] | null> }>();
  private recent = new Map<string, RecentChange>();
  private directorySyncedAt: number | null = null;
  private readonly isExcluded: (email: string) => boolean;
  private readonly shortName: (name: string) => string;
  private readonly shortVehicleName: (name: string) => string;

  constructor(
    private readonly graph: GraphClient,
    private readonly organizer: string,
    private readonly timeZone: string,
    private directory: DirectoryRoom[] = [],
    excludedRooms: string[] = [],
    roomNamePrefix = '',
    /** Préfixe d'adresse des véhicules présentés (ex. « vehicule.montpellier ») ; vide = aucun véhicule. */
    private readonly vehiclePrefix = '',
    /** Préfixe retiré du nom affiché des véhicules (ex. « Montpellier - »). */
    vehicleNamePrefix = '',
  ) {
    this.isExcluded = roomExclusion(excludedRooms);
    this.shortName = roomNameShortener(roomNamePrefix);
    this.shortVehicleName = roomNameShortener(vehicleNamePrefix);
  }

  /**
   * Véhicules réservables : boîtes équipement de l'annuaire Exchange (l'API Places ne liste pas les
   * équipements) dont l'adresse principale commence par le préfixe configuré.
   */
  listVehicles(): Room[] {
    const prefix = this.vehiclePrefix.trim().toLowerCase();
    if (!prefix) return [];
    return this.directory
      .filter((d) => isVehicle(d) && d.email.toLowerCase().startsWith(prefix) && !this.isExcluded(d.email))
      .map((d) => ({ ...directoryToRoom(d, undefined), name: this.shortVehicleName(d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }

  getVehicle(email: string): Room | undefined {
    return this.listVehicles().find((v) => v.email === email.toLowerCase());
  }

  /** Occupation des véhicules sur 7 jours à partir de `firstDay` (mise en cache quelques secondes). */
  async getVehicleAvailability(firstDay: string): Promise<Map<string, BusySlot[] | null>> {
    const from = `${firstDay}T00:00`;
    const to = `${addDays(firstDay, 7)}T00:00`;
    const cached = this.vehicleAvailability.get(firstDay);
    if (cached && Date.now() - cached.at < AVAILABILITY_TTL_MS) return this.withRecentChanges(cached.value, from, to);
    const vehicles = this.listVehicles();
    if (vehicles.length === 0) return new Map();
    const { value, complete } = await this.fetchBusySlots(
      vehicles.map((v) => v.email),
      from,
      to,
    );
    if (complete) this.vehicleAvailability.set(firstDay, { at: Date.now(), value });
    return this.withRecentChanges(value, from, to);
  }

  /** Annuaire Exchange à jour : pris en compte immédiatement. */
  setDirectory(rooms: DirectoryRoom[], syncedAt: number | null): void {
    this.directory = rooms;
    this.directorySyncedAt = syncedAt;
    this.rooms = undefined;
  }

  async listRooms(): Promise<Room[]> {
    const cached = this.rooms;
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age < (cached.value.length ? ROOMS_TTL_MS : EMPTY_ROOMS_TTL_MS)) return cached.value;
    // Requêtes simultanées (salles + planning) : un seul appel Graph.
    this.loading ??= this.loadRooms().finally(() => {
      this.loading = undefined;
    });
    // Liste expirée mais non vide : servie immédiatement, le rechargement (Places, lent sur un grand
    // tenant) se poursuit en arrière-plan au lieu de retenir la requête de l'utilisateur.
    if (cached?.value.length && age < ROOMS_MAX_STALE_MS) {
      this.loading.catch((err: Error) => console.warn(JSON.stringify({ type: 'rooms_refresh_failed', message: err.message })));
      return cached.value;
    }
    return this.loading;
  }

  private async loadRooms(): Promise<Room[]> {
    let fromPlaces: GraphRoom[] = [];
    try {
      fromPlaces = await this.fetchRooms();
    } catch (err) {
      // Places indisponible : l'annuaire Exchange suffit à afficher les salles.
      if (!this.directory.some((d) => !isVehicle(d))) throw err;
      console.warn(JSON.stringify({ type: 'places_unavailable', message: (err as Error).message }));
    }
    // Les salles « reserved » sont en accès libre, sans réservation possible.
    const reserved = new Set(fromPlaces.filter((p) => p.bookingType === 'reserved').map((p) => p.emailAddress.toLowerCase()));
    const places = new Map(fromPlaces.filter((p) => p.emailAddress).map((p) => [p.emailAddress.toLowerCase(), placeToRoom(p)]));

    // Annuaire synchronisé récemment : il fait foi, pour la liste des salles (ajouts et suppressions)
    // comme pour leurs informations ; Places ne complète que ce qu'Exchange n'a pas fourni. Sinon :
    // Places, complété par l'annuaire pour les salles pas encore synchronisées.
    // Les véhicules de l'annuaire ne sont jamais des salles.
    const directoryRooms = this.directory.filter((d) => !isVehicle(d));
    const authoritative = directoryRooms.length > 0 && this.directorySyncedAt !== null && Date.now() - this.directorySyncedAt < DIRECTORY_FRESH_MS;
    const fromDirectory = directoryRooms.filter((r) => !places.has(r.email));
    const merged = authoritative
      ? directoryRooms.map((d) => directoryToRoom(d, places.get(d.email)))
      : [...places.values(), ...fromDirectory.map((d) => directoryToRoom(d, undefined))];
    // Salles exclues par la configuration : absentes de la liste, donc ni affichées, ni interrogées,
    // ni réservables (la création d'une réservation vérifie la salle dans cette liste).
    const visible = merged.filter((r) => !reserved.has(r.email));
    // Nom court (sans le préfixe de la convention de nommage) : affiché dans le portail, l'invitation
    // et le lieu de la réunion ; la salle reste la ressource Exchange, avec son nom complet.
    const value = visible
      .filter((r) => !this.isExcluded(r.email))
      .map((r) => ({ ...r, name: this.shortName(r.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    this.rooms = { at: Date.now(), value };
    console.log(
      JSON.stringify({
        type: 'rooms_loaded',
        count: value.length,
        excluded: visible.length - value.length,
        places: fromPlaces.length,
        directoryOnly: fromDirectory.length,
        source: authoritative ? 'directory' : 'places',
      }),
    );
    return value;
  }

  /** Toutes les salles de Places, y compris celles qui ne sont exposées qu'au travers d'une liste de salles. */
  private async fetchRooms(): Promise<GraphRoom[]> {
    const byEmail = new Map<string, GraphRoom>();
    const add = (rooms: GraphRoom[]) => {
      for (const room of rooms) if (room.emailAddress) byEmail.set(room.emailAddress.toLowerCase(), room);
    };

    const [rooms, lists] = await Promise.all([
      this.graph.getAll<GraphRoom>('/places/microsoft.graph.room?$top=100'),
      this.graph.getAll<{ emailAddress?: string }>('/places/microsoft.graph.roomlist?$top=100'),
    ]);
    add(rooms);
    // Listes lues en parallèle ; une liste en échec n'empêche pas d'afficher les autres salles.
    await forEachLimit(
      lists.filter((list) => list.emailAddress),
      ROOM_LIST_CONCURRENCY,
      async (list) => {
        try {
          add(await this.graph.getAll<GraphRoom>(`/places/${encodeURIComponent(list.emailAddress!)}/microsoft.graph.roomlist/rooms?$top=100`));
        } catch (err) {
          console.warn(JSON.stringify({ type: 'room_list_unavailable', roomList: list.emailAddress, message: (err as Error).message }));
        }
      },
    );
    return [...byEmail.values()];
  }

  async getRoom(email: string): Promise<Room | undefined> {
    const rooms = await this.listRooms();
    return rooms.find((r) => r.email === email.toLowerCase());
  }

  /** Occupation de toutes les salles sur une journée (mise en cache quelques secondes). */
  async getDayAvailability(date: string, dayStart: string, dayEnd: string): Promise<Map<string, BusySlot[] | null>> {
    const from = `${date}T${dayStart}`;
    const to = `${date}T${dayEnd}`;
    const cached = this.availability.get(date);
    if (cached && Date.now() - cached.at < AVAILABILITY_TTL_MS) return this.withRecentChanges(cached.value, from, to);
    let pending = this.availabilityLoading.get(date);
    if (!pending) {
      pending = (async () => {
        const rooms = await this.listRooms();
        const { value, complete } = await this.fetchBusySlots(
          rooms.map((r) => r.email),
          from,
          to,
        );
        // Résultat partiel (un lot en échec) : non mis en cache, le prochain rafraîchissement réessaie.
        if (complete) this.availability.set(date, { at: Date.now(), value });
        return value;
      })().finally(() => this.availabilityLoading.delete(date));
      this.availabilityLoading.set(date, pending);
    }
    return this.withRecentChanges(await pending, from, to);
  }

  /**
   * La salle accepte ou libère un créneau de façon asynchrone (Calendar Attendant) : pendant ce
   * délai, son calendrier ne reflète pas encore la réservation ou l'annulation faite via le portail.
   */
  recordBooking(roomEmail: string, start: string, end: string): void {
    this.recordChange('booked', roomEmail, start, end);
  }

  recordCancellation(roomEmail: string, start: string, end: string): void {
    this.recordChange('cancelled', roomEmail, start, end);
  }

  /**
   * Retient un créneau le temps de créer la réunion. Vérification et enregistrement sont faits sans
   * interruption (JavaScript est mono-thread) : de deux demandes simultanées sur le même créneau,
   * une seule obtient la réservation.
   */
  tryHold(roomEmail: string, start: string, end: string): boolean {
    const room = roomEmail.toLowerCase();
    const now = Date.now();
    for (const change of this.recent.values()) {
      if (change.kind === 'booked' && change.room === room && now - change.at <= RECENT_CHANGE_TTL_MS && change.start < end && change.end > start) {
        return false;
      }
    }
    this.recordChange('booked', room, start, end);
    return true;
  }

  /** Libère un créneau retenu dont la réservation a échoué. */
  releaseHold(roomEmail: string, start: string, end: string): void {
    const key = `${roomEmail.toLowerCase()}|${start}|${end}`;
    if (this.recent.get(key)?.kind === 'booked') {
      this.recent.delete(key);
      this.availability.delete(start.slice(0, 10));
      this.vehicleAvailability.clear();
    }
  }

  private recordChange(kind: RecentChange['kind'], roomEmail: string, start: string, end: string): void {
    const room = roomEmail.toLowerCase();
    this.recent.set(`${room}|${start}|${end}`, { kind, room, start, end, at: Date.now() });
    this.availability.delete(start.slice(0, 10));
    // Une réservation de véhicule peut couvrir plusieurs semaines : tout le cache véhicules est relu.
    this.vehicleAvailability.clear();
  }

  /** Applique les réservations et annulations récentes qu'Exchange n'a peut-être pas encore traitées. */
  private withRecentChanges(value: Map<string, BusySlot[] | null>, from: string, to: string): Map<string, BusySlot[] | null> {
    const now = Date.now();
    for (const [key, change] of this.recent) if (now - change.at > RECENT_CHANGE_TTL_MS) this.recent.delete(key);
    if (this.recent.size === 0) return value;

    const result = new Map(value);
    for (const change of this.recent.values()) {
      if (change.end <= from || change.start >= to) continue;
      const busy = result.get(change.room);
      if (!busy) continue;
      if (change.kind === 'cancelled') {
        result.set(change.room, busy.filter((b) => b.start !== change.start || b.end !== change.end));
      } else if (!busy.some((b) => b.start === change.start && b.end === change.end)) {
        result.set(change.room, [...busy, { start: change.start, end: change.end }]);
      }
    }
    return result;
  }

  /** `null` pour une salle dont l'occupation n'a pas pu être lue. */
  async getBusySlots(emails: string[], from: string, to: string): Promise<Map<string, BusySlot[] | null>> {
    return this.withRecentChanges((await this.fetchBusySlots(emails, from, to)).value, from, to);
  }

  /**
   * Occupation lue par lots parallèles. Un lot en échec (délai dépassé, erreur Graph) marque ses
   * salles « disponibilité inconnue » sans bloquer les autres ; si tous les lots échouent, l'erreur
   * est remontée (service de calendrier indisponible).
   */
  private async fetchBusySlots(emails: string[], from: string, to: string): Promise<{ value: Map<string, BusySlot[] | null>; complete: boolean }> {
    const result = new Map<string, BusySlot[] | null>();
    const batches: string[][] = [];
    for (let i = 0; i < emails.length; i += SCHEDULE_BATCH) batches.push(emails.slice(i, i + SCHEDULE_BATCH));
    const errors: unknown[] = [];

    await forEachLimit(batches, SCHEDULE_CONCURRENCY, async (batch) => {
      try {
        const res = await this.graph.request<{ value: GraphSchedule[] }>('POST', `/users/${encodeURIComponent(this.organizer)}/calendar/getSchedule`, {
          // Lecture seule : peut être relancée après un délai dépassé.
          idempotent: true,
          body: {
            schedules: batch,
            startTime: { dateTime: `${from}:00`, timeZone: this.timeZone },
            endTime: { dateTime: `${to}:00`, timeZone: this.timeZone },
            availabilityViewInterval: 15,
          },
        });
        for (const schedule of res.value) {
          const email = schedule.scheduleId.toLowerCase();
          if (schedule.error) {
            result.set(email, null);
            continue;
          }
          result.set(
            email,
            (schedule.scheduleItems ?? [])
              .filter((item) => BUSY_STATUSES.has(item.status))
              .map((item) => ({ start: graphToLocal(item.start, this.timeZone), end: graphToLocal(item.end, this.timeZone) })),
          );
        }
      } catch (err) {
        errors.push(err);
        for (const email of batch) result.set(email.toLowerCase(), null);
        // Adresses journalisées : permet de repérer une salle qui ralentit tout son lot.
        console.warn(JSON.stringify({ type: 'schedule_batch_failed', rooms: batch, message: (err as Error).message }));
      }
    });

    if (batches.length > 0 && errors.length === batches.length) throw errors[0];
    return { value: result, complete: errors.length === 0 };
  }
}

export function overlaps(busy: BusySlot[], start: string, end: string): boolean {
  return busy.some((b) => b.start < end && b.end > start);
}
