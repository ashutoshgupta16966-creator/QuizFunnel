import { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  registerStudent,
  verifyResultsAuth,
  sendSmsOtp,
  verifySmsOtp,
  resetPasswordWithOtp,
  deleteStudentAttempt,
  getStudentStatus,
} from '../api';
import { useQuiz } from '../context/QuizContext';
import { LEVELS } from '../config';
import QrModal from '../components/QrModal';
import ThemeToggle from '../components/ThemeToggle';
import DuplicateConfirmModal from '../components/DuplicateConfirmModal';
import AttemptDetailView from '../components/AttemptDetailView';
import ExitConfirmModal from '../components/ExitConfirmModal';
import RoomRoleModal from '../components/RoomRoleModal';
import StudentAiPracticeModal from '../components/StudentAiPracticeModal';
import GuidanceDrawer, { GUIDES } from '../components/GuidanceDrawer';
import Captcha from '../components/Captcha';
import RequiredStar from '../components/RequiredStar';
import BranchSelector from '../components/BranchSelector';
import { useLockout } from '../utils/useLockout';
import {
  validateRequiredText,
  validateMobileNumber,
  validatePasswordPin,
  validateBranchSelection,
  validateOtpCode,
  validateCaptchaAnswer,
  resolveBranchValue,
  cleanCustomBranch,
  splitBranchValue,
  saveLocalBranchByMobile,
  getLocalSavedBranchByMobile,
  scrollToFirstError,
} from '../utils/formValidation';

function formatTimeMMSS(seconds) {
  if (!seconds && seconds !== 0) return '00:00';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const CUMULATIVE_MAX = { 1: 10, 2: 20, 3: 35, 4: 50 };
const HISTORY_STORAGE_KEY = 'quiz_attempts_history';

export default function EntryForm() {
  const navigate = useNavigate();
  const location = useLocation();
  const { saveStudent, clearRoomSession } = useQuiz();

  // QR Modal state
  const [showQrModal, setShowQrModal] = useState(false);
  // AI Self-Practice Modal state
  const [showAiPracticeModal, setShowAiPracticeModal] = useState(false);
  const [practiceReattemptData, setPracticeReattemptData] = useState(null);
  // Soft Duplicate Attempt Warning Modal state
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  // Home screen back-button / swipe-back exit guard
  const [showHomeExitModal, setShowHomeExitModal] = useState(false);

  // Registration Form state
  const [form, setForm] = useState({ name: '', mobile: '', branch: '', customBranch: '', password: '' });
  const [errors, setErrors] = useState({});
  const branchManuallyEditedRef = useRef(false);
  const autoFilledMobileRef = useRef('');
  const [loading, setLoading] = useState(false);
  const [serverError, setServerError] = useState('');

  // Private "My Results" Modal state
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [modalMode, setModalMode] = useState('auth');
  // Modes: 'auth' | 'reset_mobile' | 'reset_otp' | 'reset_new_password' | 'dashboard'

  // Auth Form state
  const [authForm, setAuthForm] = useState({ mobile: '', password: '' });
  const [authFieldErrors, setAuthFieldErrors] = useState({});
  const [authError, setAuthError] = useState('');
  const [authLoading, setAuthLoading] = useState(false);

  // SMS OTP Reset state
  const [resetMobile, setResetMobile] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [resetFieldErrors, setResetFieldErrors] = useState({});
  const [otpNotice, setOtpNotice] = useState('');
  const [resetError, setResetError] = useState('');
  const [resetLoading, setResetLoading] = useState(false);

  // 30-Second Resend OTP Timer
  const [resendTimer, setResendTimer] = useState(0);

  // Multi-Attempt Dashboard & Detail View State
  const [authedStudentData, setAuthedStudentData] = useState(null);
  const [attemptsList, setAttemptsList] = useState([]);
  const [selectedAttemptDetail, setSelectedAttemptDetail] = useState(null); // Clicked attempt for full detail view
  const [deleteConfirmAttempt, setDeleteConfirmAttempt] = useState(null); // Attempt object to delete
  const [deleteLoading, setDeleteLoading] = useState(false);

  // Quiz Rooms Modal state
  const [showRoomRoleModal, setShowRoomRoleModal] = useState(false);
  const [roomModalStep, setRoomModalStep] = useState('select_role');
  const [roomModalPhone, setRoomModalPhone] = useState('');

  // Guidance Drawer state (ℹ️ Guide pill — screen-specific help)
  const [showGuide, setShowGuide] = useState(false);
  const [activeGuide, setActiveGuide] = useState(GUIDES.home);

  // --- CAPTCHA & LOCKOUT: registration form ---
  const [regCaptchaId, setRegCaptchaId] = useState('');
  const [regCaptchaAnswer, setRegCaptchaAnswer] = useState('');
  const [regCaptchaError, setRegCaptchaError] = useState('');
  const [regCaptchaRefresh, setRegCaptchaRefresh] = useState(0);
  const [duplicateConfirmToken, setDuplicateConfirmToken] = useState('');
  const { isLocked: regLocked, retryAfter: regRetryAfter, lockForSeconds: regLockFor, clearLockout: regClearLock } = useLockout('home_register');

  // --- CAPTCHA & LOCKOUT: My Results auth form ---
  const [authCaptchaId, setAuthCaptchaId] = useState('');
  const [authCaptchaAnswer, setAuthCaptchaAnswer] = useState('');
  const [authCaptchaError, setAuthCaptchaError] = useState('');
  const [authCaptchaRefresh, setAuthCaptchaRefresh] = useState(0);
  const { isLocked: authLocked, retryAfter: authRetryAfter, lockForSeconds: authLockFor, clearLockout: authClearLock } = useLockout('results_auth');

  // Navigation state ref for hardware & gesture back button handling
  const navigationStateRef = useRef({
    deleteConfirmAttempt,
    selectedAttemptDetail,
    showHistoryModal,
    modalMode,
    showAiPracticeModal,
    showRoomRoleModal,
    roomModalStep,
    showQrModal,
    showDuplicateModal,
    showGuide,
  });

  useEffect(() => {
    navigationStateRef.current = {
      deleteConfirmAttempt,
      selectedAttemptDetail,
      showHistoryModal,
      modalMode,
      showAiPracticeModal,
      showRoomRoleModal,
      roomModalStep,
      showQrModal,
      showDuplicateModal,
      showGuide,
    };
  });

  // ── Hardware / Gesture Back Button Navigation Engine ───────────────────────
  // Nested View Rule: If student is inside any active sub-view/modal,
  // pressing back immediately redirects/closes it safely to parent / Home Screen.
  // Home Screen Rule: ONLY on the root Home Screen does back trigger the exit confirmation modal.
  useEffect(() => {
    window.history.pushState(null, '', window.location.href);

    const handlePopState = () => {
      window.history.pushState(null, '', window.location.href);
      const state = navigationStateRef.current;

      // 0. Guidance Drawer open -> close it safely
      if (state.showGuide) {
        setShowGuide(false);
        return;
      }

      // 1. Delete confirmation modal open -> close it
      if (state.deleteConfirmAttempt) {
        setDeleteConfirmAttempt(null);
        return;
      }

      // 2. Viewing detailed attempt report -> back to attempt history dashboard
      if (state.selectedAttemptDetail) {
        setSelectedAttemptDetail(null);
        return;
      }

      // 3. Inside Results / Attempt History Modal
      if (state.showHistoryModal) {
        if (state.modalMode && state.modalMode.startsWith('reset') && state.modalMode !== 'reset_mobile') {
          setModalMode('auth');
        } else {
          setShowHistoryModal(false);
          setModalMode('auth');
        }
        return;
      }

      // 4. Inside AI Self-Practice Modal -> close safely to Home Screen
      if (state.showAiPracticeModal) {
        setShowAiPracticeModal(false);
        setPracticeReattemptData(null);
        return;
      }

      // 5. Inside Quiz Rooms Modal
      if (state.showRoomRoleModal) {
        if (state.roomModalStep && state.roomModalStep !== 'select_role') {
          setRoomModalStep('select_role');
        } else {
          setShowRoomRoleModal(false);
        }
        return;
      }

      // 6. Inside QR Code Modal -> close safely to Home Screen
      if (state.showQrModal) {
        setShowQrModal(false);
        return;
      }

      // 7. Inside Soft Duplicate Attempt Warning Modal -> close safely
      if (state.showDuplicateModal) {
        setShowDuplicateModal(false);
        return;
      }

      // 8. ROOT HOME SCREEN: Only when no sub-views or modals are active
      setShowHomeExitModal(true);
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);


  // ── Animated PWA Install State & Handlers ─────────────────────────────────
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState(null);
  const [isAppInstalled, setIsAppInstalled] = useState(() => {
    try {
      return (
        window.matchMedia('(display-mode: standalone)').matches ||
        window.navigator.standalone === true
      );
    } catch {
      return false;
    }
  });
  const [pwaSuccessMsg, setPwaSuccessMsg] = useState('');

  useEffect(() => {
    const handlePrompt = (e) => {
      e.preventDefault();
      setDeferredInstallPrompt(e);
    };

    const handleInstalled = () => {
      setIsAppInstalled(true);
      setDeferredInstallPrompt(null);
      setPwaSuccessMsg('Quiz Funnel installed successfully! 🎉');
      setTimeout(() => setPwaSuccessMsg(''), 4000);
    };

    window.addEventListener('beforeinstallprompt', handlePrompt);
    window.addEventListener('appinstalled', handleInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handlePrompt);
      window.removeEventListener('appinstalled', handleInstalled);
    };
  }, []);

  // Guarantee body and html scroll unlock on Home Screen
  useEffect(() => {
    document.documentElement.style.overflow = '';
    document.body.style.overflow = '';
    return () => {
      document.documentElement.style.overflow = '';
      document.body.style.overflow = '';
    };
  }, []);

  // Manage body scroll lock specifically for History Modal
  useEffect(() => {
    if (showHistoryModal) {
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = '';
      };
    } else {
      document.body.style.overflow = '';
    }
  }, [showHistoryModal]);

  const handleInstallApp = async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      try {
        const choice = await deferredInstallPrompt.userChoice;
        if (choice?.outcome === 'accepted') {
          setIsAppInstalled(true);
        }
      } catch { /* noop */ }
      setDeferredInstallPrompt(null);
    } else {
      const isIos = /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());
      if (isIos) {
        alert('To install on iOS: Tap the Share button (⬆️) in Safari and tap "Add to Home Screen" (➕).');
      } else {
        alert('To install: Open browser menu (⋮) and tap "Install app" or "Add to Home screen".');
      }
    }
  };

  // Auto-open Room Modal if ?joinRoom / ?openRooms query parameter or router state is present.
  // Otherwise, clear any stale roomSession from storage to guarantee default non-room quiz flow.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('joinRoom') || params.get('openRooms')) {
      setShowRoomRoleModal(true);
    } else if (location.state?.openRoomModal) {
      setRoomModalStep(location.state.initialStep || 'select_role');
      setRoomModalPhone(location.state.initialPhone || '');
      setShowRoomRoleModal(true);
    } else {
      if (clearRoomSession) clearRoomSession();
    }
  }, [location.state, clearRoomSession]);

  useEffect(() => {
    let interval = null;
    if (resendTimer > 0) {
      interval = setInterval(() => {
        setResendTimer((prev) => prev - 1);
      }, 1000);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [resendTimer]);

  // Auto-prefill saved branch (including custom "Other") when a returning student types their 10-digit phone
  useEffect(() => {
    const cleanMob = form.mobile.trim();
    if (!/^\d{10}$/.test(cleanMob)) {
      if (!branchManuallyEditedRef.current && autoFilledMobileRef.current) {
        autoFilledMobileRef.current = '';
        setForm((prev) => ({ ...prev, branch: '', customBranch: '' }));
      }
      return;
    }

    if (branchManuallyEditedRef.current) return;
    if (autoFilledMobileRef.current === cleanMob) return;

    let cancelled = false;
    const applySavedBranch = (savedBranch) => {
      if (!savedBranch || cancelled || branchManuallyEditedRef.current) return;
      const split = splitBranchValue(savedBranch);
      if (!split.branch) return;
      autoFilledMobileRef.current = cleanMob;
      setForm((prev) => ({
        ...prev,
        branch: split.branch,
        customBranch: split.customBranch,
      }));
      setErrors((prev) => ({ ...prev, branch: '', customBranch: '' }));
    };

    const localBranch = getLocalSavedBranchByMobile(cleanMob);
    if (localBranch) {
      applySavedBranch(localBranch);
    }

    getStudentStatus(cleanMob)
      .then((res) => {
        const srvBranch = res.data?.data?.branch;
        if (srvBranch) {
          applySavedBranch(srvBranch);
        }
      })
      .catch(() => {
        // Ignore 404 or offline lookup failures
      });

    return () => {
      cancelled = true;
    };
  }, [form.mobile]);

  // Registration validation
  const validateField = (fieldName, value, currentForm = form) => {
    if (fieldName === 'name') return validateRequiredText(value, 'Full name is required.');
    if (fieldName === 'mobile') return validateMobileNumber(value);
    if (fieldName === 'branch') return validateBranchSelection(value, currentForm.customBranch).branchError;
    if (fieldName === 'customBranch') return validateBranchSelection(currentForm.branch, value).customError;
    if (fieldName === 'password') return validatePasswordPin(value, 4, 'Password / PIN');
    return '';
  };

  const validate = () => {
    const e = {};
    const nameErr = validateField('name', form.name);
    const mobileErr = validateField('mobile', form.mobile);
    const { branchError, customError } = validateBranchSelection(form.branch, form.customBranch);
    const passwordErr = validateField('password', form.password);
    if (nameErr) e.name = nameErr;
    if (mobileErr) e.mobile = mobileErr;
    if (branchError) e.branch = branchError;
    if (customError) e.customBranch = customError;
    if (passwordErr) e.password = passwordErr;
    return e;
  };

  const branchValidationState = validateBranchSelection(form.branch, form.customBranch);
  const isRegValid =
    !validateField('name', form.name) &&
    !validateField('mobile', form.mobile) &&
    !branchValidationState.branchError &&
    !branchValidationState.customError &&
    !validateField('password', form.password) &&
    !validateCaptchaAnswer(regCaptchaAnswer);

  const modalHomeFormData = useMemo(
    () => ({
      ...form,
      branch: resolveBranchValue(form.branch, form.customBranch),
    }),
    [form]
  );

  const isAuthValid =
    !validateMobileNumber(authForm.mobile) &&
    !validatePasswordPin(authForm.password, 4, 'Password / PIN') &&
    !validateCaptchaAnswer(authCaptchaAnswer);

  const isResetMobileValid = !validateMobileNumber(resetMobile);
  const isResetOtpValid = !validateOtpCode(otpCode, 4);
  const isResetPasswordValid = !validatePasswordPin(newPassword, 4, 'New Password / PIN');

  const handleChange = (e) => {
    const { name, value } = e.target;
    setForm((prev) => ({ ...prev, [name]: value }));
    if (errors[name]) {
      const nextErr = validateField(name, value);
      setErrors((prev) => ({ ...prev, [name]: nextErr }));
    }
    setServerError('');
  };

  const handleBranchSelect = (nextBranch) => {
    branchManuallyEditedRef.current = true;
    const isOther = nextBranch === 'Other';
    setForm((prev) => ({
      ...prev,
      branch: nextBranch,
      customBranch: isOther ? prev.customBranch : '',
    }));
    setErrors((prev) => ({
      ...prev,
      branch: isOther || nextBranch ? '' : 'Please select your branch',
      customBranch: '',
    }));
    setServerError('');
  };

  const handleCustomBranchChange = (nextVal) => {
    branchManuallyEditedRef.current = true;
    setForm((prev) => ({ ...prev, customBranch: nextVal }));
    if (errors.customBranch) {
      const { customError } = validateBranchSelection('Other', nextVal);
      setErrors((prev) => ({ ...prev, customBranch: customError }));
    }
    setServerError('');
  };

  const handleCustomBranchBlur = () => {
    if (form.branch !== 'Other') return;
    const cleaned = cleanCustomBranch(form.customBranch);
    if (cleaned && cleaned !== form.customBranch) {
      setForm((prev) => ({ ...prev, customBranch: cleaned }));
      if (errors.customBranch) {
        setErrors((prev) => ({ ...prev, customBranch: '' }));
      }
    }
  };

  const executeRegistration = async (isConfirmed = false) => {
    if (isConfirmed) {
      setShowDuplicateModal(false);
    }
    const finalBranch = resolveBranchValue(form.branch, form.customBranch);
    if (form.branch === 'Other' && finalBranch && finalBranch !== form.customBranch) {
      setForm((prev) => ({ ...prev, customBranch: finalBranch }));
    }
    setLoading(true);
    setServerError('');
    setRegCaptchaError('');
    try {
      if (clearRoomSession) clearRoomSession();
      const res = await registerStudent({
        name:             form.name.trim(),
        mobile:           form.mobile.trim(),
        branch:           finalBranch,
        password:         form.password.trim(),
        confirmDuplicate: isConfirmed,
        captchaId:        regCaptchaId,
        captchaAnswer:    regCaptchaAnswer,
        ...(isConfirmed && duplicateConfirmToken ? { duplicateConfirmToken } : {}),
      });
      regClearLock();
      setDuplicateConfirmToken('');
      const student = res.data.data;
      saveLocalBranchByMobile(student?.mobile || form.mobile, student?.branch || finalBranch);
      saveStudent(student);
      setShowDuplicateModal(false);
      navigate(`/quiz/${student.currentLevel || 1}`);
    } catch (err) {
      if (!isConfirmed && (err.response?.status === 409 || err.response?.data?.requiresConfirmation)) {
        setDuplicateConfirmToken(err.response?.data?.duplicateConfirmToken || '');
        setShowDuplicateModal(true);
      } else {
        setShowDuplicateModal(false);
        setDuplicateConfirmToken('');
        if (err.response?.status === 429) {
          regLockFor(err.response.data.retryAfter || 15);
          setServerError(err.response.data.error || 'Too many attempts. Please wait.');
          setRegCaptchaRefresh(p => p + 1);
        } else if (err.response?.data?.captchaFailed) {
          setRegCaptchaError(err.response.data.error);
          setRegCaptchaRefresh(p => p + 1);
        } else {
          setServerError(err.response?.data?.error || 'Something went wrong. Please try again.');
          setRegCaptchaRefresh(p => p + 1);
        }
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (loading || regLocked) return;
    const errs = validate();
    const captchaErr = validateCaptchaAnswer(regCaptchaAnswer);
    if (Object.keys(errs).length || captchaErr) {
      setErrors(errs);
      if (captchaErr) setRegCaptchaError(captchaErr);
      const invalidOrder = [];
      if (errs.name) invalidOrder.push('name');
      if (errs.mobile) invalidOrder.push('mobile');
      if (errs.branch) invalidOrder.push('branch');
      if (errs.customBranch) invalidOrder.push('custom-branch');
      if (errs.password) invalidOrder.push('password');
      if (captchaErr) invalidOrder.push('register-captcha-input');
      scrollToFirstError(invalidOrder);
      return;
    }
    await executeRegistration(false);
  };

  const handleConfirmDuplicateAttempt = async () => {
    setShowDuplicateModal(false);
    await executeRegistration(true);
  };

  // Open My Results Modal
  const handleOpenResultsModal = () => {
    setModalMode('auth');
    setAuthForm({ mobile: form.mobile || '', password: '' });
    setAuthFieldErrors({});
    setResetFieldErrors({});
    setSelectedAttemptDetail(null);
    setAuthError('');
    setAuthCaptchaError('');
    setResetError('');
    setShowHistoryModal(true);
  };

  // Submit Private Auth Form -> opens Attempt History Dashboard
  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    if (authLoading || authLocked) return;
    const mobileErr = validateMobileNumber(authForm.mobile);
    const pwdErr = validatePasswordPin(authForm.password, 4, 'Password / PIN');
    const captchaErr = validateCaptchaAnswer(authCaptchaAnswer);
    if (mobileErr || pwdErr || captchaErr) {
      setAuthFieldErrors({
        ...(mobileErr ? { mobile: mobileErr } : {}),
        ...(pwdErr ? { password: pwdErr } : {}),
      });
      if (captchaErr) setAuthCaptchaError(captchaErr);
      const invalidOrder = [];
      if (mobileErr) invalidOrder.push('results-auth-mobile');
      if (pwdErr) invalidOrder.push('results-auth-password');
      if (captchaErr) invalidOrder.push('results-auth-captcha-input');
      scrollToFirstError(invalidOrder);
      return;
    }

    setAuthLoading(true);
    setAuthError('');
    setAuthCaptchaError('');
    try {
      const res = await verifyResultsAuth({
        mobile: authForm.mobile.trim(),
        password: authForm.password.trim(),
        captchaId: authCaptchaId,
        captchaAnswer: authCaptchaAnswer,
      });
      authClearLock();
      const studentData = res.data.data;
      setAuthedStudentData(studentData);

      // Smart Deduping of Attempt History
      const dbHistory = Array.isArray(studentData.attemptHistory) ? studentData.attemptHistory : [];
      const combined = [...dbHistory];

      try {
        const localSaved = JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY) || '[]');
        const matchingLocal = localSaved.filter((a) => a.mobile === authForm.mobile.trim());
        
        matchingLocal.forEach((locItem) => {
          // Check if this local item already matches a record in DB history
          const locQType = locItem.quizType || (locItem.isPractice ? 'practice' : 'normal');
          const matchingDbItem = combined.find((dbItem) => {
            const dbQType = dbItem.quizType || (dbItem.isPractice ? 'practice' : 'normal');
            if (dbQType !== locQType) return false; // Never match practice to normal or vice-versa
            const sameLevel = (dbItem.levelReached || dbItem.clearedLvl) === (locItem.levelReached || locItem.clearedLvl);
            const sameScore = (dbItem.totalScore ?? dbItem.score) === (locItem.totalScore ?? locItem.score);
            const timeDiff = Math.abs((dbItem.totalTimeTaken ?? dbItem.timeSecs ?? 0) - (locItem.totalTimeTaken ?? locItem.timeSecs ?? 0));
            return sameLevel && sameScore && timeDiff <= 5;
          });

          if (matchingDbItem) {
            if (locItem.isDisqualified) matchingDbItem.isDisqualified = true;
            if (locItem.isRoom || locItem.quizType === 'room') {
              matchingDbItem.isRoom = true;
              matchingDbItem.roomCode = locItem.roomCode || matchingDbItem.roomCode;
              matchingDbItem.quizType = 'room';
            }
          } else {
            combined.push(locItem);
          }
        });
      } catch { /* noop */ }

      // If no history array in DB but student completed an active round
      if (combined.length === 0 && studentData.status && studentData.status !== 'in-progress') {
        const isCompleted  = studentData.status === 'completed';
        const isDisqualified = Boolean(studentData.isDisqualified || studentData.status === 'disqualified');
        const clearedLevel = isCompleted ? 4 : (studentData.currentLevel || 1);
        const actualQsCount = Array.isArray(studentData.levels) && studentData.levels.length > 0
          ? studentData.levels.reduce((acc, l) => acc + (l.answers?.length || l.score || 0), 0)
          : null;
        const maxPossible  = studentData.maxPossible || actualQsCount || CUMULATIVE_MAX[clearedLevel] || 50;
        const totalScore   = studentData.totalScore ?? 0;
        const totalTime    = studentData.totalTimeTaken ?? 0;
        const accuracyPct  = maxPossible > 0 ? Math.min(100, Math.round((totalScore / maxPossible) * 100)) : 0;

        combined.push({
          attemptId: `${studentData.mobile}_${Date.now()}`,
          attemptNumber: 1,
          attemptDate: studentData.updatedAt || new Date().toISOString(),
          levelReached: clearedLevel,
          totalScore,
          maxPossible,
          accuracyPct,
          totalTimeTaken: totalTime,
          timeFormatted: formatTimeMMSS(totalTime),
          status: isDisqualified ? 'eliminated' : studentData.status,
          isDisqualified,
          isRoom: Boolean(studentData.isRoom || studentData.quizType === 'room'),
          roomCode: studentData.roomCode || '',
          quizType: studentData.quizType || 'normal',
          levelsSummary: studentData.levels || [],
        });
      }

      // Final pass: deduplicate any identical items in combined array
      const seenUnique = new Set();
      const dedupedList = [];

      // Sort chronological descending (most recent first)
      combined.sort((a, b) => new Date(b.attemptDate || b.createdAt || 0) - new Date(a.attemptDate || a.createdAt || 0));

      combined.forEach((item) => {
        // Include quizType in the signature so practice attempts never collide with normal quiz attempts
        const qType = item.quizType || (item.isPractice ? 'practice' : 'normal');
        const signature = `${qType}_${item.levelReached || item.clearedLvl || 1}_${item.totalScore ?? item.score ?? 0}_${Math.round((item.totalTimeTaken ?? item.timeSecs ?? 0) / 3)}`;
        if (!seenUnique.has(signature)) {
          seenUnique.add(signature);
          dedupedList.push(item);
        }
      });

      // Normalize clean sequential attempt numbering and ensure isDisqualified flag
      const totalCount = dedupedList.length;
      const finalizedList = dedupedList.map((item, idx) => ({
        ...item,
        isDisqualified: Boolean(item.isDisqualified || item.status === 'disqualified'),
        isRoom: Boolean(item.isRoom || item.quizType === 'room'),
        roomCode: item.roomCode || '',
        attemptNumber: totalCount - idx,
      }));

      setAttemptsList(finalizedList);
      setModalMode('dashboard');
    } catch (err) {
      if (err.response?.status === 429) {
        authLockFor(err.response.data.retryAfter || 15);
        setAuthError(err.response.data.error || 'Too many attempts. Please wait.');
        setAuthCaptchaRefresh(p => p + 1);
      } else if (err.response?.data?.captchaFailed) {
        setAuthCaptchaError(err.response.data.error);
        setAuthCaptchaRefresh(p => p + 1);
      } else {
        setAuthError(err.response?.data?.error || 'Invalid Mobile Number or Password/PIN.');
        setAuthCaptchaRefresh(p => p + 1);
      }
    } finally {
      setAuthLoading(false);
    }
  };

  // Step 1 & 2: Trigger SMS OTP
  const handleSendOtp = async (e) => {
    if (e) e.preventDefault();
    if (resetLoading) return;
    const mobileErr = validateMobileNumber(resetMobile);
    if (mobileErr) {
      setResetFieldErrors((prev) => ({ ...prev, mobile: mobileErr }));
      scrollToFirstError(['reset-mobile-input']);
      return;
    }

    setResetLoading(true);
    setResetError('');
    setOtpNotice('');
    try {
      const res = await sendSmsOtp({ mobile: resetMobile.trim() });
      const demoOtpMsg = res.data.demoOtp ? ` [Demo OTP: ${res.data.demoOtp}]` : '';
      setOtpNotice(`4-digit OTP sent to +91 ${resetMobile.trim()}.${demoOtpMsg}`);
      setResendTimer(30);
      setResetFieldErrors({});
      setModalMode('reset_otp');
    } catch (err) {
      setResetError(err.response?.data?.error || 'Failed to send SMS OTP. Check mobile number.');
    } finally {
      setResetLoading(false);
    }
  };

  // Step 3 & 4: Verify SMS OTP
  const handleVerifyOtp = async (e) => {
    e.preventDefault();
    if (resetLoading) return;
    const otpErr = validateOtpCode(otpCode, 4);
    if (otpErr) {
      setResetFieldErrors((prev) => ({ ...prev, otp: otpErr }));
      scrollToFirstError(['reset-otp-input']);
      return;
    }

    setResetLoading(true);
    setResetError('');
    try {
      await verifySmsOtp({
        mobile: resetMobile.trim(),
        otp: otpCode.trim(),
      });
      setResetFieldErrors({});
      setModalMode('reset_new_password');
    } catch (err) {
      setResetError(err.response?.data?.error || 'Invalid OTP code. Please try again.');
    } finally {
      setResetLoading(false);
    }
  };

  // Step 5: Update Password & Auto-Login
  const handleUpdatePassword = async (e) => {
    e.preventDefault();
    if (resetLoading) return;
    const pwdErr = validatePasswordPin(newPassword, 4, 'New Password / PIN');
    if (pwdErr) {
      setResetFieldErrors((prev) => ({ ...prev, newPassword: pwdErr }));
      scrollToFirstError(['reset-new-password-input']);
      return;
    }

    setResetLoading(true);
    setResetError('');
    try {
      const resetRes = await resetPasswordWithOtp({
        mobile: resetMobile.trim(),
        otp: otpCode.trim(),
        newPassword: newPassword.trim(),
      });

      const res = await verifyResultsAuth({
        mobile: resetMobile.trim(),
        password: newPassword.trim(),
        autoAuthToken: resetRes.data?.autoAuthToken,
      });
      const studentData = res.data.data;
      setAuthedStudentData(studentData);
      setAttemptsList(studentData.attemptHistory || []);
      setAuthForm({
        mobile: resetMobile.trim(),
        password: newPassword.trim(),
      });
      setModalMode('dashboard');
    } catch (err) {
      setResetError(err.response?.data?.error || 'Password update failed. Please try again.');
    } finally {
      setResetLoading(false);
    }
  };

  // Delete Attempt Handler with Instant Real-Time UI Re-render & Invalidation
  const handleDeleteAttemptConfirm = async () => {
    if (!deleteConfirmAttempt || !authedStudentData) return;
    const targetId = deleteConfirmAttempt._id || deleteConfirmAttempt.id || deleteConfirmAttempt.attemptId;
    const mobile = authedStudentData.mobile;

    setDeleteLoading(true);
    try {
      let isUnlocked = false;
      let newHistory = null;
      try {
        const res = await deleteStudentAttempt({
          mobile: authedStudentData.mobile,
          password: authForm.password?.trim() || '',
          attemptId: targetId,
        });
        if (res.data?.attemptHistory) {
          newHistory = res.data.attemptHistory;
        }
        if (res.data?.unlocked) {
          isUnlocked = true;
        }
      } catch (apiErr) {
        console.warn('[Delete Attempt] Backend API call fallback:', apiErr.message);
      }

      // Filter and sync localStorage
      try {
        const localSaved = JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY) || '[]');
        const updatedLocal = localSaved.filter((a) => {
          const id = a._id || a.id || a.attemptId;
          return id !== targetId && a.attemptDate !== deleteConfirmAttempt.attemptDate;
        });
        localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(updatedLocal));
      } catch { /* noop */ }

      // Compute remaining items
      const remaining = newHistory !== null ? newHistory : attemptsList.filter((a) => {
        const id = a._id || a.id || a.attemptId;
        return id !== targetId && a.attemptDate !== deleteConfirmAttempt.attemptDate;
      });

      setAttemptsList(remaining);

      // If all attempts for this phone number are deleted, completely invalidate and reset user session
      if (remaining.length === 0 || isUnlocked) {
        setAuthedStudentData(null);
        try {
          localStorage.removeItem(`quiz_anti_cheated_${mobile}`);
          localStorage.removeItem(`quiz_tab_switches_${mobile}`);
          sessionStorage.removeItem('quiz_student');
          sessionStorage.removeItem('room_session');
          // Also clear from localStorage history any records matching this mobile
          const localSaved = JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY) || '[]');
          const clearedLocal = localSaved.filter((a) => String(a.mobile).trim() !== String(mobile).trim());
          localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(clearedLocal));
        } catch { /* noop */ }
      }

      // Close detail view if currently open attempt was deleted
      if (selectedAttemptDetail && (selectedAttemptDetail._id || selectedAttemptDetail.attemptId) === targetId) {
        setSelectedAttemptDetail(null);
      }

      setDeleteConfirmAttempt(null);
    } catch (err) {
      alert('Failed to delete attempt: ' + (err.response?.data?.error || err.message));
    } finally {
      setDeleteLoading(false);
    }
  };

  return (
    <div className="entry-page">
      {/* Universal Top Navigation: 2 Aligned Groups (Left & Right) */}
      <header className="entry-header-nav" role="navigation" aria-label="Main Navigation">
        <div className="entry-nav-group entry-nav-group-left">
          <ThemeToggle />
          <button
            type="button"
            className="guidance-pill nav-pill-btn"
            onClick={() => {
              setActiveGuide(GUIDES.home);
              setShowGuide(true);
            }}
            title="View Home Screen Instructions"
          >
            ℹ️ <span className="btn-text">Instructions</span>
          </button>
          <button
            type="button"
            className="qr-trigger-btn nav-pill-btn"
            onClick={() => setShowQrModal(true)}
            title="Show Quiz Direct Access QR Code"
          >
            📱 <span className="btn-text">QR Code</span>
          </button>
        </div>

        <div className="entry-nav-group entry-nav-group-right">
          <button
            type="button"
            className="self-practice-btn nav-pill-btn"
            onClick={() => {
              setPracticeReattemptData(null);
              setShowAiPracticeModal(true);
            }}
            title="Self-Practice Quiz from Document or Notes"
          >
            🤖 <span className="btn-text">Self Practice</span>
          </button>
          <button
            type="button"
            className="quiz-rooms-btn nav-pill-btn"
            onClick={() => setShowRoomRoleModal(true)}
            title="Create or Join a Live Quiz Room"
          >
            🏫 <span className="btn-text">Quiz Rooms</span>
          </button>
          <button
            type="button"
            className="my-results-btn nav-pill-btn"
            onClick={handleOpenResultsModal}
            title="Access your private quiz attempts history"
          >
            🏆 <span className="btn-text">My Results</span>
          </button>
        </div>
      </header>

      <QrModal isOpen={showQrModal} onClose={() => setShowQrModal(false)} />
      <StudentAiPracticeModal
        isOpen={showAiPracticeModal}
        onClose={() => {
          setShowAiPracticeModal(false);
          setPracticeReattemptData(null);
        }}
        homeFormData={modalHomeFormData}
        reattemptData={practiceReattemptData}
      />
      <DuplicateConfirmModal
        isOpen={showDuplicateModal}
        onConfirm={handleConfirmDuplicateAttempt}
        onCancel={() => {
          setShowDuplicateModal(false);
          setDuplicateConfirmToken('');
          setRegCaptchaRefresh(p => p + 1);
        }}
      />
      <ExitConfirmModal
        isOpen={showHomeExitModal}
        title="Are you sure you want to exit?"
        subtitle="Are you sure you want to leave Quiz Funnel?"
        onCancel={() => setShowHomeExitModal(false)}
        onConfirm={() => {
          setShowHomeExitModal(false);
          window.history.go(-2);
        }}
      />
      <RoomRoleModal
        isOpen={showRoomRoleModal}
        onClose={() => {
          setShowRoomRoleModal(false);
          setRoomModalStep('select_role');
        }}
        homeFormData={modalHomeFormData}
        initialStep={roomModalStep}
        initialPhone={roomModalPhone}
      />

      <div className="entry-card">
        <div className="entry-logo" aria-hidden>🎓</div>
        <h1 className="entry-title">Quiz Funnel</h1>
        <p className="entry-subtitle">Fill in your details to begin the challenge</p>

        <form onSubmit={handleSubmit} noValidate>
          {/* Name */}
          <div className="form-group">
            <label className="form-label" htmlFor="name">
              Full Name <RequiredStar />
            </label>
            <input
              id="name" name="name" type="text"
              className={`form-input${errors.name ? ' form-input-error' : ''}`}
              placeholder="e.g. Ananya Sharma"
              value={form.name}
              onChange={handleChange}
              autoComplete="name"
              maxLength={80}
            />
            {errors.name && <p className="form-error">{errors.name}</p>}
          </div>

          {/* Mobile */}
          <div className="form-group">
            <label className="form-label" htmlFor="mobile">
              Mobile Number <RequiredStar />
            </label>
            <input
              id="mobile" name="mobile" type="tel"
              className={`form-input${errors.mobile ? ' form-input-error' : ''}`}
              placeholder="10-digit number"
              value={form.mobile}
              onChange={handleChange}
              maxLength={10}
              inputMode="numeric"
              pattern="\d{10}"
            />
            {errors.mobile && <p className="form-error">{errors.mobile}</p>}
          </div>

          {/* Branch */}
          <BranchSelector
            selectId="branch"
            selectName="branch"
            customId="custom-branch"
            customName="customBranch"
            branch={form.branch}
            customBranch={form.customBranch}
            onBranchSelect={handleBranchSelect}
            onCustomBranchChange={handleCustomBranchChange}
            onCustomBranchBlur={handleCustomBranchBlur}
            branchError={errors.branch}
            customError={errors.customBranch}
          />

          {/* Password / PIN Setup */}
          <div className="form-group">
            <label className="form-label" htmlFor="password">
              Create Password / 4-Digit PIN <RequiredStar />
            </label>
            <input
              id="password" name="password" type="password"
              className={`form-input${errors.password ? ' form-input-error' : ''}`}
              placeholder="Set a secret Password or PIN"
              value={form.password}
              onChange={handleChange}
              maxLength={20}
            />
            {errors.password ? (
              <p className="form-error">{errors.password}</p>
            ) : (
              <p className="form-hint">Used to privately view your results after the quiz.</p>
            )}
          </div>

          {/* No negative marking banner */}
          <div className="no-negative-banner" role="note">
            <span className="banner-icon" aria-hidden>🎯</span>
            <div className="banner-text">
              <strong>Note:</strong> There is <strong>NO negative marking!</strong> Make sure to attempt all questions.
            </div>
          </div>

          {serverError && (
            <div className="server-error" role="alert">{serverError}</div>
          )}

          {regLocked && (
            <div className="lockout-countdown-banner">
              <span className="lockout-icon">🔒</span>
              Too many attempts. Try again in {regRetryAfter}s
            </div>
          )}
          <Captcha
            captchaId={regCaptchaId}
            setCaptchaId={setRegCaptchaId}
            captchaAnswer={regCaptchaAnswer}
            setCaptchaAnswer={setRegCaptchaAnswer}
            disabled={loading || regLocked}
            error={regCaptchaError}
            onClearError={() => setRegCaptchaError('')}
            refreshTrigger={regCaptchaRefresh}
            idPrefix="register"
          />

          <button
            type="submit"
            id="start-quiz-btn"
            className={`btn btn-primary form-submit-btn${!isRegValid ? ' btn-incomplete' : ''}`}
            disabled={loading || regLocked}
            aria-disabled={loading || regLocked || !isRegValid}
          >
            {loading ? <><span className="btn-spinner" />Checking…</> : 'Start the Quiz →'}
          </button>
        </form>


        {/* Quiz structure info */}
        <div className="level-info">
          <p className="level-info-title">⚡ 4 Levels · Elimination Style</p>
          <div className="level-chips">
            {Object.entries(LEVELS).map(([lvl, cfg]) => (
              <span key={lvl} className="level-chip">
                L{lvl}: {cfg.questions}Q · {Math.floor(cfg.timeSeconds / 60)}m
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Footer Attribution Badge */}
      <footer className="author-attribution-badge">
        <div className="cinematic-gold-branding">
          <span className="drop-cap">C</span>REATED <span className="small-word">BY</span> ~ <span className="drop-cap">A</span>SHUTOSH <span className="drop-cap">G</span>UPTA
        </div>
      </footer>

      {/* ── Private "My Results" Auth & Multi-Attempt History Modal ───────────── */}
      {showHistoryModal && (
        <div className="modal-backdrop" onClick={() => setShowHistoryModal(false)}>
          <div className="modal-card history-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="modal-title">
                {selectedAttemptDetail ? `📊 Attempt #${selectedAttemptDetail.attemptNum} Detailed Report` :
                 modalMode === 'dashboard' ? '🏆 Attempt History Dashboard' :
                 modalMode.startsWith('reset') ? '📱 SMS OTP Password Reset' :
                 '🔒 Private Results Authentication'}
              </h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                {(modalMode === 'dashboard' || selectedAttemptDetail) && (
                  <button
                    type="button"
                    className="guidance-pill"
                    onClick={() => {
                      setActiveGuide(GUIDES.history);
                      setShowGuide(true);
                    }}
                    title="View Attempt History Instructions"
                    style={{ fontSize: '0.72rem', padding: '0.25rem 0.6rem' }}
                  >
                    ℹ️ Instructions
                  </button>
                )}
                <button
                  type="button"
                  className="modal-close-btn"
                  onClick={() => {
                    if (selectedAttemptDetail) {
                      setSelectedAttemptDetail(null);
                    } else {
                      setShowHistoryModal(false);
                    }
                  }}
                  aria-label="Close modal"
                >
                  ✕
                </button>
              </div>
            </div>

            <div className="modal-body">
              {/* ── MODE 1: Authentication Form ── */}
              {modalMode === 'auth' && (
                <form onSubmit={handleAuthSubmit} className="auth-form" noValidate>
                  <p className="auth-subtitle">
                    Enter your registered Mobile Number & Password/PIN to access your private Attempt History.
                  </p>

                  <div className="form-group">
                    <label className="form-label" htmlFor="results-auth-mobile">
                      Registered Mobile Number <RequiredStar />
                    </label>
                    <input
                      id="results-auth-mobile"
                      type="tel"
                      className={`form-input${authFieldErrors.mobile ? ' form-input-error' : ''}`}
                      placeholder="10-digit mobile number"
                      value={authForm.mobile}
                      onChange={(e) => {
                        const val = e.target.value;
                        setAuthForm({ ...authForm, mobile: val });
                        setAuthError('');
                        if (authFieldErrors.mobile) {
                          setAuthFieldErrors((prev) => ({
                            ...prev,
                            mobile: validateMobileNumber(val),
                          }));
                        }
                      }}
                      disabled={authLoading || authLocked}
                      maxLength={10}
                      inputMode="numeric"
                    />
                    {authFieldErrors.mobile && <p className="form-error">{authFieldErrors.mobile}</p>}
                  </div>

                  <div className="form-group">
                    <label className="form-label" htmlFor="results-auth-password">
                      Password / PIN <RequiredStar />
                    </label>
                    <input
                      id="results-auth-password"
                      type="password"
                      className={`form-input${authFieldErrors.password ? ' form-input-error' : ''}`}
                      placeholder="Enter your secret Password or PIN"
                      value={authForm.password}
                      onChange={(e) => {
                        const val = e.target.value;
                        setAuthForm({ ...authForm, password: val });
                        setAuthError('');
                        if (authFieldErrors.password) {
                          setAuthFieldErrors((prev) => ({
                            ...prev,
                            password: validatePasswordPin(val, 4, 'Password / PIN'),
                          }));
                        }
                      }}
                      disabled={authLoading || authLocked}
                    />
                    {authFieldErrors.password && <p className="form-error">{authFieldErrors.password}</p>}
                  </div>

                  {authError && <div className="server-error" role="alert">{authError}</div>}

                  {authLocked && (
                    <div className="lockout-countdown-banner">
                      <span className="lockout-icon">🔒</span>
                      Too many attempts. Try again in {authRetryAfter}s
                    </div>
                  )}
                  <Captcha
                    captchaId={authCaptchaId}
                    setCaptchaId={setAuthCaptchaId}
                    captchaAnswer={authCaptchaAnswer}
                    setCaptchaAnswer={setAuthCaptchaAnswer}
                    disabled={authLoading || authLocked}
                    error={authCaptchaError}
                    onClearError={() => setAuthCaptchaError('')}
                    refreshTrigger={authCaptchaRefresh}
                    idPrefix="results-auth"
                  />

                  <button
                    type="submit"
                    className={`btn btn-primary form-submit-btn${!isAuthValid ? ' btn-incomplete' : ''}`}
                    disabled={authLoading || authLocked}
                    aria-disabled={authLoading || authLocked || !isAuthValid}
                  >
                    {authLoading ? <><span className="btn-spinner" />Authenticating…</> : 'View Attempt History →'}
                  </button>

                  <div className="modal-footer-link">
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => {
                        setResetMobile(authForm.mobile || '');
                        setResetError('');
                        setResetFieldErrors({});
                        setOtpNotice('');
                        setModalMode('reset_mobile');
                      }}
                    >
                      Forgot / Reset Password via SMS OTP?
                    </button>
                  </div>
                </form>
              )}

              {/* ── MODE 2 (Step 1 & 2): SMS Mobile Input ── */}
              {modalMode === 'reset_mobile' && (
                <form onSubmit={handleSendOtp} className="auth-form" noValidate>
                  <p className="auth-subtitle">
                    Enter your registered 10-digit Mobile Number to receive a 4-digit SMS OTP.
                  </p>

                  <div className="form-group">
                    <label className="form-label" htmlFor="reset-mobile-input">
                      Registered Mobile Number <RequiredStar />
                    </label>
                    <input
                      id="reset-mobile-input"
                      type="tel"
                      className={`form-input${resetFieldErrors.mobile ? ' form-input-error' : ''}`}
                      placeholder="10-digit mobile number"
                      value={resetMobile}
                      onChange={(e) => {
                        const val = e.target.value;
                        setResetMobile(val);
                        setResetError('');
                        if (resetFieldErrors.mobile) {
                          setResetFieldErrors((prev) => ({
                            ...prev,
                            mobile: validateMobileNumber(val),
                          }));
                        }
                      }}
                      maxLength={10}
                      inputMode="numeric"
                    />
                    {resetFieldErrors.mobile && <p className="form-error">{resetFieldErrors.mobile}</p>}
                  </div>

                  {resetError && <div className="server-error" role="alert">{resetError}</div>}

                  <button
                    type="submit"
                    className={`btn btn-primary form-submit-btn${!isResetMobileValid ? ' btn-incomplete' : ''}`}
                    disabled={resetLoading}
                    aria-disabled={resetLoading || !isResetMobileValid}
                  >
                    {resetLoading ? <><span className="btn-spinner" />Sending OTP…</> : 'Send 4-Digit OTP via SMS →'}
                  </button>

                  <div className="modal-footer-link">
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => {
                        setResetFieldErrors({});
                        setResetError('');
                        setModalMode('auth');
                      }}
                    >
                      ← Back to Results Login
                    </button>
                  </div>
                </form>
              )}

              {/* ── MODE 3 (Step 3 & 4): 4-Digit OTP Verification Screen ── */}
              {modalMode === 'reset_otp' && (
                <form onSubmit={handleVerifyOtp} className="auth-form" noValidate>
                  <p className="auth-subtitle">
                    Enter the 4-digit OTP code sent to <strong>+91 {resetMobile}</strong>.
                  </p>

                  {otpNotice && <div className="form-success-banner">{otpNotice}</div>}

                  <div className="form-group">
                    <label className="form-label" htmlFor="reset-otp-input">
                      4-Digit SMS OTP <RequiredStar />
                    </label>
                    <input
                      id="reset-otp-input"
                      type="text"
                      className={`form-input otp-input${resetFieldErrors.otp ? ' form-input-error' : ''}`}
                      placeholder="• • • •"
                      value={otpCode}
                      onChange={(e) => {
                        const val = e.target.value;
                        setOtpCode(val);
                        setResetError('');
                        if (resetFieldErrors.otp) {
                          setResetFieldErrors((prev) => ({
                            ...prev,
                            otp: validateOtpCode(val, 4),
                          }));
                        }
                      }}
                      maxLength={4}
                      inputMode="numeric"
                      autoFocus
                    />
                    {resetFieldErrors.otp && <p className="form-error">{resetFieldErrors.otp}</p>}
                  </div>

                  {resetError && <div className="server-error" role="alert">{resetError}</div>}

                  <button
                    type="submit"
                    className={`btn btn-primary form-submit-btn${!isResetOtpValid ? ' btn-incomplete' : ''}`}
                    disabled={resetLoading}
                    aria-disabled={resetLoading || !isResetOtpValid}
                  >
                    {resetLoading ? <><span className="btn-spinner" />Verifying…</> : 'Verify OTP →'}
                  </button>

                  <div className="resend-timer-wrapper">
                    {resendTimer > 0 ? (
                      <span className="resend-timer-text">
                        Resend OTP in <strong>{resendTimer}s</strong>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="link-btn resend-btn"
                        onClick={handleSendOtp}
                        disabled={resetLoading}
                      >
                        Didn't receive OTP? <strong>Resend OTP</strong>
                      </button>
                    )}
                  </div>
                </form>
              )}

              {/* ── MODE 4 (Step 5): Set New Password Screen ── */}
              {modalMode === 'reset_new_password' && (
                <form onSubmit={handleUpdatePassword} className="auth-form" noValidate>
                  <p className="auth-subtitle">
                    OTP Verified! Set a new secret Password or PIN for your account.
                  </p>

                  <div className="form-group">
                    <label className="form-label" htmlFor="reset-new-password-input">
                      New Password / PIN <RequiredStar />
                    </label>
                    <input
                      id="reset-new-password-input"
                      type="password"
                      className={`form-input${resetFieldErrors.newPassword ? ' form-input-error' : ''}`}
                      placeholder="Enter new Password or PIN"
                      value={newPassword}
                      onChange={(e) => {
                        const val = e.target.value;
                        setNewPassword(val);
                        setResetError('');
                        if (resetFieldErrors.newPassword) {
                          setResetFieldErrors((prev) => ({
                            ...prev,
                            newPassword: validatePasswordPin(val, 4, 'New Password / PIN'),
                          }));
                        }
                      }}
                      maxLength={20}
                      autoFocus
                    />
                    {resetFieldErrors.newPassword && <p className="form-error">{resetFieldErrors.newPassword}</p>}
                  </div>

                  {resetError && <div className="server-error" role="alert">{resetError}</div>}

                  <button
                    type="submit"
                    className={`btn btn-primary form-submit-btn${!isResetPasswordValid ? ' btn-incomplete' : ''}`}
                    disabled={resetLoading}
                    aria-disabled={resetLoading || !isResetPasswordValid}
                  >
                    {resetLoading ? <><span className="btn-spinner" />Updating…</> : 'Update Password & View History →'}
                  </button>
                </form>
              )}

              {/* ── MODE 5: Multi-Attempt History Dashboard / Detailed View ── */}
              {modalMode === 'dashboard' && authedStudentData && (
                <div className="multi-attempt-dashboard">
                  {/* If an individual attempt card is clicked, show Detailed Performance Summary View */}
                  {selectedAttemptDetail ? (
                    <AttemptDetailView
                      attemptDetail={selectedAttemptDetail}
                      studentData={authedStudentData}
                      onBack={() => setSelectedAttemptDetail(null)}
                      onReattemptPractice={(pData) => {
                        setShowHistoryModal(false);
                        setPracticeReattemptData(pData);
                        setShowAiPracticeModal(true);
                      }}
                    />
                  ) : (
                    /* Attempt Cards History List */
                    <>
                      <div className="dashboard-user-bar">
                        <div>
                          <h3 className="user-name">{authedStudentData.name}</h3>
                          <p className="user-sub">
                            {authedStudentData.branch} · {authedStudentData.mobile}
                          </p>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => setModalMode('auth')}
                        >
                          🔒 Log Out
                        </button>
                      </div>

                      {attemptsList.length === 0 ? (
                        <div className="empty-history-state">
                          <span className="empty-icon">📜</span>
                          <p className="empty-title">No completed attempts recorded</p>
                          <p className="empty-subtext">
                            Complete a quiz round to see your attempt history listed here.
                          </p>
                        </div>
                      ) : (
                        <div className="attempts-history-list">
                          {attemptsList.map((attempt, index) => {
                            const attemptId = attempt._id || attempt.id || attempt.attemptId || index;
                            const attemptNum = attempt.attemptNumber || (attemptsList.length - index);
                            const isDisqualifiedAttempt = Boolean(attempt.isDisqualified || attempt.status === 'disqualified');
                            const isCompletedAttempt = !isDisqualifiedAttempt && attempt.status === 'completed';
                            const isRoomAttempt = Boolean(attempt.isRoom || attempt.quizType === 'room');
                            const roomCode = attempt.roomCode || '';
                            const clearedLvl = isCompletedAttempt ? 4 : (attempt.levelReached || 1);
                            const actualAttemptQs = Array.isArray(attempt.levelsSummary) && attempt.levelsSummary.length > 0
                              ? attempt.levelsSummary.reduce((acc, l) => acc + (l.answers?.length || l.score || 0), 0)
                              : null;
                            const maxPoss = attempt.maxPossible || actualAttemptQs || CUMULATIVE_MAX[clearedLvl] || 50;
                            const score = attempt.totalScore ?? 0;
                            const timeSecs = attempt.totalTimeTaken ?? 0;
                            const accuracy = attempt.accuracyPct ?? (maxPoss > 0 ? Math.round((score / maxPoss) * 100) : 0);

                            const isPracticeAttempt = Boolean(attempt.isPractice || attempt.quizType === 'practice');

                            const cardDetailData = {
                              ...attempt,
                              isDisqualified: isDisqualifiedAttempt,
                              isRoom: isRoomAttempt,
                              isPractice: isPracticeAttempt,
                              roomCode,
                              attemptNum,
                              clearedLvl,
                              maxPoss,
                              score,
                              timeSecs,
                              accuracy,
                            };

                            return (
                              <div
                                key={attemptId}
                                className={`attempt-history-card ${isDisqualifiedAttempt ? 'disqualified-card' : ''} ${isPracticeAttempt ? 'practice-card' : ''}`}
                                onClick={() => setSelectedAttemptDetail(cardDetailData)}
                                title="Click to view full detailed performance summary"
                              >
                                <div className="attempt-card-main">
                                  <div className="attempt-card-header">
                                    <div className="attempt-badge-title">
                                      <span className="attempt-number-badge">Attempt #{attemptNum}</span>
                                      {/* Dustbin delete icon restored next to Attempt #X label */}
                                      <button
                                        type="button"
                                        className="delete-attempt-btn"
                                        onClick={(e) => {
                                          e.stopPropagation(); // Prevents card click / detail modal trigger
                                          setDeleteConfirmAttempt({ ...attempt, attemptNum });
                                        }}
                                        title="Delete this attempt record"
                                        aria-label={`Delete attempt #${attemptNum}`}
                                      >
                                        🗑️
                                      </button>
                                      <span className="attempt-timestamp">
                                        {attempt.attemptDate || attempt.createdAt
                                          ? new Date(attempt.attemptDate || attempt.createdAt).toLocaleString(undefined, {
                                              dateStyle: 'medium',
                                              timeStyle: 'short',
                                            })
                                          : 'Recent Attempt'}
                                      </span>
                                    </div>

                                    <div className="attempt-actions-row">
                                      {isPracticeAttempt && (
                                        <span className="status-badge practice-badge">
                                          🤖 AI Practice {attempt.subject ? `· ${attempt.subject}` : ''}
                                        </span>
                                      )}
                                      {isRoomAttempt && (
                                        <span className="status-badge room-badge">
                                          Room Quiz 🏫 {roomCode ? `(${roomCode})` : ''}
                                        </span>
                                      )}
                                      <span className={`status-badge ${isDisqualifiedAttempt ? 'disqualified' : isCompletedAttempt ? 'completed' : 'eliminated'}`}>
                                        {isDisqualifiedAttempt ? 'Disqualified 🚫' : isCompletedAttempt ? 'Completed' : 'Eliminated'}
                                      </span>
                                    </div>
                                  </div>

                                  {/* Metrics Grid */}
                                  <div className="attempt-metrics-grid">
                                    <div className="metric-box">
                                      <span className="metric-label">Level Reached</span>
                                      <span className="metric-val">Level {clearedLvl}</span>
                                    </div>
                                    <div className="metric-box">
                                      <span className="metric-label">Total Score</span>
                                      <span className="metric-val">{score} / {maxPoss}</span>
                                    </div>
                                    <div className="metric-box">
                                      <span className="metric-label">Accuracy</span>
                                      <span className="metric-val">{accuracy}%</span>
                                    </div>
                                    <div className="metric-box">
                                      <span className="metric-label">Time Taken</span>
                                      <span className="metric-val">{formatTimeMMSS(timeSecs)}</span>
                                    </div>
                                  </div>

                                  {/* Tab-Switch Count Badge (shown only when > 0) */}
                                  {(attempt.tabSwitchCount > 0) && (
                                    <div style={{ marginTop: '0.4rem', fontSize: '0.75rem', fontWeight: 700,
                                      color: isDisqualifiedAttempt ? '#f87171' : '#fbbf24',
                                      display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                                      ⚠️ {attempt.tabSwitchCount} tab switch{attempt.tabSwitchCount > 1 ? 'es' : ''} detected
                                      {isDisqualifiedAttempt && ' — Disqualified'}
                                    </div>
                                  )}

                                  <div className="click-view-hint">
                                    <span>🔍 Click card for full detailed report →</span>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── Delete Attempt Confirmation Modal ───────────────────────────────── */}
      {deleteConfirmAttempt && (
        <div className="modal-backdrop confirm-delete-backdrop">
          <div className="modal-card confirm-delete-card">
            <div className="delete-modal-icon">⚠️</div>
            <h3 className="delete-modal-title">Delete Attempt Record?</h3>
            <p className="delete-modal-text">
              Are you sure you want to permanently delete <strong>Attempt #{deleteConfirmAttempt.attemptNum}</strong>?
              This record will be permanently removed from your results history and cannot be recovered.
            </p>

            <div className="delete-modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setDeleteConfirmAttempt(null)}
                disabled={deleteLoading}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={handleDeleteAttemptConfirm}
                disabled={deleteLoading}
              >
                {deleteLoading ? 'Deleting…' : 'Delete Permanently 🗑️'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* ── Floating Square Install Button (Bottom-Right, Home Screen Only) ── */}
      {!isAppInstalled && (
        <button
          type="button"
          id="pwa-floating-install-btn"
          className="pwa-floating-install-btn"
          onClick={handleInstallApp}
          title="Install Quiz Funnel"
          aria-label="Install Quiz Funnel App"
        >
          <span className="pwa-floating-icon" aria-hidden="true">📲</span>
        </button>
      )}

      {pwaSuccessMsg && (
        <div className="pwa-float-toast" role="status">
          {pwaSuccessMsg}
        </div>
      )}

      {/* ── Guidance Drawer (ℹ️ Guide pill) ── */}
      <GuidanceDrawer
        isOpen={showGuide}
        onClose={() => setShowGuide(false)}
        guide={activeGuide}
      />
    </div>
  );
}
