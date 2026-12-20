// 백업 파일을 만들고 불러오는 파일입니다.
// 백업 파일 안의 내용은 이미 암호화된 상태라서, 파일이 밖으로 새도 비밀번호 없이는 읽을 수 없습니다.
// Supabase 무료 요금제는 서버 백업이 없으므로, 가끔 이 백업 파일을 받아 두는 것이 안전합니다.

import { getMeta, getAllEntries, getEntry, putEntry } from './storage.js';

const BACKUP_FORMAT = 'gyomu-diary-backup';
const BACKUP_VERSION = 2;

// 기기의 지역 시간 기준 'YYYY-MM-DD'
function localDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 브라우저의 "다운로드" 기능으로 백업 파일을 저장합니다.
export async function downloadBackup() {
  const keys = await getMeta('keys');
  const entries = (await getAllEntries()).map(({ id, record }) => ({ id, iv: record.iv, data: record.data }));
  const text = JSON.stringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION, keys, entries });
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `교무수첩-백업-${localDate()}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 백업 파일을 읽어서 같은 쪽은 백업 내용으로 바꿉니다. 바뀐 쪽은 다음 동기화 때 서버에도 올라갑니다.
// 같은 계정(같은 열쇠 재료)으로 만든 백업만 받습니다. 불러온 쪽 수를 돌려줍니다.
export async function restoreBackupText(text) {
  let backup;
  try {
    backup = JSON.parse(text);
  } catch {
    throw new Error('백업 파일 형식이 올바르지 않습니다.');
  }
  if (backup.format !== BACKUP_FORMAT || !backup.keys?.salt || !Array.isArray(backup.entries)) {
    throw new Error('이 앱에서 만든 백업 파일이 아닙니다.');
  }
  const keys = await getMeta('keys');
  if (!keys || keys.salt !== backup.keys.salt) {
    throw new Error('지금 로그인한 계정에서 만든 백업이 아닙니다.');
  }
  let count = 0;
  for (const { id, iv, data } of backup.entries) {
    if (typeof id !== 'string' || typeof iv !== 'string' || typeof data !== 'string') continue;
    const local = await getEntry(id);
    await putEntry(id, { iv, data, updatedAt: local?.updatedAt ?? null, dirty: true });
    count++;
  }
  return count;
}
