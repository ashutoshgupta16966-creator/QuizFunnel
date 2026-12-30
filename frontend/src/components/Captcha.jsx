import { useState, useEffect, useCallback } from 'react';
import { getCaptcha } from '../api';

/**
 * Reusable <Captcha /> component.
 * Displays SVG captcha, input field, and refresh button.
 * Automatically loads new captcha on mount and on wrong/expired verification.
 */
export default function Captcha({
  captchaId,
  setCaptchaId,
  captchaAnswer,
  setCaptchaAnswer,
  disabled = false,
  error = '',
  onClearError,
  refreshTrigger = 0,
  idPrefix = 'form',
  isLocked = false,
  retryAfter = 0,
}) {
  const [svg, setSvg] = useState('');
  const [loading, setLoading] = useState(false);

  const fetchCaptcha = useCallback(async () => {
    try {
      setLoading(true);
      const res = await getCaptcha();
      if (res.data?.captchaId && res.data?.svg) {
        setCaptchaId(res.data.captchaId);
        setSvg(res.data.svg);
        setCaptchaAnswer('');
      }
    } catch (err) {
      console.warn('[Captcha] Failed to fetch captcha:', err.message);
    } finally {
      setLoading(false);
    }
  }, [setCaptchaId, setCaptchaAnswer]);

  // Load on mount and whenever refreshTrigger changes
  useEffect(() => {
    fetchCaptcha();
  }, [fetchCaptcha, refreshTrigger]);

  // When lockout ends, auto-refresh captcha so user gets a fresh one
  useEffect(() => {
    if (!isLocked && retryAfter === 0) {
      // no-op: only refresh when transitioning from locked -> unlocked is handled by parent via refreshTrigger
    }
  }, [isLocked, retryAfter]);

  // Auto-refresh captcha when lockout countdown reaches 0
  const [wasLocked, setWasLocked] = useState(false);
  useEffect(() => {
    if (isLocked) {
      setWasLocked(true);
    } else if (wasLocked && !isLocked) {
      setWasLocked(false);
      fetchCaptcha();
      onClearError?.();
      setCaptchaAnswer('');
    }
  }, [isLocked, wasLocked, fetchCaptcha, onClearError, setCaptchaAnswer]);

  return (
    <div className="captcha-wrapper">
      <label className="form-label" htmlFor={`${idPrefix}-captcha-input`}>
        Security Verification <span className="required-star" aria-hidden="true">*</span>
      </label>

      <div className="captcha-display-row">
        <div
          className="captcha-svg-container"
          dangerouslySetInnerHTML={{
            __html: svg || '<span class="captcha-loading-text">Loading CAPTCHA…</span>',
          }}
          title="Security CAPTCHA (case-sensitive)"
          aria-label="Security CAPTCHA image"
        />

        <button
          type="button"
          className="captcha-refresh-btn"
          onClick={() => {
            onClearError?.();
            fetchCaptcha();
          }}
          disabled={disabled || loading || isLocked}
          title={isLocked ? `Try again in ${retryAfter}s` : "Refresh CAPTCHA"}
          aria-label="Get new CAPTCHA"
        >
          <span className={`refresh-icon ${loading ? 'spinning' : ''}`} aria-hidden>
            🔄
          </span>
        </button>
      </div>

      <div className="captcha-input-container">
        <input
          id={`${idPrefix}-captcha-input`}
          type="text"
          className={`form-input captcha-input ${error ? 'form-input-error' : ''}`}
          placeholder={isLocked ? `Locked - wait ${retryAfter}s` : "Enter 5 characters (case-sensitive)"}
          value={captchaAnswer}
          onChange={(e) => {
            setCaptchaAnswer(e.target.value);
            onClearError?.();
          }}
          maxLength={6}
          disabled={disabled || isLocked}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </div>

      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  );
}

