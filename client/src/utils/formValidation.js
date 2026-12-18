/**
 * Shared validation helpers and scroll-to-error utility for QuizFunnel forms.
 * Keeps field requirements consistent across desktop and mobile without altering backend logic.
 */
import { STANDARD_BRANCHES } from '../config.js';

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

/**
 * Strips disallowed characters during live typing while preserving spaces so
 * users can type naturally before blur/submit cleaning.
 * Allowed: letters, spaces, hyphens, dots and ampersand.
 */
export function sanitizeCustomBranchInput(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^A-Za-z .\-&]/g, '');
}

/**
 * Cleans a custom branch before saving:
 * - Allows only letters, spaces, hyphens, dots and ampersand
 * - Collapses multiple inner spaces and trims leading/trailing spaces
 * - Limits to 30 characters
 * - Formats short acronyms (<=5 letters, e.g. "cse") to UPPERCASE,
 *   longer text (e.g. "civil engineering") to Title Case.
 */
export function cleanCustomBranch(value) {
  const collapsed = String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/[^A-Za-z .\-&]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const limited = collapsed.slice(0, 30).trim();
  if (!limited || !/[A-Za-z]/.test(limited)) {
    return '';
  }
  const exactStandard = STANDARD_BRANCHES.find((b) => b.toLowerCase() === limited.toLowerCase());
  if (exactStandard) {
    return exactStandard;
  }
  const letterCount = (limited.match(/[A-Za-z]/g) || []).length;
  if (letterCount <= 5) {
    return limited.toUpperCase();
  }
  return limited
    .toLowerCase()
    .replace(/(^|[\s.\-&])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase());
}

/**
 * Maps any saved branch string (empty, standard listed branch, or custom value)
 * into dropdown + custom input state so custom values pre-select "Other".
 */
export function splitBranchValue(savedBranch) {
  const raw = String(savedBranch ?? '').trim();
  if (!raw) return { branch: '', customBranch: '' };
  if (raw === 'Other') return { branch: 'Other', customBranch: '' };
  if (STANDARD_BRANCHES.includes(raw)) return { branch: raw, customBranch: '' };
  const cleaned = cleanCustomBranch(raw);
  if (STANDARD_BRANCHES.includes(cleaned)) return { branch: cleaned, customBranch: '' };
  return { branch: 'Other', customBranch: cleaned || raw.slice(0, 30) };
}

/**
 * Computes the final cleaned branch value sent to backend / stored.
 * Never returns the literal string "Other".
 */
export function resolveBranchValue(branch, customBranch = '') {
  const sel = String(branch ?? '').trim();
  if (!sel) return '';
  if (sel === 'Other') return cleanCustomBranch(customBranch);
  if (STANDARD_BRANCHES.includes(sel)) return sel;
  return cleanCustomBranch(sel);
}

export function validateBranchSelection(branch, customBranch = '') {
  const sel = String(branch ?? '').trim();
  if (!sel) {
    return { branchError: 'Please select your branch', customError: '' };
  }
  if (sel === 'Other') {
    const rawTrimmed = String(customBranch ?? '').trim();
    const cleaned = cleanCustomBranch(customBranch);
    if (!rawTrimmed) {
      return { branchError: '', customError: 'This field is required' };
    }
    if (!cleaned) {
      return { branchError: '', customError: 'Please enter a valid branch name' };
    }
    return { branchError: '', customError: '' };
  }
  return { branchError: '', customError: '' };
}

export function validateBranch(value, customValue = '') {
  const { branchError, customError } = validateBranchSelection(value, customValue);
  return branchError || customError || '';
}

export function saveLocalBranchByMobile(mobile, branch) {
  const cleanMob = String(mobile || '').trim().replace(/\D/g, '').slice(-10);
  const cleanBr = cleanCustomBranch(branch) || String(branch || '').trim();
  if (!/^\d{10}$/.test(cleanMob) || !cleanBr || cleanBr === 'Other' || typeof localStorage === 'undefined') {
    return;
  }
  try {
    const raw = JSON.parse(localStorage.getItem('quiz_branch_by_mobile') || '{}');
    const map = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    map[cleanMob] = cleanBr;
    localStorage.setItem('quiz_branch_by_mobile', JSON.stringify(map));
  } catch { /* noop */ }
}

export function getLocalSavedBranchByMobile(mobile) {
  const cleanMob = String(mobile || '').trim().replace(/\D/g, '').slice(-10);
  if (!/^\d{10}$/.test(cleanMob) || typeof localStorage === 'undefined') return '';
  try {
    const branchMap = JSON.parse(localStorage.getItem('quiz_branch_by_mobile') || '{}');
    if (branchMap && typeof branchMap === 'object' && branchMap[cleanMob] && branchMap[cleanMob] !== 'Other') {
      return String(branchMap[cleanMob]).trim();
    }
    const saved = JSON.parse(localStorage.getItem('quiz_attempts_history') || '[]');
    if (!Array.isArray(saved)) return '';
    const match = saved.find(
      (a) =>
        String(a?.mobile || '').trim().replace(/\D/g, '').slice(-10) === cleanMob &&
        a?.branch &&
        a.branch !== 'Other'
    );
    return match?.branch ? String(match.branch).trim() : '';
  } catch {
    return '';
  }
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
