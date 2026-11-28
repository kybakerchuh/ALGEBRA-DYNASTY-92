import {
  doc,
  getDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebaseSaveBridge';

export type H2HDifficulty = 'ROOKIE' | 'PRO' | 'ALL_PRO' | 'ALL_MADDEN';
export type H2HStatus = 'WAITING' | 'PREGAME' | 'PLAYING' | 'FINISHED';
export type H2HRole = 'host' | 'guest';

export interface HeadToHeadRoom {
  roomCode: string;
  status: H2HStatus;
  topicId: string;
  topicTitle: string;
  difficulty: H2HDifficulty;
  pregameCount: 1 | 3 | 5;
  questionIds: string[];
  roundNumber: number;
  hostClientId: string;
  hostName: string;
  hostTeamId: string;
  hostScore: number;
  hostQuarter: number;
  hostCorrect: number;
  hostIncorrect: number;
  hostQProgress: number;
  hostContinued: boolean;
  hostFinished: boolean;
  guestClientId: string;
  guestName: string;
  guestTeamId: string;
  guestScore: number;
  guestQuarter: number;
  guestCorrect: number;
  guestIncorrect: number;
  guestQProgress: number;
  guestContinued: boolean;
  guestFinished: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

const SESSION_ID_KEY = 'ad92_h2h_session_id';
const NICKNAME_KEY = 'ad92_h2h_nickname';
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function getOrCreateSessionClientId(): string {
  try {
    const existing = window.sessionStorage.getItem(SESSION_ID_KEY);
    if (existing && /^[a-zA-Z0-9_\-]{8,64}$/.test(existing)) {
      return existing;
    }
    let id = 'h2h_';
    for (let i = 0; i < 16; i += 1) {
      id += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
    }
    window.sessionStorage.setItem(SESSION_ID_KEY, id);
    return id;
  } catch {
    return `h2h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }
}

const myClientId = getOrCreateSessionClientId();

function sanitizeRoomCode(raw: string): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

function sanitizeDisplayName(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t]/g, ' ')
    .trim()
    .slice(0, 24);
  return cleaned.length >= 1 ? cleaned : fallback;
}

function sanitizeTeamId(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 5);
  return cleaned.length >= 2 ? cleaned : fallback;
}

function sanitizeDifficulty(raw: string): H2HDifficulty {
  if (raw === 'ROOKIE' || raw === 'PRO' || raw === 'ALL_PRO' || raw === 'ALL_MADDEN') {
    return raw;
  }
  return 'PRO';
}

function sanitizePregameCount(raw: number): 1 | 3 | 5 {
  const n = Math.trunc(Number(raw) || 3);
  if (n === 1 || n === 3 || n === 5) return n;
  return 3;
}

function sanitizeQuestionIds(ids: string[], pregameCount: number): string[] {
  const clean = (Array.isArray(ids) ? ids : [])
    .map((id) => String(id || '').trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, Math.min(5, Math.max(1, pregameCount)));
  return clean.length >= 1 ? clean : ['ost_se_1'];
}

function randomRoomCode(): string {
  let code = '';
  for (let i = 0; i < 5; i += 1) {
    code += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
  }
  return code;
}

export function getRematchRoomCode(currentCode: string, nextRound: number): string {
  const base = sanitizeRoomCode(currentCode).replace(/R\d+$/, '').slice(0, 5) || 'MATCH';
  const r = Math.max(2, Math.min(99, Math.trunc(nextRound)));
  return `${base}R${r}`.slice(0, 8);
}

let activeRoom: HeadToHeadRoom | null = null;
let activeRole: H2HRole | null = null;
let activeUnsub: Unsubscribe | null = null;
const roomListeners = new Set<(room: HeadToHeadRoom | null, role: H2HRole | null) => void>();

function notifyRoomListeners() {
  roomListeners.forEach((cb) => {
    try {
      cb(activeRoom, activeRole);
    } catch {
      // Ignore listener errors
    }
  });
}

function attachRoomListener(roomCode: string, role: H2HRole) {
  if (activeUnsub) {
    activeUnsub();
    activeUnsub = null;
  }
  activeRole = role;
  const path = `headToHeadRooms/${roomCode}`;
  const roomRef = doc(db, 'headToHeadRooms', roomCode);
  activeUnsub = onSnapshot(
    roomRef,
    (snap) => {
      if (snap.exists()) {
        activeRoom = snap.data() as HeadToHeadRoom;
      } else {
        activeRoom = null;
      }
      notifyRoomListeners();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.GET, path);
      } catch (logged) {
        console.warn('Head-to-Head listener error:', logged);
      }
    }
  );
}

export function leaveRoom(): void {
  if (activeUnsub) {
    activeUnsub();
    activeUnsub = null;
  }
  activeRoom = null;
  activeRole = null;
  notifyRoomListeners();
}

export async function createRoom(params: {
  name: string;
  teamId: string;
  topicId: string;
  topicTitle: string;
  difficulty: string;
  pregameCount: number;
  questionIds: string[];
  forcedRoomCode?: string;
  roundNumber?: number;
}): Promise<HeadToHeadRoom> {
  const pregameCount = sanitizePregameCount(params.pregameCount);
  const questionIds = sanitizeQuestionIds(params.questionIds, pregameCount);
  const hostName = sanitizeDisplayName(params.name, 'Player 1');
  const hostTeamId = sanitizeTeamId(params.teamId, 'BUF');
  const topicId = String(params.topicId || 'MIXED').trim().slice(0, 128) || 'MIXED';
  const topicTitle = String(params.topicTitle || 'MIXED REVIEW').trim().slice(0, 160) || 'MIXED REVIEW';
  const difficulty = sanitizeDifficulty(params.difficulty);
  const roundNumber = Math.max(1, Math.min(99, Math.trunc(Number(params.roundNumber) || 1)));

  try {
    window.localStorage.setItem(NICKNAME_KEY, hostName);
  } catch {
    // Ignore storage errors
  }

  let roomCode = params.forcedRoomCode ? sanitizeRoomCode(params.forcedRoomCode) : '';
  if (!roomCode || roomCode.length < 5) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const candidate = randomRoomCode();
      const snap = await getDoc(doc(db, 'headToHeadRooms', candidate));
      if (!snap.exists()) {
        roomCode = candidate;
        break;
      }
    }
    if (!roomCode) roomCode = randomRoomCode();
  }

  const payload: HeadToHeadRoom = {
    roomCode,
    status: 'WAITING',
    topicId,
    topicTitle,
    difficulty,
    pregameCount,
    questionIds,
    roundNumber,
    hostClientId: myClientId,
    hostName,
    hostTeamId,
    hostScore: 0,
    hostQuarter: 1,
    hostCorrect: 0,
    hostIncorrect: 0,
    hostQProgress: 0,
    hostContinued: false,
    hostFinished: false,
    guestClientId: '',
    guestName: '',
    guestTeamId: '',
    guestScore: 0,
    guestQuarter: 1,
    guestCorrect: 0,
    guestIncorrect: 0,
    guestQProgress: 0,
    guestContinued: false,
    guestFinished: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const path = `headToHeadRooms/${roomCode}`;
  const roomRef = doc(db, 'headToHeadRooms', roomCode);
  try {
    await setDoc(roomRef, payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }

  activeRoom = { ...payload };
  attachRoomListener(roomCode, 'host');
  notifyRoomListeners();
  return activeRoom;
}

export async function joinRoom(params: {
  roomCode: string;
  name: string;
  teamId: string;
}): Promise<{ room: HeadToHeadRoom; role: H2HRole }> {
  const roomCode = sanitizeRoomCode(params.roomCode);
  if (roomCode.length < 5 || roomCode.length > 8) {
    throw new Error('Room code must be 5 to 8 letters or numbers.');
  }
  const guestName = sanitizeDisplayName(params.name, 'Player 2');
  const guestTeamId = sanitizeTeamId(params.teamId, 'KC');

  try {
    window.localStorage.setItem(NICKNAME_KEY, guestName);
  } catch {
    // Ignore storage errors
  }

  const path = `headToHeadRooms/${roomCode}`;
  const roomRef = doc(db, 'headToHeadRooms', roomCode);

  let joinedRole: H2HRole = 'guest';
  let resultRoom: HeadToHeadRoom | null = null;

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) {
        throw new Error('ROOM_NOT_FOUND');
      }
      const data = snap.data() as HeadToHeadRoom;
      if (data.hostClientId === myClientId) {
        joinedRole = 'host';
        resultRoom = data;
        return;
      }
      if (data.guestClientId === myClientId) {
        joinedRole = 'guest';
        resultRoom = data;
        return;
      }
      if (data.guestClientId && data.guestClientId.length > 0) {
        throw new Error('ROOM_FULL');
      }
      if (data.status !== 'WAITING') {
        throw new Error('ROOM_ALREADY_STARTED');
      }
      tx.update(roomRef, {
        guestClientId: myClientId,
        guestName,
        guestTeamId,
        updatedAt: serverTimestamp(),
      });
      resultRoom = {
        ...data,
        guestClientId: myClientId,
        guestName,
        guestTeamId,
      };
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'ROOM_NOT_FOUND') {
      throw new Error(`Room "${roomCode}" not found. Check the code and try again.`);
    }
    if (msg === 'ROOM_FULL') {
      throw new Error(`Room "${roomCode}" already has 2 players.`);
    }
    if (msg === 'ROOM_ALREADY_STARTED') {
      throw new Error(`Room "${roomCode}" has already started.`);
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
  }

  activeRoom = resultRoom;
  attachRoomListener(roomCode, joinedRole);
  notifyRoomListeners();
  return { room: resultRoom!, role: joinedRole };
}

export async function checkRoomExists(roomCodeRaw: string): Promise<HeadToHeadRoom | null> {
  const roomCode = sanitizeRoomCode(roomCodeRaw);
  if (roomCode.length < 5) return null;
  try {
    const snap = await getDoc(doc(db, 'headToHeadRooms', roomCode));
    return snap.exists() ? (snap.data() as HeadToHeadRoom) : null;
  } catch {
    return null;
  }
}

export async function updateLobbyProfile(name: string, teamId: string): Promise<void> {
  if (!activeRoom || !activeRole || activeRoom.status !== 'WAITING') return;
  const roomCode = activeRoom.roomCode;
  const path = `headToHeadRooms/${roomCode}`;
  const roomRef = doc(db, 'headToHeadRooms', roomCode);
  const cleanName = sanitizeDisplayName(name, activeRole === 'host' ? 'Player 1' : 'Player 2');
  const cleanTeam = sanitizeTeamId(teamId, activeRole === 'host' ? 'BUF' : 'KC');

  try {
    window.localStorage.setItem(NICKNAME_KEY, cleanName);
  } catch {
    // Ignore
  }

  try {
    if (activeRole === 'host') {
      await updateDoc(roomRef, {
        hostName: cleanName,
        hostTeamId: cleanTeam,
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(roomRef, {
        guestName: cleanName,
        guestTeamId: cleanTeam,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateLobbySettings(params: {
  topicId: string;
  topicTitle: string;
  difficulty: string;
  pregameCount: number;
  questionIds: string[];
}): Promise<void> {
  if (!activeRoom || activeRole !== 'host' || activeRoom.status !== 'WAITING') return;
  const roomCode = activeRoom.roomCode;
  const path = `headToHeadRooms/${roomCode}`;
  const roomRef = doc(db, 'headToHeadRooms', roomCode);
  const pregameCount = sanitizePregameCount(params.pregameCount);
  const questionIds = sanitizeQuestionIds(params.questionIds, pregameCount);

  try {
    await updateDoc(roomRef, {
      topicId: String(params.topicId || 'MIXED').trim().slice(0, 128) || 'MIXED',
      topicTitle: String(params.topicTitle || 'MIXED REVIEW').trim().slice(0, 160) || 'MIXED REVIEW',
      difficulty: sanitizeDifficulty(params.difficulty),
      pregameCount,
      questionIds,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function startMatch(params: {
  topicId: string;
  topicTitle: string;
  difficulty: string;
  pregameCount: number;
  questionIds: string[];
}): Promise<void> {
  if (!activeRoom || activeRole !== 'host') {
    throw new Error('Only the room host can start the match.');
  }
  if (!activeRoom.guestClientId) {
    throw new Error('Wait for Player 2 to enter the room code before starting.');
  }
  const roomCode = activeRoom.roomCode;
  const path = `headToHeadRooms/${roomCode}`;
  const roomRef = doc(db, 'headToHeadRooms', roomCode);
  const pregameCount = sanitizePregameCount(params.pregameCount);
  const questionIds = sanitizeQuestionIds(params.questionIds, pregameCount);

  try {
    await updateDoc(roomRef, {
      status: 'PREGAME',
      topicId: String(params.topicId || 'MIXED').trim().slice(0, 128) || 'MIXED',
      topicTitle: String(params.topicTitle || 'MIXED REVIEW').trim().slice(0, 160) || 'MIXED REVIEW',
      difficulty: sanitizeDifficulty(params.difficulty),
      pregameCount,
      questionIds,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function reportPregameProgress(
  qProgress: number,
  correct: number,
  incorrect: number
): Promise<void> {
  if (!activeRoom || !activeRole) return;
  if (activeRoom.status === 'FINISHED') return;
  const roomCode = activeRoom.roomCode;
  const path = `headToHeadRooms/${roomCode}`;
  const roomRef = doc(db, 'headToHeadRooms', roomCode);

  const safeProg = Math.max(0, Math.min(5, Math.trunc(qProgress)));
  const safeCorr = Math.max(0, Math.min(200, Math.trunc(correct)));
  const safeInc = Math.max(0, Math.min(200, Math.trunc(incorrect)));

  try {
    if (activeRole === 'host') {
      await updateDoc(roomRef, {
        hostQProgress: safeProg,
        hostCorrect: safeCorr,
        hostIncorrect: safeInc,
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(roomRef, {
        guestQProgress: safeProg,
        guestCorrect: safeCorr,
        guestIncorrect: safeInc,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    console.warn('H2H pregame progress sync warning:', err);
  }
}

export async function markPregameContinued(correct: number, incorrect: number): Promise<void> {
  if (!activeRoom || !activeRole) return;
  const roomCode = activeRoom.roomCode;
  const path = `headToHeadRooms/${roomCode}`;
  const roomRef = doc(db, 'headToHeadRooms', roomCode);
  const safeCorr = Math.max(0, Math.min(200, Math.trunc(correct)));
  const safeInc = Math.max(0, Math.min(200, Math.trunc(incorrect)));

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) return;
      const data = snap.data() as HeadToHeadRoom;
      if (data.status === 'FINISHED') return;

      const patch: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };
      if (activeRole === 'host') {
        patch.hostQProgress = data.pregameCount;
        patch.hostCorrect = safeCorr;
        patch.hostIncorrect = safeInc;
        patch.hostContinued = true;
        if (data.guestContinued && data.status === 'PREGAME') {
          patch.status = 'PLAYING';
        }
      } else {
        patch.guestQProgress = data.pregameCount;
        patch.guestCorrect = safeCorr;
        patch.guestIncorrect = safeInc;
        patch.guestContinued = true;
        if (data.hostContinued && data.status === 'PREGAME') {
          patch.status = 'PLAYING';
        }
      }
      tx.update(roomRef, patch);
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function syncGameplayState(params: {
  score: number;
  quarter: number;
  correct: number;
  incorrect: number;
  finished?: boolean;
}): Promise<void> {
  if (!activeRoom || !activeRole) return;
  if (activeRoom.status === 'FINISHED') return;
  const roomCode = activeRoom.roomCode;
  const path = `headToHeadRooms/${roomCode}`;
  const roomRef = doc(db, 'headToHeadRooms', roomCode);

  const safeScore = Math.max(0, Math.min(300, Math.trunc(params.score)));
  const safeQuarter = Math.max(1, Math.min(5, Math.trunc(params.quarter)));
  const safeCorr = Math.max(0, Math.min(200, Math.trunc(params.correct)));
  const safeInc = Math.max(0, Math.min(200, Math.trunc(params.incorrect)));
  const isFin = Boolean(params.finished);

  try {
    if (isFin) {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(roomRef);
        if (!snap.exists()) return;
        const data = snap.data() as HeadToHeadRoom;
        if (data.status === 'FINISHED') return;
        const patch: Record<string, unknown> = {
          updatedAt: serverTimestamp(),
        };
        if (activeRole === 'host') {
          patch.hostScore = safeScore;
          patch.hostQuarter = safeQuarter;
          patch.hostCorrect = safeCorr;
          patch.hostIncorrect = safeInc;
          patch.hostFinished = true;
          if (data.guestFinished) patch.status = 'FINISHED';
        } else {
          patch.guestScore = safeScore;
          patch.guestQuarter = safeQuarter;
          patch.guestCorrect = safeCorr;
          patch.guestIncorrect = safeInc;
          patch.guestFinished = true;
          if (data.hostFinished) patch.status = 'FINISHED';
        }
        tx.update(roomRef, patch);
      });
    } else {
      const patch: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };
      if (activeRole === 'host') {
        patch.hostScore = safeScore;
        patch.hostQuarter = safeQuarter;
        patch.hostCorrect = safeCorr;
        patch.hostIncorrect = safeInc;
      } else {
        patch.guestScore = safeScore;
        patch.guestQuarter = safeQuarter;
        patch.guestCorrect = safeCorr;
        patch.guestIncorrect = safeInc;
      }
      await updateDoc(roomRef, patch);
    }
  } catch (err) {
    console.warn('H2H gameplay sync warning:', err);
  }
}

export function getSavedNickname(): string {
  try {
    return window.localStorage.getItem(NICKNAME_KEY) || '';
  } catch {
    return '';
  }
}

declare global {
  interface Window {
    __h2hBridge?: {
      getClientId: () => string;
      getSavedNickname: () => string;
      getRoom: () => HeadToHeadRoom | null;
      getRole: () => H2HRole | null;
      getRematchRoomCode: (currentCode: string, nextRound: number) => string;
      createRoom: typeof createRoom;
      joinRoom: typeof joinRoom;
      checkRoomExists: typeof checkRoomExists;
      leaveRoom: typeof leaveRoom;
      updateLobbyProfile: typeof updateLobbyProfile;
      updateLobbySettings: typeof updateLobbySettings;
      startMatch: typeof startMatch;
      reportPregameProgress: typeof reportPregameProgress;
      markPregameContinued: typeof markPregameContinued;
      syncGameplayState: typeof syncGameplayState;
      subscribe: (cb: (room: HeadToHeadRoom | null, role: H2HRole | null) => void) => () => void;
    };
  }
}

window.__h2hBridge = {
  getClientId: () => myClientId,
  getSavedNickname,
  getRoom: () => activeRoom,
  getRole: () => activeRole,
  getRematchRoomCode,
  createRoom,
  joinRoom,
  checkRoomExists,
  leaveRoom,
  updateLobbyProfile,
  updateLobbySettings,
  startMatch,
  reportPregameProgress,
  markPregameContinued,
  syncGameplayState,
  subscribe: (cb) => {
    roomListeners.add(cb);
    return () => roomListeners.delete(cb);
  },
};
