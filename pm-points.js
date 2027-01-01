// PuzzleMixx points: one online profile per player, shared by every puzzle.
// Exposes window.PM. Works in a reduced "not set up yet" mode until
// window.PM_FIREBASE_CONFIG (firebase-config.js) is filled in.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app-check.js';
import {
  getAuth, onAuthStateChanged, sendSignInLinkToEmail, isSignInWithEmailLink,
  signInWithEmailLink, signOut as fbSignOut,
  GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, doc, getDoc, setDoc, writeBatch, collection, query, where, orderBy, limit,
  getDocs, onSnapshot, serverTimestamp, increment, addDoc, deleteDoc
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

const ADMIN_EMAIL = (window.PM_ADMIN_EMAIL || 'puzzlemixx@gmail.com').toLowerCase();
// Rounds (rules changed 18 Dec 2026):
// - Before each round there is practice. Practice points don't count for prizes.
// - Round 1 starts the moment the 30th player registers. Each round lasts exactly 90 days and everyone starts
//   it on 0; its points decide its prizes.
// - When a round ends, practice starts again from 0, and the next round starts when there are 50% more
//   registered players than when the last round ended (rounded up).
// Points are kept per phase in roundPts: '0' = practice before Round 1, 'p2', 'p3'… = practice before Round 2,
// 3…, and '1', '2', '3'… = the rounds themselves.
// The database holds config/contest = { round, target, startAt? (while a round is on), prevStart? }.
const START_PLAYERS = 30;
const CONTEST_START = window.PM_CONTEST_START || Date.UTC(2026, 10, 16);   // practice opened
const ROUND_MS = (window.PM_ROUND_DAYS || 90) * 86400000;
const contest = { round: 1, target: START_PLAYERS, startAt: null, prevStart: null };
let contestStartMs = null;   // when the current (or just-ended) round began playing (null = waiting)
const nextTarget = (players) => Math.ceil((players || 0) * 1.5);
// The round being played, or being waited for, at time t (1, 2, 3…).
function roundAt(t = Date.now()) {
  if (contest.startAt !== null && t >= contest.startAt + ROUND_MS) return contest.round + 1;
  return contest.round;
}
// Is a round being played right now (true), or is it practice (false)?
function inPlay(t = Date.now()) { return contest.startAt !== null && t >= contest.startAt && t < contest.startAt + ROUND_MS; }
// Where points go right now: the round's number while it is on, otherwise that round's practice.
function phaseKey(t = Date.now()) {
  const k = roundAt(t);
  if (inPlay(t)) return String(k);
  return k === 1 ? '0' : `p${k}`;
}
// When round k started being played (null if not known or not started).
function playStart(k) {
  if (k === contest.round) return contest.startAt;
  if (k === contest.round - 1) return contest.prevStart;
  return null;
}
function roundEnd(k) { const s = playStart(k); return s === null ? Infinity : s + ROUND_MS; }
// When the practice before round k began: the end of the round before (launch, for Round 1).
function roundStart(k) {
  if (k <= 1) return CONTEST_START;
  const s = playStart(k - 1);
  return s === null ? CONTEST_START : s + ROUND_MS;
}
// When the current phase (practice or round) began.
function phaseStart(t = Date.now()) {
  const k = roundAt(t);
  return inPlay(t) ? contest.startAt : roundStart(k);
}
// Players needed to start the round being waited for.
function playersTarget() {
  if (contest.startAt !== null && Date.now() >= contest.startAt + ROUND_MS) return nextTarget(state.players);   // just ended
  return contest.target;
}
// A player's points in a phase ('0', 'p2'… practice; 1, 2… rounds). Players from before rounds existed
// have all their points in practice ('0').
function roundPointsOf(p, key = phaseKey()) {
  const r = p?.roundPts || {};
  const k = String(key);
  if (typeof r[k] === 'number') return r[k];
  if (k !== '0') return 0;
  const others = Object.entries(r).filter(([name, n]) => name !== '0' && typeof n === 'number').reduce((sum, [, n]) => sum + n, 0);
  return (p?.points || 0) - others;
}
const toMs = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : typeof v === 'number' ? v : null);

// Final places for an ended round. Ties go to sudden death: among tied players, whoever is first to
// gain points in the next round takes the higher place, then the next, until all three are given.
function roundResults(board, k) {
  if (k <= 0) return { round: k, start: roundStart(k), end: roundEnd(k), places: [], pending: [], done: true, practice: true };
  const playFrom = playStart(k);
  // Backstop: 30 days after a round ends, ties still open go to whoever reached their final score first.
  const backstop = Date.now() > roundEnd(k) + 30 * 86400000;
  const scored = board.map((p) => ({ uid: p.id, name: p.name, points: roundPointsOf(p, k), gainAt: [toMs(p.firstGain?.[`p${k + 1}`]), toMs(p.firstGain?.[String(k + 1)])].filter((x) => x !== null).sort((x, y) => x - y)[0] ?? null, reachedAt: toMs(p.lastAt?.[String(k)]), canWin: p.canWin !== false }))
    .filter((p) => p.points > 0 && p.canWin)   // players outside the prize countries play for fun
    .sort((a, b) => b.points - a.points);
  const places = [];
  const pending = [];
  let place = 1;
  for (let i = 0; i < scored.length && place <= 3;) {
    const group = scored.filter((p) => p.points === scored[i].points);
    i += group.length;
    if (group.length === 1) { places.push({ place, ...group[0], how: 'outright' }); place += 1; continue; }
    const slots = Math.min(group.length, 4 - place);
    const ahead = group.filter((p) => p.gainAt !== null).sort((a, b) => a.gainAt - b.gainAt);
    let settled = ahead.slice(0, slots);
    settled.forEach((p, n) => places.push({ place: place + n, ...p, how: 'sudden death' }));
    if (settled.length < slots && backstop) {
      const rest = group.filter((p) => !settled.includes(p)).sort((a, b) => (a.reachedAt ?? Infinity) - (b.reachedAt ?? Infinity));
      rest.slice(0, slots - settled.length).forEach((p, n) => places.push({ place: place + settled.length + n, ...p, how: 'reached score first' }));
      settled = settled.concat(rest.slice(0, slots - settled.length));
    }
    if (settled.length < slots) {
      const waiting = group.filter((p) => !settled.includes(p));
      pending.push({ places: Array.from({ length: slots - settled.length }, (_, n) => place + settled.length + n), players: waiting });
    }
    place += slots;
  }
  return { round: k, start: playFrom ?? roundStart(k), end: roundEnd(k), places, pending, done: pending.length === 0 };
}
const PUZZLES = ['nieve', 'hannah', 'tee'];
const SHARE_LIMIT = 3;
const POINTS = { song: 1, mental: 10, share: 5, hint: -5, bonus: 100, quiz: 20 };
const QUEUE_KEY = 'pmPendingEvents';
const EMAIL_KEY = 'pmSignInEmail';
const NAME_KEY = 'pmSignInName';

const listeners = new Set();
const ANIMATED_LOST_KEY = 'pm-animated-bonus-lost-';
const state = { configured: false, ready: false, user: null, player: null, isAdmin: false, error: '', players: null, contestStart: null, startPlayers: START_PLAYERS, round: 1, inPlay: false, target: START_PLAYERS };
let auth = null;
let db = null;
let unsubscribePlayer = null;

const store = {
  get(key, fallback) { try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ } },
  remove(key) { try { localStorage.removeItem(key); } catch { /* storage unavailable */ } }
};

function emit() { listeners.forEach((fn) => { try { fn(state); } catch (error) { console.error(error); } }); }
function contestOpen() { return true; }   // rounds roll on forever
function cleanName(name) { return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 30); }

async function emailAdmin(subject, fields) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);   // never leave the player waiting
  const response = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(ADMIN_EMAIL)}`, {
    method: 'POST',
    signal: controller.signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ _subject: subject, _template: 'table', _captcha: 'false', ...fields })
  });
  clearTimeout(timer);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false || data.success === 'false') {
    throw new Error('Sorry, the report could not be sent right now. Please email puzzlemixx@gmail.com instead.');
  }
  return data;
}

// Songs and the Mental Workout can be won once per phase, so event names end in -r1, -r2… during rounds and
// -p2, -p3… during practice before Round 2, 3… (practice before Round 1 keeps the plain names).
function roundSuffix() { const key = phaseKey(); return key === '0' ? '' : key.startsWith('p') ? `-${key}` : `-r${key}`; }

// Tee’s DBL PTS PuzzleMixx scores double (songs, Mental Workout and shared wins; hints still cost 5).
const pointsFor = (base, puzzle) => base * (puzzle === 'tee' ? 2 : 1);

function eventSpec(type, info = {}) {
  const puzzle = PUZZLES.includes(info.puzzle) ? info.puzzle : null;
  if (type === 'song') {
    const songId = Number(info.songId);
    if (!puzzle || !Number.isInteger(songId) || songId < 1 || songId > 10) return null;
    return { id: `song-${puzzle}-${songId}${roundSuffix()}`, data: { type, points: pointsFor(POINTS.song, puzzle), puzzle, songId, label: info.label || `Song ${songId}` } };
  }
  if (type === 'mental') {
    if (!puzzle) return null;
    return { id: `mental-${puzzle}${roundSuffix()}`, data: { type, points: pointsFor(POINTS.mental, puzzle), puzzle, label: info.label || 'The Mental Workout' } };
  }
  if (type === 'share') {
    // Share your win: +5, once per Complete Peace (or Mental Workout) per round, only for wins this round.
    if (!puzzle) return null;
    if (info.what === 'mental') return { id: `share-${puzzle}-mental${roundSuffix()}`, data: { type, points: pointsFor(POINTS.share, puzzle), puzzle, label: 'Shared The Mental Workout' } };
    const songId = Number(info.songId);
    if (!Number.isInteger(songId) || songId < 1 || songId > 10) return null;
    return { id: `share-${puzzle}-${songId}${roundSuffix()}`, data: { type, points: pointsFor(POINTS.share, puzzle), puzzle, songId, label: info.label || `Shared song ${songId}` } };
  }
  if (type === 'quiz') {
    // Animated Bonus question (every puzzle): +20 for a right answer (+40 on Tee’s Double Points), once per song per round.
    const songId = Number(info.songId);
    if (!puzzle || !Number.isInteger(songId) || songId < 1 || songId > 10) return null;
    return { id: `quiz-${puzzle}-${songId}${roundSuffix()}`, data: { type, points: pointsFor(POINTS.quiz, puzzle), puzzle, songId, label: String(info.label || `Animated Bonus question, song ${songId}`).slice(0, 120) } };
  }
  if (type === 'hint') {
    const id = `hint-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return { id, data: { type, points: POINTS.hint, puzzle: puzzle || 'nieve', label: 'Hint used' } };
  }
  return null;
}

// Fair play. Songs and The Mental Workout score every time they are won (after Start over), up to
// DAILY_WINS times a day each (per song, per puzzle), and not too close together. Day = UTC date of the
// server's clock; win n of the day gets the id  <base>-<Y>-<M>-<D>-<n>. A share names the win it is for.
const DAILY_WINS = 3;
const MIN_GAP_MS = { song: 30 * 1000, mental: 3 * 60 * 1000 };
let clockOffset = null;   // server time − this device's time, from the web server's Date header
async function serverNow() {
  if (clockOffset === null) {
    clockOffset = 0;
    try {
      const sent = Date.now();
      const res = await fetch(`${location.origin}/?clock=${sent}`, { method: 'HEAD', cache: 'no-store' });
      const date = Date.parse(res.headers.get('date') || '');
      if (!Number.isNaN(date)) clockOffset = date + 500 - (sent + Date.now()) / 2;
    } catch { /* keep this device's clock */ }
  }
  return Date.now() + clockOffset;
}
const dayKey = (t) => { const d = new Date(t); return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`; };
const eventDoc = (uid, id) => getDoc(doc(db, 'players', uid, 'events', id));
async function winsOnDay(uid, base, day) {
  const found = [];
  for (let n = 1; n <= DAILY_WINS; n += 1) {
    const snap = await eventDoc(uid, `${base}-${day}-${n}`);
    if (!snap.exists()) break;
    found.push(snap.data());
  }
  return found;
}
function fairPlayNotice(text) {
  try {
    let el = document.querySelector('#pm-fair-notice');
    if (!el) {
      el = document.createElement('p');
      el.id = 'pm-fair-notice';
      el.setAttribute('role', 'status');
      el.style.cssText = 'position:fixed;left:50%;bottom:max(18px,env(safe-area-inset-bottom));transform:translateX(-50%);z-index:9999;max-width:min(92vw,460px);margin:0;padding:12px 16px;border-radius:14px;background:#1B1626;color:#fff;font:600 14px/1.4 Manrope,system-ui,sans-serif;box-shadow:0 10px 30px #0004;text-align:center';
      document.body.append(el);
    }
    el.textContent = text;
    el.hidden = false;
    clearTimeout(fairPlayNotice.timer);
    fairPlayNotice.timer = setTimeout(() => { el.hidden = true; }, 6000);
  } catch { /* ignore */ }
}
async function writeEvent(uid, id, data) {
  if (data.type === 'song' || data.type === 'mental') {
    const now = await serverNow();
    const day = dayKey(now);
    const today = await winsOnDay(uid, id, day);
    if (today.length >= DAILY_WINS) {
      fairPlayNotice(data.type === 'song'
        ? `You’ve had today’s ${DAILY_WINS} wins for this song. Play on for fun — it scores again tomorrow.`
        : `You’ve had today’s ${DAILY_WINS} Mental Workout wins on this puzzle. It scores again tomorrow.`);
      return { added: false, reason: 'daily-limit' };
    }
    const last = today[today.length - 1];
    const lastAt = last?.createdAt?.toMillis?.();
    if (lastAt && now - lastAt < MIN_GAP_MS[data.type]) {
      fairPlayNotice(data.type === 'song' ? 'Nice and quick! That one was too soon after your last win of this song to score.' : 'That Mental Workout was too soon after your last one to score (3 minutes apart).');
      return { added: false, reason: 'too-soon' };
    }
    const n = today.length + 1;
    id = `${id}-${day}-${n}`;
    data = { ...data, n };
  } else if (data.type === 'share') {
    const winBase = data.songId ? `song-${data.puzzle}-${data.songId}${roundSuffix()}` : `mental-${data.puzzle}${roundSuffix()}`;
    const now = await serverNow();
    let winKey = '';
    for (const day of [dayKey(now), dayKey(now - 86400000)]) {
      const wins = await winsOnDay(uid, winBase, day);
      if (wins.length) { winKey = `${day}-${wins.length}`; break; }
    }
    if (!winKey) return { added: false, reason: 'nowin' };
    id = `${id}-${winKey}`;
    data = { ...data, successKey: winKey };
  }
  const playerRef = doc(db, 'players', uid);
  const eventRef = doc(db, 'players', uid, 'events', id);
  if ((await getDoc(eventRef)).exists()) return { added: false, reason: 'already' };
  const player = uid === state.user?.uid && state.player ? state.player : (await getDoc(playerRef)).data();
  const batch = writeBatch(db);
  batch.set(eventRef, { ...data, createdAt: serverTimestamp() });
  batch.update(playerRef, playerPointsUpdate(player, id, data.points));
  await batch.commit();
  return { added: true, points: data.points };
}

// Total points, this round's points, and (for sudden death) when the player first gained points this round.
function playerPointsUpdate(player, eventId, delta) {
  const k = phaseKey();
  const update = { points: increment(delta), lastEvent: eventId, updatedAt: serverTimestamp() };
  if (k === '0' && typeof player?.roundPts?.['0'] !== 'number') update['roundPts.0'] = (player?.points || 0) + delta;
  else update[`roundPts.${k}`] = increment(delta);
  if (delta > 0 && !player?.firstGain?.[k]) update[`firstGain.${k}`] = serverTimestamp();
  update[`lastAt.${k}`] = serverTimestamp();   // when this round's score last changed (sudden-death backstop)
  return update;
}

async function flushQueue() {
  if (!state.user || !state.player) return;
  const queue = store.get(QUEUE_KEY, []);
  if (!queue.length) return;
  store.remove(QUEUE_KEY);
  for (const item of queue) {
    const spec = eventSpec(item.type, item.info);
    if (spec) await writeEvent(state.user.uid, spec.id, spec.data).catch((error) => console.warn('PuzzleMixx: could not save a queued point', error));
  }
}

// ---------- PuzzleMixxer Player IDs: 3–20 characters, unique ignoring capitals ----------
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _-]{1,18}[A-Za-z0-9_]$/;
const BLOCKED = ['fuck', 'fuk', 'shit', 'cunt', 'bitch', 'bastard', 'wank', 'twat', 'dick', 'cock', 'pussy', 'slut', 'whore', 'fag', 'nigg', 'nigga', 'retard', 'spastic', 'paki', 'rape', 'nazi', 'hitler', 'porn', 'sex', 'penis', 'vagina', 'arse', 'asshole', 'bollock', 'prick', 'tosser', 'kike', 'chink', 'tranny', 'dyke', 'coon'];
function idKey(id) { return cleanName(id).toLowerCase(); }
function playerIdProblem(id) {
  const clean = cleanName(id);
  if (clean.length < 3 || clean.length > 20) return 'Your Player ID needs 3 to 20 characters.';
  if (!ID_PATTERN.test(clean)) return 'Use letters, numbers, spaces, - or _ (starting and ending with a letter or number).';
  const squashed = clean.toLowerCase().replace(/[\s_-]/g, '').replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't').replace(/\$/g, 's');
  if (BLOCKED.some((w) => squashed.includes(w))) return 'Please choose a different Player ID.';
  return '';
}
function fallbackId() { return `Player ${Math.floor(1000 + Math.random() * 9000)}`; }

// ---------- Competition start: at 30 registered players ----------
let counterReady = false;
let resolveContest;
const contestReady = new Promise((r) => { resolveContest = r; setTimeout(r, 4000); });
function watchContest() {
  onSnapshot(doc(db, 'config', 'players'), (snap) => {
    counterReady = snap.exists();
    state.players = snap.exists() ? snap.data().count : null;
    emit();
    startContestIfReady();
  }, () => {});
  onSnapshot(doc(db, 'config', 'contest'), (snap) => {
    const d = snap.exists() ? snap.data() : {};
    const ms = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : null);
    contest.round = Number.isInteger(d.round) ? d.round : 1;
    contest.target = Number.isInteger(d.target) ? d.target : START_PLAYERS;
    contest.startAt = ms(d.startAt);
    contest.prevStart = ms(d.prevStart);
    contest.startAtTs = d.startAt || null;   // kept exactly as stored (the rules compare them)
    contest.prevStartTs = d.prevStart || null;
    contestStartMs = contest.startAt;
    syncContestState();
    resolveContest();
    emit();
    startContestIfReady();
  }, () => resolveContest());
  setInterval(() => { const was = state.inPlay; syncContestState(); if (was !== state.inPlay) { emit(); startContestIfReady(); } }, 30000);
}
function syncContestState() {
  state.contestStart = contestStartMs;
  state.round = roundAt();
  state.inPlay = inPlay();
  state.target = playersTarget();
  state.startPlayers = state.target;
  // Hannah's puzzle opens for everyone once Round 1 has ended.
  const hannahOpen = state.round >= 2;
  try { if (hannahOpen) localStorage.setItem('pmHannahOpen', '1'); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent('pm-contest', { detail: { round: state.round, inPlay: state.inPlay, target: state.target, hannahOpen } }));
  if (!state.inPlay && state.round >= 2) showWaitingMessage();
}
// The first signed-in page to notice moves the game on; the database rules check every step.
let contestBusy = false;
async function startContestIfReady() {
  if (contestBusy || !state.user || !db || !counterReady) return;
  const now = Date.now();
  let next = null;
  if (contest.startAt !== null && now >= contest.startAt + ROUND_MS) {
    // The round has ended: on to the next one, which needs 50% more players than now.
    next = { round: contest.round + 1, target: nextTarget(state.players), prevStart: contest.startAtTs };
  } else if (contest.startAt === null && state.players >= contest.target) {
    next = { round: contest.round, target: contest.target, startAt: serverTimestamp(), ...(contest.prevStartTs ? { prevStart: contest.prevStartTs } : {}) };
  }
  if (!next) return;
  contestBusy = true;
  try { await setDoc(doc(db, 'config', 'contest'), next); } catch { /* someone else did it first, or not allowed yet */ }
  contestBusy = false;
}
// "Share your practice wins!" pop-up: once per player for each waiting time after a round ends.
function showWaitingMessage() {
  const key = `pmWaitingShown-${state.round}`;
  if (store.get(key, false) || document.getElementById('pm-waiting-dialog') || !document.body) return;
  store.set(key, true);
  const target = state.target;
  const dlg = document.createElement('dialog');
  dlg.id = 'pm-waiting-dialog';
  dlg.setAttribute('aria-labelledby', 'pm-waiting-title');
  dlg.style.cssText = 'max-width:min(92vw,440px);padding:26px 24px 20px;border:0;border-top:4px solid #E2B33C;border-radius:22px;background:#fff;color:#1B1626;box-shadow:0 24px 70px #1b162655;text-align:center;font:500 16px/1.45 Manrope,system-ui,sans-serif';
  dlg.innerHTML = `<p style="margin:0;color:#6B2FA3;font:500 11px 'DM Mono',ui-monospace,monospace;letter-spacing:.12em;text-transform:uppercase">Round ${state.round - 1} has ended</p>
    <h2 id="pm-waiting-title" style="margin:8px 0 10px;font:400 1.9rem/1.15 'DM Serif Display',Georgia,serif;color:#1B1626">Share your practice wins!</h2>
    <p style="margin:0 0 6px">Game starts at <b>${target}</b> players.</p>
    <p style="margin:0 0 18px;color:#4F4760;font-size:.92rem">Hannah’s puzzle is open now too.</p>
    <button type="button" style="padding:11px 26px;border:0;border-radius:999px;background:#1B1626;color:#fff;font:700 15px Manrope,system-ui,sans-serif;cursor:pointer">OK</button>`;
  dlg.querySelector('button').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  try { dlg.showModal(); } catch { /* ignore */ }
}

async function ensurePlayer(user) {
  const ref = doc(db, 'players', user.uid);
  const snap = await getDoc(ref);
  if (!snap.exists()) {
    let wanted = cleanName(store.get(NAME_KEY, ''));
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const id = wanted && !playerIdProblem(wanted) ? wanted : fallbackId();
      try {
        const batch = writeBatch(db);
        batch.set(doc(db, 'playerIds', idKey(id)), { uid: user.uid, at: serverTimestamp() });
        batch.set(ref, { name: id, points: 0, lastEvent: '', createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
        if (counterReady) batch.update(doc(db, 'config', 'players'), { count: increment(1) });   // one more registered player
        await batch.commit();
        startContestIfReady();
        break;
      } catch (error) { wanted = ''; }   // taken in the meantime: fall back to "Player 1234", which can be changed later
    }
  }
  store.remove(NAME_KEY);
}

function watchPlayer(user) {
  if (unsubscribePlayer) unsubscribePlayer();
  unsubscribePlayer = onSnapshot(doc(db, 'players', user.uid), (snap) => {
    state.player = snap.exists() ? { id: snap.id, ...snap.data() } : null;
    emit();
  }, (error) => { state.error = error.message; emit(); });
}

function googleErrorMessage(error) {
  const code = error?.code || '';
  if (code === 'auth/operation-not-allowed') return 'Google sign-in isn’t switched on yet. Please use the email link for now.';
  if (code === 'auth/unauthorized-domain') return 'Google sign-in isn’t allowed on this web address yet.';
  if (code === 'auth/network-request-failed') return 'No connection. Please check your internet and try again.';
  return 'Google sign-in didn’t finish. Please try again.';
}

async function completeEmailLinkSignIn() {
  if (!isSignInWithEmailLink(auth, location.href)) return;
  let email = store.get(EMAIL_KEY, '');
  if (!email) email = window.prompt('Please confirm the email address you used to sign in to PuzzleMixx:') || '';
  if (!email) return;
  try {
    await signInWithEmailLink(auth, email.trim(), location.href);
    store.remove(EMAIL_KEY);
  } catch (error) {
    state.error = 'That sign-in link has expired or was already used. Please ask for a new one.';
  }
  const url = new URL(location.href);
  ['apiKey', 'oobCode', 'mode', 'lang', 'continueUrl', 'tenantId'].forEach((key) => url.searchParams.delete(key));
  history.replaceState(null, '', url.pathname + url.search + url.hash);
}

const PM = {
  state,
  SHARE_LIMIT,
  POINTS,
  onChange(fn) { listeners.add(fn); fn(state); return () => listeners.delete(fn); },
  contestOpen,
  roundAt, roundStart, roundEnd, roundPointsOf, roundResults, inPlay, playStart, playersTarget, phaseKey, phaseStart,
  roundPoints(player = state.player) { return roundPointsOf(player, phaseKey()); },

  // Terms agreement, kept privately with the account (only the player and the admin can read it).
  TERMS_VERSION: 10,
  async myConsent() {
    if (!state.user || !db) return null;
    try { const snap = await getDoc(doc(db, 'players', state.user.uid, 'private', 'consent')); return snap.exists() ? snap.data() : null; }
    catch { return null; }
  },
  async saveConsent({ age, country }) {
    if (!state.user || !state.player) throw new Error('Please sign in first.');
    if (age !== 'adult') throw new Error('PuzzleMixx accounts are for players aged 18 or over.');
    const code = String(country || '').toUpperCase().slice(0, 6);
    if (!code) throw new Error('Please choose where you live.');
    const canWin = (window.PM_COUNTRIES?.prize || ['GB', 'IE', 'AU', 'NZ']).includes(code);
    const batch = writeBatch(db);
    batch.set(doc(db, 'players', state.user.uid, 'private', 'consent'), { v: PM.TERMS_VERSION, at: serverTimestamp(), age, country: code });
    batch.update(doc(db, 'players', state.user.uid), { canWin, updatedAt: serverTimestamp() });
    await batch.commit();
    return { canWin };
  },

  // "About you": who plays PuzzleMixx. Required to join (legitimate interests, Privacy Notice v4): age range,
  // gender (or prefer not to say), town or city, postcode area and country. Optional: how they heard about
  // us and where they usually work out. Private to the player and the admin; players can change them any time.
  ABOUT: {
    ageBand: [['18-24', '18–24'], ['25-34', '25–34'], ['35-44', '35–44'], ['45-54', '45–54'], ['55-64', '55–64'], ['65+', '65 or over'], ['na', 'Prefer not to say']],
    gender: [['female', 'Female'], ['male', 'Male'], ['nonbinary', 'Non-binary'], ['na', 'Prefer not to say']],
    heard: [['youtube', 'YouTube'], ['instagram', 'Instagram'], ['tiktok', 'TikTok'], ['facebook', 'Facebook'], ['friend', 'A friend or family'], ['gym', 'My gym, studio or class'], ['search', 'Search engine'], ['other', 'Somewhere else']],
    workout: [['gym', 'At a gym'], ['classes', 'Classes or a studio'], ['home', 'At home'], ['outdoors', 'Outdoors'], ['mix', 'A mix of these'], ['new', 'I’m just starting']]
  },
  async myAbout() {
    if (!state.user || !db) return null;
    try { const snap = await getDoc(doc(db, 'about', state.user.uid)); return snap.exists() ? snap.data() : null; }
    catch { return null; }
  },
  // Keep only the first part of a UK postcode (e.g. "N1 7BB" -> "N1"); other countries' codes are kept as typed.
  postcodeArea(p) {
    const t = String(p || '').toUpperCase().replace(/\s+/g, ' ').trim();
    const uk = t.replace(/ /g, '').match(/^([A-Z]{1,2}[0-9][0-9A-Z]?)([0-9][A-Z]{2})$/);
    return (uk ? uk[1] : t).slice(0, 10);
  },
  aboutComplete(a) { return Boolean(a && a.ageBand && a.gender && a.city && a.postcode && a.country); },
  cleanAbout(a = {}) {
    const pick = (k) => (PM.ABOUT[k].some(([v]) => v === a[k]) ? a[k] : '');
    const text = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
    return {
      ageBand: pick('ageBand'), gender: pick('gender'), heard: pick('heard'), workout: pick('workout'),
      city: text(a.city, 60), postcode: PM.postcodeArea(a.postcode), country: text(a.country, 6).toUpperCase()
    };
  },
  async saveAbout(a = {}) {
    if (!state.user) throw new Error('Please log in first.');
    const clean = PM.cleanAbout(a);
    if (!PM.aboutComplete(clean)) throw new Error('Please answer your age range, gender, town or city, postcode area and country.');
    await setDoc(doc(db, 'about', state.user.uid), { v: 2, at: serverTimestamp(), ...clean });
  },
  async deleteAbout() { if (state.user) await deleteDoc(doc(db, 'about', state.user.uid)); },
  // Admin: everyone's answers, for the "Who's playing" summary.
  async allAbout() {
    const snap = await getDocs(query(collection(db, 'about'), limit(5000)));
    return snap.docs.map((d) => d.data());
  },

  // Prize winners send their delivery details once per round.
  async myPrize(round) {
    if (!state.user) return null;
    try { const snap = await getDoc(doc(db, 'prizes', `${round}_${state.user.uid}`)); return snap.exists() ? snap.data() : null; }
    catch { return null; }
  },
  async claimPrize(round, place, form) {
    if (!state.user || !state.player) throw new Error('Please sign in first.');
    const clean = (v, n) => String(v || '').trim().slice(0, n);
    const data = {
      uid: state.user.uid, name: state.player.name, round, place,
      fullName: clean(form.fullName, 80), address: clean(form.address, 400), country: clean(form.country, 6),
      email: clean(form.email, 120), gym: clean(form.gym, 160), charity: clean(form.charity, 160), createdAt: serverTimestamp()
    };
    if (!(window.PM_COUNTRIES?.prize || ['GB', 'IE', 'AU', 'NZ', 'US', 'CA', 'NL', 'MT']).includes(data.country)) throw new Error('Prizes can only be sent to the United Kingdom, Ireland, Australia, New Zealand, the United States, Canada (except Quebec), the Netherlands or Malta.');
    if (!data.fullName || !data.address || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) throw new Error('Please add your name, postal address and email address.');
    await setDoc(doc(db, 'prizes', `${round}_${state.user.uid}`), data);
    await emailAdmin(`PuzzleMixx: prize details from round ${round + 1} winner (${['', '1st', '2nd', '3rd'][place]} place)`, {
      Player: data.name, Place: ['', '1st', '2nd', '3rd'][place], Round: String(round + 1),
      'Full name': data.fullName, 'Postal address': data.address, Country: data.country, Email: data.email,
      'Gym / studio / sport association': data.gym || '(none nominated)', 'Back-up registered charity': data.charity || '(none given)', _replyto: data.email
    }).catch((error) => console.warn('PuzzleMixx: prize details saved, but the email failed', error));
  },
  // The first visitor after a round ends tells puzzlemixx@gmail.com the results (once, and again once ties are settled).
  async announceRound(results) {
    if (!state.user || !db) return;
    const id = results.done ? `${results.round}-final` : String(results.round);
    const line = (r) => `${['', '1st', '2nd', '3rd'][r.place]}: ${r.name} (${r.points} pts${r.how === 'sudden death' ? ', won sudden death' : ''})`;
    const summary = [...results.places.map(line), ...results.pending.map((g) => `Sudden death for ${g.places.map((n) => ['', '1st', '2nd', '3rd'][n]).join(' & ')}: ${g.players.map((x) => x.name).join(', ')}`)].join(' · ') || 'No points scored';
    try { await setDoc(doc(db, 'rounds', id), { announcedAt: serverTimestamp(), summary: summary.slice(0, 900) }); }
    catch { return; }   // already announced by someone else
    await emailAdmin(results.done ? `PuzzleMixx: round ${results.round + 1} winners confirmed` : `PuzzleMixx: round ${results.round + 1} has ended`, {
      Round: `${results.round + 1} (${new Date(results.start).toDateString()} – ${new Date(results.end - 1).toDateString()})`,
      Results: summary, 'Next step': 'Winners are asked for their delivery details in their profile; you’ll get an email when each one replies.'
    }).catch(() => {});
  },
  // Admin: delivery details sent by winners.
  async prizeClaims() {
    const snap = await getDocs(query(collection(db, 'prizes'), limit(300)));
    return snap.docs.map((d) => ({ id: d.id, ...d.data(), at: d.data().createdAt?.toDate?.() || new Date() })).sort((a, b) => b.round - a.round || a.place - b.place);
  },

  async signUp(name, email) {
    if (!state.configured) throw new Error('Sign-in opens soon.');
    const cleanEmail = String(email || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) throw new Error('Please enter a valid email address.');
    store.set(EMAIL_KEY, cleanEmail);
    if (name) store.set(NAME_KEY, cleanName(name));
    const back = new URL(location.href);
    back.hash = '';
    await sendSignInLinkToEmail(auth, cleanEmail, { url: back.href, handleCodeInApp: true });
  },

  // Backup for when the email link opens in a different browser or device:
  // the player copies the link from the email and pastes it here.
  async completeWithLink(link, email) {
    if (!state.configured) throw new Error('Sign-in opens soon.');
    let clean = String(link || '').trim();
    try {
      const wrapped = new URL(clean);
      if (/safelinks\.protection\.outlook\.com$/i.test(wrapped.hostname) && wrapped.searchParams.get('url')) clean = wrapped.searchParams.get('url');
    } catch { /* not a URL; checked below */ }
    if (!isSignInWithEmailLink(auth, clean)) throw new Error('That doesn’t look like the PuzzleMixx sign-in link. Copy the whole link from the newest email and try again.');
    const address = String(email || store.get(EMAIL_KEY, '') || '').trim();
    if (!address) throw new Error('Please enter your email address first.');
    try { await signInWithEmailLink(auth, address, clean); }
    catch { throw new Error('That link has expired or was already used. Press “Resend the link” and paste the newest one.'); }
    store.remove(EMAIL_KEY);
  },

  // One tap, no email sent, so no daily email limit.
  async signInWithGoogle(name) {
    if (!state.configured) throw new Error('Sign-in opens soon.');
    if (name) store.set(NAME_KEY, cleanName(name));
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      await signInWithPopup(auth, provider);
    } catch (error) {
      const code = error?.code || '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return false;
      if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') { await signInWithRedirect(auth, provider); return false; }
      throw new Error(googleErrorMessage(error));
    }
    return true;
  },

  // Log out, and forget this player's sign-in details on this device so the next player starts fresh.
  async signOut() {
    if (auth) await fbSignOut(auth);
    ['pmTermsAccepted', 'pmCountry', 'pmAboutPending', EMAIL_KEY, NAME_KEY].forEach((k) => { try { localStorage.removeItem(k); } catch { /* ignore */ } });
  },

  // Player IDs
  playerIdProblem,
  async checkPlayerId(id) {
    const problem = playerIdProblem(id);
    if (problem) return { ok: false, message: problem };
    if (!db) return { ok: true, message: '' };
    try {
      const snap = await getDoc(doc(db, 'playerIds', idKey(id)));
      if (snap.exists() && snap.data().uid !== state.user?.uid) return { ok: false, message: 'That Player ID is taken. Try another.' };
    } catch { /* offline: checked again when saving */ }
    return { ok: true, message: '✓ That Player ID is free.' };
  },
  async hasOwnId() {
    if (!state.user || !state.player) return false;
    if (playerIdProblem(state.player.name)) return false;
    try { const snap = await getDoc(doc(db, 'playerIds', idKey(state.player.name))); return snap.exists() && snap.data().uid === state.user.uid; }
    catch { return false; }
  },
  async rename(name) {
    const clean = cleanName(name);
    const problem = playerIdProblem(clean);
    if (problem) throw new Error(problem);
    const uid = state.user.uid;
    const oldKey = state.player ? idKey(state.player.name) : '';
    const newKey = idKey(clean);
    const batch = writeBatch(db);
    if (newKey !== oldKey || !(await PM.hasOwnId())) batch.set(doc(db, 'playerIds', newKey), { uid, at: serverTimestamp() });
    batch.update(doc(db, 'players', uid), { name: clean, updatedAt: serverTimestamp() });
    if (oldKey && oldKey !== newKey) {
      try { const old = await getDoc(doc(db, 'playerIds', oldKey)); if (old.exists() && old.data().uid === uid) batch.delete(doc(db, 'playerIds', oldKey)); } catch { /* ignore */ }
    }
    try { await batch.commit(); }
    catch { throw new Error('That Player ID is taken. Try another.'); }
  },

  // Animated Bonus button (any puzzle). Answering "No such thing as Unicorns" takes it away for that puzzle's
  // whole playlist until the player clicks "I believe in Unicorns" 3 times on the FAQ page. Kept with the
  // account (prefs/{uid}.animatedLost.<puzzle>) when logged in, and on this device either way.
  async animatedBonusLost(puzzle = 'nieve') {
    const key = `${ANIMATED_LOST_KEY}${puzzle}`;
    const local = Boolean(store.get(key, false));
    if (!state.user || !db) return local;
    try {
      const snap = await getDoc(doc(db, 'prefs', state.user.uid));
      const map = snap.exists() ? (snap.data().animatedLost || {}) : null;
      if (!map || !(puzzle in map)) { if (local) await PM.setAnimatedBonusLost(true, puzzle); return local; }   // answered "c" before logging in
      const lost = Boolean(map[puzzle]);   // the account decides, so every device agrees
      if (lost) store.set(key, true); else store.remove(key);
      return lost;
    } catch { return local; }
  },
  async setAnimatedBonusLost(lost, puzzle = 'nieve') {
    const key = `${ANIMATED_LOST_KEY}${puzzle}`;
    if (lost) store.set(key, true); else store.remove(key);
    if (state.user && db && PUZZLES.includes(puzzle)) {
      try { await setDoc(doc(db, 'prefs', state.user.uid), { animatedLost: { [puzzle]: Boolean(lost) }, at: serverTimestamp() }, { merge: true }); }
      catch (error) { console.warn('PuzzleMixx: could not save the Animated Bonus setting', error); }
    }
  },

  // Called by the puzzles. Saves straight away when signed in, otherwise keeps it until sign-in.
  async record(type, info = {}) {
    await contestReady;   // know whether the competition has started before naming the event
    if (!['song', 'mental', 'hint', 'share', 'quiz'].includes(type) || !contestOpen()) return { added: false };
    // Tee’s Double Points only scores while it is live (see pm-menu.js).
    if (info.puzzle === 'tee' && window.PMTee && !window.PMTee.isLive()) return { added: false, reason: 'closed' };
    if (window.PMClosed?.(info.puzzle)) return { added: false, reason: 'closed' };   // a puzzle that is offline for now
    const spec = eventSpec(type, info);
    if (!spec) return { added: false };
    if (!state.configured || !state.user || !state.player) {
      const queue = store.get(QUEUE_KEY, []);
      if (type === 'hint' || !queue.some((q) => q.type === type && eventSpec(q.type, q.info)?.id === spec.id && (q.info?.play || '') === (info.play || ''))) {
        queue.push({ type, info });
        store.set(QUEUE_KEY, queue.slice(-200));
      }
      return { added: false, queued: true };
    }
    return writeEvent(state.user.uid, spec.id, spec.data);
  },

  // Admin only: remove points from a player for breaking the fair play rules (shown in their history with the reason).
  async removePoints(uid, amount, reason) {
    if (!state.isAdmin) throw new Error('Only puzzlemixx@gmail.com can remove points.');
    const pts = Math.round(Number(amount));
    if (!Number.isInteger(pts) || pts < 1 || pts > 100000) throw new Error('Enter how many points to remove (a whole number).');
    const why = String(reason || '').trim().slice(0, 80) || 'fair play';
    return writeEvent(uid, `adjust-${Date.now()}`, { type: 'adjust', points: -pts, label: `Points removed by PuzzleMixx: ${why}` });
  },

  // Admin only: one player's points history, oldest first (used to flag possible fake wins).
  async eventsOf(uid) {
    if (!state.isAdmin) return [];
    const snap = await getDocs(query(collection(db, 'players', uid, 'events'), orderBy('createdAt', 'asc'), limit(3000)));
    return snap.docs.map((d) => ({ id: d.id, ...d.data(), at: d.data().createdAt?.toDate?.() || new Date() }));
  },

  async myEvents() {
    if (!state.user) return [];
    const snap = await getDocs(query(collection(db, 'players', state.user.uid, 'events'), orderBy('createdAt', 'desc'), limit(500)));
    return snap.docs.map((d) => ({ id: d.id, ...d.data(), at: d.data().createdAt?.toDate?.() || new Date() }));
  },

  // Share a win: the player posts the link, tags @puzzlemixx, then sends us the post link.
  // +10 is added when puzzlemixx@gmail.com approves it (max 3 per success).
  async claimShare(successKey, label, link) {
    if (!state.user || !state.player) throw new Error('Please sign in first.');
    if (!contestOpen()) throw new Error('The contest has ended.');
    if (!/^(nieve|hannah|tee)-(song-([1-9]|10)|mental)$/.test(successKey)) throw new Error('Please choose which win you shared.');
    const clean = String(link || '').trim();
    if (!/^https?:\/\/\S{4,}$/i.test(clean) || clean.length > 500) throw new Error('Please paste the full link to your post (starting with https://).');
    const ref = await addDoc(collection(db, 'claims'), {
      uid: state.user.uid, name: state.player.name, email: state.user.email, link: clean, status: 'pending',
      kind: 'share', successKey, label: String(label || '').slice(0, 120), createdAt: serverTimestamp()
    });
    await emailAdmin('PuzzleMixx: new +10 share claim', {
      Player: state.player.name, Email: state.user.email, 'Win shared': label, 'Link to post': clean,
      'Approve at': new URL('admin.html', location.href).href, 'Claim ID': ref.id
    }).catch((error) => console.warn('PuzzleMixx: claim saved, but the email notification failed', error));
    return ref.id;
  },

  // +100 stretch bonus. Public: an Instagram post tagging @puzzlemixx.
  // Private ("too shy to post"): the video is emailed to puzzlemixx@gmail.com and deleted once checked.
  async claimBonus(link, { private: isPrivate = false } = {}) {
    if (!state.user || !state.player) throw new Error('Please sign in first.');
    if (!contestOpen()) throw new Error('The contest has ended.');
    let clean = 'PRIVATE';
    if (!isPrivate) {
      clean = String(link || '').trim();
      let host = '';
      try { host = new URL(clean).hostname.replace(/^www\./, ''); } catch { host = ''; }
      if (!/^https?:\/\//i.test(clean) || clean.length > 500 || !/(^|\.)instagram\.com$/i.test(host)) {
        throw new Error('Please paste the link to your Instagram post (it starts with https://www.instagram.com/).');
      }
    } else clean = 'private-video:emailed';
    if (!isPrivate) {
      // One bonus per video: the same post link can't be sent twice.
      const same = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
      const mine = await PM.myClaims();
      if (mine.some((c) => c.status !== 'rejected' && same(c.link) === same(clean))) {
        throw new Error('You’ve already sent this video. Each video earns one bonus, so post a different exercise for another +100.');
      }
    }
    const ref = await addDoc(collection(db, 'claims'), {
      uid: state.user.uid, name: state.player.name, email: state.user.email, link: clean, status: 'pending', createdAt: serverTimestamp()
    });
    await emailAdmin(isPrivate ? 'PuzzleMixx: +100 stretch bonus, private video emailed' : 'PuzzleMixx: new +100 stretch bonus claim', {
      Player: state.player.name, Email: state.user.email,
      [isPrivate ? 'Video' : 'Link to post']: isPrivate ? `Emailed privately from ${state.user.email}. Delete it after checking.` : clean,
      'Approve at': new URL('admin.html', location.href).href, 'Claim ID': ref.id
    }).catch((error) => console.warn('PuzzleMixx: claim saved, but the email notification failed', error));
    return ref.id;
  },

  async myClaims() {
    if (!state.user) return [];
    const snap = await getDocs(query(collection(db, 'claims'), where('uid', '==', state.user.uid), limit(100)));
    return snap.docs.map((d) => ({ id: d.id, ...d.data(), isPrivate: d.data().link === 'private-video:emailed', at: d.data().createdAt?.toDate?.() || new Date() })).sort((a, b) => b.at - a.at);
  },

  async report({ date, points, note }) {
    const fields = {
      'Date of the win': date || '(not given)',
      'Points won': String(points ?? '(not given)'),
      Note: note || '',
      Player: state.player?.name || '(not signed in)',
      Email: state.user?.email || '(not signed in)',
      'Points shown on profile': state.player ? String(state.player.points) : '(not signed in)',
      'Player ID': state.user?.uid || ''
    };
    if (state.user?.email) fields._replyto = state.user.email;
    return emailAdmin('PuzzleMixx: points report', fields);
  },

  // Every player, highest first (new players start on 0 and still appear).
  async leaderboard(count = 5000) {
    if (!state.configured) return [];
    const snap = await getDocs(query(collection(db, 'players'), orderBy('points', 'desc'), limit(count)));
    return snap.docs.map((d) => ({ id: d.id, name: d.data().name, points: d.data().points, roundPts: d.data().roundPts || {}, firstGain: d.data().firstGain || {}, lastAt: d.data().lastAt || {}, canWin: d.data().canWin }));
  },

  // ----- Admin (puzzlemixx@gmail.com only; enforced by the security rules) -----
  async pendingClaims() {
    const snap = await getDocs(query(collection(db, 'claims'), where('status', '==', 'pending'), limit(300)));
    return snap.docs.map((d) => ({ id: d.id, ...d.data(), isPrivate: d.data().link === 'private-video:emailed', at: d.data().createdAt?.toDate?.() || new Date() })).sort((a, b) => a.at - b.at);
  },
  async recentDecisions() {
    const snap = await getDocs(query(collection(db, 'claims'), where('status', 'in', ['approved', 'rejected']), limit(300)));
    return snap.docs.map((d) => ({ id: d.id, ...d.data(), isPrivate: d.data().link === 'private-video:emailed', at: d.data().createdAt?.toDate?.() || new Date(), decided: d.data().decidedAt?.toDate?.() || null }))
      .sort((a, b) => (b.decided || 0) - (a.decided || 0)).slice(0, 50);
  },
  async decideClaim(claim, approve) {
    const batch = writeBatch(db);
    batch.update(doc(db, 'claims', claim.id), { status: approve ? 'approved' : 'rejected', decidedAt: serverTimestamp() });
    if (approve && claim.kind === 'share') {
      const done = await getDocs(collection(db, 'players', claim.uid, 'events'));
      const used = done.docs.filter((d) => d.data().type === 'share' && d.data().successKey === claim.successKey).length;
      if (used >= SHARE_LIMIT) throw new Error(`This player already has +10 for ${SHARE_LIMIT} shares of this win. Please reject this one.`);
      const n = used + 1;
      const id = `share-${claim.successKey}-${n}`;
      batch.set(doc(db, 'players', claim.uid, 'events', id), { type: 'share', points: POINTS.share, successKey: claim.successKey, n, claimId: claim.id, label: `Shared: ${claim.label || claim.successKey}`, createdAt: serverTimestamp() });
      batch.update(doc(db, 'players', claim.uid), { points: increment(POINTS.share), lastEvent: id, updatedAt: serverTimestamp() });
    } else if (approve) {
      const id = `bonus-${claim.id}`;
      batch.set(doc(db, 'players', claim.uid, 'events', id), { type: 'bonus', points: POINTS.bonus, claimId: claim.id, label: 'Stretch video bonus (approved)', createdAt: serverTimestamp() });
      const player = (await getDoc(doc(db, 'players', claim.uid))).data();
      batch.update(doc(db, 'players', claim.uid), playerPointsUpdate(player, id, POINTS.bonus));
    }
    await batch.commit();
  }
};

window.PM = PM;

// ---------- Log in / Log out on every page (shared phones, tablets and gym computers) ----------
function accountPill() {
  if (/admin\.html$/.test(location.pathname)) return;   // the admin page has its own sign-out
  const onBoard = document.body.classList.contains('leaderboard-page');
  const anchor = onBoard ? document.querySelector('.leaderboard-nav .back-to-puzzle') : document.querySelector('.masthead .masthead-prizes');
  if (!anchor) return;
  const style = document.createElement('style');
  style.textContent = `.pm-account-pill{order:3;display:inline-flex;align-items:center;gap:8px;padding:4px 4px 4px 12px;border:1px solid #D9CDE8;border-radius:999px;background:#fff;color:#1B1626;font:700 13px Manrope,system-ui,sans-serif;white-space:nowrap;max-width:100%}
.pm-account-pill[hidden]{display:none}
.pm-account-pill .pm-acc-name{overflow:hidden;text-overflow:ellipsis;max-width:14ch}
.pm-account-pill button,.pm-account-pill a{padding:6px 12px;border:0;border-radius:999px;background:#6B2FA3;color:#fff;font:700 12.5px Manrope,system-ui,sans-serif;text-decoration:none;cursor:pointer}
.pm-account-pill.is-out{padding:4px}
.leaderboard-nav .pm-account-pill{margin-left:auto}`;
  document.head.appendChild(style);
  const pill = document.createElement('div');
  pill.className = 'pm-account-pill';
  pill.hidden = true;
  anchor.insertAdjacentElement(onBoard ? 'beforebegin' : 'afterend', pill);
  const loginHref = onBoard ? '#login' : `leaderboard.html${location.search.includes('puzzle=') ? location.search + '&' : '?'}login#account-card`;
  let shown = '';
  const draw = (s) => {
    if (!s.configured || !s.ready) { pill.hidden = true; return; }
    const key = s.user && s.player ? `in:${s.player.name}` : 'out';
    pill.hidden = false;
    if (key === shown) return;
    shown = key;
    pill.classList.toggle('is-out', key === 'out');
    if (key === 'out') {
      pill.innerHTML = `<a href="${loginHref}">Log in</a>`;
      if (onBoard) pill.querySelector('a').addEventListener('click', (e) => { e.preventDefault(); document.getElementById('auth-login')?.click(); document.getElementById('account-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
    } else {
      pill.innerHTML = '<span class="pm-acc-name"></span><button type="button">Log out</button>';
      pill.querySelector('.pm-acc-name').textContent = s.player.name;
      pill.querySelector('button').addEventListener('click', async () => {
        await PM.signOut();
        if (!onBoard) alertOut();
      });
    }
  };
  // A short, non-blocking note after logging out on a puzzle page.
  const alertOut = () => {
    const n = document.createElement('div');
    n.setAttribute('role', 'status');
    n.textContent = 'You’re logged out. The next player can log in.';
    n.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:9999;padding:12px 18px;border-radius:12px;background:#1B1626;color:#fff;font:700 14px Manrope,system-ui,sans-serif;box-shadow:0 8px 24px #0004';
    document.body.appendChild(n);
    setTimeout(() => n.remove(), 4000);
  };
  PM.onChange(draw);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', accountPill); else accountPill();


(async function start() {
  const config = window.PM_FIREBASE_CONFIG;
  if (!config || !config.apiKey || !config.projectId) {
    state.ready = true;
    emit();
    window.dispatchEvent(new Event('pm-ready'));
    return;
  }
  try {
    const app = initializeApp(config);
    // App Check: points are only accepted from the real PuzzleMixx pages (reCAPTCHA / Fraud Defense, invisible to players).
    if (window.PM_APPCHECK_SITE_KEY) {
      try { initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(window.PM_APPCHECK_SITE_KEY), isTokenAutoRefreshEnabled: true }); }
      catch (error) { console.warn('PuzzleMixx: App Check did not start', error); }
    }
    auth = getAuth(app);
    db = getFirestore(app);
    state.configured = true;
    watchContest();
    await completeEmailLinkSignIn();
    getRedirectResult(auth).catch((error) => { state.error = googleErrorMessage(error); emit(); });
    onAuthStateChanged(auth, async (user) => {
      state.user = user;
      state.isAdmin = Boolean(user && user.emailVerified && (user.email || '').toLowerCase() === ADMIN_EMAIL);
      state.player = null;
      if (user) {
        try { await ensurePlayer(user); watchPlayer(user); setTimeout(flushQueue, 600); }
        catch (error) { state.error = error.message; }
      } else if (unsubscribePlayer) { unsubscribePlayer(); unsubscribePlayer = null; }
      state.ready = true;
      emit();
      window.dispatchEvent(new Event('pm-ready'));
    });
  } catch (error) {
    console.error('PuzzleMixx: online points unavailable', error);
    state.error = 'Online points are unavailable right now.';
    state.ready = true;
    emit();
    window.dispatchEvent(new Event('pm-ready'));
  }
})();
