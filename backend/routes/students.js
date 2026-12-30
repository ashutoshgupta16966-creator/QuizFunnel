const express = require('express');
const router  = express.Router();
const Student = require('../models/Student');
const { formatTimeMMSS, normalizeSeconds, clampScore, cleanBranchValue } = require('../utils/dataSanitizer');
const {
  verifyCaptcha,
  checkLockout,
  recordFailedAttempt,
  resetLockout,
  checkOtpRateLimit,
  recordOtpRequest,
  getLockoutKey,
  issueFlowToken,
  verifyAndConsumeFlowToken,
} = require('../utils/security');

// In-memory store for SMS OTPs: mobile -> { otp, expiresAt }
const otpStore = new Map();

/**
 * POST /api/students/register
 *
 * Behaviour (Multi-Attempt History Preserved):
 *   - Accepts { name, mobile, branch, password }.
 *   - Resets active quiz state to Level 1, but DOES NOT delete or overwrite
 *     the candidate's past attemptHistory array!
 */
router.post('/register', async (req, res, next) => {
  try {
    const { name, mobile, branch, password, confirmDuplicate, captchaId, captchaAnswer, duplicateConfirmToken } = req.body;

    const cleanRegMobile = String(mobile || '').trim();
    const isValidDupToken = Boolean(
      confirmDuplicate &&
      duplicateConfirmToken &&
      verifyAndConsumeFlowToken(duplicateConfirmToken, 'dup_register', cleanRegMobile)
    );

    if (!isValidDupToken) {
      const captchaLockKey = getLockoutKey('captcha:register:' + cleanRegMobile, req);
      const captchaLock = checkLockout(captchaLockKey);
      if (captchaLock.locked) {
        return res.status(429).json({
          success: false, locked: true, remainingSeconds: captchaLock.retryAfter, retryAfter: captchaLock.retryAfter,
          captchaFailed: true,
          message: `Too many failed attempts. Please wait ${captchaLock.retryAfter} seconds.`,
          error: `Too many failed attempts. Please wait ${captchaLock.retryAfter} seconds.`,
        });
      }
      const captchaResult = verifyCaptcha(captchaId, captchaAnswer);
      if (!captchaResult.ok) {
        const fail = recordFailedAttempt(captchaLockKey, 'REGISTER_CAPTCHA_FAIL', cleanRegMobile, req.ip);
        if (fail.locked) {
          return res.status(429).json({
            success: false, locked: true, remainingSeconds: fail.retryAfter, retryAfter: fail.retryAfter,
            captchaFailed: true,
            message: `Too many failed attempts. Please wait ${fail.retryAfter} seconds.`,
            error: `Too many failed attempts. Please wait ${fail.retryAfter} seconds.`,
          });
        }
        return res.status(400).json({
          success: false,
          captchaFailed: true,
          error: captchaResult.error,
          attemptsRemaining: fail.attemptsRemaining,
        });
      }
      resetLockout(captchaLockKey);
    }

    if (!name || !mobile || !branch || !password) {
      return res.status(400).json({
        success: false,
        error: 'Name, mobile, branch, and password/PIN are required.',
      });
    }
    if (!/^\d{10}$/.test(mobile)) {
      return res.status(400).json({
        success: false,
        error: 'Mobile number must be exactly 10 digits.',
      });
    }
    if (password.trim().length < 4) {
      return res.status(400).json({
        success: false,
        error: 'Password/PIN must be at least 4 characters or digits.',
      });
    }
    const cleanedBranch = cleanBranchValue(branch);
    if (!cleanedBranch) {
      return res.status(400).json({
        success: false,
        error: 'Invalid branch selected.',
      });
    }

    // Check if student already exists for this mobile number
    let student = await Student.findOne({ mobile: mobile.trim() });

    if (student && !confirmDuplicate) {
      return res.status(409).json({
        success: false,
        requiresConfirmation: true,
        duplicateConfirmToken: issueFlowToken('dup_register', mobile.trim()),
        error: 'You have already attempted this quiz using this mobile number. Would you like to re-attempt?',
      });
    }

    if (student) {
      // Re-attempt confirmed: Preserve attemptHistory! Reset active session fields for fresh attempt
      student.name = name.trim();
      student.branch = cleanedBranch;
      student.password = password.trim();
      student.currentLevel = 1;
      student.status = 'in-progress';
      student.levels = [];
      student.quizSession = null;
      student.totalScore = 0;
      student.totalTimeTaken = 0;
      student.startedAt = new Date();
      await student.save();
    } else {
      // Create new student document
      student = await Student.create({
        name: name.trim(),
        mobile: mobile.trim(),
        branch: cleanedBranch,
        password: password.trim(),
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Registration successful! Good luck.',
      data: {
        _id:          student._id,
        name:         student.name,
        mobile:       student.mobile,
        branch:       student.branch,
        currentLevel: 1,
        status:       'in-progress',
        isResumed:    false,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/students/verify-results-auth
 * Private results authentication endpoint. Accepts { mobile, password }.
 * Returns student performance details & full attemptHistory array.
 */
router.post('/verify-results-auth', async (req, res, next) => {
  try {
    const { mobile, password, captchaId, captchaAnswer, autoAuthToken } = req.body;

    if (!mobile || !password) {
      return res.status(400).json({
        success: false,
        error: 'Mobile number and password/PIN are required.',
      });
    }

    const cleanMobile = String(mobile || '').trim().replace(/\D/g, '').slice(-10);
    const lockoutKey = getLockoutKey(cleanMobile, req);

    const lockoutStatus = checkLockout(lockoutKey);
    if (lockoutStatus.locked) {
      return res.status(429).json({
        success: false,
        error: `Too many attempts. Try again in ${lockoutStatus.retryAfter}s`,
        retryAfter: lockoutStatus.retryAfter,
      });
    }

    const hasValidAutoAuth = Boolean(
      autoAuthToken &&
      verifyAndConsumeFlowToken(autoAuthToken, 'results_after_otp', cleanMobile)
    );

    if (!hasValidAutoAuth) {
      const captchaLockKey = getLockoutKey("captcha:results_auth:" + cleanMobile, req);
      const captchaLock = checkLockout(captchaLockKey);
      if (captchaLock.locked) {
        return res.status(429).json({
          success: false, locked: true, remainingSeconds: captchaLock.retryAfter, retryAfter: captchaLock.retryAfter,
          captchaFailed: true,
          message: `Too many failed attempts. Please wait ${captchaLock.retryAfter} seconds.`,
          error: `Too many failed attempts. Please wait ${captchaLock.retryAfter} seconds.`,
        });
      }
      const captchaResult = verifyCaptcha(captchaId, captchaAnswer);
      if (!captchaResult.ok) {
        const fail = recordFailedAttempt(captchaLockKey, "RESULTS_AUTH_CAPTCHA_FAIL", cleanMobile, req.ip);
        if (fail.locked) {
          return res.status(429).json({
            success: false, locked: true, remainingSeconds: fail.retryAfter, retryAfter: fail.retryAfter,
            captchaFailed: true,
            message: `Too many failed attempts. Please wait ${fail.retryAfter} seconds.`,
            error: `Too many failed attempts. Please wait ${fail.retryAfter} seconds.`,
          });
        }
        return res.status(400).json({
          success: false,
          captchaFailed: true,
          error: captchaResult.error,
          attemptsRemaining: fail.attemptsRemaining,
        });
      }
      resetLockout(captchaLockKey);
    }

    let student = await Student.findOne({ $or: [{ mobile: cleanMobile }, { mobile }] });
    if (!student) {
      const failResult = recordFailedAttempt(lockoutKey, 'RESULTS_AUTH_FAIL', cleanMobile, req.ip);
      if (failResult.locked) {
        return res.status(429).json({
          success: false,
          error: `Too many attempts. Try again in ${failResult.retryAfter}s`,
          retryAfter: failResult.retryAfter,
        });
      }
      return res.status(401).json({
        success: false,
        error: 'Invalid Mobile Number or Password/PIN.',
      });
    }

    const cleanPwd = String(password || '').trim();
    // If student was created via Self-Practice with temporary password, bind the entered PIN permanently
    if (student.password === 'practice_user' && cleanPwd.length >= 4) {
      student.password = cleanPwd;
      await student.save();
    } else if (student.password !== cleanPwd) {
      const failResult = recordFailedAttempt(lockoutKey, 'RESULTS_AUTH_FAIL', cleanMobile, req.ip);
      if (failResult.locked) {
        return res.status(429).json({
          success: false,
          error: `Too many attempts. Try again in ${failResult.retryAfter}s`,
          retryAfter: failResult.retryAfter,
        });
      }
      return res.status(401).json({
        success: false,
        error: 'Invalid Mobile Number or Password/PIN.',
      });
    }

    // Successful login resets lockout
    resetLockout(lockoutKey);

    const safeScore = clampScore(student.totalScore);
    const safeTime = normalizeSeconds(student.totalTimeTaken);

    const safeHistory = (student.attemptHistory || []).map((att) => ({
      ...att,
      totalScore: clampScore(att.totalScore),
      totalTimeTaken: normalizeSeconds(att.totalTimeTaken),
      timeTakenFormatted: formatTimeMMSS(att.totalTimeTaken),
    }));

    res.json({
      success: true,
      data: {
        _id:                student._id,
        name:               student.name,
        mobile:             student.mobile,
        branch:             student.branch,
        currentLevel:       student.currentLevel,
        status:             student.status,
        totalScore:         safeScore,
        totalTimeTaken:     safeTime,
        timeTakenFormatted: formatTimeMMSS(safeTime),
        levels:             student.levels,
        attemptHistory:     safeHistory,
        updatedAt:          student.updatedAt,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Helper to delete an attempt from student and unlock document if no attempts remain.
 */
async function performDeleteAttempt({ mobile, attemptId, password }) {
  let student = null;
  const cleanMobile = mobile ? String(mobile).trim() : '';
  const target = attemptId ? String(attemptId).trim() : '';

  if (cleanMobile) {
    student = await Student.findOne({ mobile: cleanMobile });
  }

  if (!student && target) {
    student = await Student.findOne({
      $or: [
        { 'attemptHistory._id': target },
        { 'attemptHistory.attemptId': target },
      ],
    });
  }

  if (!student) {
    return { status: 404, error: 'Student record not found.' };
  }

  if (password && student.password && student.password !== password.trim()) {
    return { status: 401, error: 'Authentication failed. Incorrect password.' };
  }

  if (target) {
    student.attemptHistory = (student.attemptHistory || []).filter((a) => {
      const idMatches = a._id && a._id.toString() === target;
      const attemptIdMatches = a.attemptId && String(a.attemptId).trim() === target;
      return !idMatches && !attemptIdMatches;
    });
  }

  let wasStudentDeleted = false;
  // When all attempts for a phone number are deleted, unlock/unlink the student document
  // so the user can rejoin/participate in quiz rooms from scratch as a new participant.
  if (!student.attemptHistory || student.attemptHistory.length === 0) {
    await Student.findByIdAndDelete(student._id);
    wasStudentDeleted = true;

    // Also unbind participant from any rooms they were previously in so they can participate from scratch
    try {
      const Room = require('../models/Room');
      await Room.updateMany(
        { 'participants.mobile': student.mobile },
        {
          $pull: {
            participants: { mobile: student.mobile },
            reattemptRequests: { mobile: student.mobile },
          },
        }
      );
    } catch (roomErr) {
      console.warn('[Room Cleanup Warning]:', roomErr.message);
    }
  } else {
    if (student.quizSession) {
      student.quizSession = null;
    }
    await student.save();
  }

  return {
    status: 200,
    success: true,
    message: wasStudentDeleted
      ? 'All attempts deleted. Student session permanently removed and phone unlinked for fresh participation.'
      : 'Attempt record deleted successfully from database.',
    attemptHistory: wasStudentDeleted ? [] : student.attemptHistory,
    unlocked: wasStudentDeleted,
  };
}

/**
 * POST /api/students/delete-attempt
 * Deletes a specific attempt record from MongoDB.
 * Accepts { mobile, password, attemptId }.
 */
router.post('/delete-attempt', async (req, res, next) => {
  try {
    const { mobile, password, attemptId } = req.body;

    if (!mobile || !attemptId) {
      return res.status(400).json({
        success: false,
        error: 'Mobile number and attemptId are required.',
      });
    }

    const result = await performDeleteAttempt({ mobile, attemptId, password });
    if (result.error) {
      return res.status(result.status).json({ success: false, error: result.error });
    }

    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/students/attempts/:id
 * Permanently removes the attempt record by id.
 */
router.delete('/attempts/:id', async (req, res, next) => {
  try {
    const attemptId = req.params.id;
    const mobile = req.body?.mobile || req.query?.mobile;
    const password = req.body?.password || req.query?.password;

    const result = await performDeleteAttempt({ mobile, attemptId, password });
    if (result.error) {
      return res.status(result.status).json({ success: false, error: result.error });
    }

    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/students/send-otp
 * Triggers a 4-digit SMS OTP to the user's mobile number.
 */
router.post('/send-otp', async (req, res, next) => {
  try {
    const { mobile } = req.body;

    if (!mobile || !/^\d{10}$/.test(mobile)) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid 10-digit mobile number.',
      });
    }

    const cleanMobile = String(mobile || '').trim().replace(/\D/g, '').slice(-10);
    const rateCheck = checkOtpRateLimit(cleanMobile);
    if (!rateCheck.allowed) {
      return res.status(429).json({
        success: false,
        error: `Too many OTP requests. Maximum 3 requests per 10 minutes. Try again in ${rateCheck.retryAfter}s.`,
        retryAfter: rateCheck.retryAfter,
      });
    }
    recordOtpRequest(cleanMobile);

    const student = await Student.findOne({ mobile });
    if (!student) {
      return res.status(404).json({
        success: false,
        error: 'No registered student found with this mobile number.',
      });
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const expiresAt = Date.now() + 5 * 60 * 1000;

    otpStore.set(mobile, { otp, expiresAt });

    console.log(`[SMS OTP] Mobile: ${mobile} -> Generated OTP: ${otp}`);

    res.json({
      success: true,
      message: `4-digit OTP sent successfully to +91 ${mobile}`,
      demoOtp: otp,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/students/verify-otp
 * Verifies the 4-digit SMS OTP code.
 */
router.post('/verify-otp', async (req, res, next) => {
  try {
    const { mobile, otp } = req.body;

    if (!mobile || !otp) {
      return res.status(400).json({
        success: false,
        error: 'Mobile number and OTP are required.',
      });
    }

    const record = otpStore.get(mobile);
    if (!record || Date.now() > record.expiresAt) {
      return res.status(400).json({
        success: false,
        error: 'OTP has expired or is invalid. Please request a new one.',
      });
    }

    if (record.otp !== otp.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Invalid 4-digit OTP code. Please check and try again.',
      });
    }

    res.json({
      success: true,
      message: 'OTP verified successfully.',
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/students/reset-password-otp
 * Updates the candidate's password after verifying SMS OTP.
 */
router.post('/reset-password-otp', async (req, res, next) => {
  try {
    const { mobile, otp, newPassword } = req.body;

    if (!mobile || !otp || !newPassword) {
      return res.status(400).json({
        success: false,
        error: 'Mobile number, OTP, and new password are required.',
      });
    }

    if (newPassword.trim().length < 4) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 4 characters or digits.',
      });
    }

    const cleanMobile = String(mobile || '').trim().replace(/\D/g, '').slice(-10);
    const record = otpStore.get(mobile) || otpStore.get(cleanMobile);
    if (!record || record.otp !== otp.trim()) {
      return res.status(400).json({
        success: false,
        error: 'OTP verification failed or expired. Please restart password reset.',
      });
    }

    const student = await Student.findOne({ $or: [{ mobile: cleanMobile }, { mobile }] });
    if (!student) {
      return res.status(404).json({
        success: false,
        error: 'Candidate record not found.',
      });
    }

    student.password = newPassword.trim();
    await student.save();

    otpStore.delete(mobile);
    otpStore.delete(cleanMobile);

    res.json({
      success: true,
      autoAuthToken: issueFlowToken('results_after_otp', cleanMobile),
      message: 'Password updated successfully! Logging you in...',
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/students/:mobile/status
 */
router.get('/:mobile/status', async (req, res, next) => {
  try {
    const student = await Student.findOne({ mobile: req.params.mobile })
      .select('-quizSession -levels.answers -__v -password')
      .lean();

    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found.' });
    }

    const safeScore = clampScore(student.totalScore);
    const safeTime = normalizeSeconds(student.totalTimeTaken);

    res.json({
      success: true,
      data: {
        ...student,
        totalScore: safeScore,
        totalTimeTaken: safeTime,
        timeTakenFormatted: formatTimeMMSS(safeTime),
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/students/save-practice-attempt
 * Saves an AI Self-Practice session into student attemptHistory for permanent viewing in My Results.
 */
router.post('/save-practice-attempt', async (req, res, next) => {
  try {
    const mobile = String(req.body.mobile || '').trim();
    const name = String(req.body.name || req.body.studentName || 'Student').trim();
    const branch = cleanBranchValue(req.body.branch) || 'CSE';
    const password = String(req.body.password || '').trim();

    const totalScore = clampScore(req.body.totalScore ?? req.body.score ?? 0);
    const maxPossible = Number(req.body.maxPossible ?? req.body.totalQuestions ?? 10);
    const accuracyPct = Number(req.body.accuracyPct ?? req.body.accuracy ?? 0);
    const totalTimeTaken = normalizeSeconds(req.body.totalTimeTaken ?? req.body.timeTaken ?? 0);
    const timeTakenFormatted = formatTimeMMSS(totalTimeTaken);
    const subject = String(req.body.subject || 'AI Self-Practice').trim();
    const unit = String(req.body.unit || '').trim();
    const tabSwitchCount = Number(req.body.tabSwitchCount ?? 0);
    const isDisqualified = Boolean(req.body.isDisqualified || req.body.status === 'disqualified');

    const practiceQuestions = req.body.practiceQuestions || req.body.practiceData?.questions || [];
    const practiceData = req.body.practiceData || {
      subject,
      unit,
      questions: practiceQuestions,
    };

    if (!mobile || !/^\d{10}$/.test(mobile)) {
      return res.status(400).json({ success: false, error: 'Valid 10-digit mobile number is required.' });
    }

    let student = await Student.findOne({ mobile });
    if (!student) {
      student = await Student.create({
        name: name || 'Student',
        mobile,
        branch,
        password: password.length >= 4 ? password : 'practice_user',
      });
    } else if (password.length >= 4 && student.password === 'practice_user') {
      student.password = password;
    }

    const attemptId = `practice_${mobile}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const historyRecord = {
      attemptId,
      attemptNumber: (student.attemptHistory?.length || 0) + 1,
      attemptDate: new Date(),
      levelReached: 1,
      totalScore,
      maxPossible,
      accuracyPct,
      totalTimeTaken,
      timeTakenFormatted,
      status: isDisqualified ? 'disqualified' : 'completed',
      isDisqualified,
      quizType: 'practice',
      isPractice: true,
      isRoom: false,
      roomCode: null,
      subject,
      unit,
      tabSwitchCount,
      practiceData,
      levelsSummary: [
        {
          level: 1,
          score: totalScore,
          timeTaken: totalTimeTaken,
          timeTakenFormatted,
          submittedAt: new Date(),
          answers: [],
        },
      ],
    };

    student.attemptHistory.push(historyRecord);
    await student.save();

    res.status(201).json({
      success: true,
      message: 'Practice attempt saved successfully to My Results.',
      data: historyRecord,
    });
  } catch (err) {
    next(err);
  }
});

router.performDeleteAttempt = performDeleteAttempt;
module.exports = router;
