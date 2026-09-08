// 데모를 다시 실행할 수 있도록 이전 실행의 흔적을 정리합니다.
// 에이전트는 실행마다 fix/<fingerprint> 브랜치를 새로 만들기 때문에
// 반복 실행하면 브랜치와 draft PR이 계속 쌓입니다.
//
// 실행: npm run reset:demo
//       npm run reset:demo -- --keep-bug   (버그 재주입 없이 브랜치/PR만 정리)
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(__dirname, '..', 'sample-repo');
const keepBug = process.argv.includes('--keep-bug');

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

// ── 3. 로컬 fix/* 브랜치 삭제 ────────────────────────────────────────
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

// ── 4. add() 를 버그 상태로 되돌리기 ─────────────────────────────────
if (keepBug) {
  console.log('\n✅ 브랜치/PR 정리 완료 (--keep-bug: 코드는 그대로 둠)');
  process.exit(0);
}

const calcPath = path.join(repoDir, 'src', 'calculator.js');
const source = fs.readFileSync(calcPath, 'utf8');

// 이미 버그 상태면 건드리지 않습니다.
if (/function add\([^)]*\)\s*\{[^}]*return\s+a\s*-\s*b/s.test(source)) {
  console.log('\n✅ 정리 완료 (add()는 이미 버그 상태입니다)');
  process.exit(0);
}

// add() 함수 안의 `a + b` 만 `a - b` 로 바꿉니다 (divide 등 다른 함수는 건드리지 않음)
const patched = source.replace(
  /(function add\([^)]*\)\s*\{[\s\S]*?return\s+a\s*)\+(\s*b)/,
  '$1-$2',
);

if (patched === source) {
  console.error('\n⚠️  add() 안에서 `a + b` 를 찾지 못했습니다. 직접 수정해주세요.');
  process.exit(1);
}

fs.writeFileSync(calcPath, patched);
run('git', ['commit', '-am', 'chore: 데모용 버그 재현 (add가 뺄셈을 수행)']);
run('git', ['push', 'origin', 'main'], true);

console.log('\n✅ 정리 완료 — add()에 버그를 다시 심었습니다.');
console.log('   이제 npm run simulate-error 로 데모를 다시 실행할 수 있습니다.');
