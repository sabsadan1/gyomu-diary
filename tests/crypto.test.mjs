// 암호화가 제대로 되는지 확인하는 자동 테스트입니다.
// 실행: 폴더에서  node tests/crypto.test.mjs   (Node.js 18 이상)
import assert from 'node:assert/strict';
import {
  randomBytes, deriveMaster, deriveLoginSecret, deriveDataKey, encryptJson, decryptJson,
} from '../js/crypto.js';

const email = 'fake-teacher@example.com';
const password = '가짜-비밀번호-123';
const salt = randomBytes(16);

const master = await deriveMaster(password, email);
const key = await deriveDataKey(master, salt);

// 1) 암호화했다가 풀면 원래 내용이 나온다
const original = { memo: '가짜 학생 홍길동 상담 메모' };
const record = await encryptJson(key, original);
assert.deepEqual(await decryptJson(key, record), original);

// 2) 암호화된 결과에 원문이 그대로 보이지 않는다
assert.ok(!JSON.stringify(record).includes('홍길동'));

// 3) 같은 내용을 두 번 암호화해도 결과가 다르다 (iv가 매번 새로움)
const record2 = await encryptJson(key, original);
assert.notEqual(record.data, record2.data);

// 4) 틀린 비밀번호로는 풀리지 않는다
const wrongKey = await deriveDataKey(await deriveMaster('틀린-비밀번호', email), salt);
await assert.rejects(() => decryptJson(wrongKey, record));

// 5) 내용을 조금이라도 바꾸면 풀리지 않는다 (변조 감지)
const tampered = { ...record, data: record.data.slice(0, -4) + 'AAAA' };
await assert.rejects(() => decryptJson(key, tampered));

// 6) 로그인용 값은 같은 비밀번호·이메일이면 어느 기기에서나 같다 (대소문자·빈칸 무시)
const secret = await deriveLoginSecret(master);
const secretAgain = await deriveLoginSecret(await deriveMaster(password, '  Fake-Teacher@Example.com '));
assert.equal(secret, secretAgain);
assert.match(secret, /^[0-9a-f]{64}$/);

// 7) 로그인용 값에 비밀번호가 드러나지 않고, 비밀번호나 이메일이 다르면 값도 다르다
assert.ok(!secret.includes(password));
assert.notEqual(secret, await deriveLoginSecret(await deriveMaster('틀린-비밀번호', email)));
assert.notEqual(secret, await deriveLoginSecret(await deriveMaster(password, 'other@example.com')));

// 8) 같은 비밀번호라도 사용자 salt가 다르면 다른 열쇠다
const otherSaltKey = await deriveDataKey(master, randomBytes(16));
await assert.rejects(() => decryptJson(otherSaltKey, record));

console.log('암호화 테스트 8개 모두 통과');
