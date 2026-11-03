import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../utils/env.js';
import { prisma } from '../utils/prisma.js';
import type { AuthUser } from '@bookify/shared';

export interface AuthRequest extends Request {
  user?: AuthUser;
}

/**
 * Controleert het token en haalt rol/actief-status vers uit de database. Een token
 * blijft lang geldig; zonder deze check houdt iemand die is gedeactiveerd of een
 * lagere rol kreeg, zijn oude rechten tot het token verloopt.
 */
export async function authenticate(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ success: false, error: 'Geen autorisatie token opgegeven' });
    return;
  }

  const token = authHeader.substring(7);

  let decoded: AuthUser;
  try {
    decoded = jwt.verify(token, env.JWT_SECRET) as AuthUser;
  } catch {
    res.status(401).json({ success: false, error: 'Ongeldig of verlopen token' });
    return;
  }

  try {
    const employee = await prisma.employee.findUnique({
      where: { id: decoded.employeeId },
      select: { salonId: true, role: true, isActive: true, email: true },
    });
    if (!employee || !employee.isActive) {
      res.status(401).json({ success: false, error: 'Account is niet (meer) actief' });
      return;
    }
    req.user = { ...decoded, salonId: employee.salonId, role: employee.role, email: employee.email };
    next();
  } catch (err) {
    next(err);
  }
}

export function optionalAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;

  if (authHeader?.startsWith('Bearer ')) {
    try {
      const token = authHeader.substring(7);
      const decoded = jwt.verify(token, env.JWT_SECRET) as AuthUser;
      (req as AuthRequest).user = decoded;
    } catch {
      // Token invalid - continue without auth
    }
  }
  next();
}

/** Eigenaar en admin beheren de salon; een medewerker ziet en beheert alleen zichzelf. */
export function isManager(user?: AuthUser): boolean {
  return user?.role === 'owner' || user?.role === 'admin';
}

export function requireRole(...roles: string[]) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, error: 'Niet geautoriseerd' });
      return;
    }

    if (!roles.includes(req.user.role)) {
      res.status(403).json({ success: false, error: 'Onvoldoende rechten' });
      return;
    }

    next();
  };
}

export const requireManager = requireRole('owner', 'admin');

/** Voor routes met `:id` = medewerker: alleen die medewerker zelf, of een eigenaar/admin. */
export function requireSelfOrManager(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'Niet geautoriseerd' });
    return;
  }
  if (!isManager(req.user) && req.params.id !== req.user.employeeId) {
    res.status(403).json({ success: false, error: 'Onvoldoende rechten' });
    return;
  }
  next();
}
