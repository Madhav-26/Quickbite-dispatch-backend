import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { AuthUser, Role } from '../types';
import { AppError } from '../utils/errors';

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      rawBody?: Buffer;
    }
  }
}

export function signToken(user: AuthUser, expiresIn: string = '24h'): string {
  return jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, {
    expiresIn: expiresIn as jwt.SignOptions['expiresIn'],
  });
}

export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  let token: string | undefined;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (typeof req.query.token === 'string' && req.query.token.length > 0) {
    // Allow ?token= for SSE EventSource clients that cannot set Authorization headers
    token = req.query.token;
  }

  if (!token) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header'));
  }

  try {
    const decoded = jwt.verify(token, config.jwtSecret) as { sub?: string; role?: Role };
    if (!decoded.sub || !decoded.role) {
      return next(new AppError(401, 'INVALID_TOKEN', 'Token payload missing sub or role'));
    }
    req.user = { id: decoded.sub, role: decoded.role };
    next();
  } catch {
    next(new AppError(401, 'INVALID_TOKEN', 'Token is invalid or expired'));
  }
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    }
    if (!roles.includes(req.user.role) && req.user.role !== 'admin') {
      return next(
        new AppError(403, 'FORBIDDEN', `Role '${req.user.role}' is not permitted for this action`)
      );
    }
    next();
  };
}
