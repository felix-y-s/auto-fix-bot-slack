-- 에이전트가 처리한 에러의 이력을 남깁니다.
-- 목적: "이 에러를 언제 어떻게 고쳤는지"를 나중에 조회하고,
--       같은 에러가 반복되는지(재발) 판단하기 위함입니다.
CREATE TABLE IF NOT EXISTS fix_runs (
  id            BIGSERIAL PRIMARY KEY,

  -- 에러를 식별하는 지문. 같은 값이면 같은 종류의 에러로 봅니다.
  fingerprint   TEXT        NOT NULL,

  -- Slack 스레드를 다시 찾아가기 위한 정보
  slack_channel TEXT,
  slack_ts      TEXT,

  -- 에러 원문 (분석 근거를 남겨둡니다)
  error_name    TEXT,
  error_message TEXT,
  error_path    TEXT,

  -- 처리 결과
  status        TEXT        NOT NULL,   -- running | succeeded | failed
  branch        TEXT,
  tests_passed  BOOLEAN,
  pr_url        TEXT,
  skip_reason   TEXT,                   -- PR이 안 만들어졌다면 그 이유
  runtime       TEXT,                   -- local | docker

  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  duration_ms   INTEGER
);

-- 같은 에러의 과거 처리 내역을 최신순으로 찾기 위한 인덱스
CREATE INDEX IF NOT EXISTS idx_fix_runs_fingerprint
  ON fix_runs (fingerprint, started_at DESC);

-- 대시보드/모니터링에서 최근 실행을 훑을 때 사용
CREATE INDEX IF NOT EXISTS idx_fix_runs_started_at
  ON fix_runs (started_at DESC);
