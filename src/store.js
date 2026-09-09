// 오케스트레이터의 상태를 보관합니다.
//
//   redis    : 중복 실행 방지 락 (같은 에러가 동시에 두 번 처리되지 않게)
//   postgres : 처리 이력 (언제 무엇을 어떻게 고쳤는지)
//
// 에이전트 컨테이너는 이 모듈을 쓰지 않습니다. 코드만 고치고 사라지는 쪽이
// 운영 데이터에 닿을 경로를 갖지 않도록 의도적으로 분리했습니다.
//
// 두 서비스가 없어도 데모는 그대로 동작합니다.
// 연결에 실패하면 메모리 기반으로 자동 전환됩니다(단일 프로세스 한정).
import pg from 'pg';
import Redis from 'ioredis';

const REDIS_URL = process.env.REDIS_URL;
const DATABASE_URL = process.env.DATABASE_URL;

// 락이 영원히 남지 않도록 하는 안전장치.
// 오케스트레이터가 처리 도중 죽어도 이 시간이 지나면 자동 해제됩니다.
const LOCK_TTL_SEC = Number(process.env.LOCK_TTL_SEC || 900);

let redis = null;
let pool = null;
// 인프라가 없을 때 쓰는 대체 저장소 (프로세스가 죽으면 사라집니다)
const memoryLocks = new Set();

/**
 * redis/postgres 연결을 시도합니다. 실패해도 예외를 던지지 않고
 * 메모리 모드로 넘어가므로 호출부에서 분기할 필요가 없습니다.
 * @returns {Promise<{redis: boolean, postgres: boolean}>} 각 연결 성공 여부
 */
export async function initStore() {
  // ── Redis ────────────────────────────────────────────────────────
  if (REDIS_URL) {
    try {
      redis = new Redis(REDIS_URL, {
        maxRetriesPerRequest: 1,
        retryStrategy: () => null, // 재시도하지 않고 바로 실패 처리
        lazyConnect: true,
      });
      // 연결이 끊겨도 오케스트레이터가 죽지 않도록 에러를 흡수합니다.
      redis.on('error', () => {});
      await redis.connect();
      await redis.ping();
    } catch {
      redis = null;
    }
  }

  // ── Postgres ─────────────────────────────────────────────────────
  if (DATABASE_URL) {
    try {
      pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4, connectionTimeoutMillis: 3000 });
      pool.on('error', () => {});
      await pool.query('SELECT 1');
    } catch {
      pool = null;
    }
  }

  return { redis: Boolean(redis), postgres: Boolean(pool) };
}

/**
 * 같은 에러가 이미 처리 중인지 확인하고, 아니면 락을 겁니다.
 * @param {string} fingerprint 에러 지문
 * @returns {Promise<boolean>} 락 획득 성공 여부 (false면 이미 처리 중)
 */
export async function acquireLock(fingerprint) {
  if (redis) {
    // SET NX: 키가 없을 때만 성공 → 여러 프로세스가 동시에 시도해도 하나만 통과
    const ok = await redis.set(`lock:${fingerprint}`, '1', 'EX', LOCK_TTL_SEC, 'NX');
    return ok === 'OK';
  }

  // 메모리 대체: 이 프로세스 안에서만 유효합니다.
  if (memoryLocks.has(fingerprint)) return false;
  memoryLocks.add(fingerprint);
  return true;
}

/**
 * 처리가 끝난 뒤 락을 풉니다.
 * @param {string} fingerprint 에러 지문
 */
export async function releaseLock(fingerprint) {
  if (redis) {
    await redis.del(`lock:${fingerprint}`).catch(() => {});
    return;
  }
  memoryLocks.delete(fingerprint);
}

/**
 * 처리 시작을 기록합니다.
 * @param {object} payload 에러 페이로드
 * @param {object} meta 부가 정보 (slackChannel, slackTs, runtime)
 * @returns {Promise<number|null>} 생성된 이력 id, postgres가 없으면 null
 */
export async function recordStart(payload, meta = {}) {
  if (!pool) return null;

  const { rows } = await pool.query(
    `INSERT INTO fix_runs
       (fingerprint, slack_channel, slack_ts, error_name, error_message, error_path, status, runtime)
     VALUES ($1, $2, $3, $4, $5, $6, 'running', $7)
     RETURNING id`,
    [
      payload.fingerprint,
      meta.slackChannel ?? null,
      meta.slackTs ?? null,
      payload.name ?? null,
      payload.message ?? null,
      payload.path ?? null,
      meta.runtime ?? null,
    ],
  ).catch(() => ({ rows: [] }));

  return rows[0]?.id ?? null;
}

/**
 * 처리 결과를 기록합니다.
 * @param {number|null} id recordStart가 돌려준 id
 * @param {object} result 에이전트 실행 결과
 * @param {string} status 아래 넷 중 하나.
 *   succeeded    수정하고 커밋까지 마침
 *   needs_human  코드로 고칠 문제가 아니라고 판단해 사람에게 넘김
 *   incomplete   고치긴 했으나 커밋되지 않아 수정이 워킹 트리에만 있음
 *   failed       처리 중 예외 발생
 *   재발 감지는 succeeded 만 "이미 해결됨"으로 봅니다 (orchestrator.js).
 */
export async function recordFinish(id, result, status) {
  if (!pool || id == null) return;

  const usage = result?.usage;

  await pool.query(
    `UPDATE fix_runs SET
       status = $2, branch = $3, tests_passed = $4, pr_url = $5, skip_reason = $6,
       cost_usd = $7, input_tokens = $8, output_tokens = $9,
       cache_read_tokens = $10, cache_write_tokens = $11, models = $12,
       finished_at = now(),
       duration_ms = EXTRACT(EPOCH FROM (now() - started_at)) * 1000
     WHERE id = $1`,
    [
      id,
      status,
      result?.branch ?? null,
      result?.testsPassed ?? null,
      result?.prUrl ?? null,
      result?.prSkipReason ?? null,
      usage?.costUSD ?? null,
      usage?.input ?? null,
      usage?.output ?? null,
      usage?.cacheRead ?? null,
      usage?.cacheWrite ?? null,
      usage?.models?.join(', ') || null,
    ],
  ).catch(() => {});
}

/**
 * 같은 에러를 이전에 처리한 적이 있는지 조회합니다.
 * 재발한 에러라면 이전 시도가 왜 실패했는지 참고할 수 있습니다.
 * @param {string} fingerprint 에러 지문
 * @returns {Promise<Array>} 최근 처리 이력 (최대 3건)
 */
export async function findPreviousRuns(fingerprint) {
  if (!pool) return [];

  const { rows } = await pool.query(
    `SELECT status, branch, tests_passed, pr_url, started_at
       FROM fix_runs
      WHERE fingerprint = $1 AND status <> 'running'
      ORDER BY started_at DESC
      LIMIT 3`,
    [fingerprint],
  ).catch(() => ({ rows: [] }));

  return rows;
}

/**
 * 최근 실행들의 비용 합계와 평균을 구합니다.
 *
 * 구독 요금제의 잔여 한도는 SDK로 조회할 수 없습니다(README 13-5).
 * 대신 평균 비용을 알면 "앞으로 몇 번 더 돌릴 수 있는지"를 직접 가늠할 수 있습니다.
 *
 * @param {number} limit 집계할 최근 실행 수
 * @returns {Promise<{count: number, totalUSD: number, avgUSD: number}|null>}
 *   집계 결과, postgres가 없거나 기록이 없으면 null
 */
export async function getCostSummary(limit = 10) {
  if (!pool) return null;

  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count,
            COALESCE(SUM(cost_usd), 0)::float AS total,
            COALESCE(AVG(cost_usd), 0)::float AS avg
       FROM (
         SELECT cost_usd FROM fix_runs
          WHERE cost_usd IS NOT NULL
          ORDER BY started_at DESC
          LIMIT $1
       ) recent`,
    [limit],
  ).catch(() => ({ rows: [] }));

  const row = rows[0];
  if (!row?.count) return null;
  return { count: row.count, totalUSD: row.total, avgUSD: row.avg };
}

/**
 * 연결을 정리합니다. 프로세스 종료 시 호출합니다.
 */
export async function closeStore() {
  await redis?.quit().catch(() => {});
  await pool?.end().catch(() => {});
}
