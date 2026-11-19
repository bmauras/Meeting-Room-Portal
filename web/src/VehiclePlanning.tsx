import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Booking, type BusySlot, type Me, type Room } from './api';
import { CalendarView } from './CalendarView';
import { Dialog } from './Dialog';
import { roomStatus, slotKey, type RoomStatus } from './status';
import { addDays, formatDate, fromMinutes, isWeekend, relativeDay, toMinutes } from './time';
import { VehicleForm } from './VehicleForm';

interface Props {
  me: Me;
  /** Heure courante 'YYYY-MM-DDTHH:mm', mise à jour par le portail. */
  clock: string;
  bookings: Booking[] | null;
  onBooked: (booking: Booking) => void;
}

interface Draft {
  vehicle: string;
  start: string;
}

/** Lundi de la semaine de `date`. */
function mondayOf(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const offset = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  return addDays(date, -offset);
}

const PLATE = /^(.*?)[\s\-–]*\b([A-Z]{2}-\d{3}-[A-Z]{2})\s*$/i;

/** « NIRO Electrique - BA - GY-524-CW » → modèle « NIRO Electrique - BA », immatriculation « GY-524-CW ». */
function describeVehicle(vehicle: Room): { name: string; meta: string } {
  const match = PLATE.exec(vehicle.name);
  const model = match?.[1]?.trim();
  return match && model ? { name: model, meta: match[2]!.toUpperCase() } : { name: vehicle.name, meta: '' };
}

/** Plages qui touchent la journée `date` (une réservation de véhicule peut couvrir plusieurs jours). */
function onDate(busy: BusySlot[], date: string): BusySlot[] {
  const from = `${date}T00:00`;
  const to = `${addDays(date, 1)}T00:00`;
  return busy.filter((b) => b.start < to && b.end > from);
}

/**
 * Onglet Véhicules : vue calendrier de la journée, une colonne par véhicule, comme pour les salles.
 * Une réservation sur plusieurs jours apparaît sur chaque journée qu'elle touche.
 */
export function VehiclePlanning({ me, clock, bookings, onBooked }: Props) {
  const { rules } = me;
  const today = clock.slice(0, 10);
  const nowTime = clock.slice(11);
  const dayStart = toMinutes(rules.dayStart);
  const dayEnd = toMinutes(rules.dayEnd);
  const step = rules.slotMinutes;

  const bookableDay = useCallback((day: string) => rules.allowWeekends || !isWeekend(day), [rules.allowWeekends]);
  /** Premier jour réservable : aujourd'hui s'il reste un créneau, sinon le jour ouvré suivant. */
  const homeDate = useMemo(() => {
    let day = today;
    if (toMinutes(nowTime) + step >= dayEnd) day = addDays(day, 1);
    while (!bookableDay(day)) day = addDays(day, 1);
    return day;
  }, [today, nowTime, step, dayEnd, bookableDay]);

  const [date, setDate] = useState(homeDate);
  const [vehicles, setVehicles] = useState<Room[] | null>(null);
  const [availability, setAvailability] = useState<{ from: string; busy: Map<string, BusySlot[] | null> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);

  // Les disponibilités sont chargées par semaine : changer de jour dans la semaine est immédiat.
  const week = mondayOf(date);
  const weekRef = useRef(week);
  weekRef.current = week;
  const refresh = useCallback(() => {
    const requested = weekRef.current;
    api.vehicleAvailability(requested).then(
      (result) => {
        if (weekRef.current !== requested) return;
        setAvailability({ from: requested, busy: new Map(result.vehicles.map((v) => [v.email, v.busy])) });
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, []);
  const loadVehicles = useCallback(() => {
    api.vehicles().then(
      (list) => {
        setVehicles(list);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  useEffect(loadVehicles, [loadVehicles]);
  useEffect(() => {
    setAvailability(null);
    refresh();
  }, [week, refresh]);
  // Mes réservations a changé (réservation, annulation) : le planning est relu.
  useEffect(() => {
    if (bookings) refresh();
  }, [bookings, refresh]);
  useEffect(() => {
    const timer = window.setInterval(() => document.visibilityState === 'visible' && refresh(), 30_000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  // Passage à minuit : la date affichée ne peut pas rester dans le passé.
  useEffect(() => {
    if (date < today) setDate(homeDate);
  }, [date, today, homeDate]);

  /** Jour réservable précédent ou suivant, dans les limites (aujourd'hui → délai de réservation). */
  function shift(direction: 1 | -1): string | null {
    let day = addDays(date, direction);
    while (!bookableDay(day)) day = addDays(day, direction);
    return day < today || day > me.vehicleMaxDate ? null : day;
  }
  const previousDate = shift(-1);
  const nextDate = shift(1);

  const loading = availability === null || availability.from !== week;
  const now = date === today ? nowTime : null;
  const busyByVehicle = useMemo(() => {
    const map = new Map<string, BusySlot[] | null>();
    if (loading || !availability) return map;
    for (const [email, busy] of availability.busy) map.set(email, busy ? onDate(busy, date) : null);
    return map;
  }, [availability, loading, date]);
  const statusByVehicle = useMemo(() => {
    const map = new Map<string, RoomStatus>();
    if (loading) return map;
    for (const v of vehicles ?? []) {
      const status = roomStatus(busyByVehicle.get(v.email) ?? null, date, now, rules, true);
      if (status) map.set(v.email, status);
    }
    return map;
  }, [vehicles, busyByVehicle, loading, date, now, rules]);
  const mine = useMemo(
    () => new Set((bookings ?? []).filter((b) => b.kind === 'vehicle' && b.status !== 'cancelled' && b.status !== 'declined').map(slotKey)),
    [bookings],
  );

  /** Premier départ possible sur la journée affichée (au quart d'heure suivant si c'est aujourd'hui). */
  function defaultStart(): string {
    let minute = dayStart;
    if (now) minute = Math.max(dayStart, Math.floor(toMinutes(now) / step) * step + step);
    return `${date}T${fromMinutes(Math.min(minute, dayEnd - step))}`;
  }

  const weekendBlocked = !bookableDay(date);
  const firstBookable = vehicles?.find((v) => statusByVehicle.get(v.email)?.bookable);

  return (
    <section className="card planning" id="planning" tabIndex={-1} aria-labelledby="vehicle-planning-title">
      <div className="planning-header">
        <div className="date-nav">
          <button type="button" className="icon-button bordered" aria-label="Jour précédent" disabled={!previousDate} onClick={() => previousDate && setDate(previousDate)}>
            <Chevron direction="left" />
          </button>
          <div className="date-title-block">
            <h1 id="vehicle-planning-title" className="date-title">
              {relativeDay(date, today)}
            </h1>
            {(date === today || date === addDays(today, 1)) && <span className="muted small date-subtitle">{formatDate(date)}</span>}
          </div>
          <button type="button" className="icon-button bordered" aria-label="Jour suivant" disabled={!nextDate} onClick={() => nextDate && setDate(nextDate)}>
            <Chevron direction="right" />
          </button>
          {date !== homeDate && (
            <button type="button" className="button button-ghost button-small" onClick={() => setDate(homeDate)}>
              Aujourd’hui
            </button>
          )}
        </div>
        <button
          type="button"
          className="button button-primary"
          disabled={!firstBookable || weekendBlocked}
          onClick={() => firstBookable && setDraft({ vehicle: firstBookable.email, start: defaultStart() })}
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
          Nouvelle réservation
        </button>
      </div>

      <div className="filters" role="group" aria-label="Filtres">
        <div className="field field-inline">
          <label htmlFor="vehicle-date">Date</label>
          <input id="vehicle-date" type="date" value={date} min={today} max={me.vehicleMaxDate} onChange={(e) => e.target.value && setDate(e.target.value)} />
        </div>
      </div>

      {error ? (
        <div className="state state-error" role="alert">
          <p>
            <strong>Les véhicules n’ont pas pu être chargés.</strong>
          </p>
          <p className="muted">{error}</p>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => {
              setError(null);
              if (!vehicles) loadVehicles();
              refresh();
            }}
          >
            Réessayer
          </button>
        </div>
      ) : weekendBlocked ? (
        <div className="state">
          <p>Le départ et le retour d’un véhicule ne peuvent pas avoir lieu le week-end.</p>
          {nextDate && (
            <button type="button" className="button button-secondary" onClick={() => setDate(nextDate)}>
              Voir le {formatDate(nextDate)}
            </button>
          )}
        </div>
      ) : vehicles === null ? (
        <div className="skeleton-grid" aria-busy="true" aria-label="Chargement des véhicules">
          {Array.from({ length: 3 }, (_, i) => (
            <span key={i} className="skeleton" />
          ))}
        </div>
      ) : vehicles.length === 0 ? (
        <div className="state">
          <p>Aucun véhicule n’est réservable pour le moment.</p>
          <p className="muted small">Les véhicules nouvellement créés apparaissent automatiquement, en général sous quelques heures.</p>
        </div>
      ) : (
        <>
          <CalendarView
            rooms={vehicles}
            busyByRoom={busyByVehicle}
            statusByRoom={statusByVehicle}
            mine={mine}
            loading={loading}
            rules={rules}
            date={date}
            now={now}
            describe={describeVehicle}
            busyLabel="Occupé"
            onSelect={(email, start) => setDraft({ vehicle: email, start: start ? `${date}T${start}` : defaultStart() })}
          />
          <ul className="legend" aria-label="Légende">
            <li>
              <span className="swatch swatch-free" /> Libre
            </li>
            <li>
              <span className="swatch swatch-busy" /> Occupé
            </li>
            <li>
              <span className="swatch swatch-mine" /> Votre réservation
            </li>
            {now && (
              <li>
                <span className="swatch swatch-past" /> Passé
              </li>
            )}
            <li className="legend-tip">
              Cliquez sur un créneau libre pour réserver. Un véhicule peut être réservé sur plusieurs jours
              {rules.vehicleMaxDurationDays > 0 ? `, ${rules.vehicleMaxDurationDays} au maximum` : ''}.
            </li>
          </ul>
        </>
      )}

      <Dialog open={draft !== null} title="Réserver un véhicule" onClose={() => setDraft(null)}>
        {draft && vehicles && (
          <VehicleForm
            me={me}
            vehicles={vehicles}
            initialVehicle={draft.vehicle}
            initialStart={draft.start}
            clock={clock}
            onCancel={() => setDraft(null)}
            onBooked={(booking) => {
              setDraft(null);
              onBooked(booking);
              refresh();
            }}
          />
        )}
      </Dialog>
    </section>
  );
}

function Chevron({ direction }: { direction: 'left' | 'right' }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path d={direction === 'left' ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6'} stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
