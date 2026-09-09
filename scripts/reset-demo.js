// 데모를 다시 실행할 수 있도록 이전 실행의 흔적을 정리합니다.
//
// 네 가지를 되돌립니다.
//   1. draft PR 닫기      — 반복 실행하면 계속 쌓입니다
//   2. fix/* 브랜치 삭제  — 실행마다 새로 만들어집니다
//   3. 처리 이력 삭제     — 남아 있으면 재발로 감지되어 실행 자체가 건너뛰어집니다
//   4. 코드를 버그 상태로 — 고쳐진 상태면 재현이 안 되어 데모가 성립하지 않습니다
//
// 실행: npm run reset:demo
//       npm run reset:demo -- --keep-bug       (코드는 그대로, 나머지만 정리)
//       npm run reset:demo -- --keep-history   (이력은 남기고 나머지만 정리)
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(__dirname, '..', 'sample-repo');
const keepBug = process.argv.includes('--keep-bug');
const keepHistory = process.argv.includes('--keep-history');

// sample-repo가 준비되지 않았으면 안내 후 종료
if (!fs.existsSync(path.join(repoDir, '.git'))) {
  console.error('❌ sample-repo가 git 저장소가 아닙니다. README 6번을 먼저 진행하세요.');
  process.exit(1);
}

/**
 * 대상 레포에서 명령을 실행하고 stdout을 문자열로 돌려줍니다.
 * @param {string} cmd 실행할 명령
 * @param {string[]} args 인자 배열
 * @param {boolean} allowFail true면 실패해도 예외를 던지지 않음
 * @returns {string} 명령의 표준 출력 (실패 시 빈 문자열)
 */
function run(cmd, args, allowFail = false) {
  try {
    return execFileSync(cmd, args, {
      cwd: repoDir,
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: process.env.GITHUB_TOKEN ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    if (allowFail) return '';
    throw new Error(`${cmd} ${args.join(' ')} 실패: ${err.stderr?.trim() || err.message}`);
  }
}

// ── 1. 이전 실행이 만든 draft PR 닫기 ────────────────────────────────
if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPO) {
  const raw = run('gh', ['pr', 'list', '--state', 'open', '--json', 'number,headRefName'], true);
  const prs = raw ? JSON.parse(raw).filter((pr) => pr.headRefName.startsWith('fix/')) : [];

  if (prs.length === 0) {
    console.log('· 닫을 PR 없음');
  } else {
    for (const pr of prs) {
      run('gh', ['pr', 'close', String(pr.number)], true);
      console.log(`· PR #${pr.number} 닫음 (${pr.headRefName})`);
    }
  }
} else {
  console.log('· GITHUB_TOKEN/GITHUB_REPO 미설정 → PR 정리 건너뜀');
}

// ── 2. 원격 fix/* 브랜치 삭제 ────────────────────────────────────────
const remoteBranches = run('git', ['branch', '-r', '--list', 'origin/fix/*'], true)
  .split('\n')
  .map((line) => line.trim().replace(/^origin\//, ''))
  .filter(Boolean);

for (const branch of remoteBranches) {
  run('git', ['push', 'origin', '--delete', branch], true);
  console.log(`· 원격 브랜치 삭제: ${branch}`);
}
if (remoteBranches.length === 0) console.log('· 삭제할 원격 브랜치 없음');

// ── 3. 워킹 트리 정리 후 로컬 fix/* 브랜치 삭제 ──────────────────────
// 에이전트가 커밋하지 못하고 끝나면 수정이 워킹 트리에 남고, 새로 만든
// 테스트 파일도 그대로 남습니다. 이걸 치우지 않으면 다음 실행에서
// 에이전트가 "이미 고쳐진 코드 + 정체불명의 파일"을 만나 검수가 실패합니다.
run('git', ['reset', '--hard', 'HEAD'], true); // 추적 중인 파일의 미커밋 수정 되돌리기
run('git', ['clean', '-fd'], true); // 추적되지 않는 신규 파일/디렉터리 삭제
run('git', ['checkout', 'main']);

const localBranches = run('git', ['branch', '--list', 'fix/*'], true)
  .split('\n')
  .map((line) => line.replace(/^\*?\s*/, '').trim())
  .filter(Boolean);

for (const branch of localBranches) {
  run('git', ['branch', '-D', branch], true);
  console.log(`· 로컬 브랜치 삭제: ${branch}`);
}
if (localBranches.length === 0) console.log('· 삭제할 로컬 브랜치 없음');

run('git', ['remote', 'prune', 'origin'], true);

// ── 4. 처리 이력 삭제 ────────────────────────────────────────────────
// 이력이 남아 있으면 같은 에러가 재발로 감지되어 에이전트가 실행되지 않습니다.
// (13-4 재발 처리) 데모를 다시 돌리려면 이 기록도 지워야 합니다.
if (process.env.DATABASE_URL && !keepHistory) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000 });
  try {
    const { rowCount } = await pool.query('DELETE FROM fix_runs');
    console.log(`· 처리 이력 삭제: ${rowCount}건`);
  } catch (err) {
    console.log(`· 처리 이력 삭제 건너뜀 (${err.message})`);
  } finally {
    await pool.end().catch(() => {});
  }
} else if (keepHistory) {
  console.log('· 처리 이력 유지 (--keep-history)');
}

// ── 5. 코드를 버그 상태로 되돌리기 ───────────────────────────────────
if (keepBug) {
  console.log('\n✅ 브랜치/PR/이력 정리 완료 (--keep-bug: 코드는 그대로 둠)');
  process.exit(0);
}

// 데모용 버그들. 에이전트가 고치고 나면 이 상태로 되돌려야 다시 실행할 수 있습니다.
const BUGS = [
  {
    file: 'src/calculator.js',
    name: 'add()가 뺄셈을 수행',
    // 이미 버그 상태인지 판별
    isBuggy: (s) => /function add\([^)]*\)\s*\{[^}]*return\s+a\s*-\s*b/s.test(s),
    // 고쳐진 코드를 버그 상태로 되돌림 (add() 안의 `a + b` 만)
    revert: (s) => s.replace(
      /(function add\([^)]*\)\s*\{[\s\S]*?return\s+a\s*)\+(\s*b)/,
      '$1-$2',
    ),
  },
  {
    file: 'src/order-repository.js',
    name: 'calculateOrderTotal이 환불을 차감하지 않음',
    isBuggy: (s) => /SUM\(amount\)/.test(s),
    // CASE WHEN ... END 로 고쳐진 것을 단순 SUM으로 되돌림
    revert: (s) => s.replace(
      /SUM\(CASE WHEN kind = 'refund' THEN -amount ELSE amount END\)/,
      'SUM(amount)',
    ),
  },
];

const reverted = [];
const alreadyBuggy = [];

for (const bug of BUGS) {
  const filePath = path.join(repoDir, bug.file);
  if (!fs.existsSync(filePath)) continue;

  const source = fs.readFileSync(filePath, 'utf8');

  if (bug.isBuggy(source)) {
    alreadyBuggy.push(bug.name);
    continue;
  }

  const patched = bug.revert(source);
  if (patched === source) {
    console.error(`⚠️  ${bug.file}: 되돌릴 패턴을 찾지 못했습니다. 직접 확인해주세요.`);
    continue;
  }

  fs.writeFileSync(filePath, patched);
  reverted.push(bug.name);
}

if (reverted.length > 0) {
  run('git', ['commit', '-am', 'chore: 데모용 버그 재현']);
  run('git', ['push', 'origin', 'main'], true);
  console.log('\n✅ 정리 완료 — 버그를 다시 심었습니다.');
  reverted.forEach((n) => console.log(`   · ${n}`));
} else {
  console.log('\n✅ 정리 완료 (버그가 이미 재현 상태입니다)');
}
alreadyBuggy.forEach((n) => console.log(`   · ${n} — 그대로`));
console.log('\n   이제 npm run simulate-error 로 데모를 다시 실행할 수 있습니다.');
