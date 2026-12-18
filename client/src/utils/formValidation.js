/**
 * Shared validation helpers and scroll-to-error utility for QuizFunnel forms.
 * Keeps field requirements consistent across desktop and mobile without altering backend logic.
 */

export function validateRequiredText(value, message = 'This field is required') {
  if (typeof value !== 'string' || !value.trim()) {
    return message;
  }
  return '';
}

export function validateMobileNumber(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    return 'This field is required';
  }
  if (!/^\d{10}$/.test(trimmed)) {
    return 'Enter a valid 10-digit mobile number';
  }
  return '';
}

export function validatePasswordPin(value, minLength = 4, label = 'Password / PIN') {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    return 'This field is required';
  }
  if (trimmed.length < minLength) {
    return `${label} must be at least ${minLength} characters`;
  }
  return '';
}

export function validateBranch(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return 'Please select your branch';
  }
  return '';
}

export function validateOtpCode(value, length = 4) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    return 'This field is required';
  }
  if (!new RegExp(`^\\d{${length}}$`).test(trimmed)) {
    return `Enter the ${length}-digit OTP code`;
  }
  return '';
}

export function validateCaptchaAnswer(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return 'This field is required';
  }
  return '';
}

/**
 * Finds the first invalid field ID in visual order, smoothly scrolls it into view,
 * and focuses it when focusable without overriding smooth scroll.
 */
export function scrollToFirstError(orderedIds) {
  if (!Array.isArray(orderedIds) || typeof document === 'undefined') return;
  for (const id of orderedIds) {
    if (!id) continue;
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (typeof el.focus === 'function') {
        try {
          el.focus({ preventScroll: true });
        } catch {
          // Ignore focus errors on non-focusable dropzones/containers
        }
      }
      return;
    }
  }
}

/**
 * Helper to prune keys with empty string values from an error map.
 */
export function compactErrors(errorObj) {
  const next = {};
  for (const [key, msg] of Object.entries(errorObj)) {
    if (msg) next[key] = msg;
  }
  return next;
}
