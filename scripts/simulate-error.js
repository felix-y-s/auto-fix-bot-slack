// 실제로는 NestJS의 전역 ExceptionFilter가 이 역할을 합니다.
// 데모에서는 이 스크립트가 "운영 서버에서 5xx 에러가 발생했다"를 흉내내어
// Slack Incoming Webhook으로 구조화된 에러 정보를 보냅니다.
//
// 실행: npm run simulate-error
import 'dotenv/config';
import { makeFingerprint } from '../src/fingerprint.js';
import { buildErrorContext } from '../src/error-context.js';

const webhook = process.env.SLACK_ERROR_WEBHOOK;
if (!webhook) {
  console.error('❌ .env 의 SLACK_ERROR_WEBHOOK 을 먼저 채워주세요.');
  process.exit(1);
}

// 세 가지 에러 유형을 준비했습니다.
//   npm run simulate-error              → calc  (순수 로직 버그)
//   npm run simulate-error -- sql       → SQL 버그 (DB 필요, 코드로 수정 가능)
//   npm run simulate-error -- data      → 데이터 이상 (코드로 고칠 수 없음)
const SCENARIOS = {
  // 코드만 보면 재현되는 가장 단순한 버그
  calc: {
    error: {
      name: 'AssertionError',
      message: 'add(2, 3) 의 결과가 5가 아니라 -1 입니다',
      stack:
        'AssertionError: expected -1 to equal 5\n' +
        '    at Object.<anonymous> (test/calculator.test.js:4:20)\n' +
        '    at add (src/calculator.js:3:10)',
    },
    path: 'POST /api/orders/total',
  },

  // DB가 있어야 재현되지만, 원인은 쿼리(코드)에 있음
  sql: {
    error: {
      name: 'AssertionError',
      message: '주문 합계가 30000이어야 하는데 70000이 나옵니다 (환불 미반영)',
      stack:
        'AssertionError: expected 70000 to be 30000\n' +
        '    at Object.<anonymous> (test/order-repository.test.js:48:51)\n' +
        '    at calculateOrderTotal (src/order-repository.js:26:20)',
    },
    path: 'GET /api/orders/1/total',
  },

  // 코드는 정상인데 저장된 데이터가 규칙을 위반한 경우.
  // 에이전트가 "사람 확인 필요"로 판단해야 합니다.
  //
  // context가 어디서 오는지 주의해서 보세요. ExceptionFilter가 "무슨 데이터가
  // 필요한지" 알아맞히는 것이 아니라, **에러를 던지는 코드가 그 순간 손에
  // 쥐고 있던 값을 에러 객체에 담아 보내는 것**입니다.
  //
  //   // src/settlement.js 에서 실제로 일어나는 일
  //   if (order.status === 'paid' && payments.length === 0) {
  //     throw new InvariantViolationError('결제 완료인데 결제 내역이 없습니다', {
  //       context: { order, payments },   // ← 검증하다 실패한 그 값
  //     });
  //   }
  //
  // ExceptionFilter는 err.context가 있으면 그대로 싣고, 없으면 생략합니다.
  data: {
    error: {
      name: 'InvariantViolationError',
      message: '결제 완료(paid) 상태인데 결제 내역이 없는 주문이 있습니다',
      stack:
        'InvariantViolationError: 결제 완료(paid) 상태인데 결제 내역이 없는 주문이 있습니다\n' +
        '    at validateOrder (src/settlement.js:32:11)\n' +
        '    at settleOrders (src/settlement.js:61:5)',
    },
    path: 'POST /api/settlement/daily',
    // 위 throw 지점에서 넘어온 값 (err.context)
    rawContext: {
      order: { id: 8842, user_id: 331, status: 'paid', created_at: '2026-09-01T04:12:00Z' },
      payments: [],
      user: { id: 331, name: '홍길동', email: 'hong@example.com', phone: '010-1234-5678' },
    },
  },

  // 컨텍스트가 없는 경우. 기존 코드에서 나는 에러 대부분이 여기 해당합니다.
  // 스택 트레이스만으로 판단해야 하며, 데이터에 의존하는 버그라면
  // 에이전트가 재현하지 못하는 것이 정상입니다.
  bare: {
    error: {
      name: 'TypeError',
      message: "Cannot read properties of undefined (reading 'total')",
      stack:
        "TypeError: Cannot read properties of undefined (reading 'total')\n" +
        '    at calculateOrderTotal (src/order-repository.js:33:24)',
    },
    path: 'GET /api/orders/9912/total',
    // rawContext 없음 — 던지는 쪽이 아무것도 담지 않았습니다.
  },
};

const scenarioName = process.argv[2] ?? 'calc';
const scenario = SCENARIOS[scenarioName];

if (!scenario) {
  console.error(`❌ 알 수 없는 시나리오: ${scenarioName}`);
  console.error(`   사용 가능: ${Object.keys(SCENARIOS).join(', ')}`);
  process.exit(1);
}

const { error } = scenario;

const payload = {
  // 지문은 에러 내용에서 계산합니다. 같은 버그면 몇 번을 실행해도 같은 값이 나오고,
  // 그래야 중복 실행 방지와 재발 감지가 동작합니다.
  // (실제 서버에서는 ExceptionFilter가 이 자리에서 같은 함수를 호출합니다)
  fingerprint: makeFingerprint(error),
  ...error,
  path: scenario.path,
  release: 'local-demo',
  // 개인정보를 가린 뒤 실어 보냅니다. Slack과 LLM 양쪽에 노출되기 때문입니다.
  ...(scenario.rawContext ? { context: buildErrorContext(scenario.rawContext) } : {}),
};

const body = {
  text: `🚨 *${payload.name}* on \`${payload.path}\`\n${payload.message}`,
  blocks: [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text:
          `🚨 *${payload.name}* on \`${payload.path}\`\n${payload.message}\n` +
          '```' +
          JSON.stringify(payload, null, 2) +
          '```',
      },
    },
  ],
};

const res = await fetch(webhook, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

if (!res.ok) {
  console.error(`❌ Slack 전송 실패: ${res.status} ${await res.text()}`);
  process.exit(1);
}

console.log(`✅ Slack #에러채널로 가짜 운영 에러를 전송했습니다. (시나리오: ${scenarioName})`);
console.log('   fingerprint:', payload.fingerprint);
if (payload.context) {
  console.log('   context: 에러 시점의 DB 데이터를 함께 보냈습니다 (개인정보 마스킹됨)');
}
console.log('   orchestrator.js 가 실행 중이라면 잠시 후 자동으로 분석을 시작합니다.');
