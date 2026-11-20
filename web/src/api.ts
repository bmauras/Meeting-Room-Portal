import type { Recurrence } from './recurrence';

export interface Rules {
  timeZone: string;
  dayStart: string;
  dayEnd: string;
  slotMinutes: number;
  maxDurationMinutes: number;
  horizonDays: number;
  allowWeekends: boolean;
  maxActivePerUser: number;
  allowedAttendeeDomains: string[];
  /** Véhicules : durée maximale en jours (0 = sans limite). */
  vehicleMaxDurationDays: number;
  vehicleHorizonDays: number;
}

export interface Me {
  user: { name: string; email: string };
  partnerDisplayName: string;
  /** Onglet Véhicules disponible. */
  vehiclesEnabled: boolean;
  /** Dernier jour réservable pour un véhicule. */
  vehicleMaxDate: string;
  now: string;
  today: string;
  maxDate: string;
  rules: Rules;
}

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

export interface BusySlot {
  start: string;
  end: string;
}

export interface Availability {
  date: string;
  rooms: { email: string; busy: BusySlot[] | null }[];
}

export type BookingStatus = 'pending' | 'confirmed' | 'declined' | 'cancelled';

export type ResourceKind = 'room' | 'vehicle';

export interface VehicleAvailability {
  from: string;
  vehicles: { email: string; busy: BusySlot[] | null }[];
}

export interface Booking {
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
  /** Série récurrente : start / end = prochaine date ; `occurrences` = dates à venir. */
  series?: { label: string; until: string; occurrences: BusySlot[] };
}

export interface NewBooking {
  kind?: ResourceKind;
  roomEmail: string;
  start: string;
  end: string;
  subject: string;
  attendees: string[];
  /** Salles uniquement. */
  recurrence?: Recurrence;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, data.error ?? 'Une erreur inattendue est survenue.');
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const api = {
  me: () => call<Me>('GET', '/api/me'),
  rooms: () => call<Room[]>('GET', '/api/rooms'),
  availability: (date: string) => call<Availability>('GET', `/api/availability?date=${encodeURIComponent(date)}`),
  vehicles: () => call<Room[]>('GET', '/api/vehicles'),
  vehicleAvailability: (from: string) => call<VehicleAvailability>('GET', `/api/vehicle-availability?from=${encodeURIComponent(from)}`),
  bookings: () => call<Booking[]>('GET', '/api/bookings'),
  createBooking: (booking: NewBooking) => call<Booking>('POST', '/api/bookings', booking),
  /** Série : `occurrence` (début d'une date) n'annule que cette date ; sans elle, toute la série. */
  cancelBooking: (id: string, occurrence?: string) =>
    call<void>('DELETE', `/api/bookings/${encodeURIComponent(id)}${occurrence ? `?occurrence=${encodeURIComponent(occurrence)}` : ''}`),
  logout: () => call<{ logoutUrl: string }>('POST', '/auth/logout'),
};
