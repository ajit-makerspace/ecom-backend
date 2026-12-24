import './env.js';

const secret = process.env.JWT_SECRET?.trim();
if (!secret) {
  throw new Error('FATAL: JWT_SECRET environment variable must be defined.');
}

export const JWT_SECRET = secret;
export const ACCESS_TOKEN_EXPIRY = process.env.ACCESS_TOKEN_EXPIRY || '15m';
export const REFRESH_TOKEN_EXPIRY_DAYS = parseInt(process.env.REFRESH_TOKEN_EXPIRY_DAYS || '30', 10);
export default JWT_SECRET;
