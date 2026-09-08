# 에이전트 실행 전용 이미지입니다.
# 대상 레포(/work)는 이미지에 포함하지 않고 실행 시점에 준비합니다.
#   - CLONE 모드: entrypoint가 GITHUB_REPO를 clone
#   - MOUNT 모드: docker run -v 로 호스트 레포를 /work에 연결
FROM node:20-slim

# git: 브랜치/커밋/push, gh: PR 생성, ca-certificates: HTTPS
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && apt-get purge -y curl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 의존성을 먼저 설치해 소스 변경 시 이 레이어가 재사용되게 합니다.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# 에이전트 로직은 호스트와 동일한 파일을 그대로 씁니다.
COPY src/agent.js ./agent.js
COPY docker/entrypoint.js ./entrypoint.js

# 에이전트가 고칠 대상 레포의 위치 (agent.js가 이 값을 읽습니다)
ENV TARGET_REPO_DIR=/work
RUN mkdir -p /work

ENTRYPOINT ["node", "/app/entrypoint.js"]
