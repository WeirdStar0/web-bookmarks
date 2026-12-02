import { describe, it, expect, beforeEach } from 'vitest';
import app from '../../src/index';
import { resetInitState } from '../../src/middleware/init';
import { createEnv, login, MockD1Database, compareBinary, sqliteLikeToRegExp, likeTermFromPattern, type TestEnv } from '../helpers';

/**
 * Regression coverage for two behaviours that were previously UNTESTABLE because
 * MockD1Database's own SQL dispatch shadowed the real query branches:
 *
 *   1. /api/search's folder-name LIKE filter never ran — the mock matched a
 *      broader prefix first and returned every folder.
 *   2. /api/search's bookmark ordering was ASC (oldest first) because the
 *      `created_at DESC` branch was unreachable, while production is DESC.
 *
 * Both are now dispatched correctly. These tests pin the corrected semantics,
 * and the helper-level cases pin the SQLite semantics the mock now mirrors
 * (case-insensitive ASCII LIKE, BINARY collation) so a future refactor cannot
 * quietly reintroduce a JavaScript-flavoured approximation.
 */
describe('search fidelity', () => {
    let env: TestEnv;

    beforeEach(() => {
        env = createEnv();
        resetInitState();
    });

    function seedFolder(db: MockD1Database, id: number, name: string, parentId: number | null = null) {
        const now = new Date().toISOString();
        db.folders.push({
            id, name, parent_id: parentId, sort_order: 0, is_deleted: 0,
            created_at: now, updated_at: now,
        });
    }

    function seedBookmark(
        db: MockD1Database,
        id: number,
        title: string,
        url: string,
        createdAt: string,
        folderId: number | null = null,
        description: string | null = null,
    ) {
        db.bookmarks.push({
            id, title, url, description, folder_id: folderId, sort_order: 0, is_deleted: 0,
            created_at: createdAt, updated_at: createdAt,
        });
    }

    async function search(cookie: string, query: string) {
        const response = await app.fetch(new Request(`https://example.com/api/search?q=${encodeURIComponent(query)}`, {
            method: 'GET',
            headers: { Cookie: cookie, Origin: 'https://example.com' },
        }), env);
        expect(response.status).toBe(200);
        return response.json() as Promise<{ folders: { id: number; name: string }[]; bookmarks: { id: number; title: string }[] }>;
    }

    it('filters folders by name instead of returning every folder', async () => {
        const cookie = await login(env);
        const db = env.DB as unknown as MockD1Database;
        seedFolder(db, 1, 'Zebra Folder');
        seedFolder(db, 2, 'apple folder');
        seedFolder(db, 3, 'Mango Folder');

        const result = await search(cookie, 'Zebra');

        // Previously this returned all three folders: the LIKE branch was dead.
        expect(result.folders.map((f) => f.name)).toEqual(['Zebra Folder']);
    });

    it('matches folder names case-insensitively, as SQLite LIKE does', async () => {
        const cookie = await login(env);
        const db = env.DB as unknown as MockD1Database;
        seedFolder(db, 1, 'GitHub Repos');
        seedFolder(db, 2, 'gitlab mirror');

        const upper = await search(cookie, 'GITHUB');
        const lower = await search(cookie, 'github');

        // SQLite's LIKE is ASCII case-insensitive; String.includes() is not.
        expect(upper.folders.map((f) => f.name)).toEqual(['GitHub Repos']);
        expect(lower.folders.map((f) => f.name)).toEqual(['GitHub Repos']);
    });

    it('returns search bookmarks newest-first (ORDER BY created_at DESC)', async () => {
        const cookie = await login(env);
        const db = env.DB as unknown as MockD1Database;
        seedBookmark(db, 1, 'hit older', 'https://example.org/old', '2026-01-01T00:00:00.000Z');
        seedBookmark(db, 2, 'hit newer', 'https://example.org/new', '2026-06-01T00:00:00.000Z');
        seedBookmark(db, 3, 'unrelated', 'https://example.org/other', '2026-03-01T00:00:00.000Z');

        const result = await search(cookie, 'hit');

        // Previously this was ['hit older', 'hit newer'] — production returns DESC.
        expect(result.bookmarks.map((b) => b.title)).toEqual(['hit newer', 'hit older']);
    });

    it('matches bookmark titles, urls and descriptions', async () => {
        const cookie = await login(env);
        const db = env.DB as unknown as MockD1Database;
        seedBookmark(db, 1, 'needle in title', 'https://example.org/a', '2026-01-01T00:00:00.000Z');
        seedBookmark(db, 2, 'plain', 'https://example.org/needle-path', '2026-01-02T00:00:00.000Z');
        seedBookmark(db, 3, 'described', 'https://example.org/c', '2026-01-03T00:00:00.000Z', null, 'needle in description');
        seedBookmark(db, 4, 'nothing', 'https://example.org/d', '2026-01-04T00:00:00.000Z');

        const result = await search(cookie, 'needle');

        expect(result.bookmarks.map((b) => b.id).sort()).toEqual([1, 2, 3]);
    });

    it('excludes trashed folders and bookmarks from search', async () => {
        const cookie = await login(env);
        const db = env.DB as unknown as MockD1Database;
        seedFolder(db, 1, 'needle folder');
        seedFolder(db, 2, 'needle folder trashed');
        db.folders[1].is_deleted = 1;
        seedBookmark(db, 1, 'needle bookmark', 'https://example.org/a', '2026-01-01T00:00:00.000Z');
        seedBookmark(db, 2, 'needle bookmark trashed', 'https://example.org/b', '2026-01-02T00:00:00.000Z');
        db.bookmarks[1].is_deleted = 1;

        const result = await search(cookie, 'needle');

        expect(result.folders.map((f) => f.name)).toEqual(['needle folder']);
        expect(result.bookmarks.map((b) => b.title)).toEqual(['needle bookmark']);
    });

    describe('mock fidelity helpers', () => {
        it('sqliteLikeToRegExp mirrors SQLite LIKE wildcards and ASCII case folding', () => {
            expect(sqliteLikeToRegExp('%zebra%').test('Zebra Folder')).toBe(true);
            expect(sqliteLikeToRegExp('%ZEBRA%').test('zebra folder')).toBe(true);
            // `_` matches exactly one character, not any sequence.
            expect(sqliteLikeToRegExp('a_c').test('abc')).toBe(true);
            expect(sqliteLikeToRegExp('a_c').test('abbc')).toBe(false);
            // The escape character makes the next wildcard literal.
            expect(sqliteLikeToRegExp('%\\%%').test('50% off')).toBe(true);
            expect(sqliteLikeToRegExp('%\\%%').test('no percent')).toBe(false);
            expect(sqliteLikeToRegExp('%\\_%').test('snake_case')).toBe(true);
        });

        it('compareBinary orders like SQLite BINARY, not like localeCompare', () => {
            const names = ['apple', 'Mango', 'Zebra'];
            const sorted = [...names].sort(compareBinary);
            // localeCompare would give ['apple', 'Mango', 'Zebra'].
            expect(sorted).toEqual(['Mango', 'Zebra', 'apple']);
            // And it must differ from the locale-aware comparator, or the fix is inert.
            expect([...names].sort((a, b) => a.localeCompare(b))).not.toEqual(sorted);
        });

        it('likeTermFromPattern unescapes the bound pattern', () => {
            expect(likeTermFromPattern('%50\\%%')).toBe('50%');
            expect(likeTermFromPattern('%snake\\_case%')).toBe('snake_case');
            expect(likeTermFromPattern('%back\\\\slash%')).toBe('back\\slash');
        });
    });
});
