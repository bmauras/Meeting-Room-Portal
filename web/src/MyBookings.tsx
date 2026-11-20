import { useState } from 'react';
import { api, type Booking, type BookingStatus } from './api';
import { Dialog } from './Dialog';
import { relativeDay } from './time';

const STATUS: Record<BookingStatus, { label: string; className: string; hint?: string }> = {
  pending: { label: 'En attente', className: 'badge-pending', hint: 'La salle confirme automatiquement sous quelques instants.' },
  confirmed: { label: 'Confirmée', className: 'badge-confirmed' },
  declined: { label: 'Refusée', className: 'badge-declined', hint: 'Les règles de la salle n’autorisent pas ce créneau. Annulez-la et choisissez-en un autre.' },
  cancelled: { label: 'Annulée', className: 'badge-cancelled' },
};

interface Props {
  bookings: Booking[] | null;
  today: string;
  /** `occurrence` : une seule date d'une série a été annulée. */
  onCancelled: (booking: Booking, occurrence?: string) => void;
  notify: (tone: 'success' | 'error', title: string, message?: string) => void;
}

export function MyBookings({ bookings, today, onCancelled, notify }: Props) {
  const [confirming, setConfirming] = useState<Booking | null>(null);
  const [cancelling, setCancelling] = useState(false);
  // Série : une seule date (laquelle) ou toutes les dates à venir.
  const [scope, setScope] = useState<'one' | 'all'>('one');
  const [occurrence, setOccurrence] = useState('');

  function askCancel(booking: Booking) {
    setScope('one');
    setOccurrence(booking.start);
    setConfirming(booking);
  }

  /** Série avec plusieurs dates à venir : l'utilisateur choisit ce qu'il annule. */
  const confirmingSeries = confirming?.series && confirming.series.occurrences.length > 1 ? confirming.series : null;

  async function cancel(booking: Booking) {
    setCancelling(true);
    const single = confirmingSeries && scope === 'one' ? occurrence : undefined;
    try {
      await api.cancelBooking(booking.id, single);
      onCancelled(booking, single);
      notify(
        'success',
        single ? 'Date annulée' : booking.series ? 'Série annulée' : 'Réservation annulée',
        single
          ? `${booking.roomName} est libérée le ${relativeDay(single.slice(0, 10), today).toLowerCase()}. Les participants sont prévenus.`
          : booking.series
            ? `Toutes les dates à venir sont annulées. Les participants sont prévenus.`
            : booking.kind === 'vehicle'
              ? `${booking.roomName} est de nouveau disponible.`
              : `${booking.roomName} est de nouveau disponible. Les participants sont prévenus.`,
      );
      setConfirming(null);
    } catch (err) {
      notify('error', 'Annulation impossible', err instanceof Error ? err.message : undefined);
    } finally {
      setCancelling(false);
    }
  }

  const visible = (bookings ?? []).filter((b) => b.status !== 'cancelled');
  const groups = new Map<string, Booking[]>();
  for (const b of visible) groups.set(b.start.slice(0, 10), [...(groups.get(b.start.slice(0, 10)) ?? []), b]);

  return (
    <section className="card" aria-labelledby="my-bookings-title">
      <div className="card-header">
        <h2 id="my-bookings-title">Mes réservations</h2>
        {visible.length > 0 && <span className="count">{visible.length}</span>}
      </div>

      {bookings === null ? (
        <div className="skeleton-list" aria-busy="true" aria-label="Chargement des réservations">
          <span className="skeleton" />
          <span className="skeleton" />
        </div>
      ) : visible.length === 0 ? (
        <div className="empty">
          <svg viewBox="0 0 24 24" width="32" height="32" aria-hidden="true">
            <rect x="3" y="5" width="18" height="16" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M3 10h18M8 3v4M16 3v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <p>Aucune réservation à venir.</p>
          <p className="muted small">Choisissez un créneau libre dans le planning pour réserver.</p>
        </div>
      ) : (
        [...groups.entries()].map(([day, items]) => (
          <div key={day} className="booking-group">
            <h3 className="group-title">{relativeDay(day, today)}</h3>
            <ul className="booking-list">
              {items.map((b) => {
                const status = STATUS[b.status];
                return (
                  <li key={b.id} className="booking-item">
                    <div className="booking-time">
                      <span>{b.start.slice(11)}</span>
                      {/* Véhicule sur plusieurs jours : date de retour avant l'heure. */}
                      <span className="muted">
                        {b.end.slice(0, 10) !== b.start.slice(0, 10) && `→ ${b.end.slice(8, 10)}/${b.end.slice(5, 7)} `}
                        {b.end.slice(11)}
                      </span>
                    </div>
                    <div className="booking-main">
                      <div className="booking-head">
                        <strong className="booking-subject">{b.subject || (b.kind === 'vehicle' ? 'Réservation de véhicule' : '')}</strong>
                        <span className={`badge ${status.className}`}>{status.label}</span>
                      </div>
                      <p className="muted small">
                        {b.kind === 'vehicle' && 'Véhicule · '}
                        {b.roomName}
                        {b.attendees.length > 0 && ` · ${b.attendees.length} participant${b.attendees.length > 1 ? 's' : ''}`}
                      </p>
                      {b.series && (
                        <p className="series-line small">
                          <RepeatIcon />
                          <span>
                            {b.series.label} · jusqu’au {b.series.until.split('-').reverse().join('/')} · {b.series.occurrences.length} date
                            {b.series.occurrences.length > 1 ? 's' : ''} à venir
                          </span>
                        </p>
                      )}
                      {status.hint && <p className="hint">{status.hint}</p>}
                      <div className="booking-actions">
                        {b.joinUrl && b.status !== 'declined' && (
                          <a className="button button-secondary button-small" href={b.joinUrl} target="_blank" rel="noopener noreferrer">
                            Rejoindre sur Teams
                          </a>
                        )}
                        <button type="button" className="button button-ghost button-small danger" onClick={() => askCancel(b)}>
                          Annuler
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        ))
      )}

      <Dialog
        open={confirming !== null}
        size="small"
        title={confirming?.series ? 'Annuler cette réunion récurrente ?' : 'Annuler cette réservation ?'}
        description={
          confirming &&
          [
            confirming.subject,
            confirming.roomName,
            confirming.series
              ? `${confirming.series.label}, ${confirming.start.slice(11)}–${confirming.end.slice(11)}`
              : confirming.end.slice(0, 10) === confirming.start.slice(0, 10)
              ? `${relativeDay(confirming.start.slice(0, 10), today)}, ${confirming.start.slice(11)}–${confirming.end.slice(11)}`
              : `${relativeDay(confirming.start.slice(0, 10), today)}, ${confirming.start.slice(11)} → ${relativeDay(confirming.end.slice(0, 10), today)}, ${confirming.end.slice(11)}`,
          ]
            .filter(Boolean)
            .join(' · ')
        }
        onClose={() => !cancelling && setConfirming(null)}
      >
        {confirmingSeries && (
          <fieldset className="choice-group">
            <legend className="field-label">Que voulez-vous annuler ?</legend>
            <label className="choice">
              <input type="radio" name="cancel-scope" checked={scope === 'one'} onChange={() => setScope('one')} />
              <span>Une seule date</span>
            </label>
            {scope === 'one' && (
              <select className="choice-select" aria-label="Date à annuler" value={occurrence} onChange={(e) => setOccurrence(e.target.value)}>
                {confirmingSeries.occurrences.map((o) => (
                  <option key={o.start} value={o.start}>
                    {relativeDay(o.start.slice(0, 10), today)}, {o.start.slice(11)}–{o.end.slice(11)}
                  </option>
                ))}
              </select>
            )}
            <label className="choice">
              <input type="radio" name="cancel-scope" checked={scope === 'all'} onChange={() => setScope('all')} />
              <span>Toutes les dates à venir ({confirmingSeries.occurrences.length})</span>
            </label>
          </fieldset>
        )}
        <p>
          {confirming?.kind === 'vehicle'
            ? 'Le véhicule sera libéré et vous recevrez une annulation par e-mail.'
            : 'La salle sera libérée et les participants recevront une annulation par e-mail.'}
        </p>
        <div className="dialog-actions">
          <button type="button" className="button button-ghost" data-autofocus onClick={() => setConfirming(null)} disabled={cancelling}>
            Conserver
          </button>
          <button type="button" className="button button-danger" onClick={() => confirming && cancel(confirming)} disabled={cancelling}>
            {cancelling && <span className="spinner" aria-hidden="true" />}
            {cancelling ? 'Annulation…' : confirmingSeries ? (scope === 'one' ? 'Annuler cette date' : 'Annuler la série') : confirming?.series ? 'Annuler la série' : 'Annuler la réservation'}
          </button>
        </div>
      </Dialog>
    </section>
  );
}

function RepeatIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17 2l4 4-4 4" />
      <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
      <path d="M7 22l-4-4 4-4" />
      <path d="M21 13v1a4 4 0 0 1-4 4H3" />
    </svg>
  );
}
