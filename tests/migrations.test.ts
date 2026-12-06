import { DatabaseSync } from 'node:sqlite';
import { backfillKhmer24TerminalConfirmations, runMigrations } from '../src/database/migrate';
import { SourceIngestionRepository } from '../src/database/repositories/source-ingestion.repo';
import { CanonicalReportsRepository } from '../src/database/repositories/canonical-reports.repo';

describe('SQLite schema compatibility', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    runMigrations(db);
  });

  afterEach(() => db.close());

  it('initializes v66 on a fresh database and supports repeated startup', () => {
    expect(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({ version: 66 });
    expect(db.prepare('PRAGMA table_info(ai_processing_results)').all().some((column) => column.name === 'input_version_hash')).toBe(true);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='saved_listing_retries'").get()).toEqual({ name: 'saved_listing_retries' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='saved_listing_retry_attempt_journal'").get())
      .toEqual({ name: 'saved_listing_retry_attempt_journal' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='contact_grants'").get()).toEqual({ name: 'contact_grants' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='canonical_listing_reports'").get())
      .toEqual({ name: 'canonical_listing_reports' });
    expect(db.prepare('SELECT consecutive_terminal_checks FROM canonical_listing_source_occurrences').all()).toEqual([]);

    runMigrations(db);
    expect(db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()).toEqual({ count: 66 });
    expect(db.prepare('SELECT activated_at FROM canonical_review_alert_rollout WHERE id=1').get())
      .toEqual({ activated_at: null });
    expect(db.prepare('PRAGMA table_info(availability_checks)').all().some((column) => column.name === 'observation_id'))
      .toBe(true);
  });

  it('fails closed when the database contains a migration newer than the running code', () => {
    db.prepare('INSERT INTO schema_migrations(version) VALUES(67)').run();
    expect(() => runMigrations(db)).toThrow('migration v67 is not supported');
    expect(db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()).toEqual({ count: 67 });
  });

  it('preserves v65 acquisitions and bindings without inventing their historical timestamps', () => {
    db.exec(`
      DROP INDEX idx_acquisition_acceptance;
      DROP INDEX idx_acquisition_resolution_pending;
      DROP INDEX idx_acquisition_binding_pending;
      ALTER TABLE source_acquisition_bindings DROP COLUMN bound_at_ms;
      ALTER TABLE source_acquisition_observations DROP COLUMN resolved_at_ms;
      ALTER TABLE source_acquisition_observations DROP COLUMN accepted_at_ms;
      DELETE FROM schema_migrations WHERE version=66;
      UPDATE weekly_source_report_rollout SET observation_coverage_ms=1000 WHERE id=1;
      INSERT INTO source_acquisition_observations(id,run_id,acquisition_run_key,source_item_id,source_registry_id,
        method,observed_at_ms,input_revision,resolved_input_revision,classification,source_change)
      VALUES(1,1,'legacy',1,1,'BRIGHTDATA',1234,0,1,'HOUSING_SUPPLY','new');
      INSERT INTO source_acquisition_bindings VALUES(1,'property',5,1);
    `);
    const before = Date.now();
    runMigrations(db);
    expect(db.prepare('SELECT accepted_at_ms,resolved_at_ms,observed_at_ms,classification FROM source_acquisition_observations').get())
      .toEqual({ accepted_at_ms:null,resolved_at_ms:null,observed_at_ms:1234,classification:'HOUSING_SUPPLY' });
    expect(db.prepare('SELECT * FROM source_acquisition_bindings').get())
      .toEqual({ observation_id:1,entity_type:'property',entity_id:5,created_in_run:1,bound_at_ms:null });
    expect(Number(db.prepare('SELECT observation_coverage_ms FROM weekly_source_report_rollout').get()?.observation_coverage_ms))
      .toBeGreaterThanOrEqual(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('upgrades v60 retry history to v66 without losing legacy attempts or foreign keys', () => {
    // Reconstruct the v60 schema in this test's private in-memory database.
    db.exec(`
      DROP TABLE weekly_source_report_deliveries;
      DROP TABLE weekly_source_reports;
      DROP TABLE weekly_source_report_rollout;
      DROP TABLE source_acquisition_bindings;
      DROP TABLE source_acquisition_observations;
      DROP TRIGGER source_items_retry_input_revision;
      ALTER TABLE source_items DROP COLUMN retry_input_revision;
      ALTER TABLE saved_listing_retries DROP COLUMN input_revision;
      DROP TABLE saved_listing_retry_attempt_journal;
      DROP INDEX idx_ai_retry_attempt_unique;
      ALTER TABLE ai_processing_results DROP COLUMN input_version_hash;
      ALTER TABLE saved_listing_retries DROP COLUMN claim_token;
      ALTER TABLE saved_listing_retries DROP COLUMN processing_run_id;
      ALTER TABLE saved_listing_retries DROP COLUMN pending_input_hash;
      ALTER TABLE saved_listing_retries DROP COLUMN pending_result_json;
      DELETE FROM schema_migrations WHERE version IN (61,62,63,64,65,66);

      INSERT INTO source_registry(id,source_key,source_type,name)
      VALUES(101,'migration-history','KHMER24','Historical source');
      INSERT INTO processing_runs(id,run_type,source_registry_id,status)
      VALUES(102,'DISCOVERY',101,'completed');
      INSERT INTO source_items(id,source_registry_id,source_type,external_id,processing_run_id,
        raw_text,content_hash,media_hash,classification)
      VALUES(103,101,'KHMER24','historical-ad',102,'Historical listing','content-v60','media-v60','UNCLASSIFIED');
      INSERT INTO saved_listing_retries(source_item_id,content_hash,media_hash,attempts,next_attempt_at,terminal)
      VALUES(103,'content-v60','media-v60',2,1796000000000,0);
      INSERT INTO ai_processing_results(id,processing_run_id,source_item_id,stage,provider,model,
        success,error_code,call_id,attempt_index)
      VALUES
        (104,102,103,'SUPPLY_EXTRACTION','gemini','legacy-model',0,'503',NULL,NULL),
        (105,102,103,'SUPPLY_EXTRACTION','gemini','legacy-model',0,'503','legacy-call',1),
        (106,102,103,'SUPPLY_EXTRACTION','gemini','legacy-model',1,NULL,'legacy-call',1);
    `);

    expect(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({ version: 60 });
    expect(db.prepare('PRAGMA table_info(ai_processing_results)').all().some((column) => column.name === 'input_version_hash')).toBe(false);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const historicalAttempts = db.prepare('SELECT * FROM ai_processing_results ORDER BY id').all();
    const historicalSource = db.prepare('SELECT * FROM source_items WHERE id=103').get();
    const historicalRun = db.prepare('SELECT * FROM processing_runs WHERE id=102').get();
    const historicalRetry = db.prepare('SELECT * FROM saved_listing_retries WHERE source_item_id=103').get();

    runMigrations(db);

    expect(db.prepare('SELECT MAX(version) AS version, COUNT(*) AS count FROM schema_migrations').get())
      .toEqual({ version: 66, count: 66 });
    expect(db.prepare('SELECT * FROM ai_processing_results ORDER BY id').all())
      .toEqual(historicalAttempts.map((attempt) => ({ ...attempt, input_version_hash: null })));
    const migratedSource = { ...historicalSource, retry_input_revision: 0 };
    expect(db.prepare('SELECT * FROM source_items WHERE id=103').get()).toEqual(migratedSource);
    expect(db.prepare('SELECT * FROM processing_runs WHERE id=102').get()).toEqual(historicalRun);
    const migratedRetry = { ...historicalRetry, claim_token: null, processing_run_id: null, pending_input_hash: null, pending_result_json: null, input_revision: 0 };
    expect(db.prepare('SELECT * FROM saved_listing_retries WHERE source_item_id=103').get()).toEqual(migratedRetry);

    const insertVersionedAttempt = db.prepare(`
      INSERT INTO ai_processing_results(processing_run_id,source_item_id,stage,call_id,attempt_index,input_version_hash)
      VALUES(102,103,'SUPPLY_EXTRACTION','legacy-call',1,?)
    `);
    insertVersionedAttempt.run('claimed-version');
    expect(() => insertVersionedAttempt.run('claimed-version')).toThrow(/UNIQUE constraint failed/);

    const migratedAttempts = db.prepare('SELECT * FROM ai_processing_results ORDER BY id').all();
    const appliedMigrations = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    runMigrations(db);

    expect(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(appliedMigrations);
    expect(db.prepare('SELECT * FROM ai_processing_results ORDER BY id').all()).toEqual(migratedAttempts);
    expect(db.prepare('SELECT * FROM source_items WHERE id=103').get()).toEqual(migratedSource);
    expect(db.prepare('SELECT * FROM processing_runs WHERE id=102').get()).toEqual(historicalRun);
    expect(db.prepare('SELECT * FROM saved_listing_retries WHERE source_item_id=103').get()).toEqual(migratedRetry);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  });

  it('deduplicates canonical complaints per user without changing a colliding legacy listing', () => {
    const users = [125001, 125002].map((telegramId) => Number(db.prepare(
      'INSERT INTO users(telegram_id) VALUES(?)',
    ).run(telegramId).lastInsertRowid));
    const listingId = Number(db.prepare(`INSERT INTO canonical_listings
      (public_ref,title,first_seen_at,last_seen_at,status,availability_status)
      VALUES('lst_'||lower(hex(randomblob(16))),'Report target','2026-10-01','2026-10-01','active','available')`)
      .run().lastInsertRowid);
    db.prepare(`INSERT INTO properties(id,hash,title,price,type,location,city,reports_count,is_active)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(listingId,'legacy-collision','Different legacy listing',30000,'rent','Center','siem_reap',0,1);
    const reports = new CanonicalReportsRepository(db);

    expect(reports.report(listingId, users[0]!)).toEqual({ added: true, total: 1 });
    expect(reports.report(listingId, users[0]!)).toEqual({ added: false, total: 1 });
    expect(reports.report(listingId, users[1]!)).toEqual({ added: true, total: 2 });
    expect(db.prepare('SELECT COUNT(*) AS total FROM canonical_listing_reports').get()).toEqual({ total: 2 });
    expect(db.prepare('SELECT reports_count,is_active FROM properties WHERE id=?').get(listingId))
      .toEqual({ reports_count: 0, is_active: 1 });
    expect(db.prepare('SELECT status FROM canonical_listings WHERE id=?').get(listingId))
      .toEqual({ status: 'active' });
  });

  it('preserves a Khmer24 REMOVED check as a pending confirmation without closing the listing', () => {
    const firstSeen = '2026-10-01T00:00:00Z';
    const checked = '2026-10-02T00:00:00Z';
    const listingId = Number(db.prepare(`
      INSERT INTO canonical_listings(public_ref,title,first_seen_at,last_seen_at,status,availability_status)
      VALUES('lst_'||lower(hex(randomblob(16))),'Test listing',?,?,'active','available')
    `).run(firstSeen, firstSeen).lastInsertRowid);
    const repo = new SourceIngestionRepository(db);
    const sourceId = repo.upsertSource({ sourceType: 'KHMER24', externalSourceId: 'migration-test', name: 'Khmer24' });
    const sourceItemId = repo.upsertSourceItemDetailed(sourceId, {
      sourceType: 'KHMER24', externalId: 'test-001', rawText: 'Test listing', contentHash: 'migration-test-001',
      classification: 'HOUSING_SUPPLY',
    }).id;
    const occurrenceId = Number(db.prepare(`
      INSERT INTO canonical_listing_source_occurrences
      (source_item_id,listing_id,source_registry_id,first_seen_at,last_seen_at)
      VALUES(?,?,?,?,?)
    `).run(sourceItemId, listingId, sourceId, firstSeen, firstSeen).lastInsertRowid);
    db.prepare(`
      INSERT INTO availability_checks(listing_id,source_occurrence_id,check_type,provider,result,checked_at)
      VALUES(?,?,'SOURCE_RECHECK','KHMER24','REMOVED',?)
    `).run(listingId, occurrenceId, checked);

    expect(backfillKhmer24TerminalConfirmations(db)).toBe(1);
    expect(db.prepare(`
      SELECT consecutive_terminal_checks,terminal_check_last_seen_at,
        terminal_check_confirm_after_at,next_check_at,is_current
      FROM canonical_listing_source_occurrences WHERE id=?
    `).get(occurrenceId)).toEqual({
      consecutive_terminal_checks: 1,
      terminal_check_last_seen_at: firstSeen,
      terminal_check_confirm_after_at: '2026-10-02T06:00:00.000Z',
      next_check_at: '2026-10-02T06:00:00.000Z',
      is_current: 1,
    });
    expect(db.prepare('SELECT status,availability_status FROM canonical_listings WHERE id=?').get(listingId))
      .toEqual({ status: 'active', availability_status: 'available' });
  });
});
