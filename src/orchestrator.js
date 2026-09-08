import 'dotenv/config';
import pkg from '@slack/bolt';
import { runFixAgent } from './agent.js';
import { runFixAgentInDocker } from './agent-docker.js';
import {
  initStore, closeStore, acquireLock, releaseLock,
  recordStart, recordFinish, findPreviousRuns,
} from './store.js';

const { App } = pkg;

// ── 에이전트 실행 방식 ────────────────────────────────────────────────
// AGENT_RUNTIME=docker : 격리된 컨테이너에서 실행 (운영 구조)
// AGENT_RUNTIME=local  : 이 프로세스 안에서 바로 실행 (기본값, 데모 간편 실행)
const USE_DOCKER = process.env.AGENT_RUNTIME === 'docker';
const runAgent = USE_DOCKER ? runFixAgentInDocker : runFixAgent;

const requiredEnv = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'SLACK_ERROR_CHANNEL'];
for (const key of requiredEnv) {
  if (!process.env[key]) {
    console.error(`❌ .env 의 ${key} 를 먼저 채워주세요.`);
    process.exit(1);
  }
}

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const ERROR_CHANNEL = process.env.SLACK_ERROR_CHANNEL;
// 중복 실행 방지와 처리 이력은 src/store.js가 담당합니다.
// (redis/postgres가 없으면 메모리 기반으로 자동 전환)

/**
 * Slack 메시지 이벤트에서 에러 페이로드(JSON)를 추출합니다.
 * Incoming Webhook이 blocks로 보내면 최상위 text에는 요약만 담기고
 * JSON 코드블록은 blocks 안에만 들어오므로, 양쪽을 모두 확인합니다.
 * @param {object} event Slack message 이벤트
 * @returns {object|null} 파싱된 페이로드, 실패 시 null
 */
function parseErrorPayload(event) {
  // 검사 대상: 최상위 text + 모든 block의 텍스트(section.text, section.fields)
  const candidates = [event?.text];

  for (const block of event?.blocks ?? []) {
    if (block?.text?.text) candidates.push(block.text.text);
    for (const field of block?.fields ?? []) {
      if (field?.text) candidates.push(field.text);
    }
  }

  // ```{...}``` 코드블록에서 JSON을 추출 (먼저 성공하는 것을 사용)
  for (const candidate of candidates) {
    const match = candidate?.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (!match) continue;
    try {
      return JSON.parse(match[1]);
    } catch {
      // 코드블록이지만 JSON이 아닌 경우 → 다음 후보로
    }
  }

  return null;
}

const PHASE_LABEL = {
  analyze: '🔍 1/4 원인 분석 시작',
  branch: '🌿 브랜치 생성',
  fix: '🛠 2/4 코드 수정 시작',
  test: '🧪 3/4 테스트 실행',
  pr: '📤 4/4 PR 생성 시도',
  done: '✅ 처리 완료',
};

app.event('message', async ({ event, client }) => {
  // Incoming Webhook으로 온 메시지는 subtype이 'bot_message'로 들어옵니다.
  if (event.channel !== ERROR_CHANNEL) return;
  if (event.subtype !== 'bot_message' && !event.bot_id) return;

  const payload = parseErrorPayload(event);
  if (!payload?.fingerprint) {
    // 조용히 넘어가면 원인 파악이 어려우므로 이유를 남깁니다.
    console.log(
      payload
        ? '⏭  JSON은 파싱했지만 fingerprint가 없어 건너뜁니다.'
        : '⏭  에러 JSON 코드블록을 찾지 못해 건너뜁니다.',
    );
    return;
  }

  // 같은 에러가 이미 처리 중이면 건너뜁니다.
  // redis가 있으면 프로세스를 여러 개 띄워도 하나만 통과합니다.
  if (!(await acquireLock(payload.fingerprint))) {
    console.log(`이미 처리 중인 에러입니다: ${payload.fingerprint}`);
    return;
  }

  const thread_ts = event.ts;
  const notify = (text) =>
    client.chat.postMessage({ channel: event.channel, thread_ts, text });

  console.log(`\n▶️  새 에러 처리 시작: ${payload.fingerprint}`);

  // 같은 에러를 전에도 고친 적이 있다면 알려줍니다 (재발 감지).
  const previous = await findPreviousRuns(payload.fingerprint);
  if (previous.length > 0) {
    const last = previous[0];
    const when = new Date(last.started_at).toLocaleString('ko-KR');
    console.log(`↩️  재발: ${previous.length}번째 발생 (직전 ${when}, ${last.status})`);
    await notify(
      `↩️ 이 에러는 전에도 처리한 적이 있습니다 (${previous.length}회) — ` +
      `직전: ${when}, 결과: ${last.status}${last.pr_url ? `, ${last.pr_url}` : ''}`,
    ).catch(() => {});
  }

  const runId = await recordStart(payload, {
    slackChannel: event.channel,
    slackTs: thread_ts,
    runtime: USE_DOCKER ? 'docker' : 'local',
  });

  try {
    const result = await runAgent(payload, (phase, detail) => {
      const label = PHASE_LABEL[phase] ?? phase;
      notify(detail ? `${label} — ${detail}` : label).catch((e) =>
        console.error('Slack 알림 실패:', e.message),
      );
    });

    const lines = [
      `✅ 처리 완료 — 브랜치 \`${result.branch}\``,
      result.testsPassed ? '테스트: 통과 ✅' : '테스트: 결과 불확실 — 세션 로그 확인 필요 ⚠️',
      result.prUrl
        ? `PR: ${result.prUrl}`
        : `PR: 생성 안 됨 — ${result.prSkipReason}`,
    ];

    // Slack에는 PR 실패 사유만 요약해 보내므로,
    // 콘솔에는 모든 도구 실패를 남겨 디버깅을 돕습니다.
    if (result.toolFailures?.length) {
      console.log(`⚠️  도구 실패 ${result.toolFailures.length}건:`);
      for (const f of result.toolFailures) {
        console.log(`   - ${f.tool} ${f.command}: ${f.error.slice(0, 200)}`);
      }
    }
    await notify(lines.join('\n'));
    await recordFinish(runId, result, 'succeeded');
    console.log(`✅ 완료: ${payload.fingerprint}`);
  } catch (err) {
    console.error(err);
    await notify(`❌ 처리 중 오류 발생: ${err.message} — 사람 확인 필요`);
    await recordFinish(runId, null, 'failed');
  } finally {
    // 실패했더라도 락은 반드시 풀어야 재시도가 가능합니다.
    await releaseLock(payload.fingerprint);
  }
});

// 저장소를 먼저 연결한 뒤 Slack 연결을 시작합니다.
const store = await initStore();

await app.start();
console.log('⚡️ 오케스트레이터가 실행 중입니다. Slack #에러채널에 새 에러가 올라오길 기다립니다...');
console.log(`   감시 채널: ${ERROR_CHANNEL}`);
// 어느 방식으로 도는지 명시 — 컨테이너 모드는 레포 전달 방식까지 표시합니다.
console.log(
  USE_DOCKER
    ? `   실행 방식: 🐳 docker (${process.env.AGENT_MOUNT_LOCAL === '1' ? 'MOUNT: 로컬 sample-repo' : 'CLONE: 원격 레포'})`
    : '   실행 방식: 🖥  local (이 프로세스 안에서 직접 실행)',
);
console.log(
  `   중복 방지: ${store.redis ? '🔴 redis' : '메모리 (이 프로세스 한정)'}` +
  ` | 처리 이력: ${store.postgres ? '🐘 postgres' : '기록 안 함'}`,
);
if (!store.redis || !store.postgres) {
  console.log('   ℹ️  인프라를 쓰려면 npm run infra:up 후 .env의 REDIS_URL / DATABASE_URL을 채우세요.');
}

// Ctrl+C로 종료할 때 연결을 정리합니다.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await closeStore();
    process.exit(0);
  });
}
