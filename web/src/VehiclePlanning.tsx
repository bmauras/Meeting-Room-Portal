import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Booking, type BusySlot, type Me, type Room } from './api';
import { Dialog } from './Dialog';
import { slotKey } from './status';
import { addDays, fromMinutes, isWeekend, toMinutes } from './time';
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

const DAYS_SHOWN = 5;

/** Lundi de la semaine de `date`. */
function mondayOf(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const offset = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  return addDays(date, -offset);
}

/** « Lun. 23 » */
function dayLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const label = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** « 23 – 27 novembre 2026 » */
function weekLabel(monday: string): string {
  const friday = addDays(monday, DAYS_SHOWN - 1);
  const fmt = (date: string, options: Intl.DateTimeFormatOptions) => {
    const [y, m, d] = date.split('-').map(Number) as [number, number, number];
    return new Intl.DateTimeFormat('fr-FR', { ...options, timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
  };
  const sameMonth = monday.slice(0, 7) === friday.slice(0, 7);
  return sameMonth
    ? `${fmt(monday, { day: 'numeric' })} – ${fmt(friday, { day: 'numeric', month: 'long', year: 'numeric' })}`
    : `${fmt(monday, { day: 'numeric', month: 'short' })} – ${fmt(friday, { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

const PLATE = /^(.*?)[\s\-–]*\b([A-Z]{2}-\d{3}-[A-Z]{2})\s*$/i;

/** « NIRO Electrique - BA - GY-524-CW » → modèle « NIRO Electrique - BA » et immatriculation « GY-524-CW ». */
function splitPlate(name: string): { model: string; plate: string | null } {
  const match = PLATE.exec(name);
  const model = match?.[1]?.trim();
  return match && model ? { model, plate: match[2]!.toUpperCase() } : { model: name, plate: null };
}

/**
 * Onglet Véhicules : une ligne par véhicule, une colonne par jour ouvré de la semaine. Une
 * réservation peut couvrir plusieurs jours : elle apparaît dans chaque jour qu'elle touche.
 */
export function VehiclePlanning({ me, clock, bookings, onBooked }: Props) {
  const { rules } = me;
  const today = clock.slice(0, 10);
  // Le week-end, la semaine en cours est passée : on ouvre sur la suivante.
  const firstWeek = isWeekend(today) ? addDays(mondayOf(today), 7) : mondayOf(today);
  const [week, setWeek] = useState(firstWeek);
  const [vehicles, setVehicles] = useState<Room[] | null>(null);
  const [busyByVehicle, setBusyByVehicle] = useState<Map<string, BusySlot[] | null> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);

  const weekRef = useRef(week);
  weekRef.current = week;
  const refresh = useCallback(() => {
    const requested = weekRef.current;
    api.vehicleAvailability(requested).then(
      (result) => {
        if (weekRef.current !== requested) return;
        setBusyByVehicle(new Map(result.vehicles.map((v) => [v.email, v.busy])));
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
    setBusyByVehicle(null);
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

  const days = useMemo(() => Array.from({ length: DAYS_SHOWN }, (_, i) => addDays(week, i)), [week]);
  const mine = useMemo(
    () => new Set((bookings ?? []).filter((b) => b.kind === 'vehicle' && b.status !== 'cancelled' && b.status !== 'declined').map(slotKey)),
    [bookings],
  );
  const dayStart = toMinutes(rules.dayStart);
  const dayEnd = toMinutes(rules.dayEnd);
  const span = dayEnd - dayStart;
  const pct = (minutes: number) => `${((Math.min(Math.max(minutes, dayStart), dayEnd) - dayStart) / span) * 100}%`;
  const nowMin = toMinutes(clock.slice(11));
  const canGoBack = week > firstWeek;
  const canGoForward = addDays(week, 7) <= me.vehicleMaxDate;

  /** Portion d'une plage occupée sur un jour donné, en minutes, ou null si elle ne le touche pas. */
  function onDay(slot: BusySlot, day: string): [number, number] | null {
    const s = slot.start.slice(0, 10) < day ? dayStart : slot.start.slice(0, 10) > day ? null : toMinutes(slot.start.slice(11));
    const e = slot.end.slice(0, 10) > day ? dayEnd : slot.end.slice(0, 10) < day ? null : toMinutes(slot.end.slice(11));
    if (s === null || e === null || e <= dayStart || s >= dayEnd || e <= s) return null;
    return [Math.max(s, dayStart), Math.min(e, dayEnd)];
  }

  /** Premier départ possible : maintenant (au quart d'heure suivant) ou le prochain jour ouvré. */
  function defaultStart(): string {
    let day = days.find((d) => d >= today) ?? today;
    let minute = dayStart;
    if (day === today) minute = Math.max(dayStart, Math.floor(nowMin / rules.slotMinutes) * rules.slotMinutes + rules.slotMinutes);
    if (minute + rules.slotMinutes > dayEnd) {
      day = addDays(day, 1);
      while (!rules.allowWeekends && isWeekend(day)) day = addDays(day, 1);
      minute = dayStart;
    }
    return `${day}T${fromMinutes(minute)}`;
  }

  function handleClick(e: React.MouseEvent<HTMLDivElement>, vehicle: Room, day: string, busy: BusySlot[]) {
    const rect = e.currentTarget.getBoundingClientRect();
    const raw = dayStart + ((e.clientX - rect.left) / rect.width) * span;
    const minute = Math.floor(raw / rules.slotMinutes) * rules.slotMinutes;
    if (day < today || minute + rules.slotMinutes > dayEnd || (day === today && minute <= nowMin)) return;
    const at = `${day}T${fromMinutes(minute)}`;
    if (busy.some((b) => b.start <= at && b.end > at)) return;
    setDraft({ vehicle: vehicle.email, start: at });
  }

  const loading = busyByVehicle === null;

  return (
    <section className="card planning" id="planning" tabIndex={-1} aria-labelledby="vehicle-planning-title">
      <div className="planning-header">
        <div className="date-nav">
          <button type="button" className="icon-button bordered" aria-label="Semaine précédente" disabled={!canGoBack} onClick={() => setWeek(addDays(week, -7))}>
            <Chevron direction="left" />
          </button>
          <div className="date-title-block">
            <h1 id="vehicle-planning-title" className="date-title">
              Véhicules
            </h1>
            <span className="muted small date-subtitle">{weekLabel(week)}</span>
          </div>
          <button type="button" className="icon-button bordered" aria-label="Semaine suivante" disabled={!canGoForward} onClick={() => setWeek(addDays(week, 7))}>
            <Chevron direction="right" />
          </button>
          {week !== firstWeek && (
            <button type="button" className="button button-ghost button-small" onClick={() => setWeek(firstWeek)}>
              Cette semaine
            </button>
          )}
        </div>
        <button
          type="button"
          className="button button-primary"
          disabled={!vehicles?.length}
          onClick={() => vehicles?.[0] && setDraft({ vehicle: vehicles[0].email, start: defaultStart() })}
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
          Nouvelle réservation
        </button>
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
          <div className="vehicle-week" aria-busy={loading}>
            <div className="vehicle-row vehicle-header" aria-hidden="true">
              <div />
              {days.map((day) => (
                <div key={day} className={`vehicle-day-label${day === today ? ' today' : ''}`}>
                  {dayLabel(day)}
                </div>
              ))}
            </div>
            {vehicles.map((vehicle) => {
              const busy = busyByVehicle?.get(vehicle.email);
              const unavailable = !loading && busy === null;
              const { model, plate } = splitPlate(vehicle.name);
              return (
                <div key={vehicle.email} className="vehicle-row">
                  <div className="vehicle-label">
                    <span className="vehicle-name" title={vehicle.name}>
                      <span className="vehicle-model">{model}</span>
                      {plate && <span className="vehicle-plate">{plate}</span>}
                    </span>
                    <button
                      type="button"
                      className="button button-secondary button-small"
                      aria-label={`Réserver ${vehicle.name}`}
                      onClick={() => setDraft({ vehicle: vehicle.email, start: defaultStart() })}
                    >
                      Réserver
                    </button>
                  </div>
                  {days.map((day) => {
                    const past = day < today ? span : day === today ? Math.max(0, Math.min(nowMin, dayEnd) - dayStart) : 0;
                    return (
                      <div
                        key={day}
                        aria-hidden="true"
                        className={`timeline-track vehicle-track${busy ? ' clickable' : ''}${unavailable ? ' unavailable' : ''}${loading ? ' loading' : ''}`}
                        onClick={(e) => busy && handleClick(e, vehicle, day, busy)}
                      >
                        {past > 0 && <span className="timeline-past" style={{ width: `${(past / span) * 100}%` }} />}
                        {busy?.map((b, i) => {
                          const range = onDay(b, day);
                          if (!range) return null;
                          const own = mine.has(slotKey({ roomEmail: vehicle.email, start: b.start, end: b.end }));
                          return <span key={i} className={own ? 'timeline-busy mine' : 'timeline-busy'} style={{ left: pct(range[0]), width: `calc(${pct(range[1])} - ${pct(range[0])})` }} />;
                        })}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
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
            <li className="legend-tip">
              De {rules.dayStart} à {rules.dayEnd} chaque jour. Cliquez sur une plage libre pour réserver ; un véhicule peut être réservé sur plusieurs jours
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
