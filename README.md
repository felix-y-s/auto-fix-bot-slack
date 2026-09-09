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
├── src/
│   ├── orchestrator.js    Slack 이벤트 수신 + 단계별 알림 (Slack Bolt)
│   ├── agent.js           에러 분석·재현·수정·검수·PR (Claude Agent SDK)
│   ├── agent-docker.js    같은 에이전트를 격리된 컨테이너에서 실행 (12번)
│   ├── store.js           중복 실행 방지(redis) + 처리 이력(postgres) (13번)
│   ├── fingerprint.js     같은 에러를 같은 값으로 식별 (13-6)
│   └── error-context.js   에러 시점 데이터 마스킹 후 전달 (15번)
├── scripts/
│   ├── init-sample-repo.js       sample-repo를 git 저장소로 초기화 + npm install
│   ├── simulate-error.js         "운영 서버 에러 발생"을 흉내내어 Slack에 전송
│   ├── reset-demo.js             PR·브랜치·이력·코드를 데모 시작 상태로 되돌림 (11번)
│   ├── show-history.js           처리 이력 요약 출력
│   └── run-agent-standalone.js   Slack 없이 에이전트만 단독 테스트 (9번)
├── docker/
│   ├── Dockerfile         에이전트 실행 이미지 (node + git + gh)
│   ├── entrypoint.js      컨테이너 안에서 레포 준비 → 에이전트 실행 → 결과 출력
│   └── initdb/            테스트 DB 초기 스키마 (14번)
├── sample-repo/           버그가 있는 대상 레포 (별도 git 저장소)
│   ├── src/calculator.js         ← 버그: add()가 뺄셈을 함
│   ├── src/order-repository.js   ← 버그: 합계에서 환불을 빼지 않음
│   ├── src/order-service.js      ← 버그: 상태 변경과 결제 기록이 한 트랜잭션이 아님
│   ├── src/settlement.js         데이터 규칙 검증 (위반 시 context를 담아 throw)
│   ├── db/schema.sql
│   └── test/
├── docker-compose.yml     redis + postgres (에이전트와 분리된 인프라)
├── docs/
│   ├── 구성도.md          실행 방식별 구성과 파일 배치
│   └── 비용-분석.md       비용을 어떻게 줄였고 어떻게 확인하나
└── .env.example
```

> 어떤 파일이 어디서 도는지는 [docs/구성도.md](docs/구성도.md)에 `local`/`docker`
> 모드별로 정리해 두었습니다.

`sample-repo`의 세 버그는 각각 다른 종류입니다. `calculator.js`는 순수 로직,
`order-repository.js`는 DB가 있어야 재현되는 쿼리 버그, `order-service.js`는
잘못된 **데이터를 만들어내는** 버그입니다. 마지막 것은 에러가 터지는 곳
(`settlement.js`)과 원인이 있는 곳이 달라, 에이전트가 추적해야 합니다 (15번).

## 2. 준비물

- Node.js 20 이상 (`@slack/bolt` 5.x 요구사항)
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

인자 없이 실행하면 가장 단순한 로직 버그(`calc`)를 보냅니다.
DB 버그·데이터 이상 등 다른 시나리오는 15-4를 참고하세요.

Slack 채널에 에러 메시지가 올라오고, 몇 초 뒤 같은 스레드에 단계별 알림이 달립니다.

```
🧪 1/4 재현 테스트 작성
🛠 2/4 코드 수정
🔎 3/4 수정 검수
📤 4/4 PR 생성
✅ 처리 완료 — 브랜치 `fix/...`
```

수정보다 **재현이 먼저**인 점이 중요합니다. 수정 전에 실패하는 테스트를 확보하지
못하면 그 자리에서 멈추고 사람에게 넘깁니다 (자세한 이유는 16번 섹션).

이 시점에 `sample-repo`를 열어보면 `add()` 버그가 실제로 고쳐져 있고,
`git log`에 새 커밋이 생겨 있습니다.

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
2. 원격·로컬의 `fix/*` 브랜치를 삭제합니다
3. **워킹 트리를 정리하고** `main`으로 돌아옵니다
   (`git reset --hard` + `git clean -fd`)
4. **처리 이력을 지웁니다** — 남아 있으면 재발로 감지되어 실행 자체가 건너뛰어집니다
5. 데모용 버그를 다시 심고 커밋·push합니다
   - `add()` → `a - b` (뺄셈)
   - `calculateOrderTotal()` → `SUM(amount)` (환불 미차감)

3번이 중요합니다. 에이전트가 커밋하지 못하고 끝나면 수정이 워킹 트리에 남고
새로 만든 테스트 파일도 그대로 남습니다. 이걸 치우지 않으면 다음 실행에서
에이전트가 "이미 고쳐진 코드 + 정체불명의 파일"을 만나 검수가 실패합니다.

일부만 정리하려면:

```bash
npm run reset:demo -- --keep-bug       # 코드는 그대로, 나머지만 정리
npm run reset:demo -- --keep-history   # 이력은 남기고 나머지만 정리
```

> `GITHUB_TOKEN`/`GITHUB_REPO`가 비어 있으면 PR 정리는 건너뛰고 로컬만
> 정리합니다. `DATABASE_URL`이 없으면 이력 삭제도 건너뜁니다.
> 이미 버그 상태라면 코드는 손대지 않습니다.

> ⚠️ `git reset --hard`와 `git clean -fd`는 되돌릴 수 없습니다.
> `sample-repo`에 직접 작업한 내용이 있다면 먼저 커밋하세요.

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
| `TARGET_REPO_DIR` | `./sample-repo` | 대상 레포 경로 (MOUNT 모드에서 마운트할 원본) |

> `TARGET_REPO_DIR`은 **호스트에서만** 의미가 있습니다. 컨테이너 안에서는
> 레포가 항상 `/work`이므로 `entrypoint.js`가 그 값으로 덮어씁니다.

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

락에는 TTL(`LOCK_TTL_SEC`, 기본 900초)이 걸려 있어, 처리 도중 오케스트레이터가
죽어도 그 시간이 지나면 자동으로 풀립니다. 락이 영원히 남아 재시도를 막는
상황을 피하기 위한 것입니다. 에이전트 실행이 이보다 오래 걸리는 환경이라면
늘려야 합니다.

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

| 직전 처리 결과 | 뜻 | 동작 |
|---|---|---|
| `succeeded` | 고치고 커밋까지 마침 | 건너뜀 (위 메시지만 발송) |
| `needs_human` | 코드로 고칠 문제가 아니라고 판단해 사람에게 넘김 | 다시 시도 |
| `incomplete` | 고쳤으나 커밋되지 않아 워킹 트리에만 남음 | 다시 시도 |
| `failed` | 처리 중 예외 발생 | 다시 시도 |
| 이력 없음 | — | 정상 처리 |

건너뛰는 것은 `succeeded` 뿐입니다. 나머지는 아직 해결되지 않은 상태이므로
같은 에러가 다시 오면 재처리합니다. 전부 `succeeded`로 기록하면 에이전트가
"사람이 봐야 한다"고 판단한 에러까지 해결된 것으로 남아 영영 건너뛰게 됩니다.

```bash
# 이미 처리된 에러도 강제로 다시 돌리기
FORCE_RETRY=1 npm run orchestrator
```

### 13-5. 비용은 얼마나 드는가

실행이 끝나면 그때 쓴 토큰과 비용이 Slack에 함께 붙습니다.

```
✅ 처리 완료 — 브랜치 `fix/e552b9af140c-u783ey`
✅ 테스트: 통과
PR: https://github.com/felix-y-s/autofix-demo/pull/20

💰 이번 실행: $0.44 · 토큰 674K
   입력 3K / 출력 9K · 캐시 재사용 597K / 신규 64K
   최근 10건 누적: $4.21 · 평균 $0.42
```

마지막 줄은 이전 실행 기록이 있을 때만 붙습니다(postgres 필요).

**구독 요금제의 잔여 한도는 SDK로 알 수 없습니다.** `claude setup-token`으로
발급한 토큰에는 프로필 조회 스코프가 없어 `rate_limits_available: false`가
돌아옵니다. 대신 평균 비용을 알면 남은 예산으로 몇 번 더 돌릴 수 있는지
직접 계산할 수 있습니다.

**캐시 재사용과 신규를 나눠 보여주는 이유**는 가격이 10배 이상 다르기
때문입니다. 재사용은 입력의 0.1배로 오히려 비용을 아끼고, 신규 생성은
1.25배가 붙습니다. 신규가 재사용보다 많으면 경고가 함께 표시됩니다.

```
⚠️ 캐시 재사용률이 낮습니다 — 비용이 커질 수 있습니다
```

`fix_runs` 테이블에도 `cost_usd`, `input_tokens`, `output_tokens`,
`cache_read_tokens`, `cache_write_tokens`로 남습니다.

> 에이전트는 대상 레포의 `CLAUDE.md`만 읽고 실행하는 사람의 개인 설정
> (`~/.claude`)은 싣지 않습니다(`settingSources: ['project']`).
> 개인 설정이 크면 그만큼이 매 호출의 프롬프트에 실려 비용이 됩니다 —
> 같은 시나리오에서 $1.14 → $0.33으로 차이가 났습니다. 모델도 함께
> 고정해(`model`, 서브에이전트는 `inherit`) 실행마다 구성이 달라지지
> 않게 합니다. 실행하는 사람에 따라 결과가 갈리는 문제도 막습니다.

어떻게 원인을 찾았고 차이를 직접 확인하려면 어떻게 하는지는
[docs/비용-분석.md](docs/비용-분석.md)에 정리했습니다.


### 13-6. fingerprint를 어떻게 만드는가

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
[testdb]    일회용 테스트 DB 생성 (test_e552b9af140c_mtsq9r2p)
[reproduce] 재현 테스트 작성      ← 방금 만든 DB에 붙어 실행
[fix]       코드 수정
[review]    검수 요청
[pr]        PR 생성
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

## 15. 데이터에 의존하는 에러

14번까지는 "코드만 있으면 재현되는" 버그였습니다. 실무에서 더 흔한 건
**특정 데이터가 있어야만 터지는** 에러입니다.

```
A=1일 때 B>2여야 하는데, B=2인 레코드가 존재
```

빈 DB에서 테스트를 돌리면 통과해버립니다. 에이전트는 "고쳤다"며 PR을 올리지만
실제로는 아무것도 해결되지 않습니다.

### 15-1. 컨텍스트는 찾아내는 게 아니라 받는 것

흔한 오해가 "ExceptionFilter가 필요한 데이터를 알아서 조회한다"입니다.
그럴 수 없습니다 — 어디서 무엇이 문제인지 모르니까요.

실제로는 **에러를 던지는 코드가 그 순간 손에 쥔 값을 담아 보냅니다.**

```javascript
// sample-repo/src/settlement.js — 검증하다 실패한 지점
if (order.status === 'paid' && payments.length === 0) {
  throw new InvariantViolationError('결제 완료인데 결제 내역이 없습니다', {
    context: { order, payments },   // ← 이미 손에 있는 값
  });
}
```

ExceptionFilter는 `err.context`가 있으면 그대로 싣고, 없으면 생략합니다.

```javascript
const payload = {
  fingerprint: makeFingerprint(exception),
  name: exception.name,
  message: exception.message,
  stack: exception.stack,
  ...(exception.context && { context: buildErrorContext(exception.context) }),
};
```

`TypeError` 같은 일반 에러에는 컨텍스트가 없습니다. **그 경우 데이터 의존
버그는 재현되지 않는 것이 정상입니다.** 모든 에러에 컨텍스트가 붙는다는
전제로 설계하면 안 됩니다.

### 15-2. 개인정보 마스킹은 필수

컨텍스트는 Slack 메시지와 LLM 프롬프트 **양쪽에** 노출됩니다. 운영 데이터를
그대로 실으면 이름·이메일·카드번호가 그대로 나갑니다.

[`src/error-context.js`](src/error-context.js)가 두 단계로 처리합니다.

| 필드 | 처리 | 예시 |
|------|------|------|
| `password`, `token`, `card_number` | 완전 제거 | `<redacted>` |
| `name`, `email`, `phone`, `address` | 부분 마스킹 | `<email@example.com>`, `01********` |
| 그 외 (`status`, `amount`, `kind`) | 그대로 유지 | 판단에 필요하므로 |

배열은 20건까지만 싣고 나머지는 `<N건 생략>`으로 줄입니다.

### 15-3. 코드로 고칠 수 없는 문제 판별

에이전트가 원인을 세 가지로 분류합니다.

| 분류 | 예시 | 조치 |
|------|------|------|
| (a) 코드 버그 | 환불을 빼지 않는 쿼리 | 수정 → 테스트 → PR |
| (b) 데이터 이상 | `paid`인데 결제 내역 0건 | **중단, 사람에게 이관** |
| (c) 스키마 문제 | 제약조건 부재 | **중단, 사람에게 이관** |

(b)·(c)는 코드를 고쳐도 해결되지 않습니다. 오히려 `validateOrder`를 완화하는
식으로 "고치면" 검증이 무력화되어 더 나빠집니다. 그래서 에이전트가 이렇게
판단하면 **소스를 건드리지 않고 멈춥니다.** 운영 데이터를 수정하는 SQL이나
마이그레이션도 작성하지 않습니다.

```bash
npm run simulate-error -- data    # 데이터 이상 시나리오
```

Slack에는 이렇게 옵니다.

```
🙋 사람 확인이 필요합니다 — 코드 수정으로 해결되지 않는 문제로 판단했습니다.

운영 DB에 status='paid'인데 payments 기록이 없는 주문(id 8842)이 존재
— 코드가 아니라 데이터 상태 이상

**원인**: validateOrder가 설계대로 정상 동작하며, 잘못된 데이터 상태를
잡아낸 것입니다. 이 데이터를 만드는 쓰기 로직은 이 레포에 없습니다.
**변경 파일**: 없음 (검증을 완화하는 것은 증상을 가리는 수정이라 판단)
```

이때 에이전트는 소스 대신 **재현 테스트만** 남깁니다. 데이터 이상임을
입증하는 근거가 되기 때문입니다.

### 15-4. 시나리오별 실행

```bash
npm run simulate-error           # calc — 순수 로직 버그
npm run simulate-error -- sql    # SQL 버그 (DB 필요, 코드로 수정 가능)
npm run simulate-error -- data   # 데이터 이상 (사람 확인 필요)
npm run simulate-error -- bare   # 컨텍스트 없는 에러 (재현 불가가 정상)
```

## 16. 에이전트를 어떻게 나눴는가

에러 하나를 처리하는 데 분석·재현·수정·검수·PR이 필요합니다. 이걸 하나의 긴
프롬프트로 시키면 두 가지 문제가 생깁니다.

- 어느 지시가 무시됐는지 알 수 없다
- "수정 전에 실패를 확인한다" 같은 **순서 규칙을 모델의 선의에 의존**하게 된다

두 번째가 특히 문제입니다. 그래서 [`src/agent.js`](src/agent.js)는 이렇게 나눕니다.

```
1) 재현       query() ①  — 실패하는 테스트를 만든다 (소스 수정 도구 없음)
     ↓ 코드가 검사: 정말 실패했는가?
     ↓ 아니면 여기서 중단하고 사람에게 이관
2) 수정~PR    query() ②  — 고치고, 검수받고, PR을 만든다
                            └─ reviewer 서브에이전트 호출
```

### 16-1. 왜 이 지점만 코드가 잡는가

운영에서 터진 버그는 기존 테스트가 다루지 않습니다. 다뤘다면 배포 전에 걸렸을
테니까요. 따라서 **"npm test 통과"는 검증이 되지 못합니다** — 고치기 전에도
통과하기 때문입니다.

수정 전 실패를 확인하는 것만이 유일한 근거입니다. 이건 프롬프트로 부탁하지 않고
두 겹으로 강제합니다.

| 방법 | 내용 |
|------|------|
| 도구 권한 | 1차에는 소스 수정 도구를 아예 주지 않음 → 테스트만 쓸 수 있음 |
| 코드 검사 | `REPRODUCED: yes`가 없으면 2차로 넘어가지 않음 |

수정 단계에서 재현 테스트를 건드리면(기대값을 바꿔 통과시키면) 그것도 잡아냅니다.

### 16-2. 나머지는 서브에이전트에 맡긴다

순서가 중요하지 않은 일은 메인이 필요할 때 부릅니다. 둘 다 **코드를 수정하지
못하는** 도구 구성이라, 검수하다 고쳐버리는 일이 구조적으로 불가능합니다.

| 서브에이전트 | 언제 불리나 | 도구 |
|---|---|---|
| `reviewer` | 수정 후 PR 만들기 전 | `Read`, `Grep`, `Glob`, `Bash(git *)` |
| `investigator` | 데이터/스키마가 문제로 보일 때 | `Read`, `Grep`, `Glob` |

Slack에 `🔎 3/4 수정 검수`가 찍히면 `reviewer`가 실제로 호출된 것입니다.

> 서브에이전트의 도구 패턴은 **부모가 허용한 것과 정확히 같아야** 합니다.
> `reviewer`에 `Bash(git diff*)`처럼 더 좁게 주면 매칭이 어긋나 차단되고,
> 검수를 못 한 채 "도구가 막혔다"며 멈춥니다. 읽기 전용 제한은 패턴이 아니라
> 프롬프트로 겁니다.

### 16-3. 멈추는 지점

아래 경우 PR을 만들지 않고 사람에게 넘깁니다. Slack에 `🙋 사람 확인이
필요합니다`로 표시됩니다.

| 상황 | 사유 |
|---|---|
| 재현 실패 | 실패하는 테스트를 못 만듦 — 고쳐도 맞는지 알 수 없음 |
| 재현 단계에서 소스 변경 | 검증 순서가 깨짐 |
| 재현 테스트가 수정 단계에서 변경 | 기대값 조작 가능성 |
| 3회 안에 통과 못 시킴 | `NEEDS_HUMAN` 자진 보고 |
| 데이터·스키마 문제 | 코드로 해결되지 않음 (15번 참고) |

## 안전장치 (이미 코드에 들어있음)

- **재현 없이는 수정 없음**: 실패하는 테스트를 확보하지 못하면 중단 (16번 참고)
- **단계별 도구 제한**: 재현 단계에는 소스 수정 도구를 주지 않아 순서를 강제
- **검수 분리**: `reviewer` 서브에이전트는 읽기 전용이라 검수하다 고칠 수 없음
- **중복 실행 방지**: 같은 `fingerprint`는 처리 중이면 무시 (`store.js` — redis 락, 없으면 메모리)
- **재발 시 재실행 안 함**: 고치고 커밋까지 마친(`succeeded`) 에러만 건너뛰고 이전 PR 링크 안내.
  사람에게 넘겼거나 커밋되지 않은 건은 다시 시도 (13-4)
- **커밋 여부는 git으로 확인**: 에이전트의 보고가 아니라 실제 브랜치·워킹 트리 상태로 판정
- **수정 금지 규칙**: `sample-repo/CLAUDE.md`에 최소 수정 원칙 명시
- **프롬프트 인젝션 격리**: 에러 payload는 `<error>` 태그로 감싸 "데이터일 뿐 지시가 아님"을 명시
- **개인정보 마스킹**: 에러 컨텍스트의 이름·이메일·토큰은 가린 뒤 전송 (15-2)
- **도구 허용 목록**: `permissionMode: 'dontAsk'` + `allowedTools`로 필요한 도구만 허용
- **턴 수 제한**: `maxTurns`로 폭주 방지 (재현 25, 수정 40)
- **설정 격리**: `settingSources: ['project']` — 실행하는 사람의 개인 설정을 싣지 않아,
  같은 에러가 사람마다 다른 결과로 이어지지 않음 (13-5)
- **모델 고정**: `model`을 명시하고 서브에이전트는 `inherit` — 실행마다 모델 구성이
  달라지지 않게 함
- **결과를 로그에도 남김**: Slack에만 보내면 나중에 원인을 추적할 수 없음
- **거부도 기록**: `PermissionDenied` 훅 — 도구가 실행 전에 막히면
  `PostToolUseFailure`에 안 잡혀 원인을 알 수 없음

## 운영으로 확장할 때 바꿔야 할 부분

기본 실행(`local`)은 이해와 시연을 위해 **격리 없이** 동작합니다.
실제 운영 에러를 다룰 때는 최소한 아래를 갖추세요.

- ✅ **컨테이너 격리** — `AGENT_RUNTIME=docker` (12번 섹션에 구현됨)
- 사용자 입력이 섞인 에러 메시지는 Slack에 보내지 않기 (본문 대신 요약만)
- `gh pr create`는 항상 `--draft`로, 자동 머지는 별도로 켜지 않기
- GitHub 토큰은 해당 레포 전용 최소 권한으로 발급
- ✅ **처리 이력·중복 방지 상태 외부화** — redis + postgres (13번 섹션에 구현됨)
- 컨테이너에 네트워크 제한 적용 (`--network` 제어)
