// 실제로는 NestJS의 전역 ExceptionFilter가 이 역할을 합니다.
// 데모에서는 이 스크립트가 "운영 서버에서 5xx 에러가 발생했다"를 흉내내어
// Slack Incoming Webhook으로 구조화된 에러 정보를 보냅니다.
//
// 실행: npm run simulate-error
import 'dotenv/config';

const webhook = process.env.SLACK_ERROR_WEBHOOK;
if (!webhook) {
  console.error('❌ .env 의 SLACK_ERROR_WEBHOOK 을 먼저 채워주세요.');
  process.exit(1);
}

const payload = {
  fingerprint: `calc-add-bug-${Date.now().toString(36)}`,
  name: 'AssertionError',
  message: 'add(2, 3) 의 결과가 5가 아니라 -1 입니다',
  stack:
    'AssertionError: expected -1 to equal 5\n' +
    '    at Object.<anonymous> (sample-repo/test/calculator.test.js:4:20)\n' +
    '    at add (sample-repo/src/calculator.js:3:10)',
  path: 'POST /api/orders/total',
  release: 'local-demo',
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

console.log('✅ Slack #에러채널로 가짜 운영 에러를 전송했습니다.');
console.log('   fingerprint:', payload.fingerprint);
console.log('   orchestrator.js 가 실행 중이라면 잠시 후 자동으로 분석을 시작합니다.');
