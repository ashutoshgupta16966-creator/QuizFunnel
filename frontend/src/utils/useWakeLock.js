import { useEffect, useRef } from 'react';

/**
 * Reusable Screen Wake Lock hook for Quiz Room and Self Practice screens.
 * Keeps the screen awake without altering or suppressing tab-switch detection.
 * Re-acquires automatically on visibilitychange when returning while enabled.
 */
export function useWakeLock(enabled) {
  const sentinelRef = useRef(null);
  const enabledRef = useRef(Boolean(enabled));

  useEffect(() => {
    enabledRef.current = Boolean(enabled);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      if (sentinelRef.current) {
        sentinelRef.current.release().catch(() => {});
        sentinelRef.current = null;
      }
      return undefined;
    }

    let cancelled = false;

    const releaseWakeLock = async () => {
      const active = sentinelRef.current;
      sentinelRef.current = null;
      if (active) {
        try {
          await active.release();
        } catch (err) {
          console.warn('[WakeLock] Release warning:', err?.message || err);
        }
      }
    };

    const acquireWakeLock = async () => {
      if (cancelled || !enabledRef.current) return;
      if (typeof navigator === 'undefined' || !navigator.wakeLock?.request) {
        console.warn('[WakeLock] Screen Wake Lock API is not supported in this browser.');
        return;
      }
      if (document.visibilityState !== 'visible') return;
      if (sentinelRef.current && !sentinelRef.current.released) return;

      try {
        const sentinel = await navigator.wakeLock.request('screen');
        if (cancelled || !enabledRef.current) {
          sentinel.release().catch(() => {});
          return;
        }
        sentinelRef.current = sentinel;
        sentinel.addEventListener('release', () => {
          if (sentinelRef.current === sentinel) {
            sentinelRef.current = null;
          }
        });
      } catch (err) {
        console.warn('[WakeLock] Unable to acquire screen wake lock:', err?.message || err);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && enabledRef.current) {
        acquireWakeLock();
      }
    };

    acquireWakeLock();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      releaseWakeLock();
    };
  }, [enabled]);
}

export default useWakeLock;
