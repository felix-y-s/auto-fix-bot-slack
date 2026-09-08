// postgres에 쌓인 처리 이력을 확인합니다.
// 실행: npm run history
import 'dotenv/config';
import pg from 'pg';

if (!process.env.DATABASE_URL) {
  console.error('❌ .env 의 DATABASE_URL 이 비어 있습니다. npm run infra:up 후 다시 시도하세요.');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000 });

try {
  // 전체 집계
  const { rows: [summary] } = await pool.query(`
    SELECT count(*)                                        AS total,
           count(*) FILTER (WHERE status = 'succeeded')     AS succeeded,
           count(*) FILTER (WHERE status = 'failed')        AS failed,
           count(*) FILTER (WHERE pr_url IS NOT NULL)       AS with_pr,
           round(avg(duration_ms) / 1000.0, 1)              AS avg_sec
      FROM fix_runs
  `);

  console.log('\n📊 처리 이력 요약');
  console.log(`   전체 ${summary.total}건 · 성공 ${summary.succeeded} · 실패 ${summary.failed}`);
  console.log(`   PR 생성 ${summary.with_pr}건 · 평균 소요 ${summary.avg_sec ?? '-'}초\n`);

  // 최근 실행 목록
  const { rows } = await pool.query(`
    SELECT id, fingerprint, status, branch, tests_passed, pr_url, runtime,
           to_char(started_at, 'MM-DD HH24:MI') AS started,
           round(duration_ms / 1000.0, 1)       AS sec
      FROM fix_runs
     ORDER BY started_at DESC
     LIMIT 15
  `);

  if (rows.length === 0) {
    console.log('아직 기록이 없습니다. npm run simulate-error 로 데모를 실행해보세요.\n');
  } else {
    console.log('최근 실행');
    console.log('─'.repeat(96));
    for (const r of rows) {
      const icon = r.status === 'succeeded' ? '✅' : r.status === 'failed' ? '❌' : '🔄';
      const test = r.tests_passed === true ? '테스트✓' : r.tests_passed === false ? '테스트✗' : '      ';
      const pr = r.pr_url ? r.pr_url.replace('https://github.com/', '') : '-';
      console.log(
        `${icon} ${r.started}  ${String(r.sec ?? '-').padStart(5)}s  ` +
        `${(r.runtime ?? '-').padEnd(6)} ${test}  ` +
        `${(r.branch ?? '-').padEnd(24)} ${pr}`,
      );
    }
    console.log('─'.repeat(96));
  }

  // 재발한 에러 (같은 지문이 2회 이상)
  const { rows: repeats } = await pool.query(`
    SELECT fingerprint, count(*) AS cnt, max(started_at) AS last_at
      FROM fix_runs
     GROUP BY fingerprint
    HAVING count(*) > 1
     ORDER BY cnt DESC
     LIMIT 5
  `);

  if (repeats.length > 0) {
    console.log('\n↩️  재발한 에러');
    for (const r of repeats) {
      console.log(`   ${r.fingerprint} — ${r.cnt}회 (최근 ${new Date(r.last_at).toLocaleString('ko-KR')})`);
    }
  }
  console.log('');
} catch (err) {
  console.error(`❌ 조회 실패: ${err.message}`);
  console.error('   npm run infra:up 으로 postgres가 떠 있는지 확인하세요.');
  process.exitCode = 1;
} finally {
  await pool.end();
}
