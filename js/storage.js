// 브라우저 안의 저장소(IndexedDB)에 읽고 쓰는 파일입니다.
// 서버와 별도로 기기에도 사본을 두어서, 인터넷이 끊겨도 쓰고 읽을 수 있게 합니다.
// 여기에 들어가는 내용은 crypto.js로 이미 암호화된 것만 넘겨야 합니다.
//  - meta   : 설정값 (keys: salt·비밀번호 확인용 값, lastPulledAt: 마지막으로 받아 온 서버 시각)
//  - entries: 쪽마다 한 줄 { iv, data, updatedAt(서버 시각), dirty(아직 서버에 안 올림) }

const DB_NAME = 'gyomu-diary';
const DB_VERSION = 1;

// 서버 연동 전 시험판이 쓰던 저장소(가짜 데이터)는 지웁니다.
try { indexedDB.deleteDatabase('diary-db'); } catch { /* 없으면 그만 */ }

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('meta');
        db.createObjectStore('entries');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return dbPromise;
}

async function run(storeName, mode, action) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const request = action(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(request ? request.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const getMeta = (key) => run('meta', 'readonly', (s) => s.get(key));
export const setMeta = (key, value) => run('meta', 'readwrite', (s) => s.put(value, key));

export const getEntry = (id) => run('entries', 'readonly', (s) => s.get(id));
export const putEntry = (id, record) => run('entries', 'readwrite', (s) => s.put(record, id));

// 모든 쪽을 {id, record} 목록으로
export async function getAllEntries() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('entries', 'readonly');
    const result = [];
    const cursorRequest = tx.objectStore('entries').openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (cursor) {
        result.push({ id: cursor.key, record: cursor.value });
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
  });
}

// 아직 서버에 올리지 못한 쪽들
export async function getDirtyEntries() {
  return (await getAllEntries()).filter(({ record }) => record.dirty);
}

// 로그아웃할 때: 이 기기에 남은 사본을 모두 지웁니다.
export async function clearAll() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['meta', 'entries'], 'readwrite');
    tx.objectStore('meta').clear();
    tx.objectStore('entries').clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
