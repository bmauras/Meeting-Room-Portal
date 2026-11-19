import { useId, useMemo, useState } from 'react';
import { api, type Booking, type Me, type Room } from './api';
import { formatDate, fromMinutes, isWeekend, toMinutes } from './time';

const REASON_MAX = 80;

interface Props {
  me: Me;
  vehicles: Room[];
  initialVehicle: string;
  /** Départ proposé ('YYYY-MM-DDTHH:mm'). */
  initialStart: string;
  /** Heure courante 'YYYY-MM-DDTHH:mm'. */
  clock: string;
  onCancel: () => void;
  onBooked: (booking: Booking) => void;
}

/** « mer. 25 nov., 08:00 » */
function shortDateTime(value: string): string {
  const [y, m, d] = value.slice(0, 10).split('-').map(Number) as [number, number, number];
  const day = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
  return `${day}, ${value.slice(11)}`;
}

/**
 * Réservation d'un véhicule : départ et retour (éventuellement plusieurs jours plus tard), motif
 * facultatif. Ni participants ni réunion Teams.
 */
export function VehicleForm({ me, vehicles, initialVehicle, initialStart, clock, onCancel, onBooked }: Props) {
  const { rules } = me;
  const ids = { vehicle: useId(), startDate: useId(), startTime: useId(), endDate: useId(), endTime: useId(), reason: useId(), reasonHint: useId() };
  const step = rules.slotMinutes;
  const dayStart = toMinutes(rules.dayStart);
  const dayEnd = toMinutes(rules.dayEnd);

  const [vehicle, setVehicle] = useState(initialVehicle);
  const [startDate, setStartDate] = useState(initialStart.slice(0, 10));
  const [startTime, setStartTime] = useState(initialStart.slice(11));
  const [endDate, setEndDate] = useState(initialStart.slice(0, 10));
  const [endTime, setEndTime] = useState(rules.dayEnd);
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Départ : de l'ouverture au dernier quart d'heure avant la fermeture ; aujourd'hui, pas dans le passé.
  const startTimes = useMemo(() => {
    const list: string[] = [];
    const nowMin = startDate === clock.slice(0, 10) ? toMinutes(clock.slice(11)) : -1;
    for (let m = dayStart; m + step <= dayEnd; m += step) if (m > nowMin) list.push(fromMinutes(m));
    return list;
  }, [startDate, clock, dayStart, dayEnd, step]);
  // Retour : du premier quart d'heure après l'ouverture jusqu'à la fermeture.
  const endTimes = useMemo(() => {
    const list: string[] = [];
    for (let m = dayStart + step; m <= dayEnd; m += step) list.push(fromMinutes(m));
    return list;
  }, [dayStart, dayEnd, step]);

  const effectiveStartTime = startTimes.includes(startTime) ? startTime : (startTimes[0] ?? '');
  const start = `${startDate}T${effectiveStartTime}`;
  const end = `${endDate}T${endTime}`;

  function changeStartDate(value: string) {
    if (!value) return;
    setStartDate(value);
    // Le retour suit le départ s'il se retrouve avant lui.
    if (endDate < value) setEndDate(value);
  }

  function validate(): string | null {
    if (!effectiveStartTime) return 'Plus aucun horaire de départ possible ce jour-là : choisissez un autre jour.';
    if (!rules.allowWeekends && (isWeekend(startDate) || isWeekend(endDate))) return 'Le départ et le retour doivent avoir lieu un jour ouvré.';
    if (end <= start) return 'Le retour doit être après le départ.';
    const maxDays = rules.vehicleMaxDurationDays;
    if (maxDays > 0 && (Date.parse(`${end}:00Z`) - Date.parse(`${start}:00Z`)) / 60_000 > maxDays * 24 * 60) {
      return `Durée maximale : ${maxDays} jour${maxDays > 1 ? 's' : ''}.`;
    }
    if (endDate > me.vehicleMaxDate) return `Les véhicules sont réservables jusqu'à ${rules.vehicleHorizonDays} jours à l'avance.`;
    return null;
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      onBooked(await api.createBooking({ kind: 'vehicle', roomEmail: vehicle, start, end, subject: reason.trim(), attendees: [] }));
    } catch (err) {
      setSubmitting(false);
      setError(err instanceof Error ? err.message : 'Erreur inattendue.');
    }
  }

  return (
    <form className="booking-form" onSubmit={submit} noValidate>
      <div className="form-grid">
        <div className="field span-2">
          <label htmlFor={ids.vehicle}>Véhicule</label>
          <select id={ids.vehicle} value={vehicle} onChange={(e) => setVehicle(e.target.value)}>
            {vehicles.map((v) => (
              <option key={v.email} value={v.email}>
                {v.name}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor={ids.startDate}>Départ le</label>
          <input id={ids.startDate} type="date" value={startDate} min={clock.slice(0, 10)} max={me.vehicleMaxDate} onChange={(e) => changeStartDate(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={ids.startTime}>à</label>
          <select id={ids.startTime} value={effectiveStartTime} onChange={(e) => setStartTime(e.target.value)} disabled={startTimes.length === 0}>
            {startTimes.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor={ids.endDate}>Retour le</label>
          <input id={ids.endDate} type="date" value={endDate} min={startDate} max={me.vehicleMaxDate} onChange={(e) => e.target.value && setEndDate(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={ids.endTime}>à</label>
          <select id={ids.endTime} value={endTime} onChange={(e) => setEndTime(e.target.value)}>
            {endTimes.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>

        {end > start && effectiveStartTime && (
          <p className="hint span-2">
            {startDate === endDate
              ? `${formatDate(startDate).replace(/^./, (c) => c.toUpperCase())}, de ${effectiveStartTime} à ${endTime}.`
              : `Du ${shortDateTime(start)} au ${shortDateTime(end)}.`}
            {rules.vehicleMaxDurationDays > 0 && ` Durée maximale : ${rules.vehicleMaxDurationDays} jours.`}
          </p>
        )}

        <div className="field span-2">
          <label htmlFor={ids.reason}>
            Motif ou destination <span className="optional">facultatif</span>
          </label>
          <input
            id={ids.reason}
            data-autofocus
            value={reason}
            maxLength={REASON_MAX}
            autoComplete="off"
            placeholder="Ex. : Visite de chantier à Nîmes"
            aria-describedby={ids.reasonHint}
            onChange={(e) => setReason(e.target.value)}
          />
          <p id={ids.reasonHint} className="hint hint-split">
            <span>Repris dans l’objet de la réservation. Sans lien ni mise en forme.</span>
            <span aria-hidden="true">
              {reason.length}/{REASON_MAX}
            </span>
          </p>
        </div>
      </div>

      <div className="callout callout-info">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2" />
          <path d="M12 11v6m0-10h.01" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
        <p>Vous recevez la réservation par e-mail. Pour annuler, passez par ce portail : refuser le message dans Outlook ne libère pas le véhicule.</p>
      </div>

      {error && (
        <p className="callout callout-error" role="alert">
          {error}
        </p>
      )}

      <div className="dialog-actions">
        <button type="button" className="button button-ghost" onClick={onCancel} disabled={submitting}>
          Annuler
        </button>
        <button type="submit" className="button button-primary" disabled={submitting || !effectiveStartTime}>
          {submitting && <span className="spinner" aria-hidden="true" />}
          {submitting ? 'Réservation en cours…' : 'Réserver le véhicule'}
        </button>
      </div>
    </form>
  );
}
