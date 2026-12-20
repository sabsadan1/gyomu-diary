// 암호화를 담당하는 파일입니다.
// 브라우저에 기본으로 들어있는 Web Crypto API만 사용합니다. 외부 라이브러리가 없습니다.
//
// 비밀번호 하나로 두 가지를 따로 만듭니다.
//   비밀번호 + 이메일 --PBKDF2(60만 번)--> 기본값(master)
//     master --HKDF("login")-----------------> 로그인용 값 : Supabase에 비밀번호 대신 보냄
//     master --HKDF("data", 사용자 salt)-----> 잠금용 열쇠 : 기기 메모리에만, 서버로 절대 안 보냄
// HKDF는 한쪽 방향으로만 계산되므로, 서버가 로그인용 값을 알아도 잠금용 열쇠를 거꾸로 알아낼 수 없습니다.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// 반복 횟수가 클수록 비밀번호를 무작정 대입하기 어려워집니다. (OWASP 권장 수준)
const PBKDF2_ITERATIONS = 600000;

export function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function toBase64(bytes) {
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}

export function fromBase64(base64) {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// 이메일은 대소문자·앞뒤 빈칸이 달라도 같은 값이 나오게 맞춥니다.
export function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

// 비밀번호와 이메일로 기본값(master)을 만듭니다. 시간이 1초 안팎 걸립니다.
export async function deriveMaster(password, email) {
  const baseKey = await crypto.subtle.importKey(
    'raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: encoder.encode(`gyomu-diary|v1|${normalizeEmail(email)}`),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    256
  );
  return crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits', 'deriveKey']);
}

// Supabase에 비밀번호 대신 보낼 로그인용 값 (64글자)
export async function deriveLoginSecret(master) {
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode('gyomu-diary login v1') },
    master,
    256
  );
  return toHex(new Uint8Array(bits));
}

// 내용을 잠그고 푸는 열쇠. 밖으로 꺼낼 수 없게(extractable=false) 만듭니다.
export async function deriveDataKey(master, salt) {
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('gyomu-diary data v1') },
    master,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

// 자바스크립트 값(글자, 객체 등)을 암호화합니다. 매번 새로운 iv(무작위 값)를 씁니다.
export async function encryptJson(key, value) {
  const iv = randomBytes(12);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(value))
  );
  return { iv: toBase64(iv), data: toBase64(new Uint8Array(encrypted)) };
}

// 암호화된 값을 풀어서 돌려줍니다. 비밀번호가 틀리거나 내용이 바뀌었으면 오류가 납니다.
export async function decryptJson(key, record) {
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(record.iv) }, key, fromBase64(record.data)
  );
  return JSON.parse(decoder.decode(decrypted));
}
