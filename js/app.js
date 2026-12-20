// 화면 동작을 담당하는 파일입니다.
// 흐름:
//   이 기기에서 처음 → 로그인 화면(가입/로그인) → 메인 화면
//   다음부터       → 잠금 화면(비밀번호만)     → 메인 화면
//   메인 화면은 첫 화면(표지+목차)에서 시작하고, 쓴 내용은 기기에 저장한 뒤 틈틈이 서버와 맞춥니다(동기화).
//   일정 시간 입력이 없으면 자동으로 잠급니다.

import {
  randomBytes, toBase64, fromBase64, normalizeEmail,
  deriveMaster, deriveLoginSecret, deriveDataKey, encryptJson, decryptJson,
} from './crypto.js';
import { getMeta, setMeta, getEntry, putEntry, getDirtyEntries, clearAll } from './storage.js';
import {
  getSession, signUp, signIn, signOut, fetchKeys, insertKeys,
  OfflineError, AuthError, ServerError,
} from './server.js';
import { syncNow } from './sync.js';
import { downloadBackup, restoreBackupText } from './backup.js';

const AUTO_LOCK_MS = 5 * 60 * 1000;  // 5분 동안 아무것도 안 하면 잠깁니다.
const SYNC_EVERY_MS = 30 * 1000;      // 열려 있는 동안 30초마다 서버와 맞춥니다.
const MIN_PASSWORD_LENGTH = 8;

const $ = (id) => document.getElementById(id);

let key = null;            // 잠금용 열쇠. 메모리에만 있고 잠그면 사라집니다.
let view = null;           // 지금 보이는 쪽 { name: 'home' | 'day' | 'soon', id? }
let pending = null;        // 아직 저장하지 않은 입력 { id, getValue }
let schoolYear = null;     // 표지의 학년도 (예: 2027)
let authMode = 'login';    // 로그인 화면의 탭: 'login' 또는 'signup'
let autoLockTimer = null;
let saveTimer = null;
let syncTimer = null;
let syncLoop = null;

// 오늘 날짜를 'YYYY-MM-DD'로 (기기의 지역 시간 기준)
function todayId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function timeText() {
  return new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}

function showOnly(screenId) {
  for (const id of ['auth-screen', 'lock-screen', 'main-screen']) $(id).hidden = id !== screenId;
}

async function withBusy(task) {
  $('busy').hidden = false;
  try { return await task(); } finally { $('busy').hidden = true; }
}

// ---------- 로그인 화면 ----------

function showAuthScreen(message = '') {
  stopMain();
  showOnly('auth-screen');
  $('auth-password').value = '';
  $('auth-password2').value = '';
  $('auth-error').textContent = message;
  setAuthMode(authMode);
}

function setAuthMode(mode) {
  authMode = mode;
  const isSignup = mode === 'signup';
  $('tab-login').classList.toggle('active', !isSignup);
  $('tab-signup').classList.toggle('active', isSignup);
  $('auth-confirm-row').hidden = !isSignup;
  $('auth-password2').required = isSignup;
  $('auth-password').autocomplete = isSignup ? 'new-password' : 'current-password';
  $('auth-submit').textContent = isSignup ? '가입하고 시작하기' : '로그인';
}

// 서버가 돌려준 오류를 쉬운 말로 바꿉니다.
function authErrorText(error) {
  if (error instanceof OfflineError) return '인터넷에 연결되어 있지 않습니다. 처음 로그인할 때는 인터넷이 필요합니다.';
  if (error instanceof ServerError) {
    const code = error.code;
    if (code === 'user_already_exists' || code === 'email_exists') return '이미 가입된 이메일입니다. 로그인 탭에서 로그인해 주세요.';
    if (code === 'email_not_confirmed') return '가입 확인 메일의 링크를 먼저 눌러 주세요.';
    if (code === 'email_address_not_authorized') return '아직 이 이메일로는 가입할 수 없습니다. (서버 메일 설정이 필요합니다)';
    if (code === 'email_address_invalid' || code === 'validation_failed') return '이메일 주소를 다시 확인해 주세요.';
    if (code === 'invalid_credentials' || error.status === 400) return '이메일 또는 비밀번호가 맞지 않습니다.';
    if (code === 'over_email_send_rate_limit' || error.status === 429) return '요청이 너무 많습니다. 잠시 뒤에 다시 해 주세요.';
    if (error.status >= 500) return '서버가 응답하지 않습니다. 잠시 뒤에 다시 해 주세요.';
    return `오류: ${error.message}`;
  }
  return error.message || String(error);
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const email = normalizeEmail($('email').value);
  const password = $('auth-password').value;
  const errorBox = $('auth-error');
  errorBox.textContent = '';

  if (password.length < MIN_PASSWORD_LENGTH) {
    errorBox.textContent = `비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.`;
    return;
  }
  if (authMode === 'signup' && password !== $('auth-password2').value) {
    errorBox.textContent = '비밀번호 확인이 일치하지 않습니다.';
    return;
  }

  $('auth-submit').disabled = true;
  try {
    await withBusy(async () => {
      const master = await deriveMaster(password, email);
      const loginSecret = await deriveLoginSecret(master); // 서버에는 비밀번호 대신 이 값만 갑니다.
      if (authMode === 'signup') {
        const result = await signUp(email, loginSecret);
        if (result.needsConfirm) {
          setAuthMode('login');
          errorBox.textContent = '가입 확인 메일을 보냈습니다. 메일의 링크를 누른 뒤 여기서 로그인해 주세요.';
          return;
        }
      } else {
        await signIn(email, loginSecret);
      }
      await openDiary(master);
    });
  } catch (error) {
    errorBox.textContent = authErrorText(error);
  } finally {
    $('auth-submit').disabled = false;
  }
}

// ---------- 열쇠 재료 불러오기 / 처음 만들기 ----------

// 서버의 열쇠 재료(salt, 확인용 값)를 가져오고, 없으면 처음 한 번 만듭니다.
// 인터넷이 안 되면 기기에 저장해 둔 사본을 씁니다.
async function loadOrCreateKeys(master) {
  const cached = await getMeta('keys');
  let keys;
  try {
    keys = await fetchKeys();
  } catch (error) {
    if ((error instanceof OfflineError || error instanceof AuthError) && cached) return cached;
    if (error instanceof OfflineError) throw new Error('이 기기에서 처음 열 때는 인터넷 연결이 필요합니다.');
    throw error;
  }

  if (!keys) {
    // 이 계정을 처음 여는 순간: 무작위 salt와 비밀번호 확인용 값을 만들어 서버에 둡니다.
    const salt = randomBytes(16);
    const dataKey = await deriveDataKey(master, salt);
    const verifier = await encryptJson(dataKey, { ok: true });
    const created = await insertKeys(getSession().user.id, toBase64(salt), verifier);
    keys = created ? { salt: toBase64(salt), verifier } : await fetchKeys(); // 다른 기기가 먼저 만들었으면 그것을 씀
  }

  // 기기 사본이 다른 열쇠로 잠겨 있다면(있으면 안 되는 일) 기기 사본을 비우고 서버에서 다시 받습니다.
  if (cached && cached.salt !== keys.salt) await clearAll();
  await setMeta('keys', keys);
  return keys;
}

// 비밀번호로 만든 기본값(master)으로 열쇠를 만들고, 맞는지 확인한 뒤 메인 화면을 엽니다.
async function openDiary(master) {
  const keys = await loadOrCreateKeys(master);
  const dataKey = await deriveDataKey(master, fromBase64(keys.salt));
  try {
    await decryptJson(dataKey, keys.verifier);
  } catch {
    throw new Error('비밀번호가 맞지 않습니다.');
  }
  key = dataKey;
  await showMainScreen();
}

// ---------- 잠금 화면 ----------

function showLockScreen(message = '') {
  stopMain();
  showOnly('lock-screen');
  $('lock-email').textContent = getSession()?.user.email ?? '';
  $('password').value = '';
  $('lock-error').textContent = message;
  $('password').focus();
}

async function handleLockSubmit(event) {
  event.preventDefault();
  const password = $('password').value;
  const session = getSession();
  if (!session) return showAuthScreen();

  $('lock-submit').disabled = true;
  $('lock-error').textContent = '';
  try {
    await withBusy(async () => {
      const master = await deriveMaster(password, session.user.email);
      await openDiary(master);
    });
  } catch (error) {
    $('lock-error').textContent = authErrorText(error);
  } finally {
    $('lock-submit').disabled = false;
  }
}

// ---------- 메인 화면 ----------

async function showMainScreen() {
  showOnly('main-screen');
  resetAutoLock();
  clearInterval(syncLoop);
  syncLoop = setInterval(runSync, SYNC_EVERY_MS);
  await renderRoute();
  runSync();
}

// 잠그거나 로그아웃할 때: 화면의 내용과 타이머를 정리합니다.
function stopMain() {
  key = null;
  pending = null;
  view = null;
  clearTimeout(autoLockTimer);
  clearTimeout(saveTimer);
  clearTimeout(syncTimer);
  clearInterval(syncLoop);
  closeMenu();
  for (const id of ['memo', 'cover-motto', 'cover-teacher']) $(id).value = '';
  $('save-status').textContent = '';
  $('sync-status').textContent = '';
}

// ---------- 저장 (모든 쪽 공통) ----------
// 쪽 내용은 { ... } 객체로 암호화해서 entry 하나에 저장합니다.
//  - 'cover'      : 표지 { motto, teacher, schoolYear }
//  - 'YYYY-MM-DD' : 하루 쪽 { memo }

async function readEntry(id) {
  const record = await getEntry(id);
  return record ? decryptJson(key, record) : null;
}

async function writeEntry(id, value) {
  const previous = await getEntry(id);
  const encrypted = await encryptJson(key, value);
  await putEntry(id, { ...encrypted, updatedAt: previous?.updatedAt ?? null, dirty: true });
  $('save-status').textContent = '이 기기에 암호화되어 저장됨';
  scheduleSync(1500);
}

// 입력이 있을 때 부릅니다. 입력이 잠깐 멈추면(0.6초) 저장합니다.
function markEdited(id, getValue) {
  if (pending && pending.id !== id) flushSave(); // 다른 쪽 입력이 남아 있으면 먼저 저장
  pending = { id, getValue };
  $('save-status').textContent = '저장 중...';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 600);
}

// 아직 저장하지 않은 입력을 바로 저장합니다.
async function flushSave() {
  clearTimeout(saveTimer);
  if (!key || !pending) return;
  const { id, getValue } = pending;
  pending = null; // (await 전에 비워서 같은 입력이 두 번 저장되지 않게)
  await writeEntry(id, getValue());
}

// ---------- 쪽 나누기 (주소 #/... 로 구분) ----------
//  #/                 첫 화면
//  #/day/2027-03-02   하루 쪽
//  #/month/2027-03    월간 (준비 중)
//  #/sec/counsel      기록 쪽 (준비 중)

const SECTION_NAMES = {
  yearly: '연간 계획', weekly: '주간 계획', address: '주소록', class: '학급 기록',
  counsel: '상담 기록', lesson: '수업 계획', eval: '평가 기록', meeting: '협의회', note: 'NOTE',
};

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  if (parts[0] === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(parts[1] ?? '')) return { name: 'day', id: parts[1] };
  if (parts[0] === 'month' && /^\d{4}-\d{2}$/.test(parts[1] ?? '')) return { name: 'soon', title: monthTitle(parts[1]) };
  if (parts[0] === 'sec' && SECTION_NAMES[parts[1]]) return { name: 'soon', title: SECTION_NAMES[parts[1]] };
  return { name: 'home' };
}

function monthTitle(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${y}년 ${m}월 (월간)`;
}

async function renderRoute() {
  if (!key) return;
  await flushSave();
  const route = parseRoute();
  view = route;
  for (const id of ['view-home', 'view-day', 'view-soon']) $(id).hidden = id !== `view-${route.name}`;
  $('btn-home').hidden = route.name === 'home';
  if (route.name === 'home') await loadHome();
  if (route.name === 'day') await loadDay(route.id);
  if (route.name === 'soon') $('soon-title').textContent = route.title;
  window.scrollTo(0, 0);
}

// ---------- 첫 화면 (표지 + 목차) ----------

// 3월~다음 해 2월을 한 학년도로 봅니다. (1·2월이면 지난해 학년도)
function defaultSchoolYear() {
  const d = new Date();
  return d.getMonth() + 1 >= 3 ? d.getFullYear() : d.getFullYear() - 1;
}

function coverValue() {
  return { motto: $('cover-motto').value, teacher: $('cover-teacher').value, schoolYear };
}

async function loadHome() {
  const cover = (await readEntry('cover')) ?? {};
  schoolYear = Number.isInteger(cover.schoolYear) ? cover.schoolYear : defaultSchoolYear();
  if (pending?.id !== 'cover') {
    $('cover-motto').value = cover.motto ?? '';
    $('cover-teacher').value = cover.teacher ?? '';
  }
  renderToc();
}

function renderToc() {
  $('cover-year').textContent = schoolYear;
  const now = new Date();
  $('today-date').textContent = now.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'long' });
  $('today-link').href = `#/day/${todayId()}`;
  $('months-title').textContent = `월간 (${schoolYear}학년도)`;

  const names = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const box = $('months');
  box.textContent = '';
  for (const m of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2]) {
    const y = m >= 3 ? schoolYear : schoolYear + 1;
    const link = document.createElement('a');
    link.href = `#/month/${y}-${String(m).padStart(2, '0')}`;
    link.append(String(m));
    const small = document.createElement('small');
    small.textContent = names[m - 1];
    link.append(small);
    if (now.getFullYear() === y && now.getMonth() + 1 === m) link.classList.add('now');
    box.append(link);
  }
}

async function changeSchoolYear() {
  closeMenu();
  const answer = prompt('학년도를 적어 주세요 (예: 2027)\n3월부터 다음 해 2월까지가 한 학년도입니다.', String(schoolYear));
  if (answer === null) return;
  const year = Number(answer.trim());
  if (!Number.isInteger(year) || year < 2020 || year > 2100) {
    alert('2020에서 2100 사이의 숫자로 적어 주세요.');
    return;
  }
  await flushSave();
  schoolYear = year;
  await writeEntry('cover', coverValue());
  if (view?.name === 'home') renderToc();
}

// ---------- 하루 쪽 ----------

async function loadDay(id) {
  $('day-label').textContent = new Date(`${id}T00:00:00`).toLocaleDateString('ko-KR', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long',
  });
  if (pending?.id === id) return;
  $('memo').value = (await readEntry(id))?.memo ?? '';
}

// ---------- 메뉴 ----------

function closeMenu() {
  $('menu').hidden = true;
  $('btn-menu').setAttribute('aria-expanded', 'false');
}

function toggleMenu() {
  const open = $('menu').hidden;
  $('menu').hidden = !open;
  $('btn-menu').setAttribute('aria-expanded', String(open));
}

// ---------- 동기화 ----------

function scheduleSync(delay) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(runSync, delay);
}

// 지금 보이는 쪽의 entry id
function viewEntryId() {
  if (view?.name === 'home') return 'cover';
  if (view?.name === 'day') return view.id;
  return null;
}

async function runSync() {
  if (!getSession()) return;
  const status = $('sync-status');
  if (key) status.textContent = '서버와 맞추는 중…';
  try {
    const changed = await syncNow();
    if (!key) return; // 그사이 잠겼으면 화면은 건드리지 않습니다.
    const shown = viewEntryId();
    // 다른 기기에서 바뀐 내용 반영 (지금 입력 중인 쪽은 건드리지 않음)
    if (shown && changed.includes(shown) && pending?.id !== shown) {
      if (view.name === 'home') await loadHome();
      else await loadDay(view.id);
    } else if (view?.name === 'home') {
      renderToc(); // 날짜가 바뀌었을 수 있으니 '오늘'을 새로 그림
    }
    status.textContent = `서버와 맞춤 완료 (${timeText()})`;
  } catch (error) {
    if (!key) return;
    if (error instanceof OfflineError) {
      status.textContent = '인터넷 연결 없음 — 이 기기에 저장해 두고, 연결되면 서버에 올립니다.';
    } else if (error instanceof AuthError) {
      status.textContent = error.message;
    } else if (error instanceof ServerError) {
      status.textContent = `서버 오류로 맞추지 못했습니다: ${error.message}`;
    } else {
      status.textContent = `맞추지 못했습니다: ${error.message}`;
    }
  }
}

// ---------- 자동 잠금 ----------

function resetAutoLock() {
  clearTimeout(autoLockTimer);
  if (!key) return;
  autoLockTimer = setTimeout(lockNow, AUTO_LOCK_MS);
}

async function lockNow() {
  await flushSave();
  syncNow().catch(() => {}); // 잠근 뒤에도 남은 내용은 올립니다(암호문이라 열쇠가 필요 없음).
  showLockScreen();
}

// ---------- 로그아웃 ----------

async function logout() {
  closeMenu();
  await flushSave();
  try { await syncNow(); } catch { /* 못 올린 것은 아래에서 알려 줍니다 */ }
  const left = (await getDirtyEntries()).length;
  const message = left > 0
    ? `아직 서버에 올리지 못한 내용이 ${left}쪽 있습니다. 로그아웃하면 이 기기에서 지워져 되살릴 수 없습니다.\n그래도 로그아웃할까요?`
    : '로그아웃하면 이 기기에 남은 사본을 지웁니다. (서버의 내용은 그대로입니다)\n로그아웃할까요?';
  if (!confirm(message)) return;
  await signOut();
  await clearAll();
  showAuthScreen('로그아웃했습니다.');
}

// ---------- 백업 ----------

async function handleExport() {
  closeMenu();
  await flushSave();
  await downloadBackup();
}

async function handleImportFile(event) {
  const file = event.target.files[0];
  event.target.value = ''; // 같은 파일을 다시 고를 수 있게 비웁니다.
  if (!file) return;
  const ok = confirm(
    '백업 파일의 내용을 불러옵니다.\n같은 쪽의 내용은 백업 내용으로 바뀌고, 서버에도 올라갑니다.\n계속할까요?'
  );
  if (!ok) return;
  try {
    await flushSave();
    const count = await restoreBackupText(await file.text());
    await renderRoute();
    alert(`백업에서 ${count}쪽을 불러왔습니다.`);
    runSync();
  } catch (error) {
    alert(error.message);
  }
}

// ---------- 시작 ----------

$('tab-login').addEventListener('click', () => setAuthMode('login'));
$('tab-signup').addEventListener('click', () => setAuthMode('signup'));
$('auth-form').addEventListener('submit', handleAuthSubmit);
$('lock-form').addEventListener('submit', handleLockSubmit);
$('memo').addEventListener('input', () => {
  const id = view.id;
  markEdited(id, () => ({ memo: $('memo').value }));
});
for (const id of ['cover-motto', 'cover-teacher']) {
  $(id).addEventListener('input', () => markEdited('cover', coverValue));
  $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
}
$('btn-menu').addEventListener('click', toggleMenu);
document.addEventListener('click', (e) => {
  if (!$('menu').hidden && !e.target.closest('.menu-wrap')) closeMenu();
});
$('btn-sync').addEventListener('click', async () => { closeMenu(); await flushSave(); runSync(); });
$('btn-year').addEventListener('click', changeSchoolYear);
$('btn-lock').addEventListener('click', lockNow);
$('btn-logout').addEventListener('click', logout);
$('btn-logout-from-lock').addEventListener('click', logout);
$('btn-export').addEventListener('click', handleExport);
$('btn-import').addEventListener('click', () => { closeMenu(); $('import-file').click(); });
$('import-file').addEventListener('change', handleImportFile);
window.addEventListener('hashchange', renderRoute);

// 사용자가 뭔가 하면 자동 잠금 시간을 다시 잽니다.
for (const name of ['pointerdown', 'keydown', 'touchstart']) {
  document.addEventListener(name, resetAutoLock, { passive: true });
}

// 인터넷이 다시 연결되거나, 앱 화면으로 돌아오면 바로 맞춥니다.
window.addEventListener('online', runSync);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && key) runSync();
  if (document.visibilityState === 'hidden') flushSave(); // 다른 앱으로 갈 때 저장
});

// 오프라인에서도 열리도록 service worker 등록 (localhost 또는 HTTPS에서만 동작)
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('service-worker.js').catch(() => {});
}

if (getSession()) showLockScreen();
else showAuthScreen();
