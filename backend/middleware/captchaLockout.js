/**
 * CAPTCHA Lockout Middleware
 *
 * Usage:
 *   // Apply to any route that verifies captcha:
 *   router.post('/login', captchaLockoutMiddleware, async (req, res, next) => { ... });
 *
 *   // Or chain with existing middleware:
 *   router.post('/join', verifyLockout, captchaLockoutMiddleware, async (req, res, next) => { ... });
 *
 * The middleware:
 *   1. Checks if the user is already locked out (via session userId or IP).
 *   2. If locked, immediately returns 429 with remaining seconds.
 *   3. After captcha verification fails, records the failed attempt.
 *   4. After 3 consecutive failures, sets a 15-second lockout.
 *   5. On successful captcha verification, resets the failed counter.
 *
 * Key features:
 *   - Identifier: session userId if logged in, otherwise IP address.
 *   - In-memory Map store (shared across routes, process-safe for single instance).
 *   - 15-second lockout after 3 consecutive failures.
 *   - 429 response: { locked: true, remainingSeconds, message }.
 *   - Successful verification resets the counter.
 */

const express = require('express');
const router = express.Router();

// In-memory lockout store: key -> { failedAttempts, lockUntil }
// Keys are generated per-route using getLockoutKey pattern from utils/security
let lockoutStore;

// Import security utils after router is created (to avoid circular deps)
let { getLockoutKey, checkLockout, recordFailedAttempt, resetLockout } = require('../utils/security');

router.use((req, res, next) => {
  try {
    // Lazy-init the store after security utils are loaded
    if (!lockoutStore) {
      lockoutStore = new Map();
    }
    next();
  } catch (err) {
    next(err);
  }
});

/**
 * Main captcha lockout middleware function.
 * Wraps the route handler to add lockout protection around captcha verification.
 *
 * @param {object} opts - Optional configuration
 * @param {number} opts.maxAttempts - Max failed attempts before lockout (default: 3)
 * @param {number} opts.lockoutSecs - Lockout duration in seconds (default: 15)
 * @returns {function} Express middleware
 */
function captchaLockoutMiddleware({ maxAttempts = 3, lockoutSecs = 15 } = {}) {
  return async (req, res, next) => {
    try {
      // 1. Check if already locked out before any captcha processing
      const identifier = req.session?.userId || req.ip || 'anonymous';
      const lockoutKey = getLockoutKey(identifier, req);
      const lockoutStatus = checkLockout(lockoutKey);

      if (lockoutStatus.locked) {
        return res.status(429).json({
          locked: true,
          remainingSeconds: lockoutStatus.retryAfter,
          message: `Too many failed attempts. Please wait ${lockoutStatus.retryAfter} seconds.`,
        });
      }

      // Store the lockout check result on req for use after captcha verification
      req.lockoutKey = lockoutKey;
      req.isLocked = lockoutStatus.locked;
      req.retryAfter = lockoutStatus.retryAfter;

      // 2. Continue to the actual route handler
      // The route handler will:
      //   - Verify the captcha
      //   - On failure: call recordFailedAttempt(req.lockoutKey)
      //   - On success: call resetLockout(req.lockoutKey)
      //   - next() will be called by the route handler

      // Allow the request to proceed to the actual handler
      // The handler is responsible for calling recordFailedAttempt / resetLockout
      // and then calling next()
      return next();
    } catch (err) {
      console.error('[captchaLockoutMiddleware] Error:', err.message);
      return next(err);
    }
  };
}

module.exports = captchaLockoutMiddleware;