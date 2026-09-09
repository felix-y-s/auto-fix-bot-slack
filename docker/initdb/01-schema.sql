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
  duration_ms   INTEGER,

  -- 토큰 사용량. 잔여 한도는 조회할 수 없으므로(README 13-6),
  -- 누적 비용과 평균으로 "앞으로 몇 번 더 돌릴 수 있는지"를 가늠합니다.
  --
  -- 캐시 읽기와 쓰기를 나누는 이유: 가격이 10배 이상 다릅니다.
  -- 읽기는 입력의 0.1배(절약), 쓰기는 1.25배(추가 비용)입니다.
  -- 합쳐 두면 "캐시를 잘 쓰는 중"과 "캐시를 반복해 새로 만드는 중"을
  -- 구분할 수 없어 비용 급증의 원인을 찾지 못합니다.
  cost_usd           NUMERIC(10, 4),
  input_tokens       INTEGER,
  output_tokens      INTEGER,
  cache_read_tokens  INTEGER,             -- 재사용 (저렴)
  cache_write_tokens INTEGER,             -- 새로 만듦 (비쌈)
  models             TEXT                 -- 실제로 쓰인 모델 (쉼표로 구분)
);

-- 이미 만들어진 DB에도 컬럼을 더합니다 (스키마는 컨테이너 최초 생성 시에만 실행됨).
ALTER TABLE fix_runs ADD COLUMN IF NOT EXISTS cost_usd           NUMERIC(10, 4);
ALTER TABLE fix_runs ADD COLUMN IF NOT EXISTS input_tokens       INTEGER;
ALTER TABLE fix_runs ADD COLUMN IF NOT EXISTS output_tokens      INTEGER;
ALTER TABLE fix_runs ADD COLUMN IF NOT EXISTS cache_read_tokens  INTEGER;
ALTER TABLE fix_runs ADD COLUMN IF NOT EXISTS cache_write_tokens INTEGER;
ALTER TABLE fix_runs ADD COLUMN IF NOT EXISTS models             TEXT;

-- 같은 에러의 과거 처리 내역을 최신순으로 찾기 위한 인덱스
CREATE INDEX IF NOT EXISTS idx_fix_runs_fingerprint
  ON fix_runs (fingerprint, started_at DESC);

-- 대시보드/모니터링에서 최근 실행을 훑을 때 사용
CREATE INDEX IF NOT EXISTS idx_fix_runs_started_at
  ON fix_runs (started_at DESC);
