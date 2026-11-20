import { addDays, isValidDate, isWeekend } from './time.js';

// Réservations récurrentes de salles : une série Outlook (une invitation, un lien Teams). Les dates
// sont calculées ici pour vérifier la disponibilité de la salle à chacune avant de créer la série ;
// le même calcul existe côté navigateur (web/src/recurrence.ts) pour l'aperçu du formulaire.

export type Frequency = 'weekdays' | 'weekly' | 'biweekly' | 'monthly';

export interface Recurrence {
  frequency: Frequency;
  /** Chaque semaine / toutes les 2 semaines : jours retenus, 1 = lundi … 5 = vendredi. */
  days?: number[];
  /** Dernier jour possible de la série, 'YYYY-MM-DD'. */
  until: string;
}

/** Garde-fou : chaque jour ouvré sur 90 jours donne environ 65 dates. */
export const MAX_OCCURRENCES = 100;

const GRAPH_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
const DAY_NAMES = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const GRAPH_INDEX = ['first', 'second', 'third', 'fourth', 'last'] as const;

function parts(date: string): [number, number, number] {
  return date.split('-').map(Number) as [number, number, number];
}

/** 0 = dimanche … 6 = samedi. */
export function weekdayOf(date: string): number {
  const [y, m, d] = parts(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Numéro de semaine (semaines commençant le lundi), pour « toutes les 2 semaines ». */
function weekIndex(date: string): number {
  const [y, m, d] = parts(date);
  return Math.floor((Date.UTC(y, m - 1, d) / 86_400_000 + 3) / 7);
}

/** Rang du jour dans le mois : 1 à 4, ou 5 pour « le dernier » (5e occurrence du jour dans le mois). */
export function monthlyRank(date: string): number {
  return Math.min(Math.ceil(parts(date)[2] / 7), 5);
}

/** n-ième jour `weekday` du mois (rang 5 = dernier), 'YYYY-MM-DD'. */
function nthWeekday(year: number, month: number, weekday: number, rank: number): string {
  if (rank === 5) {
    const last = new Date(Date.UTC(year, month, 0));
    const offset = (last.getUTCDay() - weekday + 7) % 7;
    return new Date(Date.UTC(year, month - 1, last.getUTCDate() - offset)).toISOString().slice(0, 10);
  }
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((weekday - first + 7) % 7) + (rank - 1) * 7;
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

/**
 * Dates de la série, de `startDate` (incluse) à `until`. S'arrête au-delà de MAX_OCCURRENCES : une
 * liste plus longue que la limite signale une série trop longue.
 */
export function occurrenceDates(startDate: string, rec: Recurrence): string[] {
  const dates: string[] = [];
  if (!isValidDate(startDate) || !isValidDate(rec.until)) return dates;
  if (rec.frequency === 'monthly') {
    const weekday = weekdayOf(startDate);
    const rank = monthlyRank(startDate);
    let [year, month] = parts(startDate);
    while (dates.length <= MAX_OCCURRENCES) {
      const date = nthWeekday(year, month, weekday, rank);
      if (date > rec.until) break;
      if (date >= startDate) dates.push(date);
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
    return dates;
  }
  const days = rec.frequency === 'weekdays' ? [1, 2, 3, 4, 5] : (rec.days ?? []);
  const interval = rec.frequency === 'biweekly' ? 2 : 1;
  const firstWeek = weekIndex(startDate);
  for (let date = startDate; date <= rec.until && dates.length <= MAX_OCCURRENCES; date = addDays(date, 1)) {
    if (days.includes(weekdayOf(date)) && (weekIndex(date) - firstWeek) % interval === 0) dates.push(date);
  }
  return dates;
}

/** « lundi », « lundi et jeudi », « lundi, mardi et jeudi » */
function joinDays(days: number[]): string {
  const names = [...days].sort((a, b) => a - b).map((d) => DAY_NAMES[d]!);
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} et ${names[names.length - 1]}`;
}

/** « Chaque semaine, le lundi et jeudi », « Chaque mois, le 2e mardi »… */
export function recurrenceLabel(startDate: string, rec: Recurrence): string {
  switch (rec.frequency) {
    case 'weekdays':
      return 'Chaque jour ouvré';
    case 'weekly':
      return `Chaque semaine, le ${joinDays(rec.days ?? [])}`;
    case 'biweekly':
      return `Toutes les 2 semaines, le ${joinDays(rec.days ?? [])}`;
    case 'monthly': {
      const rank = monthlyRank(startDate);
      return `Chaque mois, le ${rank === 1 ? '1er' : rank === 5 ? 'dernier' : `${rank}e`} ${DAY_NAMES[weekdayOf(startDate)]}`;
    }
  }
}

/** Vérifie la série ; retourne un message d'erreur ou null. `maxDate` = dernier jour réservable. */
export function validateRecurrence(startDate: string, rec: Recurrence, maxDate: string, allowWeekends: boolean): string | null {
  if (!isValidDate(rec.until)) return 'Date de fin de la série invalide.';
  if (rec.until <= startDate) return 'La date de fin de la série doit être après la première date.';
  if (rec.until > maxDate) return `La série doit se terminer au plus tard le ${maxDate.split('-').reverse().join('/')}.`;
  if (rec.frequency === 'weekly' || rec.frequency === 'biweekly') {
    const days = rec.days ?? [];
    if (days.length === 0) return 'Choisissez au moins un jour de la semaine.';
    if (days.some((d) => !Number.isInteger(d) || d < 0 || d > 6 || (!allowWeekends && (d === 0 || d === 6)))) return 'Jour de la semaine invalide.';
    if (!days.includes(weekdayOf(startDate))) return `La série doit comprendre le jour de la première date (${DAY_NAMES[weekdayOf(startDate)]}).`;
  }
  const dates = occurrenceDates(startDate, rec);
  if (dates.length > MAX_OCCURRENCES) return `Une série compte au plus ${MAX_OCCURRENCES} dates.`;
  if (dates.length < 2) return 'La série doit compter au moins 2 dates : avancez la date de fin.';
  if (!allowWeekends && dates.some(isWeekend)) return 'Les réservations le week-end ne sont pas autorisées.';
  return null;
}

/** Récurrence au format Microsoft Graph (patternedRecurrence). */
export function graphRecurrence(startDate: string, rec: Recurrence, timeZone: string, endDate = rec.until): Record<string, unknown> {
  const range = { type: 'endDate', startDate, endDate, recurrenceTimeZone: timeZone };
  if (rec.frequency === 'monthly') {
    return {
      pattern: { type: 'relativeMonthly', interval: 1, daysOfWeek: [GRAPH_DAYS[weekdayOf(startDate)]], index: GRAPH_INDEX[monthlyRank(startDate) - 1] },
      range,
    };
  }
  const days = rec.frequency === 'weekdays' ? [1, 2, 3, 4, 5] : [...(rec.days ?? [])].sort((a, b) => a - b);
  return {
    pattern: { type: 'weekly', interval: rec.frequency === 'biweekly' ? 2 : 1, daysOfWeek: days.map((d) => GRAPH_DAYS[d]), firstDayOfWeek: 'monday' },
    range,
  };
}
