import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { SessionUser } from '../authz.js';
import type { BookingService } from '../bookings.js';
import type { Config } from '../config.js';
import { clientIp, requireSameOrigin, wrap } from '../http.js';
import type { RoomService } from '../rooms.js';
import type { BookingRules } from '../rules.js';
import type { Sessions } from '../session.js';
import { addDays, isValidDate, nowLocal } from '../time.js';

export function apiRouter(deps: { config: Config; sessions: Sessions; rooms: RoomService; bookings: BookingService; rules: BookingRules }): Router {
  const { config, sessions, rooms, bookings, rules } = deps;
  const router = Router();
  const userOf = (res: { locals: Record<string, unknown> }) => res.locals.user as SessionUser;

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.use(requireSameOrigin(config.PUBLIC_BASE_URL));
  router.use(
    wrap(async (req, res, next) => {
      const session = await sessions.user(req, res);
      if (!session.user) return res.status(401).json({ error: 'Authentification requise.' });
      res.locals.user = session.user;
      next();
    }),
  );

  const createLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: config.BOOKING_MAX_PER_HOUR,
    // Seules les réservations réussies comptent : un créneau refusé ne pénalise pas l'utilisateur.
    skipFailedRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (_req, res) => userOf(res).oid,
    message: { error: 'Trop de réservations en peu de temps, réessayez plus tard.' },
  });

  router.get('/me', (_req, res) => {
    const user = userOf(res);
    const now = nowLocal(rules.timeZone);
    res.json({
      user: { name: user.name, email: user.email },
      partnerDisplayName: config.PARTNER_DISPLAY_NAME,
      // Onglet Véhicules affiché seulement si un préfixe de véhicules est configuré.
      vehiclesEnabled: Boolean(config.VEHICLE_EMAIL_PREFIX),
      vehicleMaxDate: addDays(now.slice(0, 10), rules.vehicleHorizonDays ?? rules.horizonDays),
      now,
      today: now.slice(0, 10),
      maxDate: addDays(now.slice(0, 10), rules.horizonDays),
      rules: {
        timeZone: rules.timeZone,
        dayStart: rules.dayStart,
        dayEnd: rules.dayEnd,
        slotMinutes: rules.slotMinutes,
        maxDurationMinutes: rules.maxDurationMinutes,
        horizonDays: rules.horizonDays,
        allowWeekends: rules.allowWeekends,
        maxActivePerUser: config.BOOKING_MAX_ACTIVE_PER_USER,
        allowedAttendeeDomains: rules.allowedAttendeeDomains,
        vehicleMaxDurationDays: rules.vehicleMaxDurationDays ?? 0,
        vehicleHorizonDays: rules.vehicleHorizonDays ?? rules.horizonDays,
      },
    });
  });

  router.get(
    '/rooms',
    wrap(async (_req, res) => {
      res.json(await rooms.listRooms());
    }),
  );

  router.get(
    '/availability',
    wrap(async (req, res) => {
      const date = String(req.query.date ?? '');
      const today = nowLocal(rules.timeZone).slice(0, 10);
      if (!isValidDate(date) || date < today || date > addDays(today, rules.horizonDays)) {
        return res.status(400).json({ error: 'Date invalide.' });
      }
      const [list, busy] = await Promise.all([rooms.listRooms(), rooms.getDayAvailability(date, rules.dayStart, rules.dayEnd)]);
      res.json({ date, rooms: list.map((r) => ({ email: r.email, busy: busy.get(r.email) ?? null })) });
    }),
  );

  router.get('/vehicles', (_req, res) => {
    res.json(rooms.listVehicles());
  });

  // Occupation des véhicules sur 7 jours à partir de `from` (premier jour de la semaine affichée).
  router.get(
    '/vehicle-availability',
    wrap(async (req, res) => {
      const from = String(req.query.from ?? '');
      const today = nowLocal(rules.timeZone).slice(0, 10);
      if (!isValidDate(from) || from < addDays(today, -7) || from > addDays(today, rules.vehicleHorizonDays ?? rules.horizonDays)) {
        return res.status(400).json({ error: 'Date invalide.' });
      }
      const busy = await rooms.getVehicleAvailability(from);
      res.json({ from, vehicles: rooms.listVehicles().map((v) => ({ email: v.email, busy: busy.get(v.email) ?? null })) });
    }),
  );

  router.get(
    '/bookings',
    wrap(async (_req, res) => {
      res.json(await bookings.listUpcoming(userOf(res)));
    }),
  );

  router.post(
    '/bookings',
    createLimiter,
    wrap(async (req, res) => {
      res.status(201).json(await bookings.create(userOf(res), req.body, clientIp(req)));
    }),
  );

  router.delete(
    '/bookings/:id',
    wrap(async (req, res) => {
      // Série : ?occurrence=YYYY-MM-DDTHH:mm n'annule que cette date.
      const occurrence = typeof req.query.occurrence === 'string' ? req.query.occurrence.slice(0, 16) : undefined;
      await bookings.cancel(userOf(res), String(req.params.id), clientIp(req), occurrence);
      res.status(204).end();
    }),
  );

  return router;
}
