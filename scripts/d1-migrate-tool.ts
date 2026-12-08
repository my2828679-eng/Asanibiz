/**
 * AsaniBiz Database Audit, Hot Backup, D1 Migration & Safe Data Export Tool
 *
 * Usage:
 *   npx tsx scripts/d1-migrate-tool.ts audit       # Verify SQLite integrity, FKs, and table counts
 *   npx tsx scripts/d1-migrate-tool.ts backup      # Create atomic VACUUM INTO hot backup under data/backups/
 *   npx tsx scripts/d1-migrate-tool.ts export-d1   # Export all real data to D1-compatible SQL file in FK-safe order
 *   npx tsx scripts/d1-migrate-tool.ts verify-mig  # Verify migrations/ cleanly build a fresh DB & accept exported data
 */
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

const ROOT_DIR = process.cwd();
const DATA_DIR = path.join(ROOT_DIR, 'data');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const MIGRATIONS_DIR = path.join(ROOT_DIR, 'migrations');
const DEFAULT_DB = process.env.DATABASE_FILE || path.join(DATA_DIR, 'asanibiz.sqlite');

// Topological table order respecting foreign keys
export const TABLE_EXPORT_ORDER = [
  'businesses',
  'business_referrals',
  'referral_events',
  'users',
  'subscriptions',
  'categories',
  'products',
  'product_variants',
  'stock_movements',
  'customers',
  'suppliers',
  'financial_accounts',
  'financial_transactions',
  'sales',
  'sale_items',
  'purchases',
  'purchase_items',
  'khata_transactions',
  'expenses',
  'staff',
  'staff_transactions',
  'commissions',
  'transport_trips',
  'assets',
  'liabilities',
  'liability_payments',
  'returns',
  'specialized_tool_entries',
  'cash_reconciliations',
  'ai_usage_logs',
  'audit_logs',
  'auth_sessions',
  'offline_sync_receipts',
  'backups_metadata',
  'document_attachments',
] as const;

function sqlEscapeValue(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : 'NULL';
  }
  if (typeof val === 'bigint') return val.toString();
  if (typeof val === 'boolean') return val ? '1' : '0';
  const str = String(val).replace(/'/g, "''");
  return `'${str}'`;
}

export function auditDatabase(dbPath: string = DEFAULT_DB) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found: ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    const integrity = db.prepare('PRAGMA integrity_check;').all() as Array<{ integrity_check: string }>;
    const fkErrors = db.prepare('PRAGMA foreign_key_check;').all();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;

    const counts: Record<string, number> = {};
    let totalRows = 0;
    for (const t of tables) {
      const row = db.prepare(`SELECT COUNT(*) as cnt FROM "${t.name}"`).get() as { cnt: number };
      counts[t.name] = Number(row?.cnt || 0);
      totalRows += counts[t.name];
    }

    return {
      dbPath,
      integrityOk: integrity.length === 1 && integrity[0]?.integrity_check === 'ok',
      foreignKeyErrors: fkErrors,
      tableCount: tables.length,
      totalRows,
      counts,
    };
  } finally {
    db.close();
  }
}

export function createHotBackup(dbPath: string = DEFAULT_DB): { backupPath: string; sizeBytes: number } {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(BACKUP_DIR, `asanibiz_hot_backup_${stamp}.sqlite`);
  const db = new DatabaseSync(dbPath);
  try {
    const escaped = backupPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}';`);
  } finally {
    db.close();
  }
  const stat = fs.statSync(backupPath);
  return { backupPath, sizeBytes: stat.size };
}

export function applyMigrationsDirectory(db: DatabaseSync, migrationsDir: string = MIGRATIONS_DIR): string[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied: string[] = [];
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    db.exec(sql);
    applied.push(file);
  }
  return applied;
}

export function exportDatabaseToD1Sql(
  dbPath: string = DEFAULT_DB,
  outFilePath?: string
): { outPath: string; exportedTables: number; exportedRows: number; counts: Record<string, number> } {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = outFilePath || path.join(BACKUP_DIR, `d1_data_export_${stamp}.sql`);
  const db = new DatabaseSync(dbPath);

  const counts: Record<string, number> = {};
  let exportedRows = 0;
  let exportedTables = 0;
  const lines: string[] = [
    '-- ============================================================================',
    `-- AsaniBiz Cloudflare D1 Data Export (${new Date().toISOString()})`,
    '-- Apply schema migrations first via `wrangler d1 migrations apply asanibiz-db`',
    '-- Then execute this file via `wrangler d1 execute asanibiz-db --remote --file=...`',
    '-- Note: Do NOT wrap in explicit BEGIN/COMMIT when running via wrangler d1 execute.',
    '-- ============================================================================',
    'PRAGMA defer_foreign_keys = ON;',
    '',
  ];

  try {
    const existingTablesSet = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );

    const orderedTables = [
      ...TABLE_EXPORT_ORDER.filter((t) => existingTablesSet.has(t)),
      ...[...existingTablesSet].filter((t) => !(TABLE_EXPORT_ORDER as readonly string[]).includes(t) && !t.startsWith('sqlite_')),
    ];

    for (const table of orderedTables) {
      const colsInfo = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
      const colNames = colsInfo.map((c) => c.name);
      if (colNames.length === 0) continue;

      const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>;
      counts[table] = rows.length;
      if (rows.length === 0) continue;

      exportedTables++;
      lines.push(`-- Table: ${table} (${rows.length} rows)`);
      const colList = colNames.map((c) => `"${c}"`).join(', ');
      for (const row of rows) {
        const vals = colNames.map((c) => sqlEscapeValue(row[c])).join(', ');
        lines.push(`INSERT OR IGNORE INTO "${table}" (${colList}) VALUES (${vals});`);
        exportedRows++;
      }
      lines.push('');
    }
  } finally {
    db.close();
  }

  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  return { outPath, exportedTables, exportedRows, counts };
}

export function verifyCleanMigrationsAndReplay(sourceDbPath: string = DEFAULT_DB) {
  const tmpDir = fs.mkdtempSync(path.join(ROOT_DIR, 'data', 'mig_verify_'));
  const targetDbPath = path.join(tmpDir, 'd1_clean_verify.sqlite');
  const exportSqlPath = path.join(tmpDir, 'export.sql');

  try {
    const exportRes = exportDatabaseToD1Sql(sourceDbPath, exportSqlPath);
    const sourceAudit = auditDatabase(sourceDbPath);

    const targetDb = new DatabaseSync(targetDbPath);
    targetDb.exec('PRAGMA foreign_keys = ON;');
    const appliedMigrations = applyMigrationsDirectory(targetDb, MIGRATIONS_DIR);

    const dataSql = fs.readFileSync(exportSqlPath, 'utf8');
    targetDb.exec('BEGIN IMMEDIATE;');
    targetDb.exec(dataSql);
    targetDb.exec('COMMIT;');
    targetDb.close();

    const targetAudit = auditDatabase(targetDbPath);

    // Compare non-empty source table counts against target table counts
    const mismatches: string[] = [];
    for (const [table, cnt] of Object.entries(sourceAudit.counts)) {
      if (table.startsWith('sqlite_')) continue;
      if ((targetAudit.counts[table] ?? 0) !== cnt) {
        mismatches.push(`${table}: source=${cnt}, target=${targetAudit.counts[table] ?? 0}`);
      }
    }

    return {
      appliedMigrations,
      sourceIntegrityOk: sourceAudit.integrityOk,
      targetIntegrityOk: targetAudit.integrityOk,
      targetFkErrors: targetAudit.foreignKeyErrors,
      exportedRows: exportRes.exportedRows,
      sourceTotalRows: sourceAudit.totalRows,
      targetTotalRows: targetAudit.totalRows,
      mismatches,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// CLI execution
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename || '');
if (isMain) {
  const cmd = process.argv[2] || 'audit';
  if (cmd === 'audit') {
    console.log(JSON.stringify(auditDatabase(), null, 2));
  } else if (cmd === 'backup') {
    console.log(JSON.stringify(createHotBackup(), null, 2));
  } else if (cmd === 'export-d1') {
    console.log(JSON.stringify(exportDatabaseToD1Sql(), null, 2));
  } else if (cmd === 'verify-mig') {
    const res = verifyCleanMigrationsAndReplay();
    console.log(JSON.stringify(res, null, 2));
    if (!res.sourceIntegrityOk || !res.targetIntegrityOk || res.targetFkErrors.length > 0 || res.mismatches.length > 0) {
      process.exit(1);
    }
  } else {
    console.error(`Unknown command: ${cmd}`);
    process.exit(1);
  }
}
