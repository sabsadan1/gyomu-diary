// Supabase 서버와 주고받는 파일입니다. (외부 라이브러리 없이 fetch로 직접 부릅니다)
// 여기로 오가는 일기 내용은 언제나 이미 암호화된 상태입니다.
//  - 로그인: /auth/v1/...   (비밀번호 대신 '로그인용 값'을 보냄)
//  - 저장:   /rest/v1/diary_keys, /rest/v1/diary_entries

import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const SESSION_STORAGE_KEY = 'gyomu-diary-session';
const TIMEOUT_MS = 15000;

// 서버 오류를 구분하기 위한 오류 종류
export class OfflineError extends Error {}   // 인터넷이 안 됨
export class AuthError extends Error {}      // 로그인이 필요함(만료 등)
export class ServerError extends Error {
  constructor(message, status, code) { super(message); this.status = status; this.code = code; }
}

// ---------- 로그인 정보(세션) 보관 ----------
// 세션에는 서버 출입증(토큰)만 있습니다. 이것만으로는 암호문만 받을 수 있고 내용은 못 읽습니다.

export function getSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY)); } catch { return null; }
}

function saveSession(data) {
  const session = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + (data.expires_in ?? 3600) * 1000,
    user: { id: data.user.id, email: data.user.email },
  };
  localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  return session;
}

export function clearSession() {
  localStorage.removeItem(SESSION_STORAGE_KEY);
}

// ---------- 기본 요청 ----------

async function request(path, { method = 'GET', body, token, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response;
  try {
    response = await fetch(SUPABASE_URL + path, {
      method,
      headers: {
        apikey: SUPABASE_KEY,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch {
    throw new OfflineError('인터넷에 연결되어 있지 않습니다.');
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 글자 응답 */ }
  if (!response.ok) {
    const code = json?.error_code || json?.code || json?.error || '';
    const message = json?.msg || json?.message || json?.error_description || text || `오류 ${response.status}`;
    throw new ServerError(message, response.status, code);
  }
  return json;
}

// ---------- 가입 / 로그인 / 로그아웃 ----------

// 가입. 메일 확인이 켜져 있으면 세션 없이 돌아옵니다(needsConfirm: true).
export async function signUp(email, loginSecret) {
  const data = await request('/auth/v1/signup', { method: 'POST', body: { email, password: loginSecret } });
  if (data?.access_token) return { session: saveSession(data), needsConfirm: false };
  return { session: null, needsConfirm: true };
}

export async function signIn(email, loginSecret) {
  const data = await request('/auth/v1/token?grant_type=password', {
    method: 'POST', body: { email, password: loginSecret },
  });
  return saveSession(data);
}

async function refreshSession(session) {
  try {
    const data = await request('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', body: { refresh_token: session.refresh_token },
    });
    return saveSession(data);
  } catch (error) {
    if (error instanceof ServerError && error.status >= 400 && error.status < 500) {
      throw new AuthError('로그인이 만료되었습니다. 로그아웃 후 다시 로그인해 주세요.');
    }
    throw error;
  }
}

export async function signOut() {
  const session = getSession();
  clearSession();
  if (session) {
    try { await request('/auth/v1/logout', { method: 'POST', token: session.access_token }); } catch { /* 오프라인이어도 기기에서는 로그아웃 */ }
  }
}

// 로그인이 필요한 요청: 출입증이 곧 만료되면 먼저 새로 받고, 401이면 한 번 더 시도합니다.
async function authed(path, options = {}) {
  let session = getSession();
  if (!session) throw new AuthError('로그인이 필요합니다.');
  if (Date.now() > session.expires_at - 60000) session = await refreshSession(session);
  try {
    return await request(path, { ...options, token: session.access_token });
  } catch (error) {
    if (error instanceof ServerError && error.status === 401) {
      session = await refreshSession(session);
      return request(path, { ...options, token: session.access_token });
    }
    throw error;
  }
}

// ---------- 열쇠 재료 (diary_keys) ----------

export async function fetchKeys() {
  const rows = await authed('/rest/v1/diary_keys?select=salt,verifier_iv,verifier_data');
  if (!rows || rows.length === 0) return null;
  const row = rows[0];
  return { salt: row.salt, verifier: { iv: row.verifier_iv, data: row.verifier_data } };
}

// 처음 한 번만 만듭니다. 이미 있으면(다른 기기가 먼저 만든 경우) false를 돌려줍니다.
export async function insertKeys(userId, salt, verifier) {
  try {
    await authed('/rest/v1/diary_keys', {
      method: 'POST',
      body: { user_id: userId, salt, verifier_iv: verifier.iv, verifier_data: verifier.data },
      headers: { Prefer: 'return=minimal' },
    });
    return true;
  } catch (error) {
    if (error instanceof ServerError && error.status === 409) return false;
    throw error;
  }
}

// ---------- 쪽 내용 (diary_entries) ----------

// since(서버 시각) 이후에 바뀐 줄을 가져옵니다. 한 번에 500줄씩 나눠 받습니다.
export async function pullEntries(since) {
  const all = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    let query = '/rest/v1/diary_entries?select=entry_id,iv,data,updated_at&order=updated_at.asc,entry_id.asc';
    if (since) query += `&updated_at=gte.${encodeURIComponent(since)}`;
    query += `&limit=${pageSize}&offset=${offset}`;
    const rows = await authed(query);
    all.push(...rows);
    if (rows.length < pageSize) break;
  }
  return all;
}

// 한 쪽을 올립니다(있으면 덮어쓰기). 서버가 기록한 시각을 돌려줍니다.
export async function pushEntry(userId, entryId, iv, data) {
  const rows = await authed('/rest/v1/diary_entries?on_conflict=user_id,entry_id', {
    method: 'POST',
    body: { user_id: userId, entry_id: entryId, iv, data },
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
  });
  return rows[0].updated_at;
}
