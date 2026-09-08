// sample-repo를 독립된 git 저장소로 만들어줍니다.
// 에이전트가 여기서 브랜치를 만들고, 커밋하고, (설정 시) push까지 하게 됩니다.
import { execSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(__dirname, '..', 'sample-repo');

function run(cmd) {
  console.log(`$ ${cmd}`);
  execSync(cmd, { cwd: repoDir, stdio: 'inherit' });
}

if (fs.existsSync(path.join(repoDir, '.git'))) {
  console.log('이미 git 저장소입니다. 건너뜁니다.');
  process.exit(0);
}

run('git init -b main');
run('git add .');
run('git -c user.email="demo@example.com" -c user.name="Demo Bot" commit -m "chore: initial toy repo with an intentional bug"');
run('npm install');

console.log('\n✅ sample-repo 준비 완료 (git 저장소 + jest 설치됨)');
console.log('   버그: sample-repo/src/calculator.js 의 add() 함수');
