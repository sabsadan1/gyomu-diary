// 기기 사본과 서버를 맞추는(동기화) 파일입니다.
// 순서: ① 아직 안 올린 쪽을 올리기 → ② 다른 기기에서 바뀐 쪽을 받아 오기
// 같은 쪽을 두 기기에서 고쳤다면, 이번 시험판에서는 '나중에 올린 쪽'이 남습니다.

import { getMeta, setMeta, getEntry, putEntry, getDirtyEntries } from './storage.js';
import { getSession, pullEntries, pushEntry } from './server.js';

let running = null;     // 지금 동기화 중인 작업
let again = false;      // 동기화 중에 또 요청이 오면 끝난 뒤 한 번 더

// 동기화를 실행하고, 다른 기기에서 받아 와 바뀐 쪽 id 목록을 돌려줍니다.
export function syncNow() {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    const changed = new Set();
    try {
      do {
        again = false;
        for (const id of await syncOnce()) changed.add(id);
      } while (again);
    } finally {
      running = null;
    }
    return [...changed];
  })();
  return running;
}

async function syncOnce() {
  const session = getSession();
  if (!session) return [];
  const userId = session.user.id;

  // ① 올리기
  for (const { id, record } of await getDirtyEntries()) {
    const updatedAt = await pushEntry(userId, id, record.iv, record.data);
    // 올리는 사이에 또 고쳐졌으면(iv가 바뀜) 계속 dirty로 둡니다.
    const latest = await getEntry(id);
    if (latest && latest.iv === record.iv) {
      await putEntry(id, { ...latest, updatedAt, dirty: false });
    }
  }

  // ② 받아 오기
  const since = await getMeta('lastPulledAt');
  const rows = await pullEntries(since);
  const changed = [];
  let newest = since;
  for (const row of rows) {
    if (!newest || row.updated_at > newest) newest = row.updated_at;
    const local = await getEntry(row.entry_id);
    if (local?.dirty) continue;                          // 이 기기에서 고친 게 있으면 다음에 올려서 덮음
    if (local && local.iv === row.iv) {                  // 이미 같은 내용
      if (local.updatedAt !== row.updated_at) await putEntry(row.entry_id, { ...local, updatedAt: row.updated_at });
      continue;
    }
    await putEntry(row.entry_id, { iv: row.iv, data: row.data, updatedAt: row.updated_at, dirty: false });
    changed.push(row.entry_id);
  }
  if (newest && newest !== since) await setMeta('lastPulledAt', newest);
  return changed;
}
