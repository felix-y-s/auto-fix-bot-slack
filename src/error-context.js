// 에러 발생 시점의 DB 데이터를 페이로드에 담기 위한 도구입니다.
//
// 왜 필요한가:
//   "A=1일 때 B>2여야 하는데 B=2인 레코드가 있다" 같은 에러는 코드만 봐서는
//   재현되지 않습니다. 빈 DB에서 테스트를 돌리면 통과해버리므로, 에이전트가
//   "고쳤다"고 판단하고 PR을 올리지만 실제로는 아무것도 해결되지 않습니다.
//   그 시점의 데이터를 함께 넘겨야 재현 테스트를 쓸 수 있습니다.
//
// 주의: 운영 데이터에는 개인정보가 섞여 있습니다.
//   Slack 메시지와 LLM 프롬프트 양쪽에 그대로 흘러가므로
//   반드시 buildErrorContext()를 거쳐야 합니다.

// 값을 통째로 가려야 하는 필드 (부분 노출도 위험한 것들)
const SECRET_FIELDS = [
  'password', 'passwd', 'secret', 'token', 'apikey', 'api_key',
  'authorization', 'cookie', 'session', 'card', 'cardnumber', 'card_number',
  'cvv', 'cvc', 'ssn', 'resident', 'account', 'accountnumber',
];

// 일부만 남겨 식별은 어렵되 형태는 보이게 할 필드
const PII_FIELDS = [
  'email', 'phone', 'mobile', 'tel', 'name', 'username', 'nickname',
  'address', 'addr', 'zipcode', 'birth', 'birthday',
];

/**
 * 필드명이 목록에 해당하는지 봅니다 (대소문자·구분자 무시).
 * @param {string} key 필드명
 * @param {string[]} list 비교할 목록
 * @returns {boolean} 해당 여부
 */
function matches(key, list) {
  const normalized = String(key).toLowerCase().replace(/[_-]/g, '');
  return list.some((candidate) => normalized.includes(candidate.replace(/[_-]/g, '')));
}

/**
 * 값을 종류에 맞게 가립니다.
 * @param {*} value 원본 값
 * @returns {*} 마스킹된 값
 */
function maskValue(value) {
  if (value == null) return value;

  const str = String(value);
  // 이메일은 도메인만 남겨 어떤 종류인지는 알 수 있게 합니다.
  if (str.includes('@')) {
    const [, domain] = str.split('@');
    return `<email@${domain ?? 'masked'}>`;
  }
  // 짧은 값은 통째로, 긴 값은 앞 2자만 남깁니다.
  if (str.length <= 4) return '<masked>';
  return `${str.slice(0, 2)}${'*'.repeat(Math.min(str.length - 2, 8))}`;
}

/**
 * 객체/배열을 재귀적으로 훑으며 민감한 필드를 가립니다.
 * depth는 재귀용 내부 인자이므로 외부에서는 buildErrorContext를 씁니다.
 * @param {*} data 마스킹할 데이터
 * @param {number} depth 현재 깊이 (내부용)
 * @returns {*} 마스킹된 사본
 */
function maskContext(data, depth = 0) {
  // 지나치게 깊은 구조는 잘라냅니다 (순환 참조·거대 객체 방어)
  if (depth > 5) return '<truncated>';
  if (data == null || typeof data !== 'object') return data;

  if (Array.isArray(data)) {
    // 행이 많으면 앞부분만 남깁니다. 전부 보내도 판단에 도움이 되지 않습니다.
    const limited = data.slice(0, 20);
    const masked = limited.map((item) => maskContext(item, depth + 1));
    if (data.length > limited.length) {
      masked.push(`<${data.length - limited.length}건 생략>`);
    }
    return masked;
  }

  const result = {};
  for (const [key, value] of Object.entries(data)) {
    if (matches(key, SECRET_FIELDS)) {
      result[key] = '<redacted>';
    } else if (matches(key, PII_FIELDS)) {
      result[key] = maskValue(value);
    } else if (typeof value === 'object') {
      result[key] = maskContext(value, depth + 1);
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * 에러 페이로드에 담을 컨텍스트를 만듭니다.
 *
 * ⚠️ 컨텍스트는 "찾아내는" 것이 아니라 "받는" 것입니다.
 * ExceptionFilter는 어떤 데이터가 문제인지 알 수 없습니다.
 * 대신 **에러를 던지는 코드가 그 순간 손에 쥔 값**을 담아 보냅니다.
 *
 * 던지는 쪽:
 *   if (order.status === 'paid' && payments.length === 0) {
 *     throw new InvariantViolationError('결제 완료인데 결제 내역이 없습니다', {
 *       context: { order, payments },
 *     });
 *   }
 *
 * 받는 쪽 (NestJS ExceptionFilter):
 *   catch(exception, host) {
 *     const payload = {
 *       fingerprint: makeFingerprint(exception),
 *       name: exception.name,
 *       message: exception.message,
 *       stack: exception.stack,
 *       path: `${req.method} ${req.url}`,
 *       // 던지는 쪽이 담아줬을 때만 실립니다.
 *       ...(exception.context && { context: buildErrorContext(exception.context) }),
 *     };
 *     sendToSlack(payload);
 *   }
 *
 * TypeError 같은 일반 에러에는 context가 없습니다. 그 경우 스택 트레이스만으로
 * 판단해야 하며, 데이터에 의존하는 버그라면 재현되지 않는 것이 정상입니다.
 *
 * @param {object} raw 에러 객체가 담아 보낸 원본 데이터
 * @returns {object} 마스킹된 컨텍스트
 */
export function buildErrorContext(raw) {
  // maskContext의 depth는 재귀용 인자라 외부에 노출하지 않습니다.
  return maskContext(raw);
}
