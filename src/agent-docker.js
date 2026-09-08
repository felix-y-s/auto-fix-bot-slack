// runFixAgent를 격리된 컨테이너 안에서 실행합니다.
// src/agent.js와 인터페이스가 같으므로 오케스트레이터에서 그대로 바꿔 끼울 수 있습니다.
//
// 요청마다 `docker run --rm` 으로 컨테이너를 새로 띄우고 끝나면 버립니다.
// 상시 컨테이너에 exec 하지 않는 이유:
//   - 매번 깨끗한 상태에서 시작 (이전 실행의 잔재가 섞이지 않음)
//   - 에러가 동시에 와도 컨테이너가 각각 떠서 서로 간섭하지 않음
import { spawn } from 'node:child_process';
import path from 'node:path';

const IMAGE = process.env.AGENT_IMAGE || 'autofix-agent:latest';
// 컨테이너가 무한정 도는 것을 막습니다 (분 단위).
const TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MIN || 10) * 60_000;

// 대상 레포가 DB를 쓰는 경우, 컨테이너가 일회용 테스트 DB를 만들 관리자 주소.
// 비워두면 테스트 DB 없이 동작합니다(지금의 calculator 같은 순수 로직 레포).
const TEST_DB_ADMIN_URL = process.env.TEST_DB_ADMIN_URL;
// 컨테이너에서 postgres 컨테이너에 닿으려면 같은 네트워크에 있어야 합니다.
const TEST_DB_NETWORK = process.env.TEST_DB_NETWORK;

/**
 * 에이전트를 컨테이너에서 실행하고 결과를 돌려줍니다.
 * src/agent.js의 runFixAgent와 동일한 시그니처입니다.
 * @param {object} payload 에러 정보 (fingerprint, name, message, stack, path)
 * @param {(phase: string, detail?: string) => void} onPhase 단계 전환 콜백
 * @returns {Promise<object>} 에이전트 실행 결과
 */
export async function runFixAgentInDocker(payload, onPhase = () => {}) {
  const args = buildDockerArgs(payload);

  return new Promise((resolve, reject) => {
    const proc = spawn('docker', args);

    let result = null;
    let errorInfo = null;
    let stdoutTail = '';
    let stderrTail = '';

    // 컨테이너가 응답하지 않으면 강제 종료합니다.
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`에이전트 컨테이너가 ${TIMEOUT_MS / 60_000}분을 초과해 강제 종료되었습니다.`));
    }, TIMEOUT_MS);

    // entrypoint가 찍는 [PHASE]/[RESULT]/[ERROR] 줄을 실시간으로 파싱합니다.
    let buffer = '';
    proc.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? ''; // 마지막 조각은 다음 chunk와 이어붙입니다

      for (const line of lines) {
        stdoutTail = `${stdoutTail}${line}\n`.slice(-2000);
        const parsed = parseLine(line);
        if (!parsed) continue;

        if (parsed.tag === 'PHASE') onPhase(parsed.data.phase, parsed.data.detail);
        if (parsed.tag === 'RESULT') result = parsed.data;
        if (parsed.tag === 'ERROR') errorInfo = parsed.data;
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`docker 실행 실패: ${err.message} (Docker가 실행 중인지 확인하세요)`));
    });

    proc.on('close', (code) => {
      clearTimeout(timer);

      if (result) return resolve(result);
      if (errorInfo) return reject(new Error(errorInfo.message));

      // RESULT도 ERROR도 없이 끝난 경우 — 원인 파악을 돕도록 출력을 함께 실어 보냅니다.
      reject(new Error(
        `에이전트 컨테이너가 결과 없이 종료되었습니다 (exit ${code})\n` +
        `stderr: ${stderrTail.trim() || '(없음)'}\n` +
        `stdout: ${stdoutTail.trim() || '(없음)'}`,
      ));
    });
  });
}

/**
 * docker run 인자를 만듭니다. CLONE / MOUNT 모드가 여기서 갈립니다.
 * @param {object} payload 컨테이너에 전달할 에러 페이로드
 * @returns {string[]} docker 명령 인자 배열
 */
function buildDockerArgs(payload) {
  const args = [
    'run', '--rm', '-i',
    // 자원 상한 — 폭주해도 호스트를 마비시키지 않도록
    '--memory', process.env.AGENT_MEMORY || '2g',
    '--cpus', process.env.AGENT_CPUS || '2',
  ];

  // 인증 정보만 주입합니다. .env 전체를 넘기지 않는 이유는
  // Slack 토큰 등 에이전트가 알 필요 없는 값까지 노출되기 때문입니다.
  for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'GITHUB_REPO']) {
    if (process.env[key]) args.push('-e', `${key}=${process.env[key]}`);
  }
  // agent.js는 GITHUB_TOKEN을, git/gh는 GH_TOKEN을 읽으므로 둘 다 넣어줍니다.
  if (process.env.GITHUB_TOKEN) {
    args.push('-e', `GITHUB_TOKEN=${process.env.GITHUB_TOKEN}`);
    args.push('-e', `GH_TOKEN=${process.env.GITHUB_TOKEN}`);
  }

  // ── 테스트 DB (대상 레포가 DB를 쓰는 경우) ─────────────────────────
  // 오케스트레이터의 이력 DB(DATABASE_URL)와는 다른 값입니다.
  // 컨테이너는 이 주소로 자기만의 일회용 DB를 만들어 쓰고 끝나면 지웁니다.
  if (TEST_DB_ADMIN_URL) {
    args.push('-e', `TEST_DB_ADMIN_URL=${TEST_DB_ADMIN_URL}`);
    // 컨테이너에서 호스트의 postgres에 닿으려면 같은 네트워크에 붙어야 합니다.
    if (TEST_DB_NETWORK) args.push('--network', TEST_DB_NETWORK);
  }

  // ── 모드 분기 ───────────────────────────────────────────────────────
  if (process.env.AGENT_MOUNT_LOCAL === '1') {
    // [MOUNT] 호스트 sample-repo를 /work에 연결합니다.
    // 개발 중 빠른 반복용이며, 에이전트가 호스트 파일을 직접 수정합니다.
    const localRepo = path.resolve(process.env.TARGET_REPO_DIR || './sample-repo');
    args.push('-v', `${localRepo}:/work`);
  }
  // [CLONE] 마운트하지 않으면 /work가 비어 있고, entrypoint가 GITHUB_REPO를 clone합니다.
  // ────────────────────────────────────────────────────────────────────

  args.push(IMAGE, JSON.stringify(payload));
  return args;
}

/**
 * `[TAG] {json}` 형태의 한 줄을 파싱합니다.
 * @param {string} line stdout 한 줄
 * @returns {{tag: string, data: object}|null} 파싱 결과, 형식이 다르면 null
 */
function parseLine(line) {
  const match = line.match(/^\[(PHASE|RESULT|ERROR)\]\s+(\{.*\})$/);
  if (!match) return null;
  try {
    return { tag: match[1], data: JSON.parse(match[2]) };
  } catch {
    return null;
  }
}
