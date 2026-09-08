// 에러의 "지문"을 만듭니다.
//
// 목적: 같은 원인의 에러는 항상 같은 값이 나오고, 다른 원인이면 다른 값이 나와야 합니다.
// 이 값이 중복 실행 방지(redis 락)와 재발 감지(postgres 이력)의 기준이 됩니다.
//
// 재료는 세 가지입니다.
//   1. 에러 타입      — 같은 줄에서도 다른 종류의 에러가 날 수 있으므로
//   2. 스택 프레임    — 우리 코드에서 터진 위치 (node_modules는 제외)
//   3. 정규화된 메시지 — 숫자·ID 등 매번 달라지는 값을 치환
//
// 실행 시각이나 요청 ID처럼 매번 바뀌는 값은 절대 넣지 않습니다.
import crypto from 'node:crypto';

// 우리 코드가 아닌 프레임은 지문에서 제외합니다.
// 라이브러리 버전이 올라가도 지문이 유지되도록 하기 위함입니다.
const VENDOR_PATTERNS = [
  /node_modules/,
  /^\s*at\s+node:/,           // node 내부 (node:internal/...)
  /\/(dist|build)\//,
];

/**
 * 스택 트레이스에서 우리 코드의 첫 프레임을 찾아 위치 문자열로 만듭니다.
 * @param {string} stack 스택 트레이스 원문
 * @returns {string} "경로:함수명" 형태, 못 찾으면 'unknown'
 */
function extractAppFrame(stack) {
  const lines = String(stack ?? '').split('\n');

  for (const line of lines) {
    if (!line.includes(' at ')) continue;
    if (VENDOR_PATTERNS.some((p) => p.test(line))) continue;

    // "    at functionName (/path/to/file.js:12:34)" 또는 "    at /path/file.js:12:34"
    const withFn = line.match(/at\s+([^\s(]+)\s+\(([^)]+)\)/);
    const withoutFn = line.match(/at\s+([^\s(]+)$/);

    const rawLocation = withFn?.[2] ?? withoutFn?.[1];
    if (!rawLocation) continue;

    // 줄:칸 번호는 제거합니다.
    // 포함하면 위쪽에 코드 한 줄만 추가해도 다른 에러로 잡히기 때문입니다.
    const file = rawLocation.replace(/:\d+:\d+$/, '').replace(/^.*?\/(src|lib|app)\//, '$1/');
    const fn = withFn?.[1] ?? '';

    return fn ? `${file}:${fn}` : file;
  }

  return 'unknown';
}

/**
 * 메시지에서 매번 달라지는 값을 플레이스홀더로 바꿉니다.
 * "User 12345 not found" 와 "User 67890 not found" 가 같은 지문이 되도록 합니다.
 * @param {string} message 에러 메시지 원문
 * @returns {string} 정규화된 메시지
 */
function normalizeMessage(message) {
  return String(message ?? '')
    // UUID
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    // 이메일
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, '<email>')
    // 16진수 해시 (커밋 SHA, ObjectId 등)
    .replace(/\b[0-9a-f]{7,}\b/gi, '<hash>')
    // 따옴표 안의 값 ('user-123' 같은 동적 값)
    .replace(/'[^']*'/g, "'<str>'")
    .replace(/"[^"]*"/g, '"<str>"')
    // 숫자 (음수·소수 포함)
    .replace(/-?\d+\.?\d*/g, '<num>')
    // 한국어 조사는 앞 글자의 받침 유무에 따라 달라집니다.
    // "5가 아니라"와 "17이 아니라"처럼 값만 바뀌어도 조사가 변하므로,
    // 치환된 플레이스홀더 뒤의 조사를 하나로 통일합니다.
    // (\b는 한글을 단어 경계로 보지 않으므로 뒤에 공백/문장부호/끝이 오는 경우로 판정)
    .replace(/(<(?:num|str|uuid|email|hash)>)(으로|이|가|은|는|을|를|와|과|로)(?=\s|$|[.,!?)])/g, '$1')
    // 연속 공백 정리
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * 에러로부터 지문을 만듭니다.
 * @param {object} error 에러 정보 { name, message, stack }
 * @returns {string} 16자리 지문 (같은 원인이면 항상 같은 값)
 */
export function makeFingerprint(error) {
  const parts = [
    error?.name ?? 'Error',
    extractAppFrame(error?.stack),
    normalizeMessage(error?.message),
  ];

  const hash = crypto.createHash('sha256').update(parts.join('|')).digest('hex');
  return hash.slice(0, 16);
}

/**
 * 지문이 어떤 재료로 만들어졌는지 보여줍니다 (디버깅·검증용).
 * @param {object} error 에러 정보
 * @returns {object} 지문과 그 재료
 */
export function explainFingerprint(error) {
  return {
    fingerprint: makeFingerprint(error),
    type: error?.name ?? 'Error',
    frame: extractAppFrame(error?.stack),
    normalizedMessage: normalizeMessage(error?.message),
  };
}
