import 'dotenv/config';
import pkg from '@slack/bolt';
import { runFixAgent } from './agent.js';
import { runFixAgentInDocker } from './agent-docker.js';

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
const inFlight = new Set(); // fingerprint 기준 중복 실행 방지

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

  if (inFlight.has(payload.fingerprint)) {
    console.log(`이미 처리 중인 에러입니다: ${payload.fingerprint}`);
    return;
  }
  inFlight.add(payload.fingerprint);

  const thread_ts = event.ts;
  const notify = (text) =>
    client.chat.postMessage({ channel: event.channel, thread_ts, text });

  console.log(`\n▶️  새 에러 처리 시작: ${payload.fingerprint}`);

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
    console.log(`✅ 완료: ${payload.fingerprint}`);
  } catch (err) {
    console.error(err);
    await notify(`❌ 처리 중 오류 발생: ${err.message} — 사람 확인 필요`);
  } finally {
    inFlight.delete(payload.fingerprint);
  }
});

app.start().then(() => {
  console.log('⚡️ 오케스트레이터가 실행 중입니다. Slack #에러채널에 새 에러가 올라오길 기다립니다...');
  console.log(`   감시 채널: ${ERROR_CHANNEL}`);
  // 어느 방식으로 도는지 명시 — 컨테이너 모드는 레포 전달 방식까지 표시합니다.
  console.log(
    USE_DOCKER
      ? `   실행 방식: 🐳 docker (${process.env.AGENT_MOUNT_LOCAL === '1' ? 'MOUNT: 로컬 sample-repo' : 'CLONE: 원격 레포'})`
      : '   실행 방식: 🖥  local (이 프로세스 안에서 직접 실행)',
  );
});
