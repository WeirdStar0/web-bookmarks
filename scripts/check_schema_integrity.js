/**
 * Schema integrity gate — verifies the database layer against a REAL SQLite
 * engine instead of a mock.
 *
 * Why this exists: the vitest suite runs against `MockD1Database`
 * (tests/helpers.ts), a string dispatcher over JS arrays that does not execute
 * SQL. Triggers, unique indexes, collations and constraints are therefore not
 * exercised by any test. Demonstrated gap: lowering the depth limit in
 * src/db/schema.ts from 12 to 5 left all 154 tests passing.
 *
 * The repository maintains three independent schema sources:
 *   1. src/db/schema.ts  INIT_SQL     — runtime auto-initialization
 *   2. migrations/*.sql               — the wrangler migration path (production)
 *   3. schema.sql                     — db:init:* and the local reset path
 *
 * Nothing compared them. This gate does, on two axes:
 *
 *   A. Structural parity  — same tables / columns / indexes / triggers, and
 *      semantically identical trigger bodies, across all three sources.
 *   B. Behavioural parity — the documented invariants actually hold on a real
 *      engine, and hold IDENTICALLY for the migration chain and INIT_SQL.
 *
 * It is pure-local (no network, no Cloudflare credentials), so it can live in
 * `npm run check`.
 *
 * Run: node scripts/check_schema_integrity.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const rootDir = path.resolve(__dirname, '..');
const migrationsDir = path.join(rootDir, 'migrations');
const schemaTsPath = path.join(rootDir, 'src', 'db', 'schema.ts');
const bootstrapSqlPath = path.join(rootDir, 'schema.sql');
const foldersRoutePath = path.join(rootDir, 'src', 'routes', 'folders.ts');

const failures = [];
const notes = [];

function fail(message) {
    failures.push(message);
}

// ---------------------------------------------------------------- utilities

const stripSqlComments = (sql) => sql.replace(/--[^\n]*/g, ' ');

/**
 * Normalize a SQL body for identity comparison. Whitespace is insignificant in
 * SQL, and the two sources legitimately differ in spacing (e.g. `not exists (`
 * vs `not exists (`). Removing whitespace adjacent to parentheses and commas
 * keeps the comparison strict about tokens while ignoring formatting.
 */
function normalizeSql(sql) {
    return stripSqlComments(sql)
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
        .replace(/\(\s+/g, '(')
        .replace(/\s+\)/g, ')')
        .replace(/\s*,\s*/g, ',');
}

function loadDatabase(exec) {
    const db = new DatabaseSync(':memory:');
    exec(db);
    return db;
}

function migrationFiles() {
    return fs.readdirSync(migrationsDir)
        .filter((name) => /^\d{3}_.+\.sql$/.test(name))
        .sort();
}

function loadFromMigrationChain() {
    return loadDatabase((db) => {
        for (const name of migrationFiles()) {
            const sql = fs.readFileSync(path.join(migrationsDir, name), 'utf8');
            try {
                db.exec(sql);
            } catch (error) {
                fail(`migration ${name} failed to apply on a real engine: ${error.message}`);
                throw error;
            }
        }
    });
}

function loadFromInitSql() {
    const source = fs.readFileSync(schemaTsPath, 'utf8');
    let statements;
    try {
        // Re-evaluate the exported array literal in isolation. INIT_SQL is a
        // plain array of SQL strings, so no TypeScript semantics are involved.
        statements = new Function(
            `${source.replace(/export\s+const\s+INIT_SQL/, 'const INIT_SQL')}\nreturn INIT_SQL;`,
        )();
    } catch (error) {
        fail(`could not evaluate INIT_SQL from src/db/schema.ts: ${error.message}`);
        return null;
    }
    if (!Array.isArray(statements)) {
        fail('INIT_SQL in src/db/schema.ts is not an array');
        return null;
    }
    return loadDatabase((db) => {
        for (const statement of statements) {
            try {
                db.exec(statement);
            } catch (error) {
                fail(`INIT_SQL statement failed on a real engine: ${error.message}\n  statement: ${normalizeSql(statement).slice(0, 120)}`);
                throw error;
            }
        }
    });
}

function loadFromBootstrapSql() {
    return loadDatabase((db) => {
        try {
            db.exec(fs.readFileSync(bootstrapSqlPath, 'utf8'));
        } catch (error) {
            fail(`schema.sql failed to apply on a real engine: ${error.message}`);
            throw error;
        }
    });
}

const listObjects = (db, type) => db.prepare(
    "SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name",
).all(type).map((row) => row.name);

const columnNames = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

function indexSignatures(db) {
    const out = new Map();
    const indexes = db.prepare(
        "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all();
    for (const { name, tbl_name: table } of indexes) {
        const columns = db.prepare(`PRAGMA index_info(${name})`).all().map((c) => c.name).join(',');
        const meta = db.prepare(`PRAGMA index_list(${table})`).all().find((row) => row.name === name);
        out.set(name, `${table}|${columns}|unique=${meta ? meta.unique : '?'}|partial=${meta ? meta.partial : '?'}`);
    }
    return out;
}

function triggerBodies(db) {
    const out = new Map();
    for (const row of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all()) {
        out.set(row.name, normalizeSql(row.sql));
    }
    return out;
}

const sortedJoin = (values) => [...values].sort().join(', ') || '(none)';

function compareSets(label, referenceName, reference, otherName, other) {
    const missing = [...reference].filter((item) => !other.has(item));
    const extra = [...other].filter((item) => !reference.has(item));
    if (missing.length > 0) fail(`${label}: ${otherName} is missing ${missing.join(', ')} present in ${referenceName}`);
    if (extra.length > 0) fail(`${label}: ${otherName} defines ${extra.join(', ')} absent from ${referenceName}`);
    return missing.length === 0 && extra.length === 0;
}

// ------------------------------------------------- A. structural parity

// Tables that exist for bookkeeping rather than application data, mapped to the
// schema sources legitimately allowed to create them. A table is exempt only
// when the source that has it is allowed to, and the source that lacks it is
// the one expected not to.
const BOOKKEEPING_TABLES = {
    // d1_migrations is the wrangler ledger. INIT_SQL creates it so a freshly
    // auto-initialized database looks migrated, and schema.sql mirrors INIT_SQL;
    // the migration chain must not create it because wrangler owns it.
    'd1_migrations': {
        owners: new Set(['INIT_SQL', 'schema.sql']),
        nonOwners: new Set(['migrations chain']),
    },
};

function isExemptTableDifference(table, holder, nonHolder) {
    const rule = BOOKKEEPING_TABLES[table];
    return Boolean(rule) && rule.owners.has(holder) && rule.nonOwners.has(nonHolder);
}

function compareStructure(reference, others) {
    const referenceTables = new Set(listObjects(reference.db, 'table'));
    const referenceIndexes = new Set(listObjects(reference.db, 'index'));
    const referenceTriggers = new Set(listObjects(reference.db, 'trigger'));
    const referenceIndexSignatures = indexSignatures(reference.db);
    const referenceTriggersBodies = triggerBodies(reference.db);
    const referenceColumns = new Map(
        [...referenceTables].map((table) => [table, new Set(columnNames(reference.db, table))]),
    );

    for (const other of others) {
        const label = `${reference.name} vs ${other.name}`;

        // --- tables, allowing only the documented bookkeeping difference
        const otherTables = new Set(listObjects(other.db, 'table'));
        for (const table of referenceTables) {
            if (!otherTables.has(table) && !isExemptTableDifference(table, reference.name, other.name)) {
                fail(`tables: ${other.name} is missing table ${table} present in ${reference.name}`);
            }
        }
        for (const table of otherTables) {
            if (!referenceTables.has(table) && !isExemptTableDifference(table, other.name, reference.name)) {
                fail(`tables: ${other.name} defines table ${table} absent from ${reference.name}`);
            }
        }

        // --- indexes: names and definitions
        compareSets('indexes', reference.name, referenceIndexes, other.name, new Set(listObjects(other.db, 'index')));
        const otherIndexSignatures = indexSignatures(other.db);
        for (const [name, signature] of referenceIndexSignatures) {
            const counterpart = otherIndexSignatures.get(name);
            if (counterpart !== undefined && counterpart !== signature) {
                fail(`index ${name}: definition differs — ${reference.name} has "${signature}", ${other.name} has "${counterpart}"`);
            }
        }

        // --- triggers: names and normalized bodies
        compareSets('triggers', reference.name, referenceTriggers, other.name, new Set(listObjects(other.db, 'trigger')));
        const otherTriggerBodies = triggerBodies(other.db);
        for (const [name, body] of referenceTriggersBodies) {
            const counterpart = otherTriggerBodies.get(name);
            if (counterpart !== undefined && counterpart !== body) {
                fail(`trigger ${name}: body differs between ${reference.name} and ${other.name}`);
            }
        }

        // --- columns: compared as SETS. Physical column order is not part of
        // the SQLite contract, and every read path in src/ selects an explicit
        // column list (see src/routes/columns.ts), so a pure reordering is
        // inert. A differing NAME set is a real defect.
        const otherTablesAll = new Set([...otherTables]);
        for (const [table, columns] of referenceColumns) {
            if (!otherTablesAll.has(table)) continue;
            const otherColumns = new Set(columnNames(other.db, table));
            const missing = [...columns].filter((c) => !otherColumns.has(c));
            const extra = [...otherColumns].filter((c) => !columns.has(c));
            if (missing.length > 0) fail(`column: ${other.name}.${table} is missing ${missing.join(', ')}`);
            if (extra.length > 0) fail(`column: ${other.name}.${table} has unexpected ${extra.join(', ')}`);

            // Order-only divergence is reported, never fatal.
            const referenceOrder = columnNames(reference.db, table).join(',');
            const otherOrder = columnNames(other.db, table).join(',');
            if (missing.length === 0 && extra.length === 0 && referenceOrder !== otherOrder) {
                notes.push(`${label}: table ${table} declares the same columns in a different physical order (inert: all reads use explicit column lists)`);
            }
        }
    }
}

// ------------------------------------------------- B. behavioural parity

/** Read the application's depth constant so the trigger cannot drift from it. */
function readMaxFolderDepth() {
    const source = fs.readFileSync(foldersRoutePath, 'utf8');
    const match = source.match(/const\s+MAX_FOLDER_DEPTH\s*=\s*(\d+)/);
    if (!match) {
        fail('could not read MAX_FOLDER_DEPTH from src/routes/folders.ts');
        return null;
    }
    return Number(match[1]);
}

/**
 * Each case runs the same scenario against every schema source and records
 * whether the engine accepted or rejected it. Any divergence between sources,
 * or any divergence from the expectation, is a failure.
 */
function buildInvariantCases(maxDepth) {
    const expectReject = (label) => ({ label, expectation: 'reject' });
    const expectAllow = (label) => ({ label, expectation: 'allow' });

    return [
        {
            group: 'folder depth limit',
            run(db) {
                const results = [];
                const insert = db.prepare('INSERT INTO folders (name, parent_id) VALUES (?, ?)');
                let parent = null;
                for (let depth = 1; depth <= maxDepth; depth += 1) {
                    let info;
                    try {
                        info = insert.run(`depth-${depth}`, parent);
                    } catch (error) {
                        // The engine refused a depth the application believes is
                        // legal: the trigger limit is STRICTLY LOWER than
                        // MAX_FOLDER_DEPTH in src/routes/folders.ts. Report it as
                        // the mismatch it is instead of an opaque setup error.
                        results.push({
                            label: `the engine allows a chain of ${maxDepth} nested folders (application MAX_FOLDER_DEPTH); refused at level ${depth} with: ${error.message}`,
                            expectation: 'allow',
                            ok: false,
                        });
                        return results;
                    }
                    parent = Number(info.lastInsertRowid);
                }
                results.push({ ...expectAllow(`chain of ${maxDepth} nested folders`), ok: true });
                try {
                    insert.run(`depth-${maxDepth + 1}`, parent);
                    results.push({ ...expectReject(`level ${maxDepth + 1}`), ok: false });
                } catch {
                    results.push({ ...expectReject(`level ${maxDepth + 1}`), ok: true });
                }
                return results;
            },
        },
        {
            group: 'folder cycles',
            run(db) {
                const results = [];
                db.exec(`
                    INSERT INTO folders (id, name, parent_id) VALUES (1, 'a', NULL);
                    INSERT INTO folders (id, name, parent_id) VALUES (2, 'b', 1);
                    INSERT INTO folders (id, name, parent_id) VALUES (3, 'c', 2);
                `);
                try {
                    db.exec('UPDATE folders SET parent_id = 1 WHERE id = 1');
                    results.push({ ...expectReject('folder as its own parent'), ok: false });
                } catch {
                    results.push({ ...expectReject('folder as its own parent'), ok: true });
                }
                try {
                    db.exec('UPDATE folders SET parent_id = 3 WHERE id = 1');
                    results.push({ ...expectReject('ancestor moved under its descendant'), ok: false });
                } catch {
                    results.push({ ...expectReject('ancestor moved under its descendant'), ok: true });
                }
                return results;
            },
        },
        {
            group: 'active sibling name uniqueness',
            run(db) {
                const results = [];
                db.exec("INSERT INTO folders (name, parent_id) VALUES ('dup', NULL)");
                try {
                    db.exec("INSERT INTO folders (name, parent_id) VALUES ('dup', NULL)");
                    results.push({ ...expectReject('duplicate root-level name'), ok: false });
                } catch {
                    results.push({ ...expectReject('duplicate root-level name'), ok: true });
                }
                db.exec("INSERT INTO folders (id, name, parent_id) VALUES (10, 'p1', NULL)");
                db.exec("INSERT INTO folders (id, name, parent_id) VALUES (11, 'p2', NULL)");
                try {
                    db.exec("INSERT INTO folders (name, parent_id) VALUES ('dup', 10)");
                    db.exec("INSERT INTO folders (name, parent_id) VALUES ('dup', 11)");
                    results.push({ ...expectAllow('same name under different parents'), ok: true });
                } catch {
                    results.push({ ...expectAllow('same name under different parents'), ok: false });
                }
                // The partial index must release the name once the row is trashed.
                db.exec("INSERT INTO folders (name, parent_id) VALUES ('reuse', NULL)");
                db.exec("UPDATE folders SET is_deleted = 1 WHERE name = 'reuse'");
                try {
                    db.exec("INSERT INTO folders (name, parent_id) VALUES ('reuse', NULL)");
                    results.push({ ...expectAllow('name reused after the holder was trashed'), ok: true });
                } catch {
                    results.push({ ...expectAllow('name reused after the holder was trashed'), ok: false });
                }
                return results;
            },
        },
        {
            group: 'soft-delete cascade',
            run(db) {
                const results = [];
                db.exec(`
                    INSERT INTO folders (id, name, parent_id) VALUES (1, 'root', NULL);
                    INSERT INTO folders (id, name, parent_id) VALUES (2, 'child', 1);
                    INSERT INTO folders (id, name, parent_id) VALUES (3, 'grandchild', 2);
                    INSERT INTO bookmarks (id, title, url, folder_id) VALUES (10, 'b1', 'https://a.test', 1);
                    INSERT INTO bookmarks (id, title, url, folder_id) VALUES (11, 'b2', 'https://b.test', 2);
                    INSERT INTO bookmarks (id, title, url, folder_id) VALUES (12, 'b3', 'https://c.test', 3);
                `);
                // Exactly what src/services/trash.ts does: update only the root.
                db.exec('UPDATE folders SET is_deleted = 1 WHERE id = 1 AND is_deleted = 0');

                const foldersStillActive = db.prepare('SELECT COUNT(*) AS c FROM folders WHERE is_deleted = 0').get().c;
                results.push({
                    label: 'trashing a root trashes its whole folder subtree',
                    expectation: 'reject', ok: foldersStillActive === 0,
                });
                const bookmarksStillActive = db.prepare('SELECT COUNT(*) AS c FROM bookmarks WHERE is_deleted = 0').get().c;
                results.push({
                    label: 'trashing a root trashes bookmarks in descendant folders',
                    expectation: 'reject', ok: bookmarksStillActive === 0,
                });
                return results;
            },
        },
        {
            group: 'active rows must reference active parents',
            run(db) {
                const results = [];
                db.exec(`
                    INSERT INTO folders (id, name, parent_id, is_deleted) VALUES (1, 'gone', NULL, 1);
                    INSERT INTO folders (id, name, parent_id, is_deleted) VALUES (2, 'live', NULL, 0);
                    INSERT INTO bookmarks (id, title, url, folder_id, is_deleted) VALUES (20, 'active', 'https://a.test', 2, 0);
                    INSERT INTO bookmarks (id, title, url, folder_id, is_deleted) VALUES (21, 'trashed', 'https://b.test', 1, 1);
                `);
                const attempt = (label, sql) => {
                    try {
                        db.exec(sql);
                        results.push({ ...expectReject(label), ok: false });
                    } catch {
                        results.push({ ...expectReject(label), ok: true });
                    }
                };
                attempt('active folder created inside a deleted parent',
                    "INSERT INTO folders (name, parent_id, is_deleted) VALUES ('new', 1, 0)");
                attempt('active folder moved into a deleted parent',
                    'UPDATE folders SET parent_id = 1 WHERE id = 2');
                attempt('active bookmark created in a deleted folder',
                    "INSERT INTO bookmarks (title, url, folder_id, is_deleted) VALUES ('y', 'https://y.test', 1, 0)");
                attempt('bookmark restored while its folder is still trashed',
                    'UPDATE bookmarks SET is_deleted = 0 WHERE id = 21');
                attempt('active bookmark moved into a deleted folder',
                    'UPDATE bookmarks SET folder_id = 1 WHERE id = 20');

                // Positive control: the same restore must succeed once the folder
                // is back. Without this, a trigger that rejected everything would
                // still pass every assertion above.
                db.exec('UPDATE folders SET is_deleted = 0 WHERE id = 1');
                try {
                    db.exec('UPDATE bookmarks SET is_deleted = 0 WHERE id = 21');
                    results.push({ ...expectAllow('bookmark restored after its folder is restored'), ok: true });
                } catch {
                    results.push({ ...expectAllow('bookmark restored after its folder is restored'), ok: false });
                }
                return results;
            },
        },
        {
            group: 'idempotency key uniqueness',
            run(db) {
                const results = [];
                db.exec("INSERT INTO bookmarks (title, url, client_request_id) VALUES ('a', 'https://a.test', 'key-0000000000000001')");
                try {
                    db.exec("INSERT INTO bookmarks (title, url, client_request_id) VALUES ('b', 'https://b.test', 'key-0000000000000001')");
                    results.push({ ...expectReject('duplicate client_request_id'), ok: false });
                } catch {
                    results.push({ ...expectReject('duplicate client_request_id'), ok: true });
                }
                try {
                    db.exec("INSERT INTO bookmarks (title, url, client_request_id) VALUES ('c', 'https://c.test', NULL)");
                    db.exec("INSERT INTO bookmarks (title, url, client_request_id) VALUES ('d', 'https://d.test', NULL)");
                    results.push({ ...expectAllow('multiple NULL client_request_id rows'), ok: true });
                } catch {
                    results.push({ ...expectAllow('multiple NULL client_request_id rows'), ok: false });
                }
                return results;
            },
        },
        {
            group: 'updated_at maintenance',
            run(db) {
                const results = [];
                db.exec("INSERT INTO folders (id, name, parent_id) VALUES (1, 'before', NULL)");
                db.exec("UPDATE folders SET updated_at = '2000-01-01 00:00:00' WHERE id = 1");
                db.exec("UPDATE folders SET name = 'after' WHERE id = 1");
                const folderStamp = db.prepare('SELECT updated_at FROM folders WHERE id = 1').get().updated_at;
                results.push({
                    label: 'renaming a folder refreshes folders.updated_at',
                    expectation: 'reject', ok: folderStamp !== '2000-01-01 00:00:00',
                });

                db.exec("INSERT INTO bookmarks (id, title, url) VALUES (5, 'before', 'https://a.test')");
                db.exec("UPDATE bookmarks SET updated_at = '2000-01-01 00:00:00' WHERE id = 5");
                db.exec("UPDATE bookmarks SET title = 'after' WHERE id = 5");
                const bookmarkStamp = db.prepare('SELECT updated_at FROM bookmarks WHERE id = 5').get().updated_at;
                results.push({
                    label: 'editing a bookmark refreshes bookmarks.updated_at',
                    expectation: 'reject', ok: bookmarkStamp !== '2000-01-01 00:00:00',
                });
                return results;
            },
        },
        {
            group: 'permanent trash cleanup',
            run(db) {
                const results = [];
                db.exec(`
                    INSERT INTO folders (id, name, parent_id, is_deleted) VALUES (1, 'root', NULL, 1);
                    INSERT INTO folders (id, name, parent_id, is_deleted) VALUES (2, 'child', 1, 1);
                    INSERT INTO bookmarks (id, title, url, folder_id, is_deleted) VALUES (10, 'b1', 'https://a.test', 1, 1);
                    INSERT INTO bookmarks (id, title, url, folder_id, is_deleted) VALUES (11, 'b2', 'https://b.test', 2, 1);
                    INSERT INTO folders (id, name, parent_id, is_deleted) VALUES (3, 'active-root', NULL, 0);
                    INSERT INTO folders (id, name, parent_id, is_deleted) VALUES (4, 'restored-parent', NULL, 0);
                    INSERT INTO folders (id, name, parent_id, is_deleted) VALUES (5, 'trashed-child', 4, 1);
                `);

                const subtreeCte = `
                    WITH RECURSIVE subtree(id, path) AS (
                        SELECT id, printf('/%d/', id) FROM folders WHERE id = ?
                        UNION ALL
                        SELECT f.id, subtree.path || printf('%d/', f.id)
                        FROM folders f
                        JOIN subtree ON f.parent_id = subtree.id
                        WHERE instr(subtree.path, printf('/%d/', f.id)) = 0
                    )
                `;
                const trashStateGuard = `
                    EXISTS (SELECT 1 FROM folders WHERE id = ? AND is_deleted = 1)
                    AND NOT EXISTS (
                        ${subtreeCte}
                        SELECT 1 FROM folders WHERE id IN (SELECT id FROM subtree) AND is_deleted = 0
                    )
                `;
                const bookmarkDelete = `
                    DELETE FROM bookmarks
                    WHERE is_deleted = 1
                      AND folder_id IN (${subtreeCte} SELECT id FROM subtree)
                      AND ${trashStateGuard}
                `;
                const folderDelete = `
                    DELETE FROM folders
                    WHERE id IN (${subtreeCte} SELECT id FROM subtree)
                      AND ${trashStateGuard}
                `;

                // Guard prevents deleting folder 4 because folder 4 is active.
                db.prepare(bookmarkDelete).run(4, 4, 4);
                db.prepare(folderDelete).run(4, 4, 4);
                const folder4Exists = db.prepare('SELECT COUNT(*) AS c FROM folders WHERE id = 4').get().c;
                results.push({
                    label: 'permanent delete refuses active folder even when it has a trashed child',
                    expectation: 'reject', ok: folder4Exists === 1,
                });

                // Fully trashed subtree 1 -> 2 and its bookmarks are permanently removed.
                db.prepare(bookmarkDelete).run(1, 1, 1);
                db.prepare(folderDelete).run(1, 1, 1);
                const subtree1Left = db.prepare('SELECT COUNT(*) AS c FROM folders WHERE id IN (1, 2)').get().c;
                const bookmarksLeft = db.prepare('SELECT COUNT(*) AS c FROM bookmarks WHERE id IN (10, 11)').get().c;
                results.push({
                    label: 'permanent delete removes trashed folder subtree and bookmarks',
                    expectation: 'allow', ok: subtree1Left === 0 && bookmarksLeft === 0,
                });

                // Empty trash cleans remaining trashed items without harming active folder 3.
                db.exec('DELETE FROM bookmarks WHERE is_deleted = 0 AND folder_id IN (SELECT id FROM folders WHERE is_deleted = 1)');
                db.exec('DELETE FROM folders WHERE is_deleted = 1');
                db.exec('DELETE FROM bookmarks WHERE is_deleted = 1');
                const activeCount = db.prepare('SELECT COUNT(*) AS c FROM folders WHERE id = 3').get().c;
                const trashedCount = db.prepare('SELECT COUNT(*) AS c FROM folders WHERE is_deleted = 1').get().c;
                results.push({
                    label: 'empty trash removes trashed rows while keeping active folders',
                    expectation: 'allow', ok: activeCount === 1 && trashedCount === 0,
                });
                return results;
            },
        },
    ];
}

function runInvariants(sources, maxDepth) {
    const cases = buildInvariantCases(maxDepth);

    for (const invariant of cases) {
        const verdicts = new Map();
        for (const source of sources) {
            const db = new DatabaseSync(':memory:');
            let results;
            try {
                db.exec('PRAGMA foreign_keys = ON;');
                source.apply(db);
                results = invariant.run(db);
            } catch (error) {
                fail(`invariant "${invariant.group}" could not run against ${source.name}: ${error.message}`);
                continue;
            } finally {
                db.close();
            }
            for (const result of results) {
                if (!result.ok) {
                    fail(`invariant violated in ${source.name} [${invariant.group}]: expected the engine to ${result.expectation} "${result.label}" but it did not`);
                }
                verdicts.set(result.label, result.ok);
            }
        }
        // Sources must agree with each other as well as with the expectation.
        const distinct = new Set([...verdicts.values()]);
        if (distinct.size > 1) {
            fail(`invariant "${invariant.group}": schema sources disagree with each other`);
        }
    }
}

// ---------------------------------------------------------------- main

function main() {
    let chain;
    let initSql;
    let bootstrap;
    try {
        chain = loadFromMigrationChain();
        initSql = loadFromInitSql();
        bootstrap = loadFromBootstrapSql();
    } catch {
        // loaders already recorded a specific failure
    }

    if (!chain || !initSql || !bootstrap) {
        report();
        return;
    }

    const sources = [
        { name: 'migrations chain', db: chain, apply: null },
        { name: 'INIT_SQL', db: initSql, apply: null },
        { name: 'schema.sql', db: bootstrap, apply: null },
    ];

    // A. structural parity, with the migration chain as the reference because
    // it is the path production actually runs.
    compareStructure(sources[0], [sources[1], sources[2]]);

    // B. behavioural parity. Re-load each source fresh per case so cases cannot
    // contaminate one another, and so the same apply logic is exercised.
    const appliers = [
        { name: 'migrations chain', apply: (db) => { for (const name of migrationFiles()) db.exec(fs.readFileSync(path.join(migrationsDir, name), 'utf8')); } },
        { name: 'INIT_SQL', apply: (db) => { for (const s of initSqlStatements()) db.exec(s); } },
        { name: 'schema.sql', apply: (db) => db.exec(fs.readFileSync(bootstrapSqlPath, 'utf8')) },
    ];

    const maxDepth = readMaxFolderDepth();
    if (maxDepth !== null) {
        runInvariants(appliers, maxDepth);
    }

    report();

    function report() {
        for (const note of notes) console.log(`note: ${note}`);
        if (failures.length > 0) {
            console.error(`\nSchema integrity check FAILED with ${failures.length} problem(s):`);
            for (const message of failures) console.error(`  - ${message}`);
            console.error('\nThe database layer is the source of truth for folder/bookmark invariants.');
            console.error('Fix the schema source named above, or the application constant it disagrees with.');
            process.exitCode = 1;
            return;
        }
        const tables = listObjects(chain, 'table').length;
        const indexes = listObjects(chain, 'index').length;
        const triggers = listObjects(chain, 'trigger').length;
        console.log(
            `Schema integrity check passed: ${migrationFiles().length} migrations, `
            + `${tables} tables / ${indexes} indexes / ${triggers} triggers verified on a real engine, `
            + 'identical across migrations, INIT_SQL and schema.sql.',
        );
    }
}

let cachedInitStatements = null;
function initSqlStatements() {
    if (cachedInitStatements) return cachedInitStatements;
    const source = fs.readFileSync(schemaTsPath, 'utf8');
    cachedInitStatements = new Function(
        `${source.replace(/export\s+const\s+INIT_SQL/, 'const INIT_SQL')}\nreturn INIT_SQL;`,
    )();
    return cachedInitStatements;
}

main();
