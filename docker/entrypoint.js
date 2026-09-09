// 컨테이너 안에서 에이전트를 실행하는 진입점입니다.
// 오케스트레이터와 프로세스가 분리되어 있으므로, 함수 반환값 대신
// stdout에 한 줄짜리 JSON을 찍어 진행 상황과 결과를 전달합니다.
//
//   [PHASE]  {"phase":"fix","detail":"코드 수정 시작"}
//   [RESULT] {"branch":"fix/...","testsPassed":true,...}
//   [ERROR]  {"message":"..."}
//
// ┌─ 대상 레포를 가져오는 두 가지 모드 ────────────────────────────────┐
// │ CLONE  : /work 가 비어 있음  → GITHUB_REPO 를 clone + npm install  │
// │          운영과 동일한 구조. 매번 깨끗한 상태에서 시작합니다.       │
// │ MOUNT  : /work 에 .git 이 있음 → 호스트 sample-repo 를 그대로 사용  │
// │          개발 중 빠른 반복용. 호스트 파일이 직접 수정됩니다.        │
// └────────────────────────────────────────────────────────────────────┘
// 모드는 오케스트레이터가 -v 마운트 여부로 결정하며, 여기서는 /work 상태만 보고 판별합니다.
//
// 실행: node entrypoint.js '<에러 페이로드 JSON>'
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import pg from 'pg';

const WORK_DIR = '/work';

// 컨테이너 안에서 레포는 항상 /work 입니다.
// agent.js는 import되는 순간 TARGET_REPO_DIR을 읽어 경로를 고정하므로,
// 반드시 그 전에 설정해야 합니다. (그래서 static import를 쓸 수 없습니다)
process.env.TARGET_REPO_DIR = WORK_DIR;
const { runFixAgent } = await import('./agent.js');

/**
 * 오케스트레이터가 파싱할 수 있도록 한 줄 JSON으로 출력합니다.
 * @param {string} tag 줄 앞에 붙일 태그 (PHASE | RESULT | ERROR)
 * @param {object} data 직렬화할 데이터
 */
function emit(tag, data) {
  process.stdout.write(`[${tag}] ${JSON.stringify(data)}\n`);
}

// ── 에러 페이로드 파싱 ────────────────────────────────────────────────
const rawPayload = process.argv[2];
if (!rawPayload) {
  emit('ERROR', { message: '에러 페이로드 인자가 없습니다.' });
  process.exit(1);
}

let payload;
try {
  payload = JSON.parse(rawPayload);
} catch (err) {
  emit('ERROR', { message: `페이로드 JSON 파싱 실패: ${err.message}` });
  process.exit(1);
}

// ── 대상 레포 준비 (모드 분기 지점) ───────────────────────────────────
const isMountMode = fs.existsSync(`${WORK_DIR}/.git`);

if (isMountMode) {
  // [MOUNT] 호스트 레포가 이미 마운트되어 있으므로 clone도 install도 불필요합니다.
  emit('PHASE', { phase: 'prepare', detail: '마운트된 레포 사용 (clone 생략)' });
} else {
  // [CLONE] 빈 /work 에 원격 레포를 받아옵니다.
  const repo = process.env.GITHUB_REPO;
  if (!repo) {
    emit('ERROR', { message: '/work 에 레포가 없고 GITHUB_REPO도 비어 있어 clone할 수 없습니다.' });
    process.exit(1);
  }

  emit('PHASE', { phase: 'clone', detail: `${repo} 받는 중` });
  try {
    // 토큰을 URL에 넣지 않고 credential helper로 넘겨 프로세스 목록 노출을 피합니다.
    execFileSync('git', [
      '-c', 'credential.helper=!f() { echo "username=x-access-token"; echo "password=$GH_TOKEN"; }; f',
      'clone', '--quiet', `https://github.com/${repo}.git`, WORK_DIR,
    ], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  } catch (err) {
    emit('ERROR', { message: `clone 실패: ${err.stderr?.trim() || err.message}` });
    process.exit(1);
  }

  // [CLONE 전용] 테스트를 돌리려면 의존성을 새로 설치해야 합니다.
  emit('PHASE', { phase: 'install', detail: '의존성 설치 중' });
  try {
    execFileSync('npm', ['install', '--silent', '--no-audit', '--no-fund'], {
      cwd: WORK_DIR, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8',
    });
  } catch (err) {
    emit('ERROR', { message: `npm install 실패: ${err.stderr?.trim() || err.message}` });
    process.exit(1);
  }
}

// 두 모드 공통: 컨테이너에는 git 전역 설정이 없으므로 커밋 identity를 지정합니다.
execFileSync('git', ['config', 'user.email', 'autofix-bot@example.com'], { cwd: WORK_DIR });
execFileSync('git', ['config', 'user.name', 'AutoFix Bot'], { cwd: WORK_DIR });

// 에이전트가 실행할 git push도 인증이 필요하므로 helper를 레포에 심어둡니다.
// (clone 때 -c 로 준 설정은 clone 결과물에 남지 않습니다)
if (process.env.GH_TOKEN) {
  execFileSync('git', [
    'config', 'credential.helper',
    '!f() { echo "username=x-access-token"; echo "password=$GH_TOKEN"; }; f',
  ], { cwd: WORK_DIR });
}

// ── 테스트 DB 준비 (대상 레포가 DB를 쓰는 경우) ──────────────────────
// TEST_DB_ADMIN_URL이 주어지면 이 실행만을 위한 DB를 새로 만듭니다.
// 컨테이너마다 별도 DB를 쓰므로 동시에 여러 건을 처리해도 데이터가 섞이지 않고,
// 운영 DB에는 접근할 수 없습니다.
let testDbName = null;

if (process.env.TEST_DB_ADMIN_URL) {
  // 이름에 실행 식별자를 넣어 컨테이너 간 충돌을 막습니다.
  testDbName = `test_${payload.fingerprint.slice(0, 12)}_${Date.now().toString(36)}`
    .replace(/[^a-z0-9_]/gi, '_')
    .toLowerCase();

  emit('PHASE', { phase: 'testdb', detail: `일회용 테스트 DB 생성 (${testDbName})` });

  const admin = new pg.Client({ connectionString: process.env.TEST_DB_ADMIN_URL });
  try {
    await admin.connect();
    // 식별자는 파라미터 바인딩이 안 되므로 직접 검증한 이름만 사용합니다.
    await admin.query(`CREATE DATABASE ${testDbName}`);
  } catch (err) {
    emit('ERROR', { message: `테스트 DB 생성 실패: ${err.message}` });
    process.exit(1);
  } finally {
    await admin.end().catch(() => {});
  }

  // 에이전트가 실행할 npm test가 이 DB를 보도록 합니다.
  const url = new URL(process.env.TEST_DB_ADMIN_URL);
  url.pathname = `/${testDbName}`;
  process.env.DATABASE_URL = url.toString();
}

/**
 * 실행이 끝나면 테스트 DB를 지웁니다.
 * 남겨두면 실행할 때마다 DB가 쌓입니다.
 */
async function dropTestDb() {
  if (!testDbName) return;

  const admin = new pg.Client({ connectionString: process.env.TEST_DB_ADMIN_URL });
  try {
    await admin.connect();
    // 남은 연결이 있으면 DROP이 막히므로 먼저 끊습니다.
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`,
      [testDbName],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${testDbName}`);
  } catch {
    // 정리 실패가 본 작업을 망치지 않도록 무시합니다.
  } finally {
    await admin.end().catch(() => {});
  }
}

// ── 에이전트 실행 ─────────────────────────────────────────────────────
try {
  const result = await runFixAgent(payload, (phase, detail) => {
    emit('PHASE', { phase, detail });
  });
  await dropTestDb();
  emit('RESULT', result);
  process.exit(0);
} catch (err) {
  await dropTestDb();
  emit('ERROR', { message: err.message, stack: err.stack });
  process.exit(1);
}
