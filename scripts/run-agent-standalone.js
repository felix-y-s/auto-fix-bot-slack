// Slack 연동 없이, 에이전트 로직만 단독으로 확인하고 싶을 때 사용합니다.
// 실행: node scripts/run-agent-standalone.js
import 'dotenv/config';
import { runFixAgent } from '../src/agent.js';

const payload = {
  fingerprint: `standalone-${Date.now().toString(36)}`,
  name: 'AssertionError',
  message: 'add(2, 3) 의 결과가 5가 아니라 -1 입니다',
  stack:
    'AssertionError: expected -1 to equal 5\n' +
    '    at Object.<anonymous> (sample-repo/test/calculator.test.js:4:20)\n' +
    '    at add (sample-repo/src/calculator.js:3:10)',
  path: 'POST /api/orders/total',
};

console.log('▶️  에이전트를 단독으로 실행합니다 (Slack 알림 없음)\n');

const result = await runFixAgent(payload, (phase, detail) => {
  console.log(`  [${phase}] ${detail ?? ''}`);
});

console.log('\n─────────────────────────────');
console.log('결과:', JSON.stringify(result, null, 2));
