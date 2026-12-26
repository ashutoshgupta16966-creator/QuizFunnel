import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuiz } from '../context/QuizContext';
import { createRoom, createAiRoom, parseAiQuizDocument, joinRoom, rejoinRoom, checkReattemptStatus, getAdminRooms, renameRoom, deleteRoom, previewCloneRoom, cloneRoom, sendAdminOtp, verifyAdminOtp, resetAdminPin, generateMcqOptions, sendSmsOtp, verifySmsOtp, resetPasswordWithOtp, updateAiQuestionAnswer, getStudentStatus } from '../api';
import { joinStudentRoomSocket } from '../utils/socket';
import { calculateQuizStructure } from '../config';
import ThemeToggle from './ThemeToggle';
import GuidanceDrawer, { GUIDES } from './GuidanceDrawer';
import Captcha from './Captcha';
import RequiredStar from './RequiredStar';
import BranchSelector from './BranchSelector';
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

/**
 * Generate a random, readable 6-character room code.
 * E.g. "ROOM42", "QUIZ89", "LIVE73"
 */
function generateRandomRoomCode() {
  const prefixes = ['ROOM', 'QUIZ', 'CODE', 'LIVE', 'FUN'];
  const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
  const num = Math.floor(10 + Math.random() * 90); // 2-digit number
  return `${prefix}${num}`;
}

/**
 * Group rooms by formatted calendar date (e.g. "Sep 6, 2026")
 */
function groupRoomsByDate(rooms) {
  const groups = {};
  for (const r of rooms) {
    const d = new Date(r.createdAt || Date.now());
    const dateKey = d.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    if (!groups[dateKey]) groups[dateKey] = [];
    groups[dateKey].push(r);
  }
  return groups;
}

/**
 * Format ISO date string into readable 12-hour time (e.g. "11:30 PM")
 */
function formatRoomTime(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

export default function RoomRoleModal({ isOpen, onClose, homeFormData = {}, initialStep = 'select_role', initialPhone = '' }) {
  const navigate = useNavigate();
  const { saveStudent, setRoomSession } = useQuiz();

  const modalCardRef = useRef(null);
  const [step, setStep] = useState(initialStep || 'select_role');
  // steps: 'select_role' | 'admin_create' | 'admin_rejoin' | 'admin_my_rooms_auth' | 'admin_my_rooms_list' | 'student_join' | 'waiting_approval'

  const [adminCreateErrors, setAdminCreateErrors] = useState({});
  const [aiDetailsErrors, setAiDetailsErrors] = useState({});
  const [aiUploadFileError, setAiUploadFileError] = useState('');
  const [myRoomsErrors, setMyRoomsErrors] = useState({});
  const [adminOtpFieldErrors, setAdminOtpFieldErrors] = useState({});
  const [studentFieldErrors, setStudentFieldErrors] = useState({});

  // ── Pending Approval State ───────────────────────────────────────────────────
  const [pendingData, setPendingData] = useState(null);
  const [approvalDenied, setApprovalDenied] = useState(false);
  const [approvalSuccess, setApprovalSuccess] = useState(false);
  const [approvedPayload, setApprovedPayload] = useState(null);

  // ── Guidance Drawer state ─────────────────────────────────────────────────────
  const [showGuide, setShowGuide] = useState(false);

  // ── Admin Create form state ──────────────────────────────────────────────────
  const [adminForm, setAdminForm] = useState({
    adminName: '',
    adminPhone: '',
    roomCode: '',
    roomPassword: '',
    quizTitle: '',
    progressionMode: 'level_gated',
    timerMinutes: 15,
    timerSeconds: 0,
  });
  const [adminLoading, setAdminLoading] = useState(false);
  const [adminError, setAdminError] = useState('');
  // Per-level timer: { 1: minutes, 2: minutes, 3: minutes, 4: minutes }
  const [adminLevelTimerMins, setAdminLevelTimerMins] = useState({ 1: 15, 2: 12, 3: 10, 4: 8 });
  const [adminLevelTimerSecs, setAdminLevelTimerSecs] = useState({ 1: 0, 2: 0, 3: 0, 4: 0 });

  // ── Admin Rejoin form state ──────────────────────────────────────────────────
  const [rejoinForm, setRejoinForm] = useState({
    adminPhone: '',
    roomCode: '',
    roomPassword: '',
  });
  const [rejoinLoading, setRejoinLoading] = useState(false);
  const [rejoinError, setRejoinError] = useState('');

  // ── My Live Rooms state ──────────────────────────────────────────────────────
  const [myRoomsPhone, setMyRoomsPhone] = useState(initialPhone || '');
  const [myRoomsPin, setMyRoomsPin] = useState('');
  const [myRoomsLoading, setMyRoomsLoading] = useState(false);
  const [myRoomsError, setMyRoomsError] = useState('');
  const [myRoomsList, setMyRoomsList] = useState([]);

  // ── Admin Host Forgot PIN (Demo OTP) state ──────────────────────────────────
  const [adminOtpCode, setAdminOtpCode] = useState('');
  const [adminNewPin, setAdminNewPin] = useState('');
  const [adminOtpNotice, setAdminOtpNotice] = useState('');
  const [adminOtpError, setAdminOtpError] = useState('');
  const [adminOtpLoading, setAdminOtpLoading] = useState(false);
  const [adminResendTimer, setAdminResendTimer] = useState(0);

  useEffect(() => {
    let interval = null;
    if (adminResendTimer > 0) {
      interval = setInterval(() => {
        setAdminResendTimer((prev) => prev - 1);
      }, 1000);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [adminResendTimer]);

  // ── History Hub Rename & Delete state ────────────────────────────────────────
  const [editingRoomCode, setEditingRoomCode] = useState(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [renameLoading, setRenameLoading] = useState(false);
  const [deleteConfirmRoom, setDeleteConfirmRoom] = useState(null);
  const [deleteLoading, setDeleteLoading] = useState(false);

  // ── Room Clone Flow State ────────────────────────────────────────────────────
  const [cloneSource, setCloneSource] = useState(null); // preview payload from /clone-preview
  const [cloneSourceMeta, setCloneSourceMeta] = useState(null); // original list card ref for auth
  const [cloneNewPassword, setCloneNewPassword] = useState('');
  const [clonePasswordError, setClonePasswordError] = useState('');
  const [cloneLoadingPreview, setCloneLoadingPreview] = useState(''); // roomCode being loaded
  const [cloneError, setCloneError] = useState('');
  const [cloneCreating, setCloneCreating] = useState(false);
  const [cloneRequestId, setCloneRequestId] = useState('');
  const [isCloneEditMode, setIsCloneEditMode] = useState(false);
  const cloneSubmittingRef = useRef(false);

  // ── Student form state ───────────────────────────────────────────────────────
  const [studentForm, setStudentForm] = useState({
    roomCode: '',
    roomPassword: '',
    name: '',
    mobile: '',
    branch: '',
    customBranch: '',
    password: '',
  });
  const studentBranchEditedRef = useRef(false);
  const studentAutoFilledMobileRef = useRef('');
  const [studentLoading, setStudentLoading] = useState(false);
  const [studentError, setStudentError] = useState('');

  // ── Student PIN Reset (Forgot PIN) OTP state ──────────────────────────────
  const [studentPinResetStep, setStudentPinResetStep] = useState(null); // null | 'send_otp' | 'verify_otp' | 'new_pin'
  const [studentPinResetOtp, setStudentPinResetOtp] = useState('');
  const [studentPinResetNewPin, setStudentPinResetNewPin] = useState('');
  const [studentPinResetLoading, setStudentPinResetLoading] = useState(false);
  const [studentPinResetError, setStudentPinResetError] = useState('');
  const [studentPinResetNotice, setStudentPinResetNotice] = useState('');
  const [studentPinVerifiedOtp, setStudentPinVerifiedOtp] = useState('');

  // ── CAPTCHA & LOCKOUT: student join ──
  const [joinCaptchaId, setJoinCaptchaId]       = useState('');
  const [joinCaptchaAnswer, setJoinCaptchaAnswer] = useState('');
  const [joinCaptchaError, setJoinCaptchaError]   = useState('');
  const [joinCaptchaRefresh, setJoinCaptchaRefresh] = useState(0);
  const { isLocked: joinLocked, retryAfter: joinRetryAfter, lockForSeconds: joinLockFor, clearLockout: joinClearLock } = useLockout('room_join');

  // ── CAPTCHA & LOCKOUT: My Live Rooms ──
  const [myRoomsCaptchaId, setMyRoomsCaptchaId]       = useState('');
  const [myRoomsCaptchaAnswer, setMyRoomsCaptchaAnswer] = useState('');
  const [myRoomsCaptchaError, setMyRoomsCaptchaError]   = useState('');
  const [myRoomsCaptchaRefresh, setMyRoomsCaptchaRefresh] = useState(0);
  const { isLocked: myRoomsLocked, retryAfter: myRoomsRetryAfter, lockForSeconds: myRoomsLockFor, clearLockout: myRoomsClearLock } = useLockout('my_rooms');

  // ── CAPTCHA: Admin AI Upload ──
  const [adminAiCaptchaId, setAdminAiCaptchaId]       = useState('');
  const [adminAiCaptchaAnswer, setAdminAiCaptchaAnswer] = useState('');
  const [adminAiCaptchaError, setAdminAiCaptchaError]   = useState('');
  const [adminAiCaptchaRefresh, setAdminAiCaptchaRefresh] = useState(0);

  // ── AI Quiz Generator state ──────────────────────────────────────────────────
  const [aiForm, setAiForm] = useState({
    adminName: homeFormData?.name || '',
    adminPhone: homeFormData?.mobile || '',
    quizTitle: '',
    roomCode: '',
    roomPassword: '',
    progressionMode: 'level_gated',
    timerMinutes: 15,
    timerSeconds: 0,
  });
  const [aiFiles, setAiFiles] = useState([]); // [{ file, name, size, type, previewUrl }]
  const [aiParsing, setAiParsing] = useState(false);
  const [aiParseError, setAiParseError] = useState('');
  const [aiResult, setAiResult] = useState({ subject: '', unit: '', questions: [] });
  const [aiSaving, setAiSaving] = useState(false);
  const [aiDetailsError, setAiDetailsError] = useState('');
  const [aiReviewError, setAiReviewError] = useState('');
  const [generatingOptionsIdx, setGeneratingOptionsIdx] = useState(null);
  const [optGenErrors, setOptGenErrors] = useState({});
  const [aiBulkFormatMode, setAiBulkFormatMode] = useState('manual'); // 'manual' | 'all_mcq' | 'all_direct'
  const [answerSavedStatus, setAnswerSavedStatus] = useState({}); // { [qIdx]: 'confirmation message' }
  const [answerSavingIdx, setAnswerSavingIdx] = useState(null);
  // Per-level timer for AI room: { 1: minutes, 2: minutes, 3: minutes, 4: minutes }
  const [aiLevelTimerMins, setAiLevelTimerMins] = useState({ 1: 15, 2: 12, 3: 10, 4: 8 });
  const [aiLevelTimerSecs, setAiLevelTimerSecs] = useState({ 1: 0, 2: 0, 3: 0, 4: 0 });
  const [editingQuestionIdxs, setEditingQuestionIdxs] = useState({});
  const [confirmedQuestionIdxs, setConfirmedQuestionIdxs] = useState({});

  const aiStructure = useMemo(() => {
    if (!aiResult.questions || aiResult.questions.length === 0) return null;
    if (isCloneEditMode && cloneSource?.summary) {
      const counts = new Map();
      for (const q of aiResult.questions) {
        const lvl = Number(q?.level) || 1;
        counts.set(lvl, (counts.get(lvl) || 0) + 1);
      }
      const levelNums = Array.from(counts.keys()).sort((a, b) => a - b);
      const levels = levelNums.map((lvl) => {
        const orig = (cloneSource.summary.levels || []).find((l) => l.level === lvl);
        return {
          level: lvl,
          questions: counts.get(lvl) || 0,
          cutoff: orig ? orig.cutoff : 0,
        };
      });
      return {
        totalQuestions: aiResult.questions.length,
        totalLevels: levels.length,
        levels,
      };
    }
    return calculateQuizStructure(aiResult.questions.length);
  }, [aiResult.questions, isCloneEditMode, cloneSource]);

  const aiActualLevels = useMemo(() => {
    if (isCloneEditMode && aiStructure?.levels?.length > 0) {
      return aiStructure.levels.map((l) => l.level);
    }
    if (aiStructure && aiStructure.totalLevels >= 1) {
      return Array.from({ length: aiStructure.totalLevels }, (_, i) => i + 1);
    }
    if (!aiResult.questions || aiResult.questions.length === 0) return [1, 2, 3, 4];
    const maxL = Math.max(...aiResult.questions.map((q) => Number(q.level) || 1), 1);
    return Array.from({ length: maxL }, (_, i) => i + 1);
  }, [aiStructure, aiResult.questions, isCloneEditMode]);

  // ── Scroll lock while modal is open and safely release when closed ──────────
  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = '';
      };
    } else {
      document.body.style.overflow = '';
    }
  }, [isOpen]);

  // ── Reset / Initialize state when modal opens ─────────────────────────────────
  useEffect(() => {
    if (isOpen) {
      const targetStep = initialStep || 'select_role';
      const targetPhone = initialPhone || sessionStorage.getItem('room_admin_phone') || '';
      setStep(targetStep);
      setAdminError('');
      setRejoinError('');
      setStudentError('');
      setJoinCaptchaError('');
      setMyRoomsError('');
      setMyRoomsCaptchaError('');
      setMyRoomsLoading(false);
      setAdminAiCaptchaError('');
      setAdminOtpCode('');
      setAdminNewPin('');
      setAdminOtpNotice('');
      setAdminOtpError('');
      setAdminOtpLoading(false);
      setPendingData(null);
      setApprovalDenied(false);
      setApprovalSuccess(false);
      setApprovedPayload(null);
      setEditingRoomCode(null);
      setDeleteConfirmRoom(null);
      setCloneSource(null);
      setCloneSourceMeta(null);
      setCloneNewPassword('');
      setClonePasswordError('');
      setCloneLoadingPreview('');
      setCloneError('');
      setCloneCreating(false);
      setCloneRequestId('');
      setIsCloneEditMode(false);
      cloneSubmittingRef.current = false;
      setAiFiles([]);
      setAiParsing(false);
      setAiParseError('');
      setAiResult({ subject: '', unit: '', questions: [] });
      setAiSaving(false);
      setAiDetailsError('');
      setAiReviewError('');
      setAiBulkFormatMode('manual');
      setAdminCreateErrors({});
      setAiDetailsErrors({});
      setAiUploadFileError('');
      setMyRoomsErrors({});
      setAdminOtpFieldErrors({});
      setStudentFieldErrors({});

      if (targetPhone) {
        setMyRoomsPhone(targetPhone);
        if (targetStep === 'admin_my_rooms_list') {
          setMyRoomsLoading(true);
          const savedPin = sessionStorage.getItem('room_admin_pin') || '';
          const savedNavToken = sessionStorage.getItem('room_admin_nav_token') || '';
          getAdminRooms(targetPhone, savedPin, savedNavToken ? { hostNavToken: savedNavToken } : {})
            .then((res) => {
              setMyRoomsList(res.data?.data?.rooms || []);
              if (res.data?.data?.hostNavToken) {
                sessionStorage.setItem('room_admin_nav_token', res.data.data.hostNavToken);
              }
            })
            .catch((err) => {
              if (err.response?.status === 400 || err.response?.status === 401) {
                setStep('admin_my_rooms_auth');
                setMyRoomsError('Please verify your PIN and CAPTCHA to view your rooms.');
              }
              setMyRoomsList([]);
            })
            .finally(() => {
              setMyRoomsLoading(false);
            });
        }
      } else if (targetStep !== 'admin_my_rooms_list') {
        setMyRoomsList([]);
      }

      const homeSplit = splitBranchValue(homeFormData.branch);
      studentBranchEditedRef.current = Boolean(homeSplit.branch);
      studentAutoFilledMobileRef.current = homeSplit.branch ? (homeFormData.mobile || '') : '';
      setStudentForm((prev) => ({
        ...prev,
        name: homeFormData.name || prev.name || '',
        mobile: homeFormData.mobile || prev.mobile || '',
        branch: homeSplit.branch || prev.branch || '',
        customBranch: homeSplit.branch ? homeSplit.customBranch : (prev.customBranch || ''),
        password: homeFormData.password || prev.password || '',
      }));
    }
  }, [isOpen, initialStep, initialPhone, homeFormData]);

  // Reset modal scroll position whenever switching between steps
  useEffect(() => {
    if (isOpen && modalCardRef.current) {
      modalCardRef.current.scrollTop = 0;
    }
  }, [isOpen, step]);

  // Auto-prefill saved branch (including custom "Other") in Join Room when returning student enters phone
  useEffect(() => {
    if (!isOpen || step !== 'student_join') return;
    const cleanMob = studentForm.mobile.trim();
    if (!/^\d{10}$/.test(cleanMob)) {
      if (!studentBranchEditedRef.current && studentAutoFilledMobileRef.current) {
        studentAutoFilledMobileRef.current = '';
        setStudentForm((prev) => ({ ...prev, branch: '', customBranch: '' }));
      }
      return;
    }

    if (studentBranchEditedRef.current) return;
    if (studentAutoFilledMobileRef.current === cleanMob) return;

    let cancelled = false;
    const applySavedBranch = (savedBranch) => {
      if (!savedBranch || cancelled || studentBranchEditedRef.current) return;
      const split = splitBranchValue(savedBranch);
      if (!split.branch) return;
      studentAutoFilledMobileRef.current = cleanMob;
      setStudentForm((prev) => ({
        ...prev,
        branch: split.branch,
        customBranch: split.customBranch,
      }));
      setStudentFieldErrors((prev) => ({ ...prev, branch: '', customBranch: '' }));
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
        // Ignore 404 or offline lookup errors
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, step, studentForm.mobile]);

  // ── Listen for Host Re-Attempt Approval / Denial ──────────────────────────────
  useEffect(() => {
    if (step !== 'waiting_approval' || !pendingData?.roomCode || !pendingData?.mobile) return;

    let isSubscribed = true;

    const handleApproved = (data) => {
      if (!isSubscribed) return;
      // Only record that approval happened + stash payload for "Start Quiz" button.
      // Do NOT call saveStudent / setRoomSession / joinSocket here —
      // the actual reset happens when the student clicks "Start Quiz Now",
      // which calls POST /join to let the server mark the reattempt consumed
      // and reset the student stats to Level 1.
      setApprovalSuccess(true);
      setApprovedPayload({
        studentObj: data?.student || null,
        roomObj: data?.room || { roomCode: pendingData.roomCode },
      });
    };

    const handleDenied = () => {
      if (!isSubscribed) return;
      setApprovalDenied(true);
    };

    // 1. Socket listener
    const cleanupSocket = joinStudentRoomSocket(
      pendingData.roomCode,
      { mobile: pendingData.mobile },
      {
        onReattemptApproved: handleApproved,
        onReattemptDenied: handleDenied,
      }
    );

    // 2. Polling fallback every 2.5 seconds
    const pollInterval = setInterval(async () => {
      try {
        const res = await checkReattemptStatus(pendingData.roomCode, pendingData.mobile);
        const status = res.data?.data?.status;
        if (status === 'approved') {
          handleApproved(res.data.data);
        } else if (status === 'denied') {
          handleDenied();
        }
      } catch (err) {
        console.warn('Re-attempt status check polling error:', err.message);
      }
    }, 2500);

    return () => {
      isSubscribed = false;
      cleanupSocket();
      clearInterval(pollInterval);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, pendingData]);

  // ── Launch Quiz On Approval ──────────────────────────────────────────────────
  // Calls POST /join so the server can:
  //   (a) detect the reattempt request is 'approved' → mark it 'consumed'
  //   (b) reset the student's stats to Level 1 in the DB
  //   (c) return a fresh student object with currentLevel = 1
  const [startingQuiz, setStartingQuiz] = useState(false);
  const [startQuizError, setStartQuizError] = useState('');

  const handleStartQuizNow = async () => {
    if (!pendingData) return;
    setStartingQuiz(true);
    setStartQuizError('');
    try {
      const code = pendingData.roomCode.trim().toUpperCase();
      const res = await joinRoom({
        roomCode: code,
        roomPassword: pendingData.roomPassword || '',
        name: pendingData.name,
        mobile: pendingData.mobile,
        branch: pendingData.branch,
        password: pendingData.password || '',
        ...(pendingData.reattemptToken ? { reattemptToken: pendingData.reattemptToken } : {}),
      });

      // Server returns fresh { student, room } after resetting stats
      const freshStudent = res.data?.data?.student || approvedPayload?.studentObj || {
        name: pendingData.name,
        mobile: pendingData.mobile,
        branch: pendingData.branch,
        status: 'in-progress',
        currentLevel: 1,
      };
      const freshRoom = res.data?.data?.room || approvedPayload?.roomObj || { roomCode: code };

      // Clear stale progress, bookmarks, and attempt IDs for this student so new attempt is 100% fresh
      if (pendingData.mobile) {
        try {
          for (let l = 1; l <= 4; l++) {
            localStorage.removeItem(`quiz_progress_${pendingData.mobile}_${l}`);
            localStorage.removeItem(`quiz_bookmarks_${pendingData.mobile}_${l}`);
            sessionStorage.removeItem(`quiz_active_attempt_${pendingData.mobile}_lvl${l}`);
          }
          localStorage.removeItem(`quiz_tab_switches_${pendingData.mobile}`);
          localStorage.removeItem(`quiz_anti_cheated_${pendingData.mobile}`);
          localStorage.removeItem(`${code}_${pendingData.mobile}`);
          localStorage.removeItem(`quiz_session_${code}_${pendingData.mobile}`);
        } catch { /* noop */ }
      }

      saveStudent(freshStudent);
      setRoomSession({
        isRoomQuiz: true,
        roomCode: freshRoom.roomCode || code,
        adminName: freshRoom.adminName || '',
        progressionMode: freshRoom.progressionMode || 'level_gated',
      });
      joinStudentRoomSocket(freshRoom.roomCode || code, freshStudent);

      onClose();
      navigate('/quiz/1');
    } catch (err) {
      const errData = err.response?.data;
      if (errData?.status === 'PENDING_HOST_APPROVAL' || errData?.pendingApproval) {
        setStartQuizError('Re-attempt not fully processed yet. Please wait a moment and try again.');
      } else {
        // Graceful fallback: use cached approval payload and still start the quiz
        console.warn('joinRoom API failed on reattempt start — using cached payload:', err.message);
        const fallbackStudent = approvedPayload?.studentObj || {
          name: pendingData.name,
          mobile: pendingData.mobile,
          branch: pendingData.branch,
          status: 'in-progress',
          currentLevel: 1,
        };
        const fallbackCode = approvedPayload?.roomObj?.roomCode || pendingData.roomCode;
        saveStudent(fallbackStudent);
        setRoomSession({
          isRoomQuiz: true,
          roomCode: fallbackCode,
          adminName: approvedPayload?.roomObj?.adminName || '',
          progressionMode: approvedPayload?.roomObj?.progressionMode || 'level_gated',
        });
        joinStudentRoomSocket(fallbackCode, fallbackStudent);
        onClose();
        navigate('/quiz/1');
      }
    } finally {
      setStartingQuiz(false);
    }
  };

  if (!isOpen) return null;

  // ── AI Quiz Generator Handlers ─────────────────────────────────────────────
  const isAiDetailsValid =
    !validateRequiredText(aiForm.adminName, 'Host / Admin name is required.') &&
    !validateMobileNumber(aiForm.adminPhone) &&
    !validateRequiredText(aiForm.roomCode, 'Room code is required.') &&
    !validatePasswordPin(aiForm.roomPassword, 4, 'Room Password');

  const isAiUploadValid =
    aiFiles.length > 0 &&
    !validateCaptchaAnswer(adminAiCaptchaAnswer);

  const isAiReviewValid =
    aiResult.questions.length > 0 &&
    aiResult.questions.every((q) => {
      if (!q?.questionText?.trim()) return false;
      if (q.questionType === 'direct') {
        return Boolean(q.directAnswer && String(q.directAnswer).trim());
      }
      return Array.isArray(q.options) && q.options.length >= 4 && [0, 1, 2, 3].every((idx) => Boolean(q.options[idx]?.trim()));
    });

  const isAdminCreateValid =
    !validateRequiredText(adminForm.adminName, 'Host / Admin name is required.') &&
    !validateMobileNumber(adminForm.adminPhone) &&
    !validateRequiredText(adminForm.roomCode, 'Room code is required.') &&
    !validatePasswordPin(adminForm.roomPassword, 4, 'Room Password');

  const isMyRoomsValid =
    !validateMobileNumber(myRoomsPhone) &&
    !validatePasswordPin(myRoomsPin, 4, 'Host PIN / Password') &&
    !validateCaptchaAnswer(myRoomsCaptchaAnswer);

  const isAdminOtpValid = !validateOtpCode(adminOtpCode, 4);
  const isAdminNewPinValid = !validatePasswordPin(adminNewPin, 4, 'New PIN / Password');

  const studentBranchValidation = validateBranchSelection(studentForm.branch, studentForm.customBranch);
  const isStudentJoinValid =
    !validateRequiredText(studentForm.roomCode, 'Room code is required.') &&
    !validatePasswordPin(studentForm.roomPassword, 4, 'Room Password') &&
    !validateRequiredText(studentForm.name, 'Full name is required.') &&
    !validateMobileNumber(studentForm.mobile) &&
    !studentBranchValidation.branchError &&
    !studentBranchValidation.customError &&
    !validatePasswordPin(studentForm.password, 4, 'Personal Password / PIN') &&
    !validateCaptchaAnswer(joinCaptchaAnswer);

  const handleAutoGenerateAiCode = () => {
    const code = generateRandomRoomCode();
    setAiForm((prev) => ({ ...prev, roomCode: code }));
    setAiDetailsErrors((prev) => ({ ...prev, roomCode: '' }));
  };

  const handleAiDetailsSubmit = (e) => {
    e.preventDefault();
    setAiDetailsError('');

    const adminNameErr = validateRequiredText(aiForm.adminName, 'Host / Admin name is required.');
    const adminPhoneErr = validateMobileNumber(aiForm.adminPhone);
    const roomCodeErr = validateRequiredText(aiForm.roomCode, 'Room code is required.');
    const roomPasswordErr = validatePasswordPin(aiForm.roomPassword, 4, 'Room Password');

    if (adminNameErr || adminPhoneErr || roomCodeErr || roomPasswordErr) {
      setAiDetailsErrors({
        ...(adminNameErr ? { adminName: adminNameErr } : {}),
        ...(adminPhoneErr ? { adminPhone: adminPhoneErr } : {}),
        ...(roomCodeErr ? { roomCode: roomCodeErr } : {}),
        ...(roomPasswordErr ? { roomPassword: roomPasswordErr } : {}),
      });
      const invalidOrder = [];
      if (adminNameErr) invalidOrder.push('ai-admin-name');
      if (adminPhoneErr) invalidOrder.push('ai-admin-phone');
      if (roomCodeErr) invalidOrder.push('ai-room-code');
      if (roomPasswordErr) invalidOrder.push('ai-room-password');
      scrollToFirstError(invalidOrder);
      return;
    }

    setAiDetailsErrors({});
    setStep('admin_ai_upload');
  };

  const handleAiFileSelect = (e) => {
    const selected = Array.from(e.target.files || []);
    if (selected.length === 0) return;
    setAiParseError('');

    const existingHasPdf = aiFiles.some((f) => f.type === 'application/pdf');
    const newHasPdf = selected.some((f) => f.type === 'application/pdf');

    if (newHasPdf) {
      if (selected.length > 1 || aiFiles.length > 0) {
        setAiParseError('When uploading a PDF, please upload only a single PDF without additional files.');
        return;
      }
    } else if (existingHasPdf) {
      setAiParseError('A PDF is already uploaded. Remove it first if you want to upload images instead.');
      return;
    }

    const combined = [...aiFiles];
    for (const file of selected) {
      if (file.type === 'application/pdf') {
        combined.push({
          file,
          name: file.name,
          size: file.size,
          type: file.type,
          previewUrl: null,
        });
      } else if (file.type.startsWith('image/')) {
        if (combined.length >= 10) {
          setAiParseError('Maximum 10 images allowed. Extra images were skipped.');
          break;
        }
        combined.push({
          file,
          name: file.name,
          size: file.size,
          type: file.type,
          previewUrl: URL.createObjectURL(file),
        });
      } else {
        setAiParseError(`Unsupported file format: ${file.name}. Only JPG, PNG, WEBP, and PDF are supported.`);
      }
    }

    const totalBytes = combined.reduce((acc, f) => acc + f.size, 0);
    if (totalBytes > 15 * 1024 * 1024) {
      setAiParseError(`Total file size (${(totalBytes / (1024 * 1024)).toFixed(1)} MB) exceeds the 15 MB limit.`);
      return;
    }

    setAiFiles(combined);
    setAiUploadFileError('');
    e.target.value = '';
  };

  const handleRemoveAiFile = (index) => {
    setAiFiles((prev) => {
      const target = prev[index];
      if (target?.previewUrl) {
        try { URL.revokeObjectURL(target.previewUrl); } catch { /* noop */ }
      }
      return prev.filter((_, i) => i !== index);
    });
  };

  const handleClearAiFiles = () => {
    aiFiles.forEach((f) => {
      if (f.previewUrl) {
        try { URL.revokeObjectURL(f.previewUrl); } catch { /* noop */ }
      }
    });
    setAiFiles([]);
    setAiParseError('');
  };

  const handleAiParseSubmit = async () => {
    if (aiParsing) return;
    const filesErr = aiFiles.length === 0
      ? 'Please capture a photo or upload at least 1 image / PDF file.'
      : '';
    const captchaErr = validateCaptchaAnswer(adminAiCaptchaAnswer);

    if (filesErr || captchaErr) {
      if (filesErr) setAiUploadFileError(filesErr);
      if (captchaErr) setAdminAiCaptchaError(captchaErr);
      const invalidOrder = [];
      if (filesErr) invalidOrder.push('admin-ai-upload-zone');
      if (captchaErr) invalidOrder.push('admin-ai-captcha-input');
      scrollToFirstError(invalidOrder);
      return;
    }

    setAiUploadFileError('');

    const totalBytes = aiFiles.reduce((acc, f) => acc + f.size, 0);
    if (totalBytes > 15 * 1024 * 1024) {
      setAiParseError(`Total upload size (${(totalBytes / (1024 * 1024)).toFixed(1)} MB) exceeds the 15 MB limit.`);
      return;
    }

    setAiParsing(true);
    setAiParseError('');
    setAdminAiCaptchaError('');

    try {
      const formData = new FormData();
      if (aiForm.roomCode) {
        formData.append('roomCode', aiForm.roomCode.trim().toUpperCase());
      }
      formData.append('captchaId', adminAiCaptchaId);
      formData.append('captchaAnswer', adminAiCaptchaAnswer);
      aiFiles.forEach((f) => {
        formData.append('files', f.file);
      });

      const res = await parseAiQuizDocument(formData);
      const { subject, unit, questions } = res.data;

      setAiResult({
        subject: subject || 'General Quiz',
        unit: unit || '',
        questions: Array.isArray(questions) ? questions : [],
      });
      setStep('admin_ai_review');
    } catch (err) {
      console.error('AI Document Parse error:', err);
      if (err.response?.data?.captchaFailed) {
        setAdminAiCaptchaError(err.response.data.error || 'Incorrect CAPTCHA. Please try again.');
        setAdminAiCaptchaRefresh((p) => p + 1);
      } else {
        setAdminAiCaptchaRefresh((p) => p + 1);
        setAiParseError(
          err.response?.data?.error || err.message || 'Failed to parse document with Gemini Vision. Please try a clearer photo or file.'
        );
      }
    } finally {
      setAiParsing(false);
    }
  };

  const persistQuestionAnswer = async (qIdx, overrideData = {}) => {
    const currentQ = aiResult.questions[qIdx];
    if (!currentQ) return;
    const q = { ...currentQ, ...overrideData };

    // In clone edit mode, NEVER mutate the source room or source Question docs in MongoDB.
    if (isCloneEditMode) {
      setAiResult((prev) => {
        const nextQs = [...prev.questions];
        nextQs[qIdx] = { ...nextQs[qIdx], ...overrideData };
        return { ...prev, questions: nextQs };
      });
      setAnswerSavedStatus((prev) => ({
        ...prev,
        [qIdx]: '✅ Updated in clone draft (original room unchanged)',
      }));
      setTimeout(() => {
        setAnswerSavedStatus((prev) => ({ ...prev, [qIdx]: '' }));
      }, 3500);
      return;
    }

    setAnswerSavingIdx(qIdx);
    try {
      const payload = {
        questionId: q._id,
        roomCode: aiForm.roomCode,
        questionIndex: qIdx,
        questionText: q.questionText,
        questionType: q.questionType,
        correctAnswerIndex: q.correctAnswerIndex,
        directAnswer: q.directAnswer,
        options: q.options,
      };
      const res = await updateAiQuestionAnswer(payload);
      if (res.data?.success && res.data?.data) {
        const verified = res.data.data;
        setAiResult((prev) => {
          const nextQs = [...prev.questions];
          nextQs[qIdx] = {
            ...nextQs[qIdx],
            _id: verified._id,
            correctAnswerIndex: verified.correctAnswerIndex,
            directAnswer: verified.directAnswer,
            options: Array.isArray(verified.options) && verified.options.length > 0 ? verified.options : nextQs[qIdx].options,
          };
          return { ...prev, questions: nextQs };
        });

        const ansLabel = verified.questionType === 'direct'
          ? verified.directAnswer
          : `${['A', 'B', 'C', 'D'][verified.correctAnswerIndex]}. ${(verified.options || [])[verified.correctAnswerIndex] || ''}`;

        setAnswerSavedStatus((prev) => ({
          ...prev,
          [qIdx]: `✅ Saved in database: ${ansLabel}`,
        }));
        setTimeout(() => {
          setAnswerSavedStatus((prev) => ({ ...prev, [qIdx]: '' }));
        }, 4000);
      }
    } catch (err) {
      console.warn('Persist answer to DB error:', err.message);
      setAnswerSavedStatus((prev) => ({
        ...prev,
        [qIdx]: `💾 Saved locally (${err.message})`,
      }));
    } finally {
      setAnswerSavingIdx(null);
    }
  };

  const handleToggleEditQuestion = (qIdx) => {
    setEditingQuestionIdxs((prev) => ({
      ...prev,
      [qIdx]: !prev[qIdx],
    }));
  };

  const handleConfirmQuestionAnswer = async (qIdx) => {
    const q = aiResult.questions[qIdx];
    if (!q) return;

    if (q.questionType === 'direct') {
      if (!q.directAnswer?.trim()) {
        alert('Please specify a valid direct answer before confirming.');
        return;
      }
    } else {
      if (typeof q.correctAnswerIndex !== 'number' || q.correctAnswerIndex < 0 || q.correctAnswerIndex > 3) {
        alert('Please select a designated correct option (A, B, C, or D).');
        return;
      }
      const selectedText = (q.options && q.options[q.correctAnswerIndex]) || '';
      if (!selectedText.trim()) {
        alert(`Option ${['A', 'B', 'C', 'D'][q.correctAnswerIndex]} cannot be blank.`);
        return;
      }
    }

    const finalDirect = q.questionType === 'direct'
      ? q.directAnswer.trim()
      : ((q.options && q.options[q.correctAnswerIndex]) || '').trim();

    setConfirmedQuestionIdxs((prev) => ({ ...prev, [qIdx]: true }));
    setEditingQuestionIdxs((prev) => ({ ...prev, [qIdx]: false }));

    await persistQuestionAnswer(qIdx, {
      correctAnswerIndex: q.correctAnswerIndex,
      directAnswer: finalDirect,
      options: q.options,
      questionText: q.questionText,
    });
  };

  const handleAiQuestionChange = (qIdx, field, value) => {
    let updatedDirect;
    setAiResult((prev) => {
      const nextQs = [...prev.questions];
      const updated = { ...nextQs[qIdx], [field]: value };
      // Auto-sync directAnswer when admin changes correctAnswerIndex via radio button
      if (field === 'correctAnswerIndex' && Array.isArray(updated.options)) {
        updated.directAnswer = updated.options[value] || updated.directAnswer || '';
        updatedDirect = updated.directAnswer;
      }
      nextQs[qIdx] = updated;
      return { ...prev, questions: nextQs };
    });

    if (field === 'correctAnswerIndex') {
      persistQuestionAnswer(qIdx, { correctAnswerIndex: value, directAnswer: updatedDirect });
    }
  };

  const handleAiOptionChange = (qIdx, optIdx, value) => {
    setAiResult((prev) => {
      const nextQs = [...prev.questions];
      const nextOpts = [...nextQs[qIdx].options];
      nextOpts[optIdx] = value;
      const updated = { ...nextQs[qIdx], options: nextOpts };
      // If admin is editing the currently-correct option, keep directAnswer in sync
      if (optIdx === updated.correctAnswerIndex) {
        updated.directAnswer = value;
      }
      nextQs[qIdx] = updated;
      return { ...prev, questions: nextQs };
    });
  };

  const handleAiRemoveQuestion = (qIdx) => {
    if (aiResult.questions.length <= 1) {
      alert('The quiz must contain at least one question.');
      return;
    }
    setAiResult((prev) => ({
      ...prev,
      questions: prev.questions.filter((_, i) => i !== qIdx),
    }));
  };

  const handleAiAddQuestion = () => {
    setAiResult((prev) => ({
      ...prev,
      questions: [
        ...prev.questions,
        {
          questionText: '',
          questionType: 'mcq',
          optionMode: 'manual',
          options: ['', '', '', ''],
          correctAnswerIndex: 0,
          directAnswer: '',
          level: 1,
          section: 'Technical',
          difficulty: 'medium',
          explanation: '',
        },
      ],
    }));
  };

  // ── Bulk Format Toggle Handlers ───────────────────────────────────────────
  const handleApplyAllMcq = async () => {
    setAiBulkFormatMode('all_mcq');
    // Convert all questions to MCQ first
    const updatedQuestions = aiResult.questions.map((q) => {
      let opts = Array.isArray(q.options) && q.options.length === 4 ? [...q.options] : ['', '', '', ''];
      let cIdx = typeof q.correctAnswerIndex === 'number' && q.correctAnswerIndex >= 0 && q.correctAnswerIndex <= 3
        ? q.correctAnswerIndex
        : 0;
      if (q.directAnswer && opts.every((o) => !o.trim())) {
        opts[0] = q.directAnswer;
        cIdx = 0;
      }
      return {
        ...q,
        questionType: 'mcq',
        options: opts,
        correctAnswerIndex: cIdx,
      };
    });
    setAiResult((prev) => ({ ...prev, questions: updatedQuestions }));

    // Auto-trigger parallel AI option generation for questions that need options
    const tasks = [];
    for (let qIdx = 0; qIdx < updatedQuestions.length; qIdx++) {
      const q = updatedQuestions[qIdx];
      if (!q?.questionText?.trim()) continue;

      // CRITICAL: If document already provided 4 valid options, preserve them!
      const hasCompleteValidOptions = Array.isArray(q.options) &&
        q.options.length === 4 &&
        q.options.every((opt) => opt && opt.trim() && !/^(option|choice)\s*[a-d1-4]?$/i.test(opt.trim()));

      if (hasCompleteValidOptions) {
        // Keep existing options and answer from document!
        continue;
      }

      tasks.push({ q, qIdx });
    }

    if (tasks.length === 0) return;

    setGeneratingOptionsIdx('all');
    await Promise.allSettled(
      tasks.map(async ({ q, qIdx }) => {
        const known = q.directAnswer || (Array.isArray(q.options) && q.options[q.correctAnswerIndex]) || '';
        setOptGenErrors((prev) => ({ ...prev, [qIdx]: '' }));
        try {
          const res = await generateMcqOptions({
            questionText: q.questionText.trim(),
            knownAnswer: known,
          });
          if (res.data?.success && res.data?.data) {
            const { options, correctAnswerIndex, correctIndex } = res.data.data;
            const finalIdx = typeof correctAnswerIndex === 'number'
              ? correctAnswerIndex
              : (typeof correctIndex === 'number' ? correctIndex : 0);
            setAiResult((prev) => {
              const nextQs = [...prev.questions];
              nextQs[qIdx] = {
                ...nextQs[qIdx],
                options: Array.isArray(options) && options.length === 4 ? options : nextQs[qIdx].options,
                correctAnswerIndex: finalIdx,
                directAnswer: Array.isArray(options) ? (options[finalIdx] || '') : nextQs[qIdx].directAnswer,
                optionMode: 'auto',
              };
              return { ...prev, questions: nextQs };
            });
            persistQuestionAnswer(qIdx, {
              options,
              correctAnswerIndex: finalIdx,
              directAnswer: options[finalIdx] || '',
            });
          } else {
            setOptGenErrors((prev) => ({
              ...prev,
              [qIdx]: res.data?.error || 'AI generation failed for this question.',
            }));
          }
        } catch (err) {
          setOptGenErrors((prev) => ({
            ...prev,
            [qIdx]: err.response?.data?.error || err.message || 'AI generation failed. Enter options manually.',
          }));
        }
      })
    );
    setGeneratingOptionsIdx(null);
  };

  const handleApplyAllDirect = () => {
    setAiBulkFormatMode('all_direct');
    setAiResult((prev) => ({
      ...prev,
      questions: prev.questions.map((q, qIdx) => {
        let directAns = q.directAnswer || '';
        if (!directAns && Array.isArray(q.options) && q.options[q.correctAnswerIndex]) {
          directAns = q.options[q.correctAnswerIndex];
        }
        const updated = {
          ...q,
          questionType: 'direct',
          directAnswer: directAns,
          options: [],
          correctAnswerIndex: -1,
        };
        persistQuestionAnswer(qIdx, {
          questionType: 'direct',
          directAnswer: directAns,
          options: [],
          correctAnswerIndex: -1,
        });
        return updated;
      }),
    }));
  };

  const handleSetManualEdit = () => {
    setAiBulkFormatMode('manual');
  };

  const handleGenerateOptions = async (qIdx) => {
    const q = aiResult.questions[qIdx];
    if (!q?.questionText?.trim()) {
      setOptGenErrors((prev) => ({
        ...prev,
        [qIdx]: 'Please enter the question text before auto-generating options.',
      }));
      return;
    }

    const known = q.directAnswer || (Array.isArray(q.options) && q.options[q.correctAnswerIndex]) || '';

    setGeneratingOptionsIdx(qIdx);
    setOptGenErrors((prev) => ({ ...prev, [qIdx]: '' }));
    try {
      const res = await generateMcqOptions({
        questionText: q.questionText.trim(),
        knownAnswer: known,
      });
      if (res.data?.success && res.data?.data) {
        const { options, correctAnswerIndex, correctIndex } = res.data.data;
        const finalIdx = typeof correctAnswerIndex === 'number'
          ? correctAnswerIndex
          : (typeof correctIndex === 'number' ? correctIndex : 0);
        setAiResult((prev) => {
          const nextQs = [...prev.questions];
          nextQs[qIdx] = {
            ...nextQs[qIdx],
            options: Array.isArray(options) && options.length === 4 ? options : nextQs[qIdx].options,
            correctAnswerIndex: finalIdx,
            directAnswer: Array.isArray(options) ? (options[finalIdx] || '') : nextQs[qIdx].directAnswer,
            optionMode: 'auto',
          };
          return { ...prev, questions: nextQs };
        });
        persistQuestionAnswer(qIdx, {
          options,
          correctAnswerIndex: finalIdx,
          directAnswer: options[finalIdx] || '',
        });
      } else {
        setOptGenErrors((prev) => ({
          ...prev,
          [qIdx]: res.data?.error || 'Failed to auto-generate options with AI.',
        }));
      }
    } catch (err) {
      setOptGenErrors((prev) => ({
        ...prev,
        [qIdx]: err.response?.data?.error || err.message || 'AI generation failed. Please use custom manual options.',
      }));
    } finally {
      setGeneratingOptionsIdx(null);
    }
  };

  const handleAiConfirmAndCreate = async () => {
    setAiReviewError('');

    for (let i = 0; i < aiResult.questions.length; i++) {
      const q = aiResult.questions[i];
      if (!q.questionText.trim()) {
        setAiReviewError(`Question #${i + 1} is missing question text.`);
        return;
      }
      if (q.questionType === 'direct') {
        if (!q.directAnswer || !String(q.directAnswer).trim()) {
          setAiReviewError(`Question #${i + 1} is a Direct Fill-in question and requires a Correct Answer.`);
          return;
        }
      } else {
        for (let j = 0; j < 4; j++) {
          if (!q.options || !q.options[j] || !q.options[j].trim()) {
            setAiReviewError(`Question #${i + 1} has an empty Option ${['A', 'B', 'C', 'D'][j]}. All 4 options are required.`);
            return;
          }
        }
      }
    }

    if (isCloneEditMode) {
      await handleExecuteClone({ useEditedDraft: true });
      return;
    }

    setAiSaving(true);
    try {
      const code = aiForm.roomCode.trim().toUpperCase();
      const pwd = aiForm.roomPassword.trim();
      const levelTimers = aiActualLevels.map((lvl) => ({
        level: lvl,
        seconds: ((parseInt(aiLevelTimerMins[lvl], 10) || 15) * 60) + (parseInt(aiLevelTimerSecs[lvl], 10) || 0),
      }));

      // Ensure all questions carry finalized confirmed correct answers
      const finalizedQuestions = aiResult.questions.map((q) => {
        const direct = q.questionType === 'direct'
          ? (q.directAnswer || '').trim()
          : ((q.options && q.options[q.correctAnswerIndex]) || '').trim();
        return {
          ...q,
          directAnswer: direct,
        };
      });

      const createAiRes = await createAiRoom({
        adminName: aiForm.adminName.trim(),
        adminPhone: aiForm.adminPhone.trim(),
        roomCode: code,
        roomPassword: pwd,
        quizTitle: aiForm.quizTitle.trim() || (aiResult.subject ? `${aiResult.subject} Quiz` : 'AI Generated Quiz'),
        subject: aiResult.subject.trim(),
        unit: aiResult.unit.trim(),
        progressionMode: aiForm.progressionMode || 'level_gated',
        maxLevel: aiActualLevels.length,
        customTimeSeconds: levelTimers[0]?.seconds || 900,
        levelTimers,
        questions: finalizedQuestions,
      });

      // Save admin credentials to sessionStorage for live dashboard authentication
      sessionStorage.setItem(`room_admin_pwd_${code}`, pwd);
      sessionStorage.setItem(`room_admin_name_${code}`, aiForm.adminName.trim());
      sessionStorage.setItem('room_admin_phone', aiForm.adminPhone.trim());
      sessionStorage.setItem('room_admin_pin', pwd);
      if (createAiRes.data?.data?.hostNavToken) {
        sessionStorage.setItem('room_admin_nav_token', createAiRes.data.data.hostNavToken);
      }

      handleClearAiFiles();
      onClose();
      navigate(`/room/admin/${code}`);
    } catch (err) {
      console.error('Create AI Room error:', err);
      setAiReviewError(err.response?.data?.error || 'Failed to create AI Quiz room. Please check the details and try again.');
    } finally {
      setAiSaving(false);
    }
  };

  // ── Auto-generate room code for Admin ───────────────────────────────────────
  const handleAutoGenerateCode = () => {
    const code = generateRandomRoomCode();
    setAdminForm((prev) => ({ ...prev, roomCode: code }));
    setAdminCreateErrors((prev) => ({ ...prev, roomCode: '' }));
  };

  // ── Admin Create Room Submit ─────────────────────────────────────────────────
  const handleAdminSubmit = async (e) => {
    e.preventDefault();
    if (adminLoading) return;
    setAdminError('');

    const adminNameErr = validateRequiredText(adminForm.adminName, 'Host / Admin name is required.');
    const adminPhoneErr = validateMobileNumber(adminForm.adminPhone);
    const roomCodeErr = validateRequiredText(adminForm.roomCode, 'Room code is required.');
    const roomPasswordErr = validatePasswordPin(adminForm.roomPassword, 4, 'Room Password');

    if (adminNameErr || adminPhoneErr || roomCodeErr || roomPasswordErr) {
      setAdminCreateErrors({
        ...(adminNameErr ? { adminName: adminNameErr } : {}),
        ...(adminPhoneErr ? { adminPhone: adminPhoneErr } : {}),
        ...(roomCodeErr ? { roomCode: roomCodeErr } : {}),
        ...(roomPasswordErr ? { roomPassword: roomPasswordErr } : {}),
      });
      const invalidOrder = [];
      if (adminNameErr) invalidOrder.push('create-admin-name');
      if (adminPhoneErr) invalidOrder.push('create-admin-phone');
      if (roomCodeErr) invalidOrder.push('create-room-code');
      if (roomPasswordErr) invalidOrder.push('create-room-password');
      scrollToFirstError(invalidOrder);
      return;
    }

    setAdminCreateErrors({});
    setAdminLoading(true);
    try {
      const code = adminForm.roomCode.trim().toUpperCase();
      const pwd = adminForm.roomPassword.trim();
      const createRes = await createRoom({
        adminName: adminForm.adminName.trim(),
        adminPhone: adminForm.adminPhone.trim(),
        roomCode: code,
        roomPassword: pwd,
        quizTitle: adminForm.quizTitle.trim(),
        progressionMode: adminForm.progressionMode || 'level_gated',
        customTimeSeconds: ((parseInt(adminLevelTimerMins[1], 10) || 15) * 60) + (parseInt(adminLevelTimerSecs[1], 10) || 0),
        levelTimers: [1, 2, 3, 4].map((lvl) => ({
          level: lvl,
          seconds: ((parseInt(adminLevelTimerMins[lvl], 10) || 15) * 60) + (parseInt(adminLevelTimerSecs[lvl], 10) || 0),
        })),
      });

      // Save admin credentials to sessionStorage for live dashboard authentication
      sessionStorage.setItem(`room_admin_pwd_${code}`, pwd);
      sessionStorage.setItem(`room_admin_name_${code}`, adminForm.adminName.trim());
      sessionStorage.setItem('room_admin_phone', adminForm.adminPhone.trim());
      sessionStorage.setItem('room_admin_pin', pwd);
      if (createRes.data?.data?.hostNavToken) {
        sessionStorage.setItem('room_admin_nav_token', createRes.data.data.hostNavToken);
      }

      onClose();
      navigate(`/room/admin/${code}`);
    } catch (err) {
      setAdminError(err.response?.data?.error || 'Failed to create room. Please try again.');
    } finally {
      setAdminLoading(false);
    }
  };

  // ── Admin Re-join Room Submit ────────────────────────────────────────────────
  const handleRejoinSubmit = async (e) => {
    e.preventDefault();
    setRejoinError('');

    if (!rejoinForm.adminPhone.trim() || !/^\d{10}$/.test(rejoinForm.adminPhone.trim())) {
      setRejoinError('Please enter a valid 10-digit Phone Number.');
      return;
    }
    if (!rejoinForm.roomCode.trim()) {
      setRejoinError('Please enter the Room Code.');
      return;
    }
    if (!rejoinForm.roomPassword.trim()) {
      setRejoinError('Please enter the Room Password.');
      return;
    }

    setRejoinLoading(true);
    try {
      const code = rejoinForm.roomCode.trim().toUpperCase();
      const pwd = rejoinForm.roomPassword.trim();

      const res = await rejoinRoom({
        adminPhone: rejoinForm.adminPhone.trim(),
        roomCode: code,
        roomPassword: pwd,
      });

      const { adminName, hostNavToken } = res.data.data;

      // Persist credentials so dashboard can authenticate
      sessionStorage.setItem(`room_admin_pwd_${code}`, pwd);
      sessionStorage.setItem(`room_admin_name_${code}`, adminName);
      sessionStorage.setItem('room_admin_phone', rejoinForm.adminPhone.trim());
      sessionStorage.setItem('room_admin_pin', pwd);
      if (hostNavToken) {
        sessionStorage.setItem('room_admin_nav_token', hostNavToken);
      }

      onClose();
      navigate(`/room/admin/${code}`);
    } catch (err) {
      setRejoinError(err.response?.data?.error || 'Could not reconnect. Please check your details.');
    } finally {
      setRejoinLoading(false);
    }
  };

  // ── My Live Rooms (History Hub) Handlers ─────────────────────────────────────
  const handleMyRoomsSubmit = async (e) => {
    e.preventDefault();
    if (myRoomsLoading || myRoomsLocked) return;
    setMyRoomsError('');
    setMyRoomsCaptchaError('');

    const phoneErr = validateMobileNumber(myRoomsPhone);
    const pinErr = validatePasswordPin(myRoomsPin, 4, 'Host PIN / Password');
    const captchaErr = validateCaptchaAnswer(myRoomsCaptchaAnswer);

    if (phoneErr || pinErr || captchaErr) {
      setMyRoomsErrors({
        ...(phoneErr ? { phone: phoneErr } : {}),
        ...(pinErr ? { pin: pinErr } : {}),
      });
      if (captchaErr) setMyRoomsCaptchaError(captchaErr);
      const invalidOrder = [];
      if (phoneErr) invalidOrder.push('my-rooms-phone');
      if (pinErr) invalidOrder.push('my-rooms-pin');
      if (captchaErr) invalidOrder.push('my-rooms-captcha-input');
      scrollToFirstError(invalidOrder);
      return;
    }

    setMyRoomsErrors({});
    const cleanPhone = myRoomsPhone.trim();

    setMyRoomsLoading(true);
    try {
      const res = await getAdminRooms(cleanPhone, myRoomsPin.trim(), {
        captchaId: myRoomsCaptchaId,
        captchaAnswer: myRoomsCaptchaAnswer,
      });
      myRoomsClearLock();
      const rooms = res.data?.data?.rooms || [];
      setMyRoomsList(rooms);
      sessionStorage.setItem('room_admin_phone', cleanPhone);
      sessionStorage.setItem('room_admin_pin', myRoomsPin.trim());
      if (res.data?.data?.hostNavToken) {
        sessionStorage.setItem('room_admin_nav_token', res.data.data.hostNavToken);
      }
      setStep('admin_my_rooms_list');
    } catch (err) {
      if (err.response?.status === 429) {
        myRoomsLockFor(err.response.data.retryAfter || 15);
        setMyRoomsError(err.response.data.error || 'Too many attempts. Please wait.');
        setMyRoomsCaptchaRefresh((p) => p + 1);
      } else if (err.response?.data?.captchaFailed) {
        setMyRoomsCaptchaError(err.response.data.error || 'Incorrect CAPTCHA answer (case-sensitive). Please try again.');
        setMyRoomsCaptchaRefresh((p) => p + 1);
      } else {
        setMyRoomsError(err.response?.data?.error || 'Failed to load rooms. Please check your phone number and PIN.');
        setMyRoomsCaptchaRefresh((p) => p + 1);
      }
    } finally {
      setMyRoomsLoading(false);
    }
  };

  // ── Admin Host Forgot PIN (Demo OTP) Handlers ────────────────────────────────
  const handleStartAdminForgotPin = async (e) => {
    if (e) e.preventDefault();
    setMyRoomsError('');
    const phoneErr = validateMobileNumber(myRoomsPhone);
    if (phoneErr) {
      setMyRoomsErrors((prev) => ({ ...prev, phone: 'Enter your 10-digit registered phone number first.' }));
      scrollToFirstError(['my-rooms-phone']);
      return;
    }
    const cleanPhone = myRoomsPhone.trim();

    setAdminOtpLoading(true);
    setAdminOtpError('');
    setAdminOtpNotice('');
    try {
      const res = await sendAdminOtp({ adminPhone: cleanPhone });
      const demoOtpMsg = res.data.demoOtp ? ` [Demo OTP: ${res.data.demoOtp}]` : '';
      setAdminOtpNotice(`4-digit OTP sent to +91 ${cleanPhone}.${demoOtpMsg}`);
      setAdminResendTimer(30);
      setAdminOtpCode('');
      setAdminNewPin('');
      setStep('admin_my_rooms_forgot_otp');
    } catch (err) {
      setMyRoomsError(err.response?.data?.error || 'Failed to send OTP. Check phone number.');
    } finally {
      setAdminOtpLoading(false);
    }
  };

  const handleResendAdminOtp = async () => {
    if (adminResendTimer > 0) return;
    const cleanPhone = myRoomsPhone.trim().replace(/\D/g, '').slice(-10);
    setAdminOtpLoading(true);
    setAdminOtpError('');
    try {
      const res = await sendAdminOtp({ adminPhone: cleanPhone });
      const demoOtpMsg = res.data.demoOtp ? ` [Demo OTP: ${res.data.demoOtp}]` : '';
      setAdminOtpNotice(`New 4-digit OTP sent to +91 ${cleanPhone}.${demoOtpMsg}`);
      setAdminResendTimer(30);
    } catch (err) {
      setAdminOtpError(err.response?.data?.error || 'Failed to resend OTP.');
    } finally {
      setAdminOtpLoading(false);
    }
  };

  const handleVerifyAdminOtp = async (e) => {
    if (e) e.preventDefault();
    if (adminOtpLoading) return;
    const otpErr = validateOtpCode(adminOtpCode, 4);
    if (otpErr) {
      setAdminOtpFieldErrors((prev) => ({ ...prev, otp: otpErr }));
      scrollToFirstError(['admin-forgot-otp-input']);
      return;
    }

    const cleanPhone = myRoomsPhone.trim();
    setAdminOtpFieldErrors({});
    setAdminOtpLoading(true);
    setAdminOtpError('');
    try {
      await verifyAdminOtp({
        adminPhone: cleanPhone,
        otp: adminOtpCode.trim(),
      });
      setStep('admin_my_rooms_forgot_new_pin');
    } catch (err) {
      setAdminOtpError(err.response?.data?.error || 'Invalid OTP code. Please try again.');
    } finally {
      setAdminOtpLoading(false);
    }
  };

  const handleResetAdminPin = async (e) => {
    if (e) e.preventDefault();
    if (adminOtpLoading) return;
    const pinErr = validatePasswordPin(adminNewPin, 4, 'New PIN / Password');
    if (pinErr) {
      setAdminOtpFieldErrors((prev) => ({ ...prev, newPin: pinErr }));
      scrollToFirstError(['admin-forgot-new-pin-input']);
      return;
    }
    const pin = adminNewPin.trim();

    const cleanPhone = myRoomsPhone.trim();
    setAdminOtpFieldErrors({});
    setAdminOtpLoading(true);
    setAdminOtpError('');
    try {
      const resetRes = await resetAdminPin({
        adminPhone: cleanPhone,
        otp: adminOtpCode.trim(),
        newPIN: pin,
      });

      // Auto-authenticate with the new PIN and fetch rooms directly
      setMyRoomsPin(pin);
      sessionStorage.setItem('room_admin_phone', cleanPhone);
      sessionStorage.setItem('room_admin_pin', pin);

      const res = await getAdminRooms(cleanPhone, pin, {
        otpToken: resetRes.data?.otpToken || '',
      });
      if (res.data?.data?.hostNavToken) {
        sessionStorage.setItem('room_admin_nav_token', res.data.data.hostNavToken);
      }
      setMyRoomsList(res.data?.data?.rooms || []);
      setStep('admin_my_rooms_list');
    } catch (err) {
      setAdminOtpError(err.response?.data?.error || 'Failed to reset PIN. Please try again.');
    } finally {
      setAdminOtpLoading(false);
    }
  };

  const handleOpenPastRoom = (r) => {
    const code = r.roomCode?.toUpperCase();
    const pwd = r.roomPassword || myRoomsPin.trim() || sessionStorage.getItem('room_admin_pin') || '';
    if (pwd) {
      sessionStorage.setItem(`room_admin_pwd_${code}`, pwd);
      sessionStorage.setItem('room_admin_pin', pwd);
    }
    sessionStorage.setItem(`room_admin_name_${code}`, r.adminName || '');
    sessionStorage.setItem('room_admin_phone', r.adminPhone || myRoomsPhone || '');
    onClose();
    navigate(`/room/admin/${code}`);
  };

  // ── Room Clone Handlers (My Live Rooms) ─────────────────────────────────────
  const handleStartClone = async (e, r) => {
    e.stopPropagation();
    if (cloneLoadingPreview) return;
    setCloneError('');
    setClonePasswordError('');
    setCloneLoadingPreview(r.roomCode);
    try {
      const activePhone = r.adminPhone || myRoomsPhone || sessionStorage.getItem('room_admin_phone') || '';
      const activePwd = r.roomPassword || myRoomsPin || sessionStorage.getItem(`room_admin_pwd_${r.roomCode}`) || sessionStorage.getItem('room_admin_pin') || '';
      const res = await previewCloneRoom(r.roomCode, {
        adminPhone: activePhone,
        password: activePwd,
      });
      const preview = res.data?.data;
      if (!preview || !Array.isArray(preview.questions) || preview.questions.length === 0) {
        setCloneError('Source room does not have a valid question set to clone.');
        return;
      }
      setCloneSource(preview);
      setCloneSourceMeta({ ...r, adminPhone: activePhone, roomPassword: activePwd });
      setCloneNewPassword('');
      setClonePasswordError('');
      setCloneRequestId(`cln_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
      setIsCloneEditMode(false);
      setStep('admin_clone_password');
    } catch (err) {
      setCloneError(err.response?.data?.error || 'Cannot clone this room. Please verify its questions are complete.');
    } finally {
      setCloneLoadingPreview('');
    }
  };

  const handleClonePasswordContinue = (e) => {
    e.preventDefault();
    const pwdErr = validatePasswordPin(cloneNewPassword, 4, 'New Room Password');
    if (pwdErr) {
      setClonePasswordError(pwdErr);
      scrollToFirstError(['clone-new-room-password']);
      return;
    }
    if (cloneSourceMeta?.roomPassword && cloneNewPassword.trim() === cloneSourceMeta.roomPassword) {
      setClonePasswordError('Please choose a NEW password different from the original room.');
      scrollToFirstError(['clone-new-room-password']);
      return;
    }
    setClonePasswordError('');
    setCloneError('');
    setStep('admin_clone_summary');
  };

  const handleOpenCloneEditor = () => {
    if (!cloneSource) return;
    const minsMap = {};
    const secsMap = {};
    (cloneSource.summary?.levels || []).forEach((lvl) => {
      minsMap[lvl.level] = Math.floor((lvl.timerSeconds || 0) / 60);
      secsMap[lvl.level] = (lvl.timerSeconds || 0) % 60;
    });
    const confirmedMap = {};
    const clonedQs = (cloneSource.questions || []).map((q, idx) => {
      confirmedMap[idx] = true;
      return {
        ...q,
        options: Array.isArray(q.options) ? [...q.options] : [],
      };
    });

    setAiForm((prev) => ({
      ...prev,
      adminName: cloneSource.adminName || prev.adminName,
      adminPhone: cloneSourceMeta?.adminPhone || myRoomsPhone || prev.adminPhone,
      quizTitle: cloneSource.quizTitle || '',
      roomPassword: cloneNewPassword.trim(),
      progressionMode: cloneSource.progressionMode === 'open_attempt' ? 'open_attempt' : 'level_gated',
    }));
    setAiResult({
      subject: cloneSource.subject || '',
      unit: cloneSource.unit || '',
      questions: clonedQs,
    });
    setAiLevelTimerMins((prev) => ({ ...prev, ...minsMap }));
    setAiLevelTimerSecs((prev) => ({ ...prev, ...secsMap }));
    setConfirmedQuestionIdxs(confirmedMap);
    setEditingQuestionIdxs({});
    setAnswerSavedStatus({});
    setAiReviewError('');
    setIsCloneEditMode(true);
    setStep('admin_ai_review');
  };

  const handleExecuteClone = async ({ useEditedDraft = false } = {}) => {
    if (!cloneSource || cloneCreating || cloneSubmittingRef.current) return;
    cloneSubmittingRef.current = true;
    setCloneCreating(true);
    if (useEditedDraft) {
      setAiSaving(true);
      setAiReviewError('');
    } else {
      setCloneError('');
    }
    try {
      const payload = {
        adminPhone: cloneSourceMeta?.adminPhone || myRoomsPhone || sessionStorage.getItem('room_admin_phone') || '',
        password: cloneSourceMeta?.roomPassword || myRoomsPin || '',
        newRoomPassword: cloneNewPassword.trim(),
        cloneRequestId: cloneRequestId || `cln_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        quizTitle: useEditedDraft ? (aiForm.quizTitle || cloneSource.quizTitle) : cloneSource.quizTitle,
        subject: useEditedDraft ? aiResult.subject : cloneSource.subject,
        unit: useEditedDraft ? aiResult.unit : cloneSource.unit,
        progressionMode: useEditedDraft ? aiForm.progressionMode : cloneSource.progressionMode,
        levelTimers: useEditedDraft
          ? aiActualLevels.map((lvl) => ({
              level: lvl,
              seconds: ((parseInt(aiLevelTimerMins[lvl], 10) || 0) * 60) + (parseInt(aiLevelTimerSecs[lvl], 10) || 0),
            }))
          : cloneSource.levelTimers,
        ...(useEditedDraft ? { questions: aiResult.questions } : {}),
      };

      const res = await cloneRoom(cloneSource.sourceRoomCode, payload);
      const created = res.data?.data;
      if (!created?.roomCode) {
        throw new Error('Failed to create cloned room.');
      }

      const newCode = created.roomCode.toUpperCase();
      sessionStorage.setItem(`room_admin_pwd_${newCode}`, cloneNewPassword.trim());
      sessionStorage.setItem(`room_admin_name_${newCode}`, created.adminName || cloneSource.adminName || '');
      if (created.adminPhone) {
        sessionStorage.setItem('room_admin_phone', created.adminPhone);
      }
      sessionStorage.setItem('room_admin_pin', cloneNewPassword.trim());
      if (created.hostNavToken) {
        sessionStorage.setItem('room_admin_nav_token', created.hostNavToken);
      }

      setIsCloneEditMode(false);
      onClose();
      navigate(`/room/admin/${newCode}`);
    } catch (err) {
      const msg = err.response?.data?.error || err.message || 'Failed to clone room.';
      if (useEditedDraft) {
        setAiReviewError(msg);
      } else {
        setCloneError(msg);
      }
      cloneSubmittingRef.current = false;
    } finally {
      setCloneCreating(false);
      if (useEditedDraft) setAiSaving(false);
    }
  };

  // ── History Hub Inline Rename & Delete Handlers ──────────────────────────────
  const handleStartRename = (e, r) => {
    e.stopPropagation();
    setEditingRoomCode(r.roomCode);
    setEditingTitle(r.quizTitle || '');
  };

  const handleCancelRename = (e) => {
    if (e) e.stopPropagation();
    setEditingRoomCode(null);
    setEditingTitle('');
  };

  const handleSaveRename = async (e, r) => {
    if (e) e.stopPropagation();
    if (!editingTitle.trim()) return;

    setRenameLoading(true);
    try {
      const activePhone = myRoomsPhone || sessionStorage.getItem('room_admin_phone') || '';
      const activePin = r.roomPassword || myRoomsPin || sessionStorage.getItem('room_admin_pin') || sessionStorage.getItem(`room_admin_pwd_${r.roomCode}`) || '';
      await renameRoom(r.roomCode, {
        quizTitle: editingTitle.trim(),
        adminPhone: activePhone,
        password: activePin,
      });

      setMyRoomsList((prev) =>
        prev.map((item) => (item.roomCode === r.roomCode ? { ...item, quizTitle: editingTitle.trim() } : item))
      );
      setEditingRoomCode(null);
    } catch (err) {
      alert(err.response?.data?.error || 'Failed to rename session.');
    } finally {
      setRenameLoading(false);
    }
  };

  const handleDeleteClick = (e, r) => {
    e.stopPropagation();
    setDeleteConfirmRoom(r);
  };

  const handleDeleteConfirm = async () => {
    if (!deleteConfirmRoom) return;
    setDeleteLoading(true);
    try {
      const activePhone = myRoomsPhone || sessionStorage.getItem('room_admin_phone') || '';
      const activePin = deleteConfirmRoom.roomPassword || myRoomsPin || sessionStorage.getItem('room_admin_pin') || sessionStorage.getItem(`room_admin_pwd_${deleteConfirmRoom.roomCode}`) || '';
      await deleteRoom(deleteConfirmRoom.roomCode, {
        adminPhone: activePhone,
        password: activePin,
      });

      setMyRoomsList((prev) => prev.filter((item) => item.roomCode !== deleteConfirmRoom.roomCode));
      setDeleteConfirmRoom(null);
    } catch (err) {
      alert(err.response?.data?.error || 'Failed to delete room session.');
    } finally {
      setDeleteLoading(false);
    }
  };

  // ── Student Join Room Submit ─────────────────────────────────────────────────
  const handleStudentSubmit = async (e) => {
    e.preventDefault();
    if (studentLoading || joinLocked) return;
    setStudentError('');
    setJoinCaptchaError('');

    const roomCodeErr = validateRequiredText(studentForm.roomCode, 'Room code is required.');
    const roomPasswordErr = validatePasswordPin(studentForm.roomPassword, 4, 'Room Password');
    const nameErr = validateRequiredText(studentForm.name, 'Full name is required.');
    const mobileErr = validateMobileNumber(studentForm.mobile);
    const { branchError: branchErr, customError: customBranchErr } = validateBranchSelection(
      studentForm.branch,
      studentForm.customBranch
    );
    const passwordErr = validatePasswordPin(studentForm.password, 4, 'Personal Password / PIN');
    const captchaErr = validateCaptchaAnswer(joinCaptchaAnswer);

    if (roomCodeErr || roomPasswordErr || nameErr || mobileErr || branchErr || customBranchErr || passwordErr || captchaErr) {
      setStudentFieldErrors((prev) => ({
        ...prev,
        roomCode: roomCodeErr,
        roomPassword: roomPasswordErr,
        name: nameErr,
        mobile: mobileErr,
        branch: branchErr,
        customBranch: customBranchErr,
        password: passwordErr,
      }));
      if (captchaErr) setJoinCaptchaError(captchaErr);
      const invalidOrder = [];
      if (roomCodeErr) invalidOrder.push('join-room-code');
      if (roomPasswordErr) invalidOrder.push('join-room-password');
      if (nameErr) invalidOrder.push('join-student-name');
      if (mobileErr) invalidOrder.push('join-student-mobile');
      if (branchErr) invalidOrder.push('join-student-branch');
      if (customBranchErr) invalidOrder.push('join-custom-branch');
      if (passwordErr) invalidOrder.push('join-student-password');
      if (captchaErr) invalidOrder.push('join-captcha-input');
      scrollToFirstError(invalidOrder);
      return;
    }

    const finalBranch = resolveBranchValue(studentForm.branch, studentForm.customBranch);
    if (studentForm.branch === 'Other' && finalBranch && finalBranch !== studentForm.customBranch) {
      setStudentForm((prev) => ({ ...prev, customBranch: finalBranch }));
    }

    setStudentFieldErrors({});
    setStudentLoading(true);
    try {
      const code = studentForm.roomCode.trim().toUpperCase();
      const res = await joinRoom({
        roomCode: code,
        roomPassword: studentForm.roomPassword.trim(),
        name: studentForm.name.trim(),
        mobile: studentForm.mobile.trim(),
        branch: finalBranch,
        password: studentForm.password.trim(),
        captchaId: joinCaptchaId,
        captchaAnswer: joinCaptchaAnswer,
      });
      joinClearLock();

      // ── Strict Host-Approved Re-Attempt Queue ────────────────────────────
      if (res.data?.status === 'PENDING_HOST_APPROVAL' || res.data?.pendingApproval) {
        setPendingData({
          roomCode: code,
          roomPassword: studentForm.roomPassword.trim(),
          mobile: studentForm.mobile.trim(),
          name: studentForm.name.trim(),
          branch: finalBranch,
          password: studentForm.password.trim(),
          reattemptToken: res.data?.reattemptToken || '',
        });
        setApprovalDenied(false);
        setApprovalSuccess(false);
        setStep('waiting_approval');
        return;
      }

      const { student, room } = res.data.data;

      // 1. Save student in context & localStorage
      saveLocalBranchByMobile(student?.mobile || studentForm.mobile, student?.branch || finalBranch);
      saveStudent(student);

      // 2. Set room session in context & localStorage (include progressionMode so Quiz.jsx can detect Open Attempt)
      setRoomSession({
        isRoomQuiz: true,
        roomCode: room.roomCode,
        adminName: room.adminName,
        progressionMode: room.progressionMode || 'level_gated',
        subject: room.subject || '',
        unit: room.unit || '',
      });

      // 3. Connect student to room socket
      joinStudentRoomSocket(room.roomCode, student);

      // Clean up any stale tab-switch or anti-cheat state before entering the room
      if (student?.mobile) {
        try {
          localStorage.removeItem(`quiz_tab_switches_${student.mobile}`);
          localStorage.removeItem(`quiz_anti_cheated_${student.mobile}`);
        } catch { /* noop */ }
      }

      // Check if student has saved session progress for this room
      const savedSessionRaw = localStorage.getItem(`${code}_${student.mobile}`) ||
        localStorage.getItem(`quiz_session_${code}_${student.mobile}`);
      let targetLevel = student.currentLevel || 1;
      if (savedSessionRaw) {
        try {
          const parsedSession = JSON.parse(savedSessionRaw);
          if (parsedSession?.currentLevel && parsedSession.currentLevel >= 1) {
            targetLevel = parsedSession.currentLevel;
          }
        } catch { /* noop */ }
      }
      saveStudent({ ...student, currentLevel: targetLevel });

      onClose();
      // Resume Room Quiz at exact active level
      navigate(`/quiz/${targetLevel}`);
    } catch (err) {
      if (err.response?.status === 429) {
        joinLockFor(err.response.data.retryAfter || 15);
        setStudentError(err.response.data.error || 'Too many attempts. Please wait.');
        setJoinCaptchaRefresh((p) => p + 1);
      } else if (err.response?.data?.captchaFailed) {
        setJoinCaptchaError(err.response.data.error || 'Incorrect CAPTCHA answer (case-sensitive). Please try again.');
        setJoinCaptchaRefresh((p) => p + 1);
      } else {
        setStudentError(err.response?.data?.error || 'Failed to join room. Please check your credentials.');
        setJoinCaptchaRefresh((p) => p + 1);
      }
    } finally {
      setStudentLoading(false);
    }
  };

  // ── Student "Forgot PIN?" OTP Reset handlers ─────────────────────────────────
  const handleStudentForgotPin = async () => {
    const mobileErr = validateMobileNumber(studentForm.mobile);
    if (mobileErr) {
      setStudentFieldErrors((prev) => ({
        ...prev,
        mobile: 'Enter your 10-digit mobile number above first.',
      }));
      setStudentPinResetError('Please enter your 10-digit mobile number in the form above first.');
      setStudentPinResetStep('send_otp');
      scrollToFirstError(['join-student-mobile']);
      return;
    }
    const mobile = studentForm.mobile.trim();
    setStudentPinResetLoading(true);
    setStudentPinResetError('');
    setStudentPinResetNotice('');
    try {
      const res = await sendSmsOtp({ mobile });
      setStudentPinResetNotice(
        `OTP sent to +91 ${mobile}. Demo OTP: ${res.data.demoOtp || '****'}`
      );
      setStudentPinResetStep('verify_otp');
    } catch (err) {
      setStudentPinResetError(err.response?.data?.error || 'Failed to send OTP. Please try again.');
      setStudentPinResetStep('send_otp');
    } finally {
      setStudentPinResetLoading(false);
    }
  };

  const handleStudentVerifyOtp = async () => {
    const mobile = studentForm.mobile.trim();
    const otpErr = validateOtpCode(studentPinResetOtp, 4);
    if (otpErr) {
      setStudentFieldErrors((prev) => ({ ...prev, resetOtp: otpErr }));
      scrollToFirstError(['join-reset-otp-input']);
      return;
    }
    setStudentFieldErrors((prev) => ({ ...prev, resetOtp: '' }));
    setStudentPinResetLoading(true);
    setStudentPinResetError('');
    try {
      await verifySmsOtp({ mobile, otp: studentPinResetOtp.trim() });
      setStudentPinVerifiedOtp(studentPinResetOtp.trim());
      setStudentPinResetNotice('OTP verified! Please set your new 4-digit PIN.');
      setStudentPinResetStep('new_pin');
    } catch (err) {
      setStudentPinResetError(err.response?.data?.error || 'Invalid OTP. Please try again.');
    } finally {
      setStudentPinResetLoading(false);
    }
  };

  const handleStudentUpdatePin = async () => {
    const mobile = studentForm.mobile.trim();
    const pinErr = validatePasswordPin(studentPinResetNewPin, 4, 'New PIN');
    if (pinErr) {
      setStudentFieldErrors((prev) => ({ ...prev, resetNewPin: pinErr }));
      scrollToFirstError(['join-reset-new-pin-input']);
      return;
    }
    setStudentFieldErrors((prev) => ({ ...prev, resetNewPin: '' }));
    setStudentPinResetLoading(true);
    setStudentPinResetError('');
    try {
      await resetPasswordWithOtp({ mobile, otp: studentPinVerifiedOtp, newPassword: studentPinResetNewPin.trim() });
      // Auto-fill the new PIN into the join form
      setStudentForm((prev) => ({ ...prev, password: studentPinResetNewPin.trim() }));
      // Close reset flow
      setStudentPinResetStep(null);
      setStudentPinResetOtp('');
      setStudentPinResetNewPin('');
      setStudentPinVerifiedOtp('');
      setStudentPinResetNotice('');
      setStudentError('PIN updated successfully! You may now submit the form.');
    } catch (err) {
      setStudentPinResetError(err.response?.data?.error || 'Failed to update PIN. Please try again.');
    } finally {
      setStudentPinResetLoading(false);
    }
  };

  return (
    <>
      <div className="modal-backdrop" onClick={onClose} role="dialog" aria-modal="true">
      <div
        ref={modalCardRef}
        className="modal-content room-modal-card max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header Navigation Row (Back to Rooms & Close ✕) */}
        <div className="room-modal-nav-row">
          {step !== 'select_role' ? (
            <button
              type="button"
              className="room-back-btn"
              onClick={() => {
                if (step === 'admin_my_rooms_list') {
                  setStep('admin_my_rooms_auth');
                } else if (step === 'admin_clone_password') {
                  setStep('admin_my_rooms_list');
                } else if (step === 'admin_clone_summary') {
                  setStep('admin_clone_password');
                } else if (step === 'admin_ai_review' && isCloneEditMode) {
                  setStep('admin_clone_summary');
                } else {
                  setStep('select_role');
                }
              }}
            >
              {step === 'admin_my_rooms_list'
                ? '← Back to Search'
                : step === 'admin_clone_password'
                  ? '← Back to History'
                  : step === 'admin_clone_summary'
                    ? '← Back'
                    : step === 'admin_ai_review' && isCloneEditMode
                      ? '← Back to Summary'
                      : '← Back to Rooms'}
            </button>
          ) : (
            <div className="nav-placeholder" />
          )}
          <div className="room-modal-nav-actions">
            <button
              type="button"
              className="guidance-pill"
              onClick={() => setShowGuide(true)}
              title="View Live Quiz Room Instructions"
            >
              ℹ️ Instructions
            </button>
            <ThemeToggle />
            <button
              type="button"
              className="room-close-btn"
              onClick={(e) => {
                if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                if (typeof onClose === 'function') onClose();
              }}
              aria-label="Close modal and return to home"
              title="Close modal"
            >
              ✕
            </button>
          </div>
        </div>

        {/* ── STEP 1: SELECT YOUR ROLE ── */}
        {step === 'select_role' && (
          <div className="role-selection-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">🏫</span>
              <h2 className="room-modal-title">Live Quiz Rooms</h2>
              <p className="room-modal-subtitle">
                Select your role to create or join a real-time room session
              </p>
            </div>

            <div className="role-cards-container">
              {/* Admin Card – three-button layout */}
              <div className="role-card admin-role-card">
                <div className="role-icon">👑</div>
                <h3 className="role-name">Admin / Host</h3>
                <p className="role-desc">
                  Create a live room, get a shareable code, or access historical analytics &amp; reports.
                </p>
                <div className="role-admin-actions">
                  <button
                    type="button"
                    className="role-action-pill role-action-primary"
                    onClick={() => {
                      setStep('admin_create');
                      if (!adminForm.roomCode) handleAutoGenerateCode();
                    }}
                  >
                    Create room already Existed Questions →
                  </button>
                  <button
                    type="button"
                    className="role-action-pill role-action-history"
                    onClick={() => setStep('admin_my_rooms_auth')}
                  >
                    My Live Rooms 📜
                  </button>
                  <button
                    type="button"
                    className="role-action-pill role-action-ai"
                    onClick={() => {
                      setStep('admin_ai_details');
                      if (!aiForm.roomCode) handleAutoGenerateAiCode();
                    }}
                    title="Generate an instant quiz from a question paper photo or PDF using AI"
                  >
                    Create room for my Own Question
                  </button>
                </div>
              </div>

              {/* Student Card */}
              <div
                className="role-card student-role-card"
                onClick={() => setStep('student_join')}
              >
                <div className="role-icon">🎓</div>
                <h3 className="role-name">Student Participant</h3>
                <p className="role-desc">
                  Enter the room code and password provided by your host to join and compete with up to 60 classmates.
                </p>
                <span className="role-action-pill">Join Room →</span>
              </div>
            </div>
          </div>
        )}

        {/* ── STEP: AI QUIZ GENERATOR DETAILS ── */}
        {step === 'admin_ai_details' && (
          <div className="room-form-view ai-details-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">🤖</span>
              <h2 className="room-modal-title">AI Quiz Generator</h2>
              <p className="room-modal-subtitle">
                Step 1 of 3: Set up quiz session &amp; room access details
              </p>
            </div>

            {aiDetailsError && <div className="server-error" role="alert">⚠️ {aiDetailsError}</div>}

            <form onSubmit={handleAiDetailsSubmit} className="room-form" noValidate>
              <div className="form-group">
                <label className="form-label" htmlFor="ai-admin-name">
                  Host / Admin Name <RequiredStar />
                </label>
                <input
                  id="ai-admin-name"
                  type="text"
                  className={`form-input${aiDetailsErrors.adminName ? ' form-input-error' : ''}`}
                  placeholder="e.g. Prof. R. K. Sharma"
                  value={aiForm.adminName}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAiForm({ ...aiForm, adminName: val });
                    setAiDetailsError('');
                    if (aiDetailsErrors.adminName) {
                      setAiDetailsErrors((prev) => ({
                        ...prev,
                        adminName: validateRequiredText(val, 'Host / Admin name is required.'),
                      }));
                    }
                  }}
                />
                {aiDetailsErrors.adminName && <p className="form-error">{aiDetailsErrors.adminName}</p>}
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="ai-quiz-title">
                  Quiz / Room Title <span className="label-optional">(Optional)</span>
                </label>
                <input
                  id="ai-quiz-title"
                  type="text"
                  className="form-input"
                  placeholder="e.g. Unit 3 Midterm Test, Python Assessment"
                  value={aiForm.quizTitle}
                  onChange={(e) => setAiForm({ ...aiForm, quizTitle: e.target.value })}
                />
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="ai-admin-phone">
                  Admin Phone Number <RequiredStar />
                </label>
                <input
                  id="ai-admin-phone"
                  type="tel"
                  inputMode="numeric"
                  className={`form-input${aiDetailsErrors.adminPhone ? ' form-input-error' : ''}`}
                  placeholder="10-digit mobile number"
                  maxLength={10}
                  value={aiForm.adminPhone}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAiForm({ ...aiForm, adminPhone: val });
                    setAiDetailsError('');
                    if (aiDetailsErrors.adminPhone) {
                      setAiDetailsErrors((prev) => ({
                        ...prev,
                        adminPhone: validateMobileNumber(val),
                      }));
                    }
                  }}
                />
                {aiDetailsErrors.adminPhone && <p className="form-error">{aiDetailsErrors.adminPhone}</p>}
              </div>

              <div className="form-group">
                <div className="label-with-action">
                  <label className="form-label" htmlFor="ai-room-code">
                    Room Code <RequiredStar />
                  </label>
                  <button
                    type="button"
                    className="auto-code-btn"
                    onClick={handleAutoGenerateAiCode}
                  >
                    ⚡ Auto-Generate
                  </button>
                </div>
                <input
                  id="ai-room-code"
                  type="text"
                  className={`form-input code-input${aiDetailsErrors.roomCode ? ' form-input-error' : ''}`}
                  placeholder="e.g. QUIZ88"
                  maxLength={12}
                  value={aiForm.roomCode}
                  onChange={(e) => {
                    const val = e.target.value.toUpperCase();
                    setAiForm({ ...aiForm, roomCode: val });
                    setAiDetailsError('');
                    if (aiDetailsErrors.roomCode) {
                      setAiDetailsErrors((prev) => ({
                        ...prev,
                        roomCode: validateRequiredText(val, 'Room code is required.'),
                      }));
                    }
                  }}
                />
                {aiDetailsErrors.roomCode && <p className="form-error">{aiDetailsErrors.roomCode}</p>}
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="ai-room-password">
                  Set Room Password <RequiredStar />
                </label>
                <input
                  id="ai-room-password"
                  type="password"
                  className={`form-input${aiDetailsErrors.roomPassword ? ' form-input-error' : ''}`}
                  placeholder="Secret password (min 4 characters)"
                  value={aiForm.roomPassword}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAiForm({ ...aiForm, roomPassword: val });
                    setAiDetailsError('');
                    if (aiDetailsErrors.roomPassword) {
                      setAiDetailsErrors((prev) => ({
                        ...prev,
                        roomPassword: validatePasswordPin(val, 4, 'Room Password'),
                      }));
                    }
                  }}
                />
                {aiDetailsErrors.roomPassword && <p className="form-error">{aiDetailsErrors.roomPassword}</p>}
              </div>

              <div className="ai-actions-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setStep('select_role')}
                >
                  ← Back
                </button>
                <button
                  type="submit"
                  className={`btn btn-primary${!isAiDetailsValid ? ' btn-incomplete' : ''}`}
                  aria-disabled={!isAiDetailsValid}
                >
                  Next: Upload Question Paper →
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ── STEP: AI QUIZ UPLOAD SCREEN ── */}
        {step === 'admin_ai_upload' && (
          <form
            className="room-form-view ai-upload-view"
            onSubmit={(e) => {
              e.preventDefault();
              handleAiParseSubmit();
            }}
            noValidate
          >
            <div className="room-modal-header">
              <span className="room-modal-icon">📸</span>
              <h2 className="room-modal-title">Upload Question Paper</h2>
              <p className="room-modal-subtitle">
                Snap photos with your camera or select files (up to 10 images or 1 PDF • max 15MB)
              </p>
            </div>

            {aiParseError && <div className="server-error" role="alert">⚠️ {aiParseError}</div>}

            <div className="form-group" style={{ marginBottom: '0.75rem' }}>
              <label className="form-label">
                Question Paper / Photos <RequiredStar />
              </label>
              {/* Input method buttons */}
              <div id="admin-ai-upload-zone" className="ai-input-methods" tabIndex={-1}>
                {/* Native Camera Button */}
                <label className={`ai-method-btn ai-method-camera${aiUploadFileError ? ' form-upload-error' : ''}`}>
                  <span className="method-icon">📷</span>
                  <span className="method-title">Snap with Camera</span>
                  <span className="method-desc">Directly take photos of printed questions</span>
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handleAiFileSelect}
                    style={{ display: 'none' }}
                    disabled={aiParsing}
                  />
                </label>

                {/* File Picker Button */}
                <label className={`ai-method-btn ai-method-upload${aiUploadFileError ? ' form-upload-error' : ''}`}>
                  <span className="method-icon">📁</span>
                  <span className="method-title">Upload Image / PDF</span>
                  <span className="method-desc">Select from gallery, photos, or documents</span>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,application/pdf"
                    multiple
                    onChange={handleAiFileSelect}
                    style={{ display: 'none' }}
                    disabled={aiParsing}
                  />
                </label>
              </div>
              {aiUploadFileError && <p className="form-error">{aiUploadFileError}</p>}
            </div>

            {/* Selected Files List & Summary */}
            {aiFiles.length > 0 && (
              <div className="ai-files-container">
                <div className="ai-files-header">
                  <span className="ai-files-count">
                    📑 <strong>{aiFiles.length}</strong> file{aiFiles.length !== 1 ? 's' : ''} selected
                    {' '}({(aiFiles.reduce((acc, f) => acc + f.size, 0) / (1024 * 1024)).toFixed(2)} MB / 15 MB)
                  </span>
                  <button
                    type="button"
                    className="ai-clear-btn"
                    onClick={handleClearAiFiles}
                    disabled={aiParsing}
                  >
                    Clear All
                  </button>
                </div>

                <div className="ai-files-grid">
                  {aiFiles.map((item, idx) => (
                    <div key={idx} className="ai-file-card">
                      {item.previewUrl ? (
                        <img src={item.previewUrl} alt={item.name} className="ai-file-thumb" />
                      ) : (
                        <div className="ai-file-pdf-badge">📄 PDF</div>
                      )}
                      <div className="ai-file-info">
                        <span className="ai-file-name" title={item.name}>{item.name}</span>
                        <span className="ai-file-size">{(item.size / 1024).toFixed(0)} KB</span>
                      </div>
                      <button
                        type="button"
                        className="ai-remove-file-btn"
                        onClick={() => handleRemoveAiFile(idx)}
                        disabled={aiParsing}
                        title="Remove file"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Submit or loading state */}
            {aiParsing ? (
              <div className="ai-parsing-state">
                <div className="ai-spinner-glow" />
                <h4 className="ai-parsing-title">Processing…</h4>
                <p className="ai-parsing-desc">
                  Analyzing question paper text, options, and diagrams. This usually takes 5–15 seconds.
                </p>
              </div>
            ) : (
              <>
                <div style={{ marginTop: '1.5rem' }}>
                  <Captcha
                    captchaId={adminAiCaptchaId}
                    setCaptchaId={setAdminAiCaptchaId}
                    captchaAnswer={adminAiCaptchaAnswer}
                    setCaptchaAnswer={setAdminAiCaptchaAnswer}
                    disabled={aiParsing}
                    error={adminAiCaptchaError}
                    onClearError={() => setAdminAiCaptchaError('')}
                    refreshTrigger={adminAiCaptchaRefresh}
                    idPrefix="admin-ai"
                  />
                </div>
                <div className="ai-actions-row">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setStep('admin_ai_details')}
                  >
                    ← Back
                  </button>
                  <button
                    type="submit"
                    className={`btn btn-primary ai-parse-submit-btn${!isAiUploadValid ? ' btn-incomplete' : ''}`}
                    disabled={aiParsing}
                    aria-disabled={aiParsing || !isAiUploadValid}
                  >
                    ✨ Extract Questions
                  </button>
                </div>
              </>
            )}
          </form>
        )}

        {/* ── STEP: AI QUIZ REVIEW & EDIT SCREEN ── */}
        {step === 'admin_ai_review' && (
          <div className="room-form-view ai-review-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">✏️</span>
              <h2 className="room-modal-title">Review &amp; Edit Questions</h2>
              <p className="room-modal-subtitle">
                Verify extracted content before launching your live quiz room.
              </p>
            </div>

            {aiReviewError && <div className="server-error" role="alert">⚠️ {aiReviewError}</div>}

            {/* Metadata Fields: Subject & Unit */}
            <div className="ai-meta-editor-card">
              <div className="ai-meta-field">
                <label className="form-label">Subject / Course Name</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="e.g. Data Structures & Algorithms"
                  value={aiResult.subject}
                  onChange={(e) => setAiResult({ ...aiResult, subject: e.target.value })}
                />
              </div>
              <div className="ai-meta-field">
                <label className="form-label">Unit / Chapter / Topic</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="e.g. Unit 2: Stack & Queue"
                  value={aiResult.unit}
                  onChange={(e) => setAiResult({ ...aiResult, unit: e.target.value })}
                />
              </div>
            </div>

            {/* AI Room Progression Mode Setting */}
            <div className="form-group progression-mode-group" style={{ marginBottom: '1.25rem' }}>
              <label className="form-label">Progression Mode</label>
              <div className="progression-toggle-group">
                <button
                  type="button"
                  className={`progression-pill ${aiForm.progressionMode === 'level_gated' ? 'is-active' : ''}`}
                  onClick={() => setAiForm({ ...aiForm, progressionMode: 'level_gated' })}
                >
                  <span className="progression-pill-title">🔒 Level-Gated (Sequential Pass)</span>
                  <span className="progression-pill-desc">Must clear passing cutoff on Level 1 to unlock Level 2</span>
                </button>
                <button
                  type="button"
                  className={`progression-pill ${aiForm.progressionMode === 'open_attempt' ? 'is-active' : ''}`}
                  onClick={() => setAiForm({ ...aiForm, progressionMode: 'open_attempt' })}
                >
                  <span className="progression-pill-title">🔓 Open Attempt (Attempt All Questions)</span>
                  <span className="progression-pill-desc">Unlocks all levels unconditionally across all scores</span>
                </button>
              </div>
            </div>

            {/* ── Automatic Rule-Based Level Distribution & Cutoff Summary ── */}
            {aiStructure && aiStructure.levels && aiStructure.levels.length > 0 && (
              <div style={{
                background: 'linear-gradient(135deg, rgba(30, 41, 59, 0.7), rgba(15, 23, 42, 0.7))',
                border: '1px solid rgba(99, 102, 241, 0.35)',
                borderRadius: '12px',
                padding: '0.9rem 1.15rem',
                marginBottom: '1.25rem',
              }}>
                <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#a5b4fc', marginBottom: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <span>📊</span> Rule-Based Quiz Structure ({aiResult.questions.length} Questions → {aiStructure.totalLevels} {aiStructure.totalLevels === 1 ? 'Level' : 'Levels'})
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem' }}>
                  {aiStructure.levels.map((lvl) => (
                    <div key={lvl.level} style={{
                      background: 'rgba(15, 23, 42, 0.85)',
                      border: '1px solid rgba(148, 163, 184, 0.25)',
                      borderRadius: '8px',
                      padding: '5px 12px',
                      fontSize: '0.8rem',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.5rem',
                    }}>
                      <span style={{ fontWeight: 700, color: '#818cf8' }}>Level {lvl.level}:</span>
                      <span>{lvl.questions} Qs</span>
                      <span style={{ color: '#34d399', fontWeight: 600 }}>Passing Cutoff: {lvl.cutoff}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ── Authoritative Level Countdown Timers (Single Source of Truth) ── */}
            <div className="ai-timer-config-card" style={{
              background: 'linear-gradient(135deg, rgba(99,102,241,0.08), rgba(139,92,246,0.08))',
              border: '1px solid rgba(139,92,246,0.3)',
              borderRadius: '12px',
              padding: '1rem 1.25rem',
              marginBottom: '1.25rem',
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '0.85rem' }}>
                <div>
                  <div style={{ fontSize: '0.95rem', fontWeight: 700, color: 'var(--text)', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                    <span>⏱️</span> Level Countdown Timers
                  </div>
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-soft)', marginTop: '0.2rem' }}>
                    Authoritative countdown time for each level. Single source of truth applied uniformly to all students.
                  </div>
                </div>
                {/* Quick Presets */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-soft)' }}>⚡ Presets:</span>
                  {[5, 10, 15, 20, 30].map((mins) => (
                    <button
                      key={mins}
                      type="button"
                      className="btn btn-sm"
                      style={{
                        padding: '3px 8px',
                        fontSize: '0.75rem',
                        fontWeight: 600,
                        background: 'rgba(99,102,241,0.18)',
                        border: '1px solid rgba(139,92,246,0.4)',
                        color: '#c4b5fd',
                        borderRadius: '6px',
                        cursor: 'pointer',
                      }}
                      onClick={() => {
                        const newMins = {};
                        const newSecs = {};
                        aiActualLevels.forEach((lvl) => {
                          newMins[lvl] = mins;
                          newSecs[lvl] = 0;
                        });
                        setAiLevelTimerMins((prev) => ({ ...prev, ...newMins }));
                        setAiLevelTimerSecs((prev) => ({ ...prev, ...newSecs }));
                      }}
                    >
                      All {mins}m
                    </button>
                  ))}
                </div>
              </div>

              {/* Dynamic Level Inputs (reflects actual levels in questions, e.g. L1, L2, L3) */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: '0.75rem' }}>
                {aiActualLevels.map((lvl) => (
                  <div
                    key={lvl}
                    style={{
                      background: 'rgba(15,23,42,0.6)',
                      border: '1px solid rgba(148,163,184,0.15)',
                      borderRadius: '8px',
                      padding: '0.6rem 0.75rem',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: '0.35rem',
                    }}
                  >
                    <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#a5b4fc', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      Level {lvl}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                      <input
                        type="number"
                        min="1"
                        max="180"
                        className="form-input"
                        style={{ width: '52px', textAlign: 'center', fontWeight: 700, padding: '4px 4px', fontSize: '0.85rem' }}
                        value={aiLevelTimerMins[lvl] ?? 15}
                        onChange={(e) => {
                          const val = Math.max(1, Math.min(180, parseInt(e.target.value, 10) || 1));
                          setAiLevelTimerMins((prev) => ({ ...prev, [lvl]: val }));
                        }}
                        title={`Minutes for Level ${lvl}`}
                      />
                      <span style={{ fontSize: '0.72rem', color: '#94a3b8', fontWeight: 600 }}>m</span>
                      <span style={{ color: '#64748b', fontWeight: 700 }}>:</span>
                      <input
                        type="number"
                        min="0"
                        max="59"
                        className="form-input"
                        style={{ width: '50px', textAlign: 'center', fontWeight: 700, padding: '4px 4px', fontSize: '0.85rem' }}
                        value={aiLevelTimerSecs[lvl] ?? 0}
                        onChange={(e) => {
                          const val = Math.max(0, Math.min(59, parseInt(e.target.value, 10) || 0));
                          setAiLevelTimerSecs((prev) => ({ ...prev, [lvl]: val }));
                        }}
                        title={`Seconds for Level ${lvl}`}
                      />
                      <span style={{ fontSize: '0.72rem', color: '#94a3b8', fontWeight: 600 }}>s</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Global Bulk Format Selector Toolbar */}
            <div className="ai-bulk-format-bar">
              <span className="ai-bulk-format-label">⚡ Bulk Format Selector:</span>
              <div className="ai-bulk-btn-group">
                <button
                  type="button"
                  className={`ai-bulk-pill ${aiBulkFormatMode === 'all_mcq' ? 'is-active' : ''}`}
                  onClick={handleApplyAllMcq}
                  title="Instantly converts all parsed questions to MCQ format"
                >
                  🔘 Apply All as MCQ
                </button>
                <button
                  type="button"
                  className={`ai-bulk-pill ${aiBulkFormatMode === 'all_direct' ? 'is-active' : ''}`}
                  onClick={handleApplyAllDirect}
                  title="Instantly converts all parsed questions to Direct text input format"
                >
                  ✏️ Apply All as Direct/Numerical
                </button>
                <button
                  type="button"
                  className={`ai-bulk-pill ${aiBulkFormatMode === 'manual' ? 'is-active' : ''}`}
                  onClick={handleSetManualEdit}
                  title="Retains per-question individual controls"
                >
                  🛠️ Manual Edit
                </button>
              </div>
            </div>

            {/* Questions List Header */}
            <div className="ai-questions-toolbar">
              <span className="ai-questions-count">
                📝 <strong>{aiResult.questions.length}</strong> Question{aiResult.questions.length !== 1 ? 's' : ''}
              </span>
              <button
                type="button"
                className="btn btn-sm btn-outline-primary"
                onClick={handleAiAddQuestion}
              >
                + Add Question
              </button>
            </div>

            {/* Questions Scrollable Editor */}
            <div className="ai-questions-editor-list">
              {aiResult.questions.map((q, qIdx) => {
                const isEditing = Boolean(editingQuestionIdxs[qIdx]);
                const isConfirmed = Boolean(confirmedQuestionIdxs[qIdx]);
                const correctLetter = ['A', 'B', 'C', 'D'][q.correctAnswerIndex ?? 0];
                const correctText = q.questionType === 'direct'
                  ? (q.directAnswer || 'None set')
                  : `${correctLetter}. ${(q.options && q.options[q.correctAnswerIndex]) || ''}`;

                return (
                  <div
                    key={q._id || qIdx}
                    className="ai-question-edit-card"
                    style={{
                      border: isConfirmed ? '1px solid rgba(34,197,94,0.4)' : '1px solid rgba(139,92,246,0.2)',
                      background: isConfirmed ? 'rgba(34,197,94,0.03)' : undefined,
                    }}
                  >
                    <div className="ai-q-header">
                      <div className="ai-q-title-group" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <span className="ai-q-badge">Q{qIdx + 1}</span>

                        {/* Confirmation Badge */}
                        {isConfirmed ? (
                          <span style={{
                            padding: '2px 8px',
                            borderRadius: '12px',
                            fontSize: '0.75rem',
                            fontWeight: 700,
                            background: 'rgba(34,197,94,0.2)',
                            border: '1px solid rgba(34,197,94,0.4)',
                            color: '#86efac',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.3rem',
                          }}>
                            ✅ Confirmed
                          </span>
                        ) : (
                          <span style={{
                            padding: '2px 8px',
                            borderRadius: '12px',
                            fontSize: '0.75rem',
                            fontWeight: 600,
                            background: 'rgba(234,179,8,0.15)',
                            border: '1px solid rgba(234,179,8,0.35)',
                            color: '#fde047',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.3rem',
                          }}>
                            ⏳ Pending Confirmation
                          </span>
                        )}

                        <div className="ai-q-selects">
                          <select
                            className="ai-select-mini"
                            value={q.level || 1}
                            onChange={(e) => handleAiQuestionChange(qIdx, 'level', parseInt(e.target.value, 10))}
                            title={`Level (1–${aiActualLevels.length})`}
                          >
                            {aiActualLevels.map((lvl) => (
                              <option key={lvl} value={lvl}>Level {lvl}</option>
                            ))}
                          </select>

                          <select
                            className="ai-select-mini"
                            value={q.section || 'Technical'}
                            onChange={(e) => handleAiQuestionChange(qIdx, 'section', e.target.value)}
                            title="Section"
                          >
                            <option value="Technical">Technical</option>
                            <option value="GK">GK</option>
                            <option value="Reasoning">Reasoning</option>
                            <option value="Aptitude">Aptitude</option>
                            <option value="Mixed">Mixed</option>
                          </select>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          style={{ fontSize: '0.75rem', padding: '3px 8px' }}
                          onClick={() => handleToggleEditQuestion(qIdx)}
                        >
                          {isEditing ? '👁️ View' : '✏️ Edit'}
                        </button>
                        <button
                          type="button"
                          className="ai-q-delete-btn"
                          onClick={() => handleAiRemoveQuestion(qIdx)}
                          title="Delete this question"
                        >
                          🗑️
                        </button>
                      </div>
                    </div>

                    {/* EDIT MODE */}
                    {isEditing ? (
                      <div style={{ marginTop: '0.75rem' }}>
                        {/* Question Format Toggle */}
                        <div className="ai-format-toggle-bar">
                          <span className="ai-format-label">Question Format:</span>
                          <div className="ai-format-pill-group">
                            <button
                              type="button"
                              className={`ai-format-pill ${q.questionType !== 'direct' ? 'is-active' : ''}`}
                              onClick={() => {
                                handleAiQuestionChange(qIdx, 'questionType', 'mcq');
                                if (!q.options || q.options.length < 4) {
                                  handleAiQuestionChange(qIdx, 'options', ['', '', '', '']);
                                }
                              }}
                            >
                              🔘 Multiple Choice (MCQ)
                            </button>
                            <button
                              type="button"
                              className={`ai-format-pill ${q.questionType === 'direct' ? 'is-active' : ''}`}
                              onClick={() => {
                                handleAiQuestionChange(qIdx, 'questionType', 'direct');
                                if (!q.directAnswer && q.options && q.options[q.correctAnswerIndex]) {
                                  handleAiQuestionChange(qIdx, 'directAnswer', q.options[q.correctAnswerIndex]);
                                }
                              }}
                            >
                              ✏️ Direct Fill-in Answer
                            </button>
                          </div>
                        </div>

                        <div className="form-group" style={{ marginBottom: '0.75rem' }}>
                          <label className="form-label" style={{ fontSize: '0.75rem' }}>Question Text</label>
                          <textarea
                            className="form-input ai-q-textarea"
                            rows={2}
                            value={q.questionText}
                            onChange={(e) => handleAiQuestionChange(qIdx, 'questionText', e.target.value)}
                            placeholder="Enter question text..."
                          />
                        </div>

                        {q.questionType === 'direct' ? (
                          <div className="ai-direct-answer-row">
                            <label className="form-label" style={{ fontSize: '0.78rem', fontWeight: 600 }}>
                              Correct Answer (Direct Text / Numerical):
                            </label>
                            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                              <input
                                type="text"
                                className="form-input ai-direct-ans-input"
                                value={q.directAnswer || ''}
                                onChange={(e) => handleAiQuestionChange(qIdx, 'directAnswer', e.target.value)}
                                placeholder="e.g. 42, O(log n), Mitochondria, True, etc."
                              />
                            </div>
                            <p className="ai-direct-hint">
                              💡 Students will see a direct text box. Scoring uses trimmed, case-insensitive evaluation.
                            </p>
                          </div>
                        ) : (
                          <div className="ai-options-editor">
                            {/* MCQ Sub-toggle */}
                            <div className="ai-optmode-toggle-bar">
                              <span className="ai-optmode-label">Options Setup:</span>
                              <div className="ai-optmode-pill-group">
                                <button
                                  type="button"
                                  className={`ai-optmode-pill ${(q.optionMode || 'manual') === 'auto' ? 'is-active' : ''}`}
                                  onClick={() => {
                                    handleAiQuestionChange(qIdx, 'optionMode', 'auto');
                                    const isEmpty = !q.options || q.options.every((opt) => !opt || !opt.trim());
                                    if (isEmpty && q.questionText?.trim()) {
                                      handleGenerateOptions(qIdx);
                                    }
                                  }}
                                >
                                  🪄 AI Auto-Generate Options
                                </button>
                                <button
                                  type="button"
                                  className={`ai-optmode-pill ${(q.optionMode || 'manual') === 'manual' ? 'is-active' : ''}`}
                                  onClick={() => handleAiQuestionChange(qIdx, 'optionMode', 'manual')}
                                >
                                  ✏️ Custom Manual Options
                                </button>
                              </div>
                            </div>

                            {(q.optionMode || 'manual') === 'auto' ? (
                              <div className="ai-auto-options-container">
                                <div className="ai-auto-options-actions">
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-primary ai-gen-action-btn"
                                    onClick={() => handleGenerateOptions(qIdx)}
                                    disabled={generatingOptionsIdx === qIdx || generatingOptionsIdx === 'all'}
                                  >
                                    {generatingOptionsIdx === qIdx || generatingOptionsIdx === 'all' ? (
                                      <><span className="btn-spinner" />Generating Options…</>
                                    ) : (
                                      '🪄 Generate / Re-generate Options with AI'
                                    )}
                                  </button>
                                </div>

                                {optGenErrors[qIdx] && (
                                  <div className="server-error" style={{ margin: '0.5rem 0', fontSize: '0.78rem' }}>
                                    ⚠️ {optGenErrors[qIdx]}
                                  </div>
                                )}

                                <span className="ai-options-label" style={{ marginTop: '0.6rem' }}>
                                  Options (click radio to set designated correct answer):
                                </span>
                                {(q.options || []).map((opt, optIdx) => (
                                  <div key={optIdx} className={`ai-option-input-row ${q.correctAnswerIndex === optIdx ? 'is-correct-row' : ''}`}>
                                    <label className="ai-correct-radio-label" title={`Mark Option ${['A', 'B', 'C', 'D'][optIdx]} as correct`}>
                                      <input
                                        type="radio"
                                        name={`correct_auto_${qIdx}`}
                                        checked={q.correctAnswerIndex === optIdx}
                                        onChange={() => handleAiQuestionChange(qIdx, 'correctAnswerIndex', optIdx)}
                                      />
                                      <span className="ai-opt-letter">{['A', 'B', 'C', 'D'][optIdx]}</span>
                                    </label>
                                    <input
                                      type="text"
                                      className="form-input ai-opt-input"
                                      value={opt}
                                      onChange={(e) => handleAiOptionChange(qIdx, optIdx, e.target.value)}
                                      placeholder={`Option ${['A', 'B', 'C', 'D'][optIdx]}`}
                                    />
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <div className="ai-manual-options-container">
                                <span className="ai-options-label">Custom Manual Options (click radio to select correct answer):</span>
                                {(q.options || []).map((opt, optIdx) => (
                                  <div key={optIdx} className={`ai-option-input-row ${q.correctAnswerIndex === optIdx ? 'is-correct-row' : ''}`}>
                                    <label className="ai-correct-radio-label" title={`Mark Option ${['A', 'B', 'C', 'D'][optIdx]} as correct`}>
                                      <input
                                        type="radio"
                                        name={`correct_${qIdx}`}
                                        checked={q.correctAnswerIndex === optIdx}
                                        onChange={() => handleAiQuestionChange(qIdx, 'correctAnswerIndex', optIdx)}
                                      />
                                      <span className="ai-opt-letter">{['A', 'B', 'C', 'D'][optIdx]}</span>
                                    </label>
                                    <input
                                      type="text"
                                      className="form-input ai-opt-input"
                                      value={opt}
                                      onChange={(e) => handleAiOptionChange(qIdx, optIdx, e.target.value)}
                                      placeholder={`Option ${['A', 'B', 'C', 'D'][optIdx]}`}
                                    />
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}

                        {/* Explicit Confirm Button in Edit Mode */}
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.85rem' }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            onClick={() => handleToggleEditQuestion(qIdx)}
                          >
                            Close Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{
                              background: '#16a34a',
                              borderColor: '#15803d',
                              color: '#fff',
                              fontWeight: 700,
                              padding: '0.4rem 1rem',
                            }}
                            onClick={() => handleConfirmQuestionAnswer(qIdx)}
                            disabled={answerSavingIdx === qIdx}
                          >
                            {answerSavingIdx === qIdx ? 'Saving…' : '✅ Confirm Answer'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      /* LOCKED REVIEW MODE */
                      <div style={{ marginTop: '0.65rem' }}>
                        <div style={{ fontSize: '0.9rem', fontWeight: 600, color: 'var(--text)', marginBottom: '0.65rem', lineHeight: 1.45 }}>
                          {q.questionText || <span style={{ color: '#ef4444', fontStyle: 'italic' }}>Missing question text</span>}
                        </div>

                        {q.questionType === 'direct' ? (
                          <div style={{
                            background: 'rgba(34,197,94,0.08)',
                            border: '1px solid rgba(34,197,94,0.3)',
                            borderRadius: '8px',
                            padding: '0.55rem 0.85rem',
                            fontSize: '0.82rem',
                            color: '#86efac',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.5rem',
                          }}>
                            <span>🎯</span>
                            <span>Direct Answer: <strong>{q.directAnswer || <span style={{ color: '#ef4444' }}>Not specified</span>}</strong></span>
                          </div>
                        ) : (
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.45rem', marginBottom: '0.65rem' }}>
                            {/* FIX 1: One-tap radio selectors in locked review mode */}
                            {['A', 'B', 'C', 'D'].map((letter, optIdx) => {
                              const isTarget = q.correctAnswerIndex === optIdx;
                              const optVal = (q.options && q.options[optIdx]) || '';
                              return (
                                <label
                                  key={optIdx}
                                  title={`Mark Option ${letter} as correct answer`}
                                  style={{
                                    padding: '0.45rem 0.65rem',
                                    borderRadius: '6px',
                                    fontSize: '0.8rem',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.4rem',
                                    background: isTarget ? 'rgba(34,197,94,0.14)' : 'rgba(15,23,42,0.4)',
                                    border: isTarget ? '1px solid rgba(34,197,94,0.45)' : '1px solid rgba(148,163,184,0.15)',
                                    color: isTarget ? '#86efac' : '#cbd5e1',
                                    fontWeight: isTarget ? 700 : 400,
                                    cursor: 'pointer',
                                  }}
                                >
                                  <input
                                    type="radio"
                                    name={`review_correct_${qIdx}`}
                                    checked={isTarget}
                                    onChange={() => handleAiQuestionChange(qIdx, 'correctAnswerIndex', optIdx)}
                                    style={{ accentColor: '#4ade80', cursor: 'pointer', flexShrink: 0 }}
                                  />
                                  <span style={{
                                    fontWeight: 800,
                                    color: isTarget ? '#4ade80' : '#94a3b8',
                                    fontSize: '0.75rem',
                                  }}>
                                    {letter}.
                                  </span>
                                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {optVal || <span style={{ color: '#ef4444' }}>(blank)</span>}
                                  </span>
                                  {isTarget && <span>✅</span>}
                                </label>
                              );
                            })}
                          </div>
                        )}

                        {/* Confirmed Status Box */}
                        {isConfirmed && (
                          <div style={{
                            marginTop: '0.5rem',
                            padding: '0.4rem 0.75rem',
                            background: 'rgba(34,197,94,0.12)',
                            border: '1px solid rgba(34,197,94,0.35)',
                            borderRadius: '6px',
                            fontSize: '0.8rem',
                            color: '#86efac',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.45rem',
                          }}>
                            <span>✅</span>
                            <span>Confirmed Answer: <strong>{correctText}</strong></span>
                          </div>
                        )}

                        {answerSavedStatus[qIdx] && (
                          <div style={{ marginTop: '0.4rem', padding: '0.35rem 0.65rem', background: 'rgba(34,197,94,0.15)', border: '1px solid rgba(34,197,94,0.4)', borderRadius: '6px', fontSize: '0.78rem', color: '#86efac' }}>
                            {answerSavedStatus[qIdx]}
                          </div>
                        )}

                        {/* Action buttons */}
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.75rem' }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-primary"
                            style={{ fontSize: '0.75rem', padding: '0.3rem 0.75rem' }}
                            onClick={() => handleToggleEditQuestion(qIdx)}
                          >
                            ✏️ Edit Question &amp; Answer
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{
                              fontSize: '0.75rem',
                              padding: '0.3rem 0.85rem',
                              background: isConfirmed ? 'rgba(34,197,94,0.2)' : '#16a34a',
                              borderColor: '#15803d',
                              color: '#fff',
                              fontWeight: 700,
                            }}
                            onClick={() => handleConfirmQuestionAnswer(qIdx)}
                            disabled={answerSavingIdx === qIdx}
                          >
                            {answerSavingIdx === qIdx ? 'Saving…' : (isConfirmed ? '✅ Confirmed' : '✅ Confirm Answer')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Footer buttons */}
            <div className="ai-actions-row" style={{ marginTop: '1.5rem' }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setStep(isCloneEditMode ? 'admin_clone_summary' : 'admin_ai_upload')}
                disabled={aiSaving}
              >
                {isCloneEditMode ? '← Back to Summary' : '← Re-upload / Back'}
              </button>
              <button
                type="button"
                className={`btn btn-primary${!isAiReviewValid ? ' btn-incomplete' : ''}`}
                onClick={handleAiConfirmAndCreate}
                disabled={aiSaving}
                aria-disabled={aiSaving || !isAiReviewValid}
              >
                {aiSaving ? (
                  <><span className="btn-spinner" />{isCloneEditMode ? 'Launching Cloned Room…' : 'Creating AI Room…'}</>
                ) : isCloneEditMode ? (
                  `Launch Cloned Room (${aiResult.questions.length} Qs) 🚀`
                ) : (
                  `Confirm & Launch Live Room (${aiResult.questions.length} Qs) 🚀`
                )}
              </button>
            </div>
          </div>
        )}

        {/* ── STEP 2A: ADMIN ROOM CREATION ── */}
        {step === 'admin_create' && (
          <div className="room-form-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">👑</span>
              <h2 className="room-modal-title">Create Live Room</h2>
              <p className="room-modal-subtitle">
                Set room details (Max capacity: <strong>60 Students</strong>)
              </p>
            </div>

            {adminError && <div className="server-error" role="alert">⚠️ {adminError}</div>}

            <form onSubmit={handleAdminSubmit} className="room-form" noValidate>
              <div className="form-group">
                <label className="form-label" htmlFor="create-admin-name">
                  Host / Admin Name <RequiredStar />
                </label>
                <input
                  id="create-admin-name"
                  type="text"
                  className={`form-input${adminCreateErrors.adminName ? ' form-input-error' : ''}`}
                  placeholder="e.g. Prof. R. K. Sharma"
                  value={adminForm.adminName}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAdminForm({ ...adminForm, adminName: val });
                    setAdminError('');
                    if (adminCreateErrors.adminName) {
                      setAdminCreateErrors((prev) => ({
                        ...prev,
                        adminName: validateRequiredText(val, 'Host / Admin name is required.'),
                      }));
                    }
                  }}
                />
                {adminCreateErrors.adminName && <p className="form-error">{adminCreateErrors.adminName}</p>}
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="create-quiz-title">
                  Quiz / Room Title <span className="label-optional">(Optional)</span>
                </label>
                <input
                  id="create-quiz-title"
                  type="text"
                  className="form-input"
                  placeholder="e.g. Web Dev Weekly Quiz, Midterm Round"
                  value={adminForm.quizTitle}
                  onChange={(e) => setAdminForm({ ...adminForm, quizTitle: e.target.value })}
                />
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="create-admin-phone">
                  Admin Phone Number <RequiredStar />
                </label>
                <input
                  id="create-admin-phone"
                  type="tel"
                  inputMode="numeric"
                  className={`form-input${adminCreateErrors.adminPhone ? ' form-input-error' : ''}`}
                  placeholder="10-digit mobile number"
                  maxLength={10}
                  value={adminForm.adminPhone}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAdminForm({ ...adminForm, adminPhone: val });
                    setAdminError('');
                    if (adminCreateErrors.adminPhone) {
                      setAdminCreateErrors((prev) => ({
                        ...prev,
                        adminPhone: validateMobileNumber(val),
                      }));
                    }
                  }}
                />
                {adminCreateErrors.adminPhone && <p className="form-error">{adminCreateErrors.adminPhone}</p>}
              </div>

              <div className="form-group">
                <div className="label-with-action">
                  <label className="form-label" htmlFor="create-room-code">
                    Room Code <RequiredStar />
                  </label>
                  <button
                    type="button"
                    className="auto-code-btn"
                    onClick={handleAutoGenerateCode}
                  >
                    ⚡ Auto-Generate
                  </button>
                </div>
                <input
                  id="create-room-code"
                  type="text"
                  className={`form-input code-input${adminCreateErrors.roomCode ? ' form-input-error' : ''}`}
                  placeholder="e.g. ROOM42"
                  maxLength={12}
                  value={adminForm.roomCode}
                  onChange={(e) => {
                    const val = e.target.value.toUpperCase();
                    setAdminForm({ ...adminForm, roomCode: val });
                    setAdminError('');
                    if (adminCreateErrors.roomCode) {
                      setAdminCreateErrors((prev) => ({
                        ...prev,
                        roomCode: validateRequiredText(val, 'Room code is required.'),
                      }));
                    }
                  }}
                />
                {adminCreateErrors.roomCode && <p className="form-error">{adminCreateErrors.roomCode}</p>}
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="create-room-password">
                  Set Room Password <RequiredStar />
                </label>
                <input
                  id="create-room-password"
                  type="password"
                  className={`form-input${adminCreateErrors.roomPassword ? ' form-input-error' : ''}`}
                  placeholder="Secret password (min 4 characters)"
                  value={adminForm.roomPassword}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAdminForm({ ...adminForm, roomPassword: val });
                    setAdminError('');
                    if (adminCreateErrors.roomPassword) {
                      setAdminCreateErrors((prev) => ({
                        ...prev,
                        roomPassword: validatePasswordPin(val, 4, 'Room Password'),
                      }));
                    }
                  }}
                />
                {adminCreateErrors.roomPassword && <p className="form-error">{adminCreateErrors.roomPassword}</p>}
              </div>

              {/* Quiz Progression Mode Setting */}
              <div className="form-group progression-mode-group">
                <label className="form-label">Progression Mode</label>
                <div className="progression-toggle-group">
                  <button
                    type="button"
                    className={`progression-pill ${adminForm.progressionMode === 'level_gated' ? 'is-active' : ''}`}
                    onClick={() => setAdminForm({ ...adminForm, progressionMode: 'level_gated' })}
                  >
                    <span className="progression-pill-title">🔒 Level-Gated (Sequential Pass)</span>
                    <span className="progression-pill-desc">Must clear passing threshold on Level 1 to unlock Level 2</span>
                  </button>
                  <button
                    type="button"
                    className={`progression-pill ${adminForm.progressionMode === 'open_attempt' ? 'is-active' : ''}`}
                    onClick={() => setAdminForm({ ...adminForm, progressionMode: 'open_attempt' })}
                  >
                    <span className="progression-pill-title">🔓 Open Attempt (Attempt All Questions)</span>
                    <span className="progression-pill-desc">Unlocks all levels unconditionally across all scores</span>
                  </button>
               </div>
              </div>

              {/* ── Authoritative Level Countdown Timers (Single Source of Truth) ── */}
              <div className="ai-timer-config-card" style={{
                background: 'linear-gradient(135deg, rgba(99,102,241,0.08), rgba(139,92,246,0.08))',
                border: '1px solid rgba(139,92,246,0.3)',
                borderRadius: '12px',
                padding: '1rem 1.25rem',
                marginBottom: '1.25rem',
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '0.85rem' }}>
                  <div>
                    <div style={{ fontSize: '0.95rem', fontWeight: 700, color: 'var(--text)', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                      <span>⏱️</span> Level Countdown Timers
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-soft)', marginTop: '0.2rem' }}>
                      Authoritative countdown time for each level. Single source of truth applied uniformly to all students.
                    </div>
                  </div>
                  {/* Quick Presets */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-soft)' }}>⚡ Presets:</span>
                    {[5, 10, 15, 20, 30].map((mins) => (
                      <button
                        key={mins}
                        type="button"
                        className="btn btn-sm"
                        style={{
                          padding: '3px 8px',
                          fontSize: '0.75rem',
                          fontWeight: 600,
                          background: 'rgba(99,102,241,0.18)',
                          border: '1px solid rgba(139,92,246,0.4)',
                          color: '#c4b5fd',
                          borderRadius: '6px',
                          cursor: 'pointer',
                        }}
                        onClick={() => {
                          const newMins = {};
                          const newSecs = {};
                          [1, 2, 3, 4].forEach((lvl) => {
                            newMins[lvl] = mins;
                            newSecs[lvl] = 0;
                          });
                          setAdminLevelTimerMins((prev) => ({ ...prev, ...newMins }));
                          setAdminLevelTimerSecs((prev) => ({ ...prev, ...newSecs }));
                        }}
                      >
                        All {mins}m
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: '0.75rem' }}>
                  {[1, 2, 3, 4].map((lvl) => (
                    <div
                      key={lvl}
                      style={{
                        background: 'rgba(15,23,42,0.6)',
                        border: '1px solid rgba(148,163,184,0.15)',
                        borderRadius: '8px',
                        padding: '0.6rem 0.75rem',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: '0.35rem',
                      }}
                    >
                      <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#a5b4fc', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                        Level {lvl}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                        <input
                          type="number"
                          min="1"
                          max="180"
                          className="form-input"
                          style={{ width: '52px', textAlign: 'center', fontWeight: 700, padding: '4px 4px', fontSize: '0.85rem' }}
                          value={adminLevelTimerMins[lvl] ?? 15}
                          onChange={(e) => {
                            const val = Math.max(1, Math.min(180, parseInt(e.target.value, 10) || 1));
                            setAdminLevelTimerMins((prev) => ({ ...prev, [lvl]: val }));
                          }}
                          title={`Minutes for Level ${lvl}`}
                        />
                        <span style={{ fontSize: '0.72rem', color: '#94a3b8', fontWeight: 600 }}>m</span>
                        <span style={{ color: '#64748b', fontWeight: 700 }}>:</span>
                        <input
                          type="number"
                          min="0"
                          max="59"
                          className="form-input"
                          style={{ width: '50px', textAlign: 'center', fontWeight: 700, padding: '4px 4px', fontSize: '0.85rem' }}
                          value={adminLevelTimerSecs[lvl] ?? 0}
                          onChange={(e) => {
                            const val = Math.max(0, Math.min(59, parseInt(e.target.value, 10) || 0));
                            setAdminLevelTimerSecs((prev) => ({ ...prev, [lvl]: val }));
                          }}
                          title={`Seconds for Level ${lvl}`}
                        />
                        <span style={{ fontSize: '0.72rem', color: '#94a3b8', fontWeight: 600 }}>s</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <button
                type="submit"
                className={`btn btn-primary room-submit-btn${!isAdminCreateValid ? ' btn-incomplete' : ''}`}
                disabled={adminLoading}
                aria-disabled={adminLoading || !isAdminCreateValid}
              >
                {adminLoading ? (
                  <><span className="btn-spinner" />Creating Room…</>
                ) : (
                  'Launch Live Room Dashboard →'
                )}
              </button>
            </form>
          </div>
        )}

        {/* ── STEP 2D: ADMIN MY LIVE ROOMS AUTH ── */}
        {step === 'admin_my_rooms_auth' && (
          <div className="room-form-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">📜</span>
              <h2 className="room-modal-title">My Live Rooms</h2>
              <p className="room-modal-subtitle">
                Enter your Phone Number &amp; PIN to view all your past and active room sessions
              </p>
            </div>

            {myRoomsError && <div className="server-error" role="alert">⚠️ {myRoomsError}</div>}

            <form onSubmit={handleMyRoomsSubmit} className="room-form" noValidate>
              {myRoomsLocked && (
                <div className="lockout-countdown-banner">
                  <span className="lockout-icon">🔒</span>
                  Too many attempts. Try again in {myRoomsRetryAfter}s
                </div>
              )}

              <div className="form-group">
                <label className="form-label" htmlFor="my-rooms-phone">
                  Admin Phone Number <RequiredStar />
                </label>
                <input
                  id="my-rooms-phone"
                  type="tel"
                  inputMode="numeric"
                  className={`form-input${myRoomsErrors.phone ? ' form-input-error' : ''}`}
                  placeholder="10-digit registered phone number"
                  maxLength={10}
                  value={myRoomsPhone}
                  onChange={(e) => {
                    const val = e.target.value;
                    setMyRoomsPhone(val);
                    setMyRoomsError('');
                    if (myRoomsErrors.phone) {
                      setMyRoomsErrors((prev) => ({
                        ...prev,
                        phone: validateMobileNumber(val),
                      }));
                    }
                  }}
                  disabled={myRoomsLoading || myRoomsLocked}
                />
                {myRoomsErrors.phone && <p className="form-error">{myRoomsErrors.phone}</p>}
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="my-rooms-pin">
                  Host PIN / Room Password <RequiredStar />
                </label>
                <input
                  id="my-rooms-pin"
                  type="password"
                  className={`form-input${myRoomsErrors.pin ? ' form-input-error' : ''}`}
                  placeholder="Your secret host PIN / room password"
                  value={myRoomsPin}
                  onChange={(e) => {
                    const val = e.target.value;
                    setMyRoomsPin(val);
                    setMyRoomsError('');
                    if (myRoomsErrors.pin) {
                      setMyRoomsErrors((prev) => ({
                        ...prev,
                        pin: validatePasswordPin(val, 4, 'Host PIN / Password'),
                      }));
                    }
                  }}
                  disabled={myRoomsLoading || myRoomsLocked}
                />
                {myRoomsErrors.pin && <p className="form-error">{myRoomsErrors.pin}</p>}
              </div>

              <div className="forgot-pin-row">
                <button
                  type="button"
                  className="forgot-pin-link-btn"
                  onClick={handleStartAdminForgotPin}
                  disabled={adminOtpLoading}
                >
                  {adminOtpLoading ? 'Sending Demo OTP…' : 'Forgot Password / Room PIN?'}
                </button>
              </div>

              <Captcha
                captchaId={myRoomsCaptchaId}
                setCaptchaId={setMyRoomsCaptchaId}
                captchaAnswer={myRoomsCaptchaAnswer}
                setCaptchaAnswer={setMyRoomsCaptchaAnswer}
                disabled={myRoomsLoading || myRoomsLocked}
                error={myRoomsCaptchaError}
                onClearError={() => setMyRoomsCaptchaError('')}
                refreshTrigger={myRoomsCaptchaRefresh}
                idPrefix="my-rooms"
              />

              <button
                type="submit"
                className={`btn btn-primary room-submit-btn${!isMyRoomsValid ? ' btn-incomplete' : ''}`}
                disabled={myRoomsLoading || myRoomsLocked}
                aria-disabled={myRoomsLoading || myRoomsLocked || !isMyRoomsValid}
              >
                {myRoomsLoading ? (
                  <><span className="btn-spinner" />Searching Sessions…</>
                ) : (
                  'Load My Rooms →'
                )}
              </button>
            </form>
          </div>
        )}

        {/* ── STEP 2D-OTP: ADMIN HOST FORGOT PIN - DEMO OTP ENTRY ── */}
        {step === 'admin_my_rooms_forgot_otp' && (
          <div className="room-form-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">🔐</span>
              <h2 className="room-modal-title">Verify Admin Phone</h2>
              <p className="room-modal-subtitle">
                Enter the 4-digit Demo OTP code to recover your Host PIN for <strong>+91 {myRoomsPhone}</strong>
              </p>
            </div>

            {adminOtpNotice && (
              <div className="sms-otp-banner" style={{ marginBottom: '1rem' }}>
                <span className="sms-otp-icon">📱</span>
                <span className="sms-otp-text">{adminOtpNotice}</span>
              </div>
            )}

            {adminOtpError && <div className="server-error" role="alert">⚠️ {adminOtpError}</div>}

            <form onSubmit={handleVerifyAdminOtp} className="room-form" noValidate>
              <div className="form-group">
                <label className="form-label" htmlFor="admin-forgot-otp-input">
                  Enter 4-Digit OTP Code <RequiredStar />
                </label>
                <input
                  id="admin-forgot-otp-input"
                  type="text"
                  inputMode="numeric"
                  className={`form-input otp-input${adminOtpFieldErrors.otp ? ' form-input-error' : ''}`}
                  placeholder="• • • •"
                  maxLength={4}
                  value={adminOtpCode}
                  onChange={(e) => {
                    const val = e.target.value.replace(/\D/g, '');
                    setAdminOtpCode(val);
                    setAdminOtpError('');
                    if (adminOtpFieldErrors.otp) {
                      setAdminOtpFieldErrors((prev) => ({
                        ...prev,
                        otp: validateOtpCode(val, 4),
                      }));
                    }
                  }}
                />
                {adminOtpFieldErrors.otp && <p className="form-error">{adminOtpFieldErrors.otp}</p>}
              </div>

              <div className="otp-resend-row" style={{ marginBottom: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-link btn-sm"
                  onClick={handleResendAdminOtp}
                  disabled={adminResendTimer > 0 || adminOtpLoading}
                >
                  {adminResendTimer > 0 ? `Resend OTP in ${adminResendTimer}s` : 'Resend Demo OTP'}
                </button>
              </div>

              <div className="ai-actions-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setStep('admin_my_rooms_auth')}
                  disabled={adminOtpLoading}
                >
                  ← Back
                </button>
                <button
                  type="submit"
                  className={`btn btn-primary${!isAdminOtpValid ? ' btn-incomplete' : ''}`}
                  disabled={adminOtpLoading}
                  aria-disabled={adminOtpLoading || !isAdminOtpValid}
                >
                  {adminOtpLoading ? <><span className="btn-spinner" />Verifying…</> : 'Verify OTP →'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ── STEP 2D-PIN: ADMIN HOST SET NEW ROOM PIN / PASSWORD ── */}
        {step === 'admin_my_rooms_forgot_new_pin' && (
          <div className="room-form-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">🔑</span>
              <h2 className="room-modal-title">Set New Room PIN</h2>
              <p className="room-modal-subtitle">
                Create a new Host Password / PIN for all rooms linked to <strong>+91 {myRoomsPhone}</strong>
              </p>
            </div>

            {adminOtpError && <div className="server-error" role="alert">⚠️ {adminOtpError}</div>}

            <form onSubmit={handleResetAdminPin} className="room-form" noValidate>
              <div className="form-group">
                <label className="form-label" htmlFor="admin-forgot-new-pin-input">
                  New Host PIN / Room Password <RequiredStar />
                </label>
                <input
                  id="admin-forgot-new-pin-input"
                  type="password"
                  className={`form-input${adminOtpFieldErrors.newPin ? ' form-input-error' : ''}`}
                  placeholder="Enter new 4+ digit PIN / password"
                  value={adminNewPin}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAdminNewPin(val);
                    setAdminOtpError('');
                    if (adminOtpFieldErrors.newPin) {
                      setAdminOtpFieldErrors((prev) => ({
                        ...prev,
                        newPin: validatePasswordPin(val, 4, 'New PIN / Password'),
                      }));
                    }
                  }}
                />
                {adminOtpFieldErrors.newPin && <p className="form-error">{adminOtpFieldErrors.newPin}</p>}
                <span className="form-hint" style={{ fontSize: '0.75rem', color: '#6b7280', marginTop: '0.25rem', display: 'block' }}>
                  This PIN will update and authenticate all rooms associated with your phone number.
                </span>
              </div>

              <div className="ai-actions-row" style={{ marginTop: '1.25rem' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setStep('admin_my_rooms_forgot_otp')}
                  disabled={adminOtpLoading}
                >
                  ← Back
                </button>
                <button
                  type="submit"
                  className={`btn btn-primary${!isAdminNewPinValid ? ' btn-incomplete' : ''}`}
                  disabled={adminOtpLoading}
                  aria-disabled={adminOtpLoading || !isAdminNewPinValid}
                >
                  {adminOtpLoading ? <><span className="btn-spinner" />Updating PIN…</> : 'Save PIN & Load Rooms 🚀'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ── STEP 2E: ADMIN MY LIVE ROOMS HISTORY HUB ── */}
        {step === 'admin_my_rooms_list' && (
          <div className="room-form-view my-rooms-history-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">📜</span>
              <h2 className="room-modal-title">Host History Hub</h2>
              <p className="room-modal-subtitle">
                {myRoomsList.length} session{myRoomsList.length !== 1 ? 's' : ''} found for <strong>{myRoomsPhone}</strong>
              </p>
            </div>

            {cloneError && (
              <div className="server-error" role="alert" style={{ marginBottom: '0.85rem' }}>
                ⚠️ {cloneError}
              </div>
            )}

            {myRoomsList.length === 0 ? (
              <div className="history-empty-card">
                <span className="empty-icon">📭</span>
                <h3 className="empty-title">No Recent Rooms Found</h3>
                <p className="empty-subtitle">
                  Create your first room to get started!
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    setStep('admin_create');
                    if (!adminForm.roomCode) handleAutoGenerateCode();
                  }}
                >
                  + Create a Room
                </button>
              </div>
            ) : (
              <div className="history-rooms-scroll-list">
                {Object.entries(groupRoomsByDate(myRoomsList)).map(([dateLabel, rooms]) => (
                  <div key={dateLabel} className="history-date-group">
                    <div className="history-date-header">
                      <span>📅 {dateLabel}</span>
                      <span className="date-count">{rooms.length} room{rooms.length !== 1 ? 's' : ''}</span>
                    </div>
                    <div className="history-cards-column">
                      {rooms.map((r) => {
                        const isEditing = editingRoomCode === r.roomCode;
                        return (
                          <div
                            key={r.roomCode}
                            className={`room-history-card ${r.status === 'active' ? 'status-active' : 'status-closed'}`}
                            onClick={() => !isEditing && handleOpenPastRoom(r)}
                            role="button"
                            tabIndex={0}
                            title={isEditing ? '' : 'Click to view live analytics, leaderboard & CSV report'}
                          >
                            <div className="history-card-top">
                              {isEditing ? (
                                <div className="inline-rename-box" onClick={(e) => e.stopPropagation()}>
                                  <input
                                    type="text"
                                    className="form-input rename-input"
                                    value={editingTitle}
                                    onChange={(e) => setEditingTitle(e.target.value)}
                                    placeholder="Enter custom session name…"
                                    autoFocus
                                    maxLength={40}
                                  />
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-primary save-rename-btn"
                                    onClick={(e) => handleSaveRename(e, r)}
                                    disabled={renameLoading || !editingTitle.trim()}
                                  >
                                    {renameLoading ? '💾…' : '✓ Save'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-secondary cancel-rename-btn"
                                    onClick={handleCancelRename}
                                    disabled={renameLoading}
                                  >
                                    ✕
                                  </button>
                                </div>
                              ) : (
                                <div className="history-title-row">
                                  <span className="history-quiz-title">
                                    {r.quizTitle || 'Untitled Quiz Session'}
                                  </span>
                                  <button
                                    type="button"
                                    className="history-action-icon-btn rename-icon-btn"
                                    onClick={(e) => handleStartRename(e, r)}
                                    title="Rename this quiz session"
                                  >
                                    ✏️ Rename
                                  </button>
                                </div>
                              )}

                              <div className="history-card-top-right">
                                <span className={`room-status-pill ${r.status}`}>
                                  {r.status === 'active' ? '● ACTIVE' : 'CLOSED'}
                                </span>
                                <button
                                  type="button"
                                  className="history-action-icon-btn delete-icon-btn"
                                  onClick={(e) => handleDeleteClick(e, r)}
                                  title="Delete session & release room code"
                                >
                                  🗑️
                                </button>
                              </div>
                            </div>

                            <div className="history-card-meta">
                              <span className="history-code-badge">
                                Room: <strong>{r.roomCode}</strong>
                              </span>
                              <span className="history-time">
                                🕒 {formatRoomTime(r.createdAt)}
                              </span>
                              <span className="history-participants">
                                👥 {r.participantCount || 0} joined
                              </span>
                            </div>

                            <div className="history-card-footer">
                              <button
                                type="button"
                                className="btn btn-sm btn-secondary history-clone-btn"
                                onClick={(e) => handleStartClone(e, r)}
                                disabled={Boolean(cloneLoadingPreview)}
                                title="Clone this room into a brand-new room with a new code & password"
                              >
                                {cloneLoadingPreview === r.roomCode ? 'Checking…' : '📋 Clone'}
                              </button>
                              <span className="open-dashboard-link">
                                Open Live Dashboard &amp; Analytics →
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* ── Session Delete Confirmation Modal ── */}
            {deleteConfirmRoom && (
              <div
                className="modal-backdrop delete-confirm-backdrop"
                onClick={() => !deleteLoading && setDeleteConfirmRoom(null)}
              >
                <div className="modal-content exit-modal-content" onClick={(e) => e.stopPropagation()}>
                  <div className="exit-icon" role="img" aria-label="Warning">🗑️</div>
                  <h3 className="exit-title">Delete Quiz Session?</h3>
                  <p className="exit-subtitle">
                    Are you sure you want to permanently delete{' '}
                    <strong>{deleteConfirmRoom.quizTitle || deleteConfirmRoom.roomCode}</strong>?
                    <br />
                    This will delete all participant scores and release code{' '}
                    <strong>{deleteConfirmRoom.roomCode}</strong> for new sessions.
                  </p>
                  <div className="exit-modal-actions">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setDeleteConfirmRoom(null)}
                      disabled={deleteLoading}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={handleDeleteConfirm}
                      disabled={deleteLoading}
                    >
                      {deleteLoading ? 'Deleting…' : 'Yes, Delete Session'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── STEP 2F: CLONE ROOM — SET NEW PASSWORD ── */}
        {step === 'admin_clone_password' && cloneSource && (
          <div className="room-form-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">📋</span>
              <h2 className="room-modal-title">Clone Room</h2>
              <p className="room-modal-subtitle">
                Creating a new independent room from <strong>{cloneSource.sourceRoomCode}</strong> ({cloneSource.quizTitle}).<br />
                A new unique room code will be generated automatically with 0 students.
              </p>
            </div>

            <form onSubmit={handleClonePasswordContinue} className="room-form" noValidate>
              <div className="clone-source-preview-box">
                <div className="clone-meta-line">
                  <span>Source Quiz</span>
                  <strong>{cloneSource.quizTitle}</strong>
                </div>
                <div className="clone-meta-line">
                  <span>Questions</span>
                  <strong>{cloneSource.summary?.totalQuestions || cloneSource.questions?.length || 0}</strong>
                </div>
                <div className="clone-meta-line">
                  <span>Levels</span>
                  <strong>{cloneSource.summary?.totalLevels || 1}</strong>
                </div>
              </div>

              <div className="form-group">
                <label className="form-label" htmlFor="clone-new-room-password">
                  New Room Password <RequiredStar />
                </label>
                <input
                  id="clone-new-room-password"
                  type="password"
                  className={`form-input${clonePasswordError ? ' form-input-error' : ''}`}
                  placeholder="Set a new password (min 4 characters)"
                  value={cloneNewPassword}
                  onChange={(e) => {
                    const val = e.target.value;
                    setCloneNewPassword(val);
                    if (clonePasswordError) {
                      const err = validatePasswordPin(val, 4, 'New Room Password');
                      setClonePasswordError(
                        err || (cloneSourceMeta?.roomPassword && val.trim() === cloneSourceMeta.roomPassword
                          ? 'Please choose a NEW password different from the original room.'
                          : '')
                      );
                    }
                  }}
                />
                {clonePasswordError ? (
                  <p className="form-error">{clonePasswordError}</p>
                ) : (
                  <p className="form-hint">Must be at least 4 characters and different from the original room password.</p>
                )}
              </div>

              <div className="ai-actions-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setStep('admin_my_rooms_list')}
                >
                  ← Cancel
                </button>
                <button
                  type="submit"
                  className={`btn btn-primary${validatePasswordPin(cloneNewPassword, 4, 'New Room Password') ? ' btn-incomplete' : ''}`}
                  aria-disabled={Boolean(validatePasswordPin(cloneNewPassword, 4, 'New Room Password'))}
                >
                  Continue to Summary →
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ── STEP 2G: CLONE ROOM — SUMMARY & LAUNCH / OPTIONAL EDIT ── */}
        {step === 'admin_clone_summary' && cloneSource && (
          <div className="room-form-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">✅</span>
              <h2 className="room-modal-title">Ready to Launch Clone</h2>
              <p className="room-modal-subtitle">
                Review the copied configuration. The original room <strong>{cloneSource.sourceRoomCode}</strong> will not be modified.
              </p>
            </div>

            {cloneError && (
              <div className="server-error" role="alert" style={{ marginBottom: '0.85rem' }}>
                ⚠️ {cloneError}
              </div>
            )}

            <div className="clone-summary-card">
              <div className="clone-meta-line">
                <span>Quiz Title</span>
                <strong>{cloneSource.quizTitle || 'Untitled Quiz Session'}</strong>
              </div>
              <div className="clone-meta-line">
                <span>Total Questions</span>
                <strong>{cloneSource.summary?.totalQuestions || 0}</strong>
              </div>
              <div className="clone-meta-line">
                <span>Levels</span>
                <strong>{cloneSource.summary?.totalLevels || 0}</strong>
              </div>
              <div className="clone-meta-line">
                <span>Progression Mode</span>
                <strong>
                  {cloneSource.progressionMode === 'open_attempt'
                    ? 'Open Attempt (All Questions)'
                    : 'Level-Gated (Sequential Pass)'}
                </strong>
              </div>
              <div className="clone-meta-line">
                <span>Starting State</span>
                <strong>0 Students · Entry Open · Waiting Lobby</strong>
              </div>

              <div className="clone-levels-list">
                {(cloneSource.summary?.levels || []).map((lvl) => (
                  <div key={lvl.level} className="clone-level-row">
                    <span className="clone-level-name">Level {lvl.level}</span>
                    <span className="clone-level-stat">{lvl.questions} Qs</span>
                    <span className="clone-level-stat">
                      ⏱️ {Math.floor((lvl.timerSeconds || 0) / 60)}m{(lvl.timerSeconds || 0) % 60 > 0 ? ` ${(lvl.timerSeconds || 0) % 60}s` : ''}
                    </span>
                    <span className="clone-level-stat">Cutoff: {lvl.cutoff}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="clone-actions-row">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleOpenCloneEditor}
                disabled={cloneCreating}
              >
                ✏️ Edit (optional)
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => handleExecuteClone({ useEditedDraft: false })}
                disabled={cloneCreating}
              >
                {cloneCreating ? (
                  <><span className="btn-spinner" />Launching…</>
                ) : (
                  '🚀 Launch Room'
                )}
              </button>
            </div>
          </div>
        )}

        {/* ── STEP 2B: STUDENT ROOM JOIN ── */}
        {step === 'student_join' && (
          <div className="room-form-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">🎓</span>
              <h2 className="room-modal-title">Join Live Quiz Room</h2>
              <p className="room-modal-subtitle">
                Enter Room Code &amp; Password provided by your host
              </p>
            </div>

            {studentError && (
              <div className="server-error" role="alert">
                ⚠️ {studentError}
              </div>
            )}

            <form onSubmit={handleStudentSubmit} className="room-form" noValidate>
              <div className="room-credentials-box">
                <div className="form-group">
                  <label className="form-label" htmlFor="join-room-code">
                    Room Code <RequiredStar />
                  </label>
                  <input
                    id="join-room-code"
                    type="text"
                    className={`form-input code-input${studentFieldErrors.roomCode ? ' form-input-error' : ''}`}
                    placeholder="e.g. ROOM42"
                    maxLength={12}
                    value={studentForm.roomCode}
                    onChange={(e) => {
                      const val = e.target.value.toUpperCase();
                      setStudentForm({ ...studentForm, roomCode: val });
                      setStudentError('');
                      if (studentFieldErrors.roomCode) {
                        setStudentFieldErrors((prev) => ({
                          ...prev,
                          roomCode: validateRequiredText(val, 'Room code is required.'),
                        }));
                      }
                    }}
                    disabled={studentLoading || joinLocked}
                  />
                  {studentFieldErrors.roomCode && <p className="form-error">{studentFieldErrors.roomCode}</p>}
                </div>

                <div className="form-group">
                  <label className="form-label" htmlFor="join-room-password">
                    Room Password <RequiredStar />
                  </label>
                  <input
                    id="join-room-password"
                    type="password"
                    className={`form-input${studentFieldErrors.roomPassword ? ' form-input-error' : ''}`}
                    placeholder="Host room password (min 4 chars)"
                    value={studentForm.roomPassword}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStudentForm({ ...studentForm, roomPassword: val });
                      setStudentError('');
                      if (studentFieldErrors.roomPassword) {
                        setStudentFieldErrors((prev) => ({
                          ...prev,
                          roomPassword: validatePasswordPin(val, 4, 'Room Password'),
                        }));
                      }
                    }}
                    disabled={studentLoading || joinLocked}
                  />
                  {studentFieldErrors.roomPassword && <p className="form-error">{studentFieldErrors.roomPassword}</p>}
                </div>
              </div>

              <div className="student-profile-section">
                <p className="section-divider-title">Your Student Profile</p>

                <div className="form-group">
                  <label className="form-label" htmlFor="join-student-name">
                    Full Name <RequiredStar />
                  </label>
                  <input
                    id="join-student-name"
                    type="text"
                    className={`form-input${studentFieldErrors.name ? ' form-input-error' : ''}`}
                    placeholder="e.g. Ananya Sharma"
                    value={studentForm.name}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStudentForm({ ...studentForm, name: val });
                      setStudentError('');
                      if (studentFieldErrors.name) {
                        setStudentFieldErrors((prev) => ({
                          ...prev,
                          name: validateRequiredText(val, 'Full name is required.'),
                        }));
                      }
                    }}
                    disabled={studentLoading || joinLocked}
                  />
                  {studentFieldErrors.name && <p className="form-error">{studentFieldErrors.name}</p>}
                </div>

                <div className="form-group">
                  <label className="form-label" htmlFor="join-student-mobile">
                    10-Digit Mobile Number <RequiredStar />
                  </label>
                  <input
                    id="join-student-mobile"
                    type="tel"
                    inputMode="numeric"
                    className={`form-input${studentFieldErrors.mobile ? ' form-input-error' : ''}`}
                    placeholder="10-digit number"
                    maxLength={10}
                    value={studentForm.mobile}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStudentForm({ ...studentForm, mobile: val });
                      setStudentError('');
                      if (studentFieldErrors.mobile) {
                        setStudentFieldErrors((prev) => ({
                          ...prev,
                          mobile: validateMobileNumber(val),
                        }));
                      }
                    }}
                    disabled={studentLoading || joinLocked}
                  />
                  {studentFieldErrors.mobile && <p className="form-error">{studentFieldErrors.mobile}</p>}
                </div>

                <BranchSelector
                  selectId="join-student-branch"
                  selectName="branch"
                  customId="join-custom-branch"
                  customName="customBranch"
                  branch={studentForm.branch}
                  customBranch={studentForm.customBranch}
                  onBranchSelect={(nextBranch) => {
                    studentBranchEditedRef.current = true;
                    const isOther = nextBranch === 'Other';
                    setStudentForm((prev) => ({
                      ...prev,
                      branch: nextBranch,
                      customBranch: isOther ? prev.customBranch : '',
                    }));
                    setStudentError('');
                    setStudentFieldErrors((prev) => ({
                      ...prev,
                      branch: isOther || nextBranch ? '' : 'Please select your branch',
                      customBranch: '',
                    }));
                  }}
                  onCustomBranchChange={(nextVal) => {
                    studentBranchEditedRef.current = true;
                    setStudentForm((prev) => ({ ...prev, customBranch: nextVal }));
                    setStudentError('');
                    if (studentFieldErrors.customBranch) {
                      const { customError } = validateBranchSelection('Other', nextVal);
                      setStudentFieldErrors((prev) => ({ ...prev, customBranch: customError }));
                    }
                  }}
                  onCustomBranchBlur={() => {
                    if (studentForm.branch !== 'Other') return;
                    const cleaned = cleanCustomBranch(studentForm.customBranch);
                    if (cleaned && cleaned !== studentForm.customBranch) {
                      setStudentForm((prev) => ({ ...prev, customBranch: cleaned }));
                      if (studentFieldErrors.customBranch) {
                        setStudentFieldErrors((prev) => ({ ...prev, customBranch: '' }));
                      }
                    }
                  }}
                  branchError={studentFieldErrors.branch}
                  customError={studentFieldErrors.customBranch}
                  disabled={studentLoading || joinLocked}
                />

                <div className="form-group">
                  <label className="form-label" htmlFor="join-student-password">
                    Personal Password / PIN <RequiredStar />
                  </label>
                  <input
                    id="join-student-password"
                    type="password"
                    className={`form-input${studentFieldErrors.password ? ' form-input-error' : ''}`}
                    placeholder="4+ character secret password/PIN"
                    maxLength={20}
                    value={studentForm.password}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStudentForm({ ...studentForm, password: val });
                      setStudentError('');
                      if (studentFieldErrors.password) {
                        setStudentFieldErrors((prev) => ({
                          ...prev,
                          password: validatePasswordPin(val, 4, 'Personal Password / PIN'),
                        }));
                      }
                    }}
                    disabled={studentLoading || joinLocked}
                  />
                  {studentFieldErrors.password ? (
                    <p className="form-error">{studentFieldErrors.password}</p>
                  ) : (
                    <p className="form-hint">Used to privately view your results in My Results.</p>
                  )}
                  {/* Forgot PIN link */}
                  <button
                    type="button"
                    className="forgot-pin-link"
                    onClick={() => {
                      setStudentPinResetStep('send_otp');
                      setStudentPinResetError('');
                      setStudentPinResetNotice('');
                      setStudentPinResetOtp('');
                      setStudentPinResetNewPin('');
                    }}
                  >
                    Forgot Secret PIN?
                  </button>
                </div>

                {/* ── Inline PIN Reset OTP Flow ── */}
                {studentPinResetStep && (
                  <div className="student-pin-reset-box">
                    <div className="pin-reset-header">
                      <span>🔑 Reset Your Secret PIN</span>
                      <button
                        type="button"
                        className="pin-reset-close-btn"
                        onClick={() => {
                          setStudentPinResetStep(null);
                          setStudentPinResetError('');
                          setStudentPinResetNotice('');
                          setStudentPinResetOtp('');
                          setStudentPinResetNewPin('');
                        }}
                        aria-label="Close PIN reset"
                      >
                        ✕
                      </button>
                    </div>

                    {studentPinResetNotice && (
                      <p className="pin-reset-notice">{studentPinResetNotice}</p>
                    )}
                    {studentPinResetError && (
                      <p className="pin-reset-error">⚠️ {studentPinResetError}</p>
                    )}

                    {/* Step 1: Send OTP */}
                    {studentPinResetStep === 'send_otp' && (
                      <div className="pin-reset-step">
                        <p className="pin-reset-desc">
                          We will send a 4-digit OTP to your registered mobile number{' '}
                          {studentForm.mobile ? <strong>+91 {studentForm.mobile}</strong> : 'entered above'}.
                        </p>
                        <button
                          type="button"
                          className="btn btn-primary pin-reset-action-btn"
                          onClick={handleStudentForgotPin}
                          disabled={studentPinResetLoading}
                        >
                          {studentPinResetLoading ? <><span className="btn-spinner" />Sending…</> : 'Send OTP'}
                        </button>
                      </div>
                    )}

                    {/* Step 2: Verify OTP */}
                    {studentPinResetStep === 'verify_otp' && (
                      <div className="pin-reset-step">
                        <label className="form-label" htmlFor="join-reset-otp-input">
                          4-Digit OTP <RequiredStar />
                        </label>
                        <input
                          id="join-reset-otp-input"
                          type="text"
                          inputMode="numeric"
                          className={`form-input${studentFieldErrors.resetOtp ? ' form-input-error' : ''}`}
                          placeholder="Enter 4-digit OTP"
                          maxLength={4}
                          value={studentPinResetOtp}
                          onChange={(e) => {
                            const val = e.target.value.replace(/\D/g, '');
                            setStudentPinResetOtp(val);
                            setStudentPinResetError('');
                            if (studentFieldErrors.resetOtp) {
                              setStudentFieldErrors((prev) => ({
                                ...prev,
                                resetOtp: validateOtpCode(val, 4),
                              }));
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleStudentVerifyOtp();
                            }
                          }}
                        />
                        {studentFieldErrors.resetOtp && <p className="form-error">{studentFieldErrors.resetOtp}</p>}
                        <div className="pin-reset-row">
                          <button
                            type="button"
                            className={`btn btn-primary pin-reset-action-btn${validateOtpCode(studentPinResetOtp, 4) ? ' btn-incomplete' : ''}`}
                            onClick={handleStudentVerifyOtp}
                            disabled={studentPinResetLoading}
                            aria-disabled={studentPinResetLoading || Boolean(validateOtpCode(studentPinResetOtp, 4))}
                          >
                            {studentPinResetLoading ? <><span className="btn-spinner" />Verifying…</> : 'Verify OTP'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost pin-reset-resend-btn"
                            onClick={handleStudentForgotPin}
                            disabled={studentPinResetLoading}
                          >
                            Resend OTP
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Step 3: Set new PIN */}
                    {studentPinResetStep === 'new_pin' && (
                      <div className="pin-reset-step">
                        <label className="form-label" htmlFor="join-reset-new-pin-input">
                          New Password / PIN <RequiredStar />
                        </label>
                        <input
                          id="join-reset-new-pin-input"
                          type="password"
                          className={`form-input${studentFieldErrors.resetNewPin ? ' form-input-error' : ''}`}
                          placeholder="New 4-digit PIN"
                          maxLength={20}
                          value={studentPinResetNewPin}
                          onChange={(e) => {
                            const val = e.target.value;
                            setStudentPinResetNewPin(val);
                            setStudentPinResetError('');
                            if (studentFieldErrors.resetNewPin) {
                              setStudentFieldErrors((prev) => ({
                                ...prev,
                                resetNewPin: validatePasswordPin(val, 4, 'New PIN'),
                              }));
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleStudentUpdatePin();
                            }
                          }}
                        />
                        {studentFieldErrors.resetNewPin && <p className="form-error">{studentFieldErrors.resetNewPin}</p>}
                        <button
                          type="button"
                          className={`btn btn-primary pin-reset-action-btn${validatePasswordPin(studentPinResetNewPin, 4, 'New PIN') ? ' btn-incomplete' : ''}`}
                          onClick={handleStudentUpdatePin}
                          disabled={studentPinResetLoading}
                          aria-disabled={studentPinResetLoading || Boolean(validatePasswordPin(studentPinResetNewPin, 4, 'New PIN'))}
                        >
                          {studentPinResetLoading ? <><span className="btn-spinner" />Updating…</> : 'Update PIN & Continue'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {joinLocked && (
                <div className="lockout-countdown-banner">
                  <span className="lockout-icon">🔒</span>
                  Too many attempts. Try again in {joinRetryAfter}s
                </div>
              )}

              <Captcha
                captchaId={joinCaptchaId}
                setCaptchaId={setJoinCaptchaId}
                captchaAnswer={joinCaptchaAnswer}
                setCaptchaAnswer={setJoinCaptchaAnswer}
                disabled={studentLoading || joinLocked}
                error={joinCaptchaError}
                onClearError={() => setJoinCaptchaError('')}
                refreshTrigger={joinCaptchaRefresh}
                idPrefix="join"
              />

              <button
                type="submit"
                className={`btn btn-primary room-submit-btn${!isStudentJoinValid ? ' btn-incomplete' : ''}`}
                disabled={studentLoading || joinLocked}
                aria-disabled={studentLoading || joinLocked || !isStudentJoinValid}
              >
                {studentLoading ? (
                  <><span className="btn-spinner" />Verifying &amp; Joining…</>
                ) : (
                  'Join Room & Start Quiz →'
                )}
              </button>
            </form>
          </div>
        )}

        {/* ── STEP 3: WAITING FOR HOST APPROVAL ── */}
        {step === 'waiting_approval' && (
          <div className="room-form-view waiting-approval-view">
            <div className="room-modal-header">
              <span className="room-modal-icon">⏳</span>
              <h2 className="room-modal-title">Waiting for Host Approval...</h2>
              <p className="room-modal-subtitle">
                Please ask your Admin to approve your request.
              </p>
            </div>

            <div className="waiting-approval-card">
              <div className="waiting-student-info">
                <span className="info-label">Candidate:</span>
                <strong>{pendingData?.name}</strong> · {pendingData?.branch} ({pendingData?.mobile})
              </div>
              <div className="waiting-room-info">
                <span className="info-label">Room Code:</span>
                <strong className="code-highlight">{pendingData?.roomCode}</strong>
              </div>

              {!approvalDenied && !approvalSuccess && (
                <div className="waiting-status-indicator">
                  <div className="waiting-spinner-pulse" />
                  <p className="waiting-status-text">
                    Pending review on Admin Live Dashboard…
                  </p>
                  <p className="waiting-hint-text">
                    The host must approve your re-attempt on the Live Dashboard before you can enter.
                  </p>
                </div>
              )}

              {approvalSuccess && (
                <div className="approval-success-alert">
                  ✅ <strong>Re-attempt Approved by Host!</strong> You can now launch your quiz.
                </div>
              )}

              {approvalDenied && (
                <div className="approval-denied-alert">
                  🚫 <strong>Re-attempt denied by Host</strong>
                  <p className="denied-desc">The administrator has declined your request to re-attempt this quiz.</p>
                </div>
              )}
            </div>

            {approvalSuccess && (
              <>
                {startQuizError && (
                  <div className="server-error" role="alert" style={{ marginTop: '0.75rem' }}>
                    ⚠️ {startQuizError}
                  </div>
                )}
                <button
                  type="button"
                  className="btn btn-primary room-submit-btn start-quiz-now-btn"
                  onClick={handleStartQuizNow}
                  disabled={startingQuiz}
                  style={{ marginTop: '1rem', marginBottom: '0.75rem', fontWeight: 700, fontSize: '1.05rem' }}
                >
                  {startingQuiz ? (
                    <><span className="btn-spinner" /> Joining Room…</>
                  ) : (
                    '🚀 Start Quiz Now'
                  )}
                </button>
              </>
            )}

            <button
              type="button"
              className="btn btn-secondary room-submit-btn"
              onClick={() => {
                setStep('select_role');
                setPendingData(null);
                setApprovalDenied(false);
                setApprovalSuccess(false);
                setApprovedPayload(null);
                onClose();
              }}
            >
              {approvalDenied ? 'OK / Return to Home' : 'Cancel Request & Return to Home'}
            </button>
          </div>
        )}
      </div>
    </div>
      {/* ── Guidance Drawer (ℹ️ Guide pill on student join step) ── */}
      <GuidanceDrawer
        isOpen={showGuide}
        onClose={() => setShowGuide(false)}
        guide={GUIDES.room}
      />
    </>
  );
}
