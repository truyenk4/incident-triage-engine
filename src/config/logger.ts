import pino from 'pino';
import { env } from './env.js';

// ── Logger ──

export const logger = pino({
  name: 'incident-triage-engine',
  level: env.LOG_LEVEL,
});

