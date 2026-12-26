import { io } from 'socket.io-client';

let socket = null;

const SOCKET_SERVER_URL = import.meta.env.VITE_API_URL || 'https://quizfunnel-rqqp.onrender.com';

/**
 * Gets or initializes a singleton socket connection.
 * Only connects when explicitly called (e.g. for Room Quiz or Admin Dashboard).
 */
export function getSocket() {
  if (!socket) {
    socket = io(SOCKET_SERVER_URL, {
      transports: ['websocket', 'polling'],
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      autoConnect: false,
    });
  }
  return socket;
}

/**
 * Connects the socket if not already connected.
 */
export function connectSocket() {
  const s = getSocket();
  if (!s.connected) {
    s.connect();
  }
  return s;
}

/**
 * Disconnects the socket completely.
 */
export function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}

/**
 * Admin joins room socket for real-time live monitoring.
 */
export function joinAdminRoomSocket(roomCode, roomPassword, { onJoined, onStudentJoined, onStudentUpdated, onStudentDisqualified, onReattemptRequest, onEntryUpdated, onError }) {
  const s = connectSocket();

  const emitJoin = () => {
    s.emit('admin:join-room', { roomCode, roomPassword });
  };

  emitJoin();
  s.on('connect', emitJoin);

  s.on('admin:joined-success', (data) => {
    if (onJoined) onJoined(data);
  });

  s.on('student:joined', (student) => {
    if (onStudentJoined) onStudentJoined(student);
  });

  s.on('student:updated', (data) => {
    if (onStudentUpdated) onStudentUpdated(data);
  });

  s.on('student:disqualified', (data) => {
    if (onStudentDisqualified) onStudentDisqualified(data);
  });

  s.on('admin:reattempt-request', (reqData) => {
    if (onReattemptRequest) onReattemptRequest(reqData);
  });

  s.on('room:entry-updated', (entryData) => {
    if (onEntryUpdated) onEntryUpdated(entryData);
  });

  s.on('error:room', (err) => {
    if (onError) onError(err);
  });

  return () => {
    s.off('connect', emitJoin);
    s.off('admin:joined-success');
    s.off('student:joined');
    s.off('student:updated');
    s.off('student:disqualified');
    s.off('admin:reattempt-request');
    s.off('room:entry-updated');
    s.off('error:room');
  };
}

/**
 * Admin emits start-quiz event to trigger synchronized launch for all students.
 */
export function emitAdminStartQuiz({ roomCode, roomPassword }) {
  if (!roomCode) return;
  const s = getSocket();
  if (s && s.connected) {
    s.emit('admin:start-quiz', { roomCode, roomPassword });
  }
}

/**
 * Student joins room socket.
 */
export function joinStudentRoomSocket(roomCode, student, { onRoomClosed, onReattemptApproved, onReattemptDenied, onQuizStarted } = {}) {
  const s = connectSocket();

  const emitJoin = () => {
    s.emit('student:join-room', { roomCode, student });
  };

  emitJoin();
  s.on('connect', emitJoin);

  if (onRoomClosed) {
    s.on('room:closed', onRoomClosed);
    s.on('room_closed', onRoomClosed);
  }

  if (onQuizStarted) {
    s.on('room:quiz-started', onQuizStarted);
  }

  if (onReattemptApproved) {
    const handler = (data) => {
      if (!student?.mobile || data?.mobile === student.mobile) {
        onReattemptApproved(data);
      }
    };
    s.on('reattempt:approved', handler);
    s.on('reattempt_approved', handler);
    s.on('REATTEMPT_GRANTED', handler);
    s.on('reattempt:granted', handler);
  }

  if (onReattemptDenied) {
    const handler = (data) => {
      if (!student?.mobile || data?.mobile === student.mobile) {
        onReattemptDenied(data);
      }
    };
    s.on('reattempt:denied', handler);
    s.on('reattempt_denied', handler);
  }

  return () => {
    s.off('connect', emitJoin);
    if (onRoomClosed) {
      s.off('room:closed', onRoomClosed);
      s.off('room_closed', onRoomClosed);
    }
    if (onQuizStarted) {
      s.off('room:quiz-started', onQuizStarted);
    }
    if (onReattemptApproved) {
      s.off('reattempt:approved');
      s.off('reattempt_approved');
      s.off('REATTEMPT_GRANTED');
      s.off('reattempt:granted');
    }
    if (onReattemptDenied) {
      s.off('reattempt:denied');
      s.off('reattempt_denied');
    }
  };
}

/**
 * Student emits live progress update to room.
 */
export function emitStudentProgress({ roomCode, mobile, level, currentLevel, score, timeTaken, status, isDisqualified }) {
  if (!roomCode || !mobile) return;
  const s = getSocket();
  const actualLevel = level ?? currentLevel ?? 1;
  if (s && s.connected) {
    s.emit('student:progress', {
      roomCode,
      mobile,
      level: actualLevel,
      currentLevel: actualLevel,
      score,
      timeTaken,
      status,
      isDisqualified: Boolean(isDisqualified),
    });
  }
}

/**
 * Student emits disqualification event.
 */
export function emitStudentDisqualified({ roomCode, mobile }) {
  if (!roomCode || !mobile) return;
  const s = getSocket();
  if (s && s.connected) {
    s.emit('student:disqualified', { roomCode, mobile });
  }
}
