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
import { runFixAgent } from './agent.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const WORK_DIR = '/work';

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

// ── 에이전트 실행 ─────────────────────────────────────────────────────
try {
  const result = await runFixAgent(payload, (phase, detail) => {
    emit('PHASE', { phase, detail });
  });
  emit('RESULT', result);
  process.exit(0);
} catch (err) {
  emit('ERROR', { message: err.message, stack: err.stack });
  process.exit(1);
}
