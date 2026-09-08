# 데모: Slack 에러 알림 → Claude Agent SDK 자동 분석·수정·테스트

운영 서버에서 에러가 나면 Slack으로 알림이 가고, 그 메시지를 받은 봇이
**Claude Agent SDK로 실제 코드를 분석 → 수정 → 테스트 → (선택) PR 생성**까지
사람 개입 없이 수행하는 최소 동작 데모입니다.

> 데모 단순화를 위해 Docker 격리 없이 **로컬 프로세스 안에서** 에이전트가 직접
> `sample-repo/`를 고칩니다. 운영에 적용할 때는 이 부분만 컨테이너/클라우드 환경
> 실행으로 바꾸면 됩니다 (대화에서 설명한 구조 참고).

## 1. 무엇이 들어있나

```
demo-auto-fix-slack/
├── sample-repo/          버그가 있는 대상 토이 레포 (git 저장소로 초기화됨)
│   ├── src/calculator.js     ← 버그: add()가 뺄셈을 함
│   └── test/calculator.test.js
├── scripts/
│   ├── init-sample-repo.js       sample-repo를 git 저장소로 초기화 + npm install
│   ├── simulate-error.js         "운영 서버 에러 발생"을 흉내내어 Slack에 전송
│   └── run-agent-standalone.js   Slack 없이 에이전트만 단독 테스트
├── src/
│   ├── agent.js           Claude Agent SDK 실행 (분석·수정·테스트·커밋·PR)
│   └── orchestrator.js    Slack 이벤트 수신 + 단계별 알림 (Slack Bolt)
└── .env.example
```

## 2. 준비물

- Node.js 18 이상
- Slack 워크스페이스 관리자 권한 (앱 하나 새로 만들 것)
- 아래 둘 중 하나
  - Claude Pro/Max 구독 → `claude setup-token` (Claude Code CLI 설치 필요)
  - Anthropic API 키 (종량제)
- (선택) GitHub 저장소 + Personal Access Token + `gh` CLI — PR 자동 생성까지 보고
  싶을 때만 (설정 방법은 7번 섹션)

## 3. 설치

```bash
npm install
cp .env.example .env
```

## 4. Slack 앱 만들기 (최초 1회)

1. https://api.slack.com/apps → **Create New App** → **Blank app**
   (예전 UI의 "From scratch"가 "Blank app"으로 이름이 바뀌었습니다)
2. **Socket Mode** 켜기 (Settings → Socket Mode → Enable)
   - "Generate an app-level token" 창이 뜨면 Token Name은 아무거나(예: `socket-mode`),
     **Add Scope → `connections:write`** 를 반드시 추가해야 Generate가 활성화됩니다
   - 생성된 `xapp-` 토큰을 `.env`의 `SLACK_APP_TOKEN`에 붙여넣기
     (토큰 전체 값은 이 화면에서만 보이니 바로 복사하세요)
3. **OAuth & Permissions** → Bot Token Scopes에 아래 추가 후 워크스페이스에 설치
   - `chat:write`
   - `channels:history`
   - `channels:read`
   - 설치 후 나오는 `xoxb-` 토큰을 `SLACK_BOT_TOKEN`에 입력
4. **Event Subscriptions** 켜고 Subscribe to bot events에 `message.channels` 추가
5. Slack에서 테스트용 채널(예: `#prod-errors-demo`)을 만들고 `/invite @앱이름`
6. 그 채널 우클릭 → "채널 세부 정보 보기" → 맨 아래 채널 ID를 `SLACK_ERROR_CHANNEL`에 입력
7. 같은 채널에 **Incoming Webhook**도 하나 추가(Features → Incoming Webhooks) →
   URL을 `SLACK_ERROR_WEBHOOK`에 입력 (에러 시뮬레이터가 이걸로 메시지를 보냅니다)

## 5. Claude 인증 채우기

**구독 계정을 쓸 경우**
```bash
npm install -g @anthropic-ai/claude-code   # 아직 없다면
claude setup-token
```
출력된 `sk-ant-oat01-...` 값을 `.env`의 `CLAUDE_CODE_OAUTH_TOKEN`에 입력합니다.

**API 키를 쓸 경우**: `.env`의 `ANTHROPIC_API_KEY`만 채우면 됩니다.
(`CLAUDE_CODE_OAUTH_TOKEN`이 채워져 있으면 그쪽이 우선 적용되니 하나만 채우세요.)

## 6. 대상 레포(sample-repo) 준비

에이전트가 실제로 고칠 대상 레포입니다. **이 저장소에는 포함되어 있지 않으므로**
별도로 받아와야 합니다 (자체 git 이력을 가진 독립 저장소이기 때문입니다).

```bash
git clone https://github.com/felix-y-s/autofix-demo.git sample-repo
npm run setup:sample-repo   # jest 설치 (이미 git 저장소면 init은 건너뜁니다)
```

> 자신의 저장소로 PR을 받고 싶다면, 위 저장소를 fork 한 뒤 fork한 주소로 clone하고
> `.env`의 `GITHUB_REPO`를 그에 맞게 바꾸세요.

버그는 `sample-repo/src/calculator.js`의 `add()` 함수에 있습니다 (덧셈이 뺄셈으로
구현되어 있습니다).

## 7. (선택) GitHub PR 자동 생성 설정

**이 섹션은 건너뛰어도 됩니다.** `GITHUB_TOKEN`과 `GITHUB_REPO`가 둘 다 채워져
있을 때만 에이전트가 push + PR 생성까지 진행하고, 하나라도 비어 있으면 로컬
브랜치에 커밋만 하고 끝냅니다 (데모 확인에는 이걸로 충분합니다).

### 7-1. `gh` CLI 설치

PR 생성은 `gh pr create` 명령으로 이루어지므로 `gh`가 설치되어 있어야 합니다.

```bash
brew install gh        # macOS
gh --version           # 설치 확인
```

> `gh`가 없으면 PR 단계에서만 실패하고, 코드 수정과 테스트는 정상 동작합니다.

### 7-2. GitHub 저장소 준비 (`GITHUB_REPO`)

PR을 받을 원격 저장소가 필요합니다. 이미 있다면 그걸 쓰고, 없다면 GitHub에서
빈 저장소를 하나 만드세요 (README 없이 비어 있어도 됩니다).

`.env`에는 `소유자/저장소이름` 형식으로 입력합니다.

```bash
GITHUB_REPO=felix-y-s/autofix-demo
```

그리고 `sample-repo`에 이 저장소를 원격으로 연결하고 기본 브랜치를 한 번 올려둡니다.

```bash
cd sample-repo
git remote add origin https://github.com/<소유자>/<저장소>.git
git push -u origin main
cd ..
```

> 이미 다른 이름(예: `autofix-demo`)으로 remote를 추가했다면 그대로 두어도 되지만,
> 에이전트가 `origin`을 기본으로 가정하므로 `git remote rename autofix-demo origin`
> 으로 이름을 맞춰두는 편이 안전합니다.
> 현재 연결 상태는 `git -C sample-repo remote -v`로 확인할 수 있습니다.

### 7-3. Personal Access Token 발급 (`GITHUB_TOKEN`)

**Fine-grained token (권장)**

1. https://github.com/settings/personal-access-tokens/new 접속
2. **Token name**: 아무거나 (예: `autofix-demo`)
3. **Expiration**: 데모용이면 30일 정도로 짧게
4. **Repository access** → *Only select repositories* → 위에서 만든 저장소 선택
5. **Repository permissions** 에서 아래 두 개만 `Read and write`로 변경
   - `Contents` — 브랜치 push에 필요
   - `Pull requests` — PR 생성에 필요
6. **Generate token** → `github_pat_...` 값 복사

**Classic token을 쓸 경우**: https://github.com/settings/tokens/new 에서
`repo` 스코프 하나만 체크하면 됩니다 (`ghp_...` 형식).

복사한 값을 `.env`에 붙여넣습니다. 토큰은 생성 직후 한 번만 보이니 바로 복사하세요.

```bash
GITHUB_TOKEN=github_pat_...
```

`src/agent.js`가 이 값을 `GH_TOKEN` 환경변수로 에이전트에 넘겨주므로,
별도로 `gh auth login`을 할 필요는 없습니다.

### 7-4. 확인

```bash
GH_TOKEN=$(grep '^GITHUB_TOKEN=' .env | cut -d= -f2-) gh auth status
```

`Logged in to github.com` 이 뜨면 정상입니다.

## 8. 실행

**터미널 A — 오케스트레이터를 항상 켜둡니다**
```bash
npm run orchestrator
```
`⚡️ 오케스트레이터가 실행 중입니다...` 가 뜨면 준비 완료입니다.

**터미널 B — 운영 에러 발생을 흉내냅니다**
```bash
npm run simulate-error
```

Slack 채널에 에러 메시지가 올라오고, 몇 초 뒤 같은 스레드에
`🔍 1/4 원인 분석 시작` → `🛠 2/4 코드 수정 시작` → `🧪 3/4 테스트 실행` →
`✅ 처리 완료`가 순서대로 달립니다. 이 시점에 `sample-repo`를 열어보면
`add()` 버그가 실제로 고쳐져 있고, `git log`에 새 커밋이 생겨 있습니다.

```bash
cd sample-repo
git log --oneline
git diff main fix/... # 브랜치명은 Slack 알림에 찍힌 이름 참고
```

## 9. Slack 없이 빠르게 확인하고 싶다면

```bash
node scripts/run-agent-standalone.js
```
콘솔에 단계별 로그가 그대로 찍히고, 끝나면 `sample-repo`가 똑같이 수정됩니다.
Claude 인증만 맞으면 되므로, Slack 앱 설정 전에 이걸로 먼저 동작을 확인해도 좋습니다.

## 10. PR 자동 생성까지 보고 싶다면

[7번 섹션](#7-선택-github-pr-자동-생성-설정)의 설정(`gh` 설치 + `GITHUB_TOKEN` +
`GITHUB_REPO` + `origin` 연결)을 마친 뒤 다시 `npm run simulate-error`를 실행하면,
이번엔 브랜치가 push되고 draft PR 링크가 Slack 스레드에 올라옵니다.

값이 비어 있으면 자동으로 "로컬 커밋까지만" 모드로 동작하니, GitHub 없이도
전체 흐름(분석→수정→테스트→커밋→Slack 알림)은 그대로 체험할 수 있습니다.

PR이 안 만들어지면 **Slack 메시지에 실패한 명령과 에러 원문이 함께 표시됩니다.**
자주 나오는 경우는 해결 방법까지 한 줄로 덧붙습니다.

```
PR: 생성 안 됨 — `gh pr create --draft --title ...` 실패
```pull request create failed: GraphQL: Resource not accessible by
personal access token (createPullRequest)```
→ 토큰 권한 부족입니다. Fine-grained token의 `Pull requests`를 `Read and write`로 바꾸세요.
```

| 에러 원문에 포함된 문구 | 원인 | 해결 |
|------|------|------|
| `GITHUB_TOKEN, GITHUB_REPO 미설정` | 환경변수가 빔 | `.env` 채우고 오케스트레이터 재시작 |
| `Resource not accessible` | 토큰 권한 부족 | `Pull requests`를 `Read and write`로 |
| `command not found` | `gh` CLI 미설치 | `brew install gh` |
| `No commits between` | 변경사항 없음 / 중복 PR | 11번으로 되돌린 뒤 재시도 |
| `Authentication failed`, `403` | 토큰 만료·오타 | `GITHUB_TOKEN` 값 확인 |

> `.env`를 수정했다면 오케스트레이터(`npm run orchestrator`)를 껐다 켜야 반영됩니다.
> 도구 실패는 Slack뿐 아니라 오케스트레이터 콘솔에도 전부 기록됩니다.

## 11. 데모를 다시 실행하고 싶다면

에이전트는 실행할 때마다 `fix/<fingerprint>` 브랜치를 새로 만들기 때문에,
반복 실행하면 브랜치와 draft PR이 계속 쌓입니다. 아래 한 줄로 정리됩니다.

```bash
npm run reset:demo
```

하는 일:

1. 이전 실행이 만든 `fix/*` draft PR을 모두 닫습니다
2. 원격·로컬의 `fix/*` 브랜치를 삭제하고 `main`으로 돌아옵니다
3. `add()`를 다시 버그 상태(`a - b`)로 되돌리고 커밋·push합니다

브랜치만 지우고 코드는 그대로 두려면:

```bash
npm run reset:demo -- --keep-bug
```

> `GITHUB_TOKEN`/`GITHUB_REPO`가 비어 있으면 PR 정리는 건너뛰고 로컬 브랜치만
> 정리합니다. 이미 버그 상태라면 코드는 손대지 않습니다.

## 12. 컨테이너에서 격리 실행하기

기본값은 오케스트레이터 프로세스 안에서 에이전트를 바로 실행합니다(`local`).
`AGENT_RUNTIME=docker`로 켜면 요청마다 컨테이너를 새로 띄워 격리된 환경에서
실행합니다. 운영에 가까운 구조입니다.

### 12-1. 이미지 빌드 (최초 1회)

```bash
npm run docker:build
```

요청마다 새로 뜨는 것은 **컨테이너**이고, 그 재료가 되는 **이미지**는 미리 한 번
만들어두면 계속 재사용됩니다. 이미지 안에는 node·git·gh·의존성·`agent.js`가 들어갑니다.

이미지에 들어가는 것이 바뀌면 다시 빌드하세요.

| 다시 빌드 필요 | 불필요 |
|---|---|
| `src/agent.js` | `src/orchestrator.js` |
| `docker/entrypoint.js` | `src/agent-docker.js` |
| `package.json` 의존성 | `.env` 값 (실행 시 주입) |
| `docker/Dockerfile` | |

### 12-2. 실행

```bash
AGENT_RUNTIME=docker npm run orchestrator
```

시작 로그에 실행 방식이 표시됩니다.

```
   실행 방식: 🐳 docker (CLONE: 원격 레포)
```

### 12-3. 레포를 가져오는 두 가지 모드

| 모드 | 켜는 법 | 동작 | 용도 |
|------|---------|------|------|
| **CLONE** | 기본값 | 컨테이너가 `GITHUB_REPO`를 clone + `npm install` | 운영과 동일. 매번 깨끗한 상태 |
| **MOUNT** | `AGENT_MOUNT_LOCAL=1` | 로컬 `sample-repo`를 `/work`에 마운트 | 개발 중 빠른 반복 |

```bash
# 로컬 sample-repo를 그대로 고치게 하려면 (clone·install 생략되어 빠름)
AGENT_RUNTIME=docker AGENT_MOUNT_LOCAL=1 npm run orchestrator
```

> MOUNT 모드는 에이전트가 **호스트 파일을 직접 수정**하므로 격리 효과가 줄어듭니다.
> 동작을 눈으로 확인할 때만 쓰고, 평소에는 CLONE을 권합니다.

### 12-4. 조정 가능한 값

| 환경변수 | 기본값 | 설명 |
|----------|--------|------|
| `AGENT_IMAGE` | `autofix-agent:latest` | 사용할 이미지 |
| `AGENT_TIMEOUT_MIN` | `10` | 이 시간을 넘기면 컨테이너 강제 종료 |
| `AGENT_MEMORY` | `2g` | 메모리 상한 |
| `AGENT_CPUS` | `2` | CPU 상한 |

### 12-5. local과 docker의 차이

| | `local` (기본) | `docker` |
|---|---|---|
| 격리 | 없음 — 오케스트레이터와 같은 프로세스 | 컨테이너 |
| 인증 | 호스트 git 설정(keychain 등) 사용 가능 | `.env`의 `GITHUB_TOKEN`만 사용 |
| 속도 | 빠름 | CLONE 시 clone+install 시간 추가 |
| 동시 처리 | 한 프로세스 | 컨테이너가 각각 뜸 |

> **주의**: `local` 모드는 macOS keychain에 저장된 자격증명으로 push가 될 수 있어,
> 토큰 권한이 부족해도 성공하는 것처럼 보입니다. `docker` 모드에는 keychain이 없으므로
> `.env`의 토큰에 `Contents`와 `Pull requests` 쓰기 권한이 반드시 있어야 합니다(7-3 참고).

## 13. 상태 저장소 붙이기 (redis + postgres)

기본 상태에서는 중복 실행 방지가 **메모리에만** 있습니다. 오케스트레이터를
재시작하면 사라지고, 프로세스를 여러 개 띄우면 같은 에러를 중복 처리합니다.
실제 운영에서는 이 상태를 외부로 빼야 합니다.

### 13-1. 왜 에이전트 컨테이너에 넣지 않는가

```
┌─────────────────────────────────────────────────────────┐
│ orchestrator (호스트)                                    │
│   ├─→ redis      중복 실행 방지 락                       │
│   └─→ postgres   처리 이력                               │
│                                                         │
│ agent 컨테이너 (요청마다 생성 후 삭제)                    │
│   → 둘 중 어느 것에도 접근하지 않음                       │
└─────────────────────────────────────────────────────────┘
```

역할이 다릅니다. **오케스트레이터는 상태를 기억해야 하고**(무엇을 처리했는지),
**에이전트는 코드만 고치고 사라집니다**. 에이전트가 도는 곳에서는 LLM이 생성한
명령이 실행되므로, 그쪽에서 닿을 수 있는 것을 최대한 줄이는 편이 안전합니다.

### 13-2. 실행

```bash
npm run infra:up      # postgres + redis 기동 (내리기: npm run infra:down)
```

`.env`에 주소를 채웁니다.

```bash
REDIS_URL=redis://localhost:56379
DATABASE_URL=postgres://autofix:autofix@localhost:55432/autofix
```

> 포트가 55432/56379인 이유는 표준 포트(5432/6379)가 다른 프로젝트와 겹칠 수
> 있기 때문입니다. 겹치지 않는다면 `docker-compose.yml`에서 바꿔도 됩니다.

오케스트레이터를 켜면 연결 상태가 표시됩니다.

```
중복 방지: 🔴 redis | 처리 이력: 🐘 postgres
```

**둘 다 없어도 데모는 그대로 동작합니다.** 연결에 실패하면 자동으로 메모리
기반으로 넘어가므로, `.env`를 비워두고 써도 됩니다.

### 13-3. redis가 하는 일 — 중복 실행 방지

같은 에러가 짧은 시간에 여러 번 올라와도 한 번만 처리해야 합니다.
`SET NX`로 락을 걸어 **동시에 요청이 와도 하나만 통과**합니다.

락에는 TTL(기본 900초)이 걸려 있어, 처리 도중 오케스트레이터가 죽어도
그 시간이 지나면 자동으로 풀립니다. 락이 영원히 남아 재시도를 막는 상황을
피하기 위한 것입니다.

### 13-4. postgres가 하는 일 — 처리 이력

`fix_runs` 테이블에 언제·무엇을·어떻게 고쳤는지 남깁니다.

```bash
npm run history
```

```
📊 처리 이력 요약
   전체 12건 · 성공 11 · 실패 1
   PR 생성 9건 · 평균 소요 47.3초

최근 실행
✅ 09-08 14:22   52.1s  docker 테스트✓  fix/calc-add-bug-mts   felix-y-s/autofix-demo/pull/7
```

이력이 쌓이면 **재발 처리**가 가능해집니다. 이미 성공적으로 고친 에러가 다시
오면 에이전트를 돌리지 않고 이전 결과를 알려줍니다.

```
↩️ 이미 처리된 에러입니다 (2번째 발생)
직전 처리: 2026-09-08 14:22 · 브랜치 `fix/d4812a5d0a48-x7k2p`
PR: https://github.com/felix-y-s/autofix-demo/pull/7

같은 에러가 계속 난다면 이전 수정이 근본 원인을 잡지 못했을 수 있습니다.
다시 시도하려면 FORCE_RETRY=1로 오케스트레이터를 실행하세요.
```

이미 수정된 코드를 재분석하는 것은 시간과 토큰만 쓰고, 고칠 것이 없어 커밋도
PR도 만들어지지 않기 때문입니다.

| 직전 처리 결과 | 동작 |
|---|---|
| `succeeded` | 건너뜀 (위 메시지만 발송) |
| `failed` | 다시 시도 — 이전 시도 정보를 함께 알림 |
| 이력 없음 | 정상 처리 |

```bash
# 이미 처리된 에러도 강제로 다시 돌리기
FORCE_RETRY=1 npm run orchestrator
```

### 13-5. fingerprint를 어떻게 만드는가

중복 방지와 재발 감지는 모두 `fingerprint`를 기준으로 동작합니다. 따라서
**같은 원인의 에러는 항상 같은 값**이 나와야 합니다. 실행 시각이나 요청 ID를
섞으면 매번 달라져서 두 기능이 모두 무력해집니다.

[`src/fingerprint.js`](src/fingerprint.js)가 세 가지를 재료로 씁니다.

```
지문 = sha256(에러 타입 | 우리 코드의 스택 프레임 | 정규화된 메시지)
```

| 재료 | 이유 | 주의점 |
|------|------|--------|
| 에러 타입 | 같은 줄에서도 다른 에러가 날 수 있음 | — |
| 스택 프레임 | 어디서 터졌는지가 핵심 | `node_modules` 제외, **줄 번호 제거** |
| 정규화된 메시지 | 같은 버그를 하나로 묶기 위해 | 숫자·UUID·이메일을 플레이스홀더로 |

줄 번호를 빼는 이유는, 포함하면 위쪽에 코드 한 줄만 추가해도 다른 에러로
잡히기 때문입니다. 메시지 정규화는 이런 식입니다.

```
"add(2, 3) 의 결과가 5가 아니라 -1"    ┐
"add(10, 7) 의 결과가 17이 아니라 3"   ┴→ 같은 지문
```

> 한국어는 숫자 뒤 조사가 받침에 따라 `이/가`로 바뀌므로, 플레이스홀더 뒤의
> 조사도 함께 제거합니다. 영어 메시지라면 이 처리가 필요 없습니다.

실제 서버에서는 전역 ExceptionFilter가 에러를 잡는 자리에서 같은 함수를 부르면
됩니다. 이 데모에서는 [`scripts/simulate-error.js`](scripts/simulate-error.js)가
그 역할을 합니다.

```javascript
import { makeFingerprint } from './fingerprint.js';

// NestJS ExceptionFilter 예시
catch(exception, host) {
  const payload = {
    fingerprint: makeFingerprint(exception),   // ← 여기
    name: exception.name,
    message: exception.message,
    stack: exception.stack,
    path: `${req.method} ${req.url}`,
  };
  sendToSlack(payload);
}
```

## 14. 대상 레포가 DB를 쓰는 경우

13번이 **오케스트레이터의** 상태를 다뤘다면, 이번엔 **대상 레포의** 테스트가
DB를 필요로 하는 경우입니다. 둘은 목적도 대상도 다릅니다.

| | 13번 (오케스트레이터 상태) | 14번 (대상 레포 테스트) |
|---|---|---|
| 누가 쓰나 | 오케스트레이터 | 에이전트 컨테이너 |
| 환경변수 | `DATABASE_URL` | `TEST_DB_ADMIN_URL` |
| 수명 | 계속 유지 | 실행마다 생성 → 삭제 |
| 목적 | 처리 이력·중복 방지 | `npm test` 실행 |

### 14-1. 왜 컨테이너마다 DB를 새로 만드는가

에이전트가 도는 컨테이너에 운영 DB를 물려주면 안 됩니다. 거기서 실행되는 것은
LLM이 만들어낸 코드이고, 테스트가 `TRUNCATE`나 `DROP TABLE`을 호출할 수도
있습니다. 그렇다고 공용 테스트 DB를 쓰면 에러 두 건이 동시에 처리될 때 서로의
데이터를 지웁니다.

그래서 **실행마다 별도 DB를 만들고 끝나면 지웁니다.**

```
에러 A 도착 → 컨테이너 A → test_a1b2c3_x9k2  ─┐
에러 B 도착 → 컨테이너 B → test_d4e5f6_p3m7  ─┴→ 같은 postgres, 다른 DB
                                                  (끝나면 각자 삭제)
```

### 14-2. 설정

```bash
# .env — 컨테이너가 이 주소로 자기 DB를 만듭니다
TEST_DB_ADMIN_URL=postgres://autofix:autofix@postgres:5432/postgres
TEST_DB_NETWORK=demo-auto-fix-slack_default
```

> 주소가 `localhost:55432`가 아니라 `postgres:5432`인 점에 주의하세요.
> 컨테이너 안에서 `localhost`는 자기 자신을 가리키므로, 같은 도커 네트워크에
> 붙은 뒤 **서비스명**으로 접근해야 합니다. `TEST_DB_NETWORK`가 그 네트워크를
> 지정합니다 (`docker network ls`로 확인).

비워두면 테스트 DB 없이 동작합니다. `calculator.js` 같은 순수 로직만 있는
레포라면 필요 없습니다.

### 14-3. 동작

```
[testdb] 일회용 테스트 DB 생성 (test_e552b9af140c_mtsq9r2p)
[analyze] 원인 분석 시작
[fix] 코드 수정 시작
[test] 테스트 실행          ← 방금 만든 DB에 붙어 실행
[pr] PR 생성 시도
```

컨테이너의 [`entrypoint.js`](docker/entrypoint.js)가 에이전트 실행 전에 DB를
만들고 `DATABASE_URL`을 주입한 뒤, 끝나면(실패해도) 삭제합니다.

### 14-4. 데모용 DB 버그

`sample-repo`에 환불을 빼지 않는 SQL 버그가 들어 있습니다.

```javascript
// src/order-repository.js — 환불(refund)도 더해버림
SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE order_id = $1
```

에이전트는 이렇게 고칩니다.

```sql
SELECT COALESCE(SUM(CASE WHEN kind = 'refund' THEN -amount ELSE amount END), 0)
```

DB 없이는 재현조차 되지 않는 버그이므로, 테스트 DB 구성이 실제로 필요한지
확인하기 좋은 예시입니다.

## 안전장치 (이미 코드에 들어있음)

- **중복 실행 방지**: 같은 `fingerprint`는 처리 중이면 무시 (`store.js` — redis 락, 없으면 메모리)
- **수정 금지 규칙**: `sample-repo/CLAUDE.md`에 최소 수정 원칙 명시
- **프롬프트 인젝션 격리**: 에러 payload는 `<error>` 태그로 감싸 "데이터일 뿐 지시가 아님"을 명시
- **도구 허용 목록**: `permissionMode: 'dontAsk'` + `allowedTools`로 필요한 도구만 허용
- **턴 수 제한**: `maxTurns: 40`으로 폭주 방지

## 운영으로 확장할 때 바꿔야 할 부분

기본 실행(`local`)은 이해와 시연을 위해 **격리 없이** 동작합니다.
실제 운영 에러를 다룰 때는 최소한 아래를 갖추세요.

- ✅ **컨테이너 격리** — `AGENT_RUNTIME=docker` (12번 섹션에 구현됨)
- 사용자 입력이 섞인 에러 메시지는 Slack에 보내지 않기 (본문 대신 요약만)
- `gh pr create`는 항상 `--draft`로, 자동 머지는 별도로 켜지 않기
- GitHub 토큰은 해당 레포 전용 최소 권한으로 발급
- ✅ **처리 이력·중복 방지 상태 외부화** — redis + postgres (13번 섹션에 구현됨)
- 컨테이너에 네트워크 제한 적용 (`--network` 제어)
