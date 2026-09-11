import 'dotenv/config';
import pkg from '@slack/bolt';
import { runFixAgent } from './agent.js';
import { runFixAgentInDocker } from './agent-docker.js';
import {
  initStore, closeStore, acquireLock, releaseLock,
  recordStart, recordFinish, findPreviousRuns, getCostSummary,
} from './store.js';

const { App } = pkg;

// ════════════════════════════════════════════════════════════════════
// 설정
// ════════════════════════════════════════════════════════════════════

// ── 에이전트 실행 방식 ────────────────────────────────────────────────
// AGENT_RUNTIME=docker : 격리된 컨테이너에서 실행 (운영 구조)
// AGENT_RUNTIME=local  : 이 프로세스 안에서 바로 실행 (기본값, 데모 간편 실행)
const USE_DOCKER = process.env.AGENT_RUNTIME === 'docker';
const runAgent = USE_DOCKER ? runFixAgentInDocker : runFixAgent;

// 이미 성공적으로 처리한 에러도 다시 돌리고 싶을 때 사용합니다.
// (수정이 근본 원인을 못 잡아 같은 에러가 계속 나는 경우)
const FORCE_RETRY = process.env.FORCE_RETRY === '1';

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

// 처리 단계는 reproduce → fix → review → pr 네 개입니다 (agent.js).
// 앞의 준비 단계(clone/install/testdb/prepare)는 docker 모드에서만 나오고
// 실행 조건에 따라 개수가 달라지므로 번호를 붙이지 않습니다 (entrypoint.js).
const PHASE_LABEL = {
  // 준비 (docker 모드 전용)
  clone: '📥 레포 받는 중',
  install: '📦 의존성 설치',
  testdb: '🗄 테스트 DB 준비',
  prepare: '📂 레포 준비',
  // 처리
  reproduce: '🧪 1/4 재현 테스트 작성',
  fix: '🛠 2/4 코드 수정',
  review: '🔎 3/4 수정 검수',
  pr: '📤 4/4 PR 생성',
};
// 'done'은 없습니다. 완료는 최종 결과 메시지(브랜치·테스트·PR·사용량)가
// 알리므로, 별도 단계 알림을 보내면 "처리 완료"가 두 번 찍힙니다.

// 사용량을 단계별로 보여줄 때 쓰는 이름입니다.
const STAGE_LABEL = { reproduce: '재현', fix: '수정~PR' };

// ════════════════════════════════════════════════════════════════════
// 유틸리티
// ════════════════════════════════════════════════════════════════════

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

/**
 * 큰 토큰 수를 읽기 쉽게 줄입니다. (152300 → "152K")
 * @param {number} n 토큰 수
 * @returns {string} 축약된 표기
 */
function shortenTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

/**
 * 이번 실행의 사용량과 최근 누적을 Slack용 문자열로 만듭니다.
 *
 * 구독 요금제의 잔여 한도는 SDK로 알 수 없으므로(README 13-5),
 * 평균 비용을 보여줘 다음 실행 여력을 직접 가늠하도록 합니다.
 *
 * @param {object} usage 이번 실행 사용량 (agent.js가 채움)
 * @returns {Promise<string>} 표시할 줄, 사용량이 없으면 빈 문자열
 */
async function formatUsage(usage, byStage) {
  if (!usage?.costUSD) return '';

  // 캐시 읽기(재사용)와 쓰기(새로 만듦)는 가격이 10배 이상 다릅니다.
  // 쓰기가 읽기보다 많으면 캐시가 계속 새로 만들어지고 있다는 뜻이라
  // 비용이 크게 늘어납니다 — 그래서 나눠서 보여줍니다.
  const read = usage.cacheRead ?? 0;
  const write = usage.cacheWrite ?? 0;
  const total = usage.input + usage.output + read + write;

  let line =
    `💰 이번 실행: $${usage.costUSD.toFixed(2)} · 토큰 ${shortenTokens(total)}\n` +
    `   입력 ${shortenTokens(usage.input)} / 출력 ${shortenTokens(usage.output)} · ` +
    `캐시 재사용 ${shortenTokens(read)} / 신규 ${shortenTokens(write)}`;

  // 어느 단계가 비싼지 보여줍니다. 프롬프트를 줄여야 할 곳을 찾는 단서입니다.
  for (const [stage, u] of Object.entries(byStage ?? {})) {
    if (!u?.costUSD) continue;
    const cache = (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    line +=
      `\n   · ${STAGE_LABEL[stage] ?? stage}: $${u.costUSD.toFixed(2)} ` +
      `(출력 ${shortenTokens(u.output)} / 캐시 ${shortenTokens(cache)})`;
  }

  // 서브에이전트가 다른 모델을 쓸 수 있어 실제로 쓰인 것을 모두 적습니다.
  if (usage.models?.length) {
    line += `\n   모델: ${usage.models.join(', ')}`;
  }

  // 캐시를 재사용하지 못하고 계속 새로 만들면 같은 작업이 몇 배 비싸집니다.
  if (write > read && write > 100_000) {
    line += '\n   ⚠️ 캐시 재사용률이 낮습니다 — 비용이 커질 수 있습니다';
  }

  // 이번 실행은 아직 기록 전이므로 직전까지의 누적입니다.
  const summary = await getCostSummary(10).catch(() => null);
  if (summary) {
    line +=
      `\n   최근 ${summary.count}건 누적: $${summary.totalUSD.toFixed(2)} · ` +
      `평균 $${summary.avgUSD.toFixed(2)}`;
  }
  return line;
}

/**
 * result.needsHuman / codeChanged / committed 상태를 Slack에 보여줄
 * 사람이 읽기 좋은 줄 배열로 변환합니다.
 * @param {object} result runAgent()의 반환값
 * @returns {string[]} notify()에 join('\n')해서 넘길 줄 목록
 */
function buildResultLines(result) {
  // 코드로 고칠 문제가 아니라고 판단한 경우가 가장 먼저입니다.
  // 데이터 이상이나 스키마 문제는 자동 수정 대상이 아닙니다.
  if (result.needsHuman) {
    return [
      '🙋 사람 확인이 필요합니다 — 코드 수정으로 해결되지 않는 문제로 판단했습니다.',
      '',
      result.humanReason ?? '(근거 없음)',
    ];
  }

  if (result.codeChanged === false) {
    return [
      `ℹ️ 변경 없음 — ${result.prSkipReason}`,
      '이미 고쳐진 상태이거나, 에러 내용만으로는 수정할 지점을 찾지 못했습니다.',
    ];
  }

  return [
    // 커밋되지 않았다면 수정이 워킹 트리에만 있어 "완료"가 아닙니다.
    result.committed === false
      ? `⚠️ 수정했으나 커밋되지 않음 — 브랜치 \`${result.branch}\``
      : `✅ 처리 완료 — 브랜치 \`${result.branch}\``,
    result.testsPassed
      ? '✅ 테스트: 통과'
      : '⚠️ 테스트: 결과 불확실 — 세션 로그 확인 필요',
    result.prUrl
      ? `PR: ${result.prUrl}`
      : `PR: 생성 안 됨 — ${result.prSkipReason}`,
  ];
}

/**
 * result를 store에 기록할 상태값으로 변환합니다.
 *
 * 결과를 status에 그대로 반영합니다. 전부 'succeeded'로 적으면
 * "사람에게 넘긴 에러"까지 해결된 것으로 기록되어, 다음에 같은 에러가
 * 왔을 때 재발 건너뛰기에 걸려 조용히 무시됩니다.
 *
 * @param {object} result runAgent()의 반환값
 * @returns {'needs_human'|'incomplete'|'succeeded'}
 */
function resolveRunStatus(result) {
  if (result.needsHuman) return 'needs_human';
  if (result.committed === false) return 'incomplete';
  return 'succeeded';
}

// ════════════════════════════════════════════════════════════════════
// Slack 이벤트 핸들러
// ════════════════════════════════════════════════════════════════════

/**
 * 같은 fingerprint의 이전 처리 이력을 확인해 이번 실행을 계속할지 결정합니다.
 * - 직전에 성공(succeeded)했고 FORCE_RETRY가 아니면 건너뜁니다.
 * - 실패/미완료/사람확인 이력이 있으면 참고만 알리고 계속 진행합니다.
 * @param {object} payload 에러 페이로드 (fingerprint 포함)
 * @param {(text: string) => Promise<unknown>} notify Slack 알림 함수
 * @returns {Promise<boolean>} true면 이번 실행을 계속 진행
 */
async function shouldProceedWithRun(payload, notify) {
  // 같은 에러를 이미 성공적으로 고쳤다면 다시 돌리지 않습니다.
  // 이미 수정된 코드를 재분석하는 것은 시간과 토큰만 쓰고,
  // 고칠 것이 없어 커밋도 PR도 만들어지지 않기 때문입니다.
  //
  // 'succeeded'만 건너뜁니다. needs_human(사람에게 넘김) / incomplete(커밋 안 됨) /
  // failed는 아직 해결되지 않은 상태이므로 다시 시도해야 합니다.
  const previous = await findPreviousRuns(payload.fingerprint);
  const lastRun = previous[0];

  if (lastRun?.status === 'succeeded' && !FORCE_RETRY) {
    const when = new Date(lastRun.started_at).toLocaleString('ko-KR');
    console.log(`⏭  이미 처리된 에러라 건너뜁니다: ${payload.fingerprint} (직전 ${when})`);
    await notify(
      `↩️ 이미 처리된 에러입니다 (${previous.length + 1}번째 발생)\n` +
      `직전 처리: ${when} · 브랜치 \`${lastRun.branch ?? '-'}\`` +
      (lastRun.pr_url ? `\nPR: ${lastRun.pr_url}` : '') +
      '\n\n같은 에러가 계속 난다면 이전 수정이 근본 원인을 잡지 못했을 수 있습니다. ' +
      '다시 시도하려면 `FORCE_RETRY=1`로 오케스트레이터를 실행하세요.',
    ).catch(() => {});
    return false;
  }

  // 이전에 실패한 이력이 있으면 참고 정보로만 알립니다 (진행은 계속).
  if (lastRun) {
    const when = new Date(lastRun.started_at).toLocaleString('ko-KR');
    console.log(`↩️  재시도: ${previous.length + 1}번째 발생 (직전 ${when}, ${lastRun.status})`);
    await notify(
      `↩️ 이 에러는 전에도 시도한 적이 있습니다 (직전: ${when}, 결과: ${lastRun.status}) — 다시 처리합니다`,
    ).catch(() => {});
  }

  return true;
}

/**
 * 에이전트를 실행하고 결과 메시지·사용량·처리 이력을 정리합니다.
 * @param {object} payload 에러 페이로드
 * @param {string} runId store에 기록된 실행 ID
 * @param {(text: string) => Promise<unknown>} notify Slack 알림 함수
 */
async function runAndReport(payload, runId, notify) {
  try {
    const result = await runAgent(payload, (phase, detail) => {
      const label = PHASE_LABEL[phase] ?? phase;
      notify(detail ? `${label} — ${detail}` : label).catch((e) =>
        console.error('Slack 알림 실패:', e.message),
      );
    });

    // Slack에는 PR 실패 사유만 요약해 보내므로,
    // 콘솔에는 모든 도구 실패를 남겨 디버깅을 돕습니다.
    if (result.toolFailures?.length) {
      console.log(`⚠️ 도구 실패 ${result.toolFailures.length}건:`);
      for (const f of result.toolFailures) {
        console.log(`   - ${f.tool} ${f.command}: ${f.error.slice(0, 200)}`);
      }
    }

    // Slack에 보낸 것과 같은 내용을 콘솔에도 남깁니다.
    // Slack에만 보내면 나중에 로그로 원인을 추적할 수 없습니다
    // (특히 needsHuman 사유는 여기 말고는 남는 곳이 없습니다).
    const lines = buildResultLines(result);
    console.log(lines.join('\n'));
    await notify(lines.join('\n'));

    // 사용량은 별도 메시지로 보냅니다. 결과 설명이 길어지면(사람 확인이
    // 필요한 경우가 특히 그렇습니다) 끝에 붙은 비용이 묻히기 때문입니다.
    // 어느 결과든 보냅니다 — 중간에 멈췄어도 토큰은 이미 썼습니다.
    const usageLine = await formatUsage(result.usage, result.usageByStage);
    if (usageLine) {
      console.log(usageLine);
      await notify(usageLine).catch(() => {});
    }

    const status = resolveRunStatus(result);
    await recordFinish(runId, result, status);
    console.log(`✅ 완료: ${payload.fingerprint} (${status})`);
  } catch (err) {
    // 메시지를 먼저 한 줄로 찍습니다. 스택만 찍으면 긴 출력에 묻혀
    // 실제 사유(세션 한도, 인증 만료 등)를 놓치기 쉽습니다.
    console.error(`❌ 처리 실패: ${payload.fingerprint} — ${err.message}`);
    console.error(err);
    await notify(`❌ 처리 중 오류 발생: ${err.message} — 사람 확인 필요`);
    await recordFinish(runId, null, 'failed');
  }
}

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

  // Slack API에서 ts는 각 메시지를 식별하는 고유 값
  const thread_ts = event.ts;
  const notify = (markdown_text) =>
    client.chat.postMessage({
      channel: event.channel,
      thread_ts,
      markdown_text,
    });

  console.log(`\n▶️  새 에러 처리 시작: ${payload.fingerprint}`);

  try {
    if (!(await shouldProceedWithRun(payload, notify))) return;

    const runId = await recordStart(payload, {
      slackChannel: event.channel,
      slackTs: thread_ts,
      runtime: USE_DOCKER ? 'docker' : 'local',
    });

    await runAndReport(payload, runId, notify);
  } finally {
    // 실패했더라도 락은 반드시 풀어야 재시도가 가능합니다.
    await releaseLock(payload.fingerprint);
  }
});

// ════════════════════════════════════════════════════════════════════
// 부트스트랩
// ════════════════════════════════════════════════════════════════════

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
  `   중복 방지: ${store.redis ? '🟢 redis' : '메모리 (이 프로세스 한정)'}` +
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
