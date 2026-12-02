const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const rootDir = path.resolve(__dirname, '..');

function getFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = typeof address === 'object' && address ? address.port : 0;
            server.close((err) => {
                if (err) reject(err);
                else resolve(port);
            });
        });
    });
}

async function waitForServer(baseUrl, child, getLogs, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child && child.exitCode !== null) {
            throw new Error(`wrangler dev exited prematurely with code ${child.exitCode}\n${getLogs()}`);
        }
        try {
            const res = await fetch(`${baseUrl}/`);
            if (res.status === 200) {
                return;
            }
        } catch {
            // Server is still booting.
        }
        await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(`Timed out waiting for ${baseUrl}\n${getLogs()}`);
}

function stopChild(child) {
    if (!child || child.exitCode !== null) return;
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
        child.kill('SIGTERM');
    }
}

async function runApiSmoke(baseUrl) {
    // 1. Login
    const loginRes = await fetch(`${baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ username: 'admin', password: 'local-development-only' }),
    });
    assert.equal(loginRes.status, 200, 'login should succeed');
    const setCookie = loginRes.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';')[0];
    assert.ok(cookie.startsWith('auth='), 'login should issue auth cookie');

    const req = async (method, reqPath, body) => {
        const isHtml = typeof body === 'string';
        const res = await fetch(`${baseUrl}${reqPath}`, {
            method,
            headers: {
                ...(body !== undefined ? { 'Content-Type': isHtml ? 'text/html' : 'application/json' } : {}),
                Cookie: cookie,
                Origin: baseUrl,
            },
            body: body !== undefined ? (isHtml ? body : JSON.stringify(body)) : undefined,
        });
        const text = await res.text();
        let json = null;
        try {
            json = text ? JSON.parse(text) : null;
        } catch {
            // Keep raw text when non-JSON.
        }
        return { status: res.status, text, json };
    };

    // 2. Create folders and bookmarks
    assert.equal((await req('POST', '/api/folders', { name: 'SmokeF1' })).status, 200);
    assert.equal((await req('POST', '/api/folders', { name: 'SmokeF2' })).status, 200);
    const data1 = await req('GET', '/api/data');
    assert.equal(data1.status, 200);
    const f1 = data1.json.folders.find((f) => f.name === 'SmokeF1')?.id;
    const f2 = data1.json.folders.find((f) => f.name === 'SmokeF2')?.id;
    assert.ok(f1 && f2, 'SmokeF1 and SmokeF2 should exist');

    assert.equal((await req('POST', '/api/folders', { name: 'Child', parent_id: f2 })).status, 200);
    const data2 = await req('GET', '/api/data');
    const childId = data2.json.folders.find((f) => f.name === 'Child' && f.parent_id === f2)?.id;
    assert.ok(childId, 'SmokeF2/Child should exist');

    assert.equal((await req('POST', '/api/bookmarks', {
        title: 'ChildBookmark',
        url: 'https://child.example.com',
        folder_id: childId,
    })).status, 200);
    assert.equal((await req('POST', '/api/bookmarks', {
        title: 'RootB1',
        url: 'https://b1.example.com',
    })).status, 200);
    assert.equal((await req('POST', '/api/bookmarks', {
        title: 'RootB2',
        url: 'https://b2.example.com',
    })).status, 200);

    const data3 = await req('GET', '/api/data');
    const b1 = data3.json.bookmarks.find((b) => b.title === 'RootB1')?.id;
    const b2 = data3.json.bookmarks.find((b) => b.title === 'RootB2')?.id;
    assert.ok(b1 && b2, 'RootB1 and RootB2 should exist');

    // 3. Duplicate active sibling folder name -> 409 FOLDER_EXISTS
    const dupRes = await req('POST', '/api/folders', { name: 'SmokeF1' });
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.json?.error, 'FOLDER_EXISTS');

    // 4. Folder reorder & readback verification
    const reorderFoldersRes = await req('PUT', '/api/folders/reorder', { orderedIds: [f2, f1] });
    assert.equal(reorderFoldersRes.status, 200, `folder reorder failed: ${reorderFoldersRes.text}`);
    const dataAfterFolderReorder = await req('GET', '/api/data');
    const f2After = dataAfterFolderReorder.json.folders.find((f) => f.id === f2);
    const f1After = dataAfterFolderReorder.json.folders.find((f) => f.id === f1);
    assert.ok(f2After.sort_order < f1After.sort_order, 'SmokeF2 should be ordered before SmokeF1');

    // 5. Bookmark reorder & readback verification
    const reorderBookmarksRes = await req('PUT', '/api/bookmarks/reorder', { orderedIds: [b2, b1] });
    assert.equal(reorderBookmarksRes.status, 200, `bookmark reorder failed: ${reorderBookmarksRes.text}`);
    const dataAfterBookmarkReorder = await req('GET', '/api/data');
    const b2After = dataAfterBookmarkReorder.json.bookmarks.find((b) => b.id === b2);
    const b1After = dataAfterBookmarkReorder.json.bookmarks.find((b) => b.id === b1);
    assert.ok(b2After.sort_order < b1After.sort_order, 'RootB2 should be ordered before RootB1');

    // 6. Soft-delete empty folder & nested folder
    const delF1 = await req('DELETE', `/api/folders/${f1}`);
    assert.equal(delF1.status, 200, `soft delete f1 failed: ${delF1.text}`);
    const delF2 = await req('DELETE', `/api/folders/${f2}`);
    assert.equal(delF2.status, 200, `soft delete f2 failed: ${delF2.text}`);

    // 7. Verify GET /api/trash contains soft-deleted subtree & bookmarks
    const trash1 = await req('GET', '/api/trash');
    assert.equal(trash1.status, 200);
    assert.ok(trash1.json.folders.some((f) => f.id === f1), 'SmokeF1 should be in trash');
    assert.ok(trash1.json.folders.some((f) => f.id === f2), 'SmokeF2 should be in trash');
    assert.ok(trash1.json.folders.some((f) => f.id === childId), 'Child should be in trash');
    assert.ok(trash1.json.bookmarks.some((b) => b.title === 'ChildBookmark'), 'ChildBookmark should be in trash');

    // 8. Restore nested folder subtree
    const restoreF2 = await req('POST', `/api/restore/folders/${f2}`);
    assert.equal(restoreF2.status, 200, `restore f2 failed: ${restoreF2.text}`);
    const dataAfterRestore = await req('GET', '/api/data');
    assert.ok(dataAfterRestore.json.folders.some((f) => f.id === f2), 'SmokeF2 should be active again');
    assert.ok(dataAfterRestore.json.folders.some((f) => f.id === childId), 'Child should be active again');
    const childData = await req('GET', `/api/data?folderId=${childId}`);
    assert.equal(childData.status, 200);
    assert.ok(childData.json.bookmarks.some((b) => b.title === 'ChildBookmark'), 'ChildBookmark should be active again');

    // 9. Recreate SmokeF1 then verify restoring trashed SmokeF1 returns 409 FOLDER_EXISTS
    assert.equal((await req('POST', '/api/folders', { name: 'SmokeF1' })).status, 200);
    const restoreConflict = await req('POST', `/api/restore/folders/${f1}`);
    assert.equal(restoreConflict.status, 409);
    assert.equal(restoreConflict.json?.error, 'FOLDER_EXISTS');

    // 10. Soft-delete bookmark then restore it
    assert.equal((await req('DELETE', `/api/bookmarks/${b1}`)).status, 200);
    const restoreB1 = await req('POST', `/api/restore/bookmarks/${b1}`);
    assert.equal(restoreB1.status, 200, `restore b1 failed: ${restoreB1.text}`);

    // 11. Soft-delete SmokeF2 again and permanently delete from trash
    assert.equal((await req('DELETE', `/api/folders/${f2}`)).status, 200);
    const permDelF2 = await req('DELETE', `/api/trash/folders/${f2}`);
    assert.equal(permDelF2.status, 200, `permanent delete f2 failed: ${permDelF2.text}`);
    const trashAfterPermDel = await req('GET', '/api/trash');
    assert.ok(!trashAfterPermDel.json.folders.some((f) => f.id === f2 || f.id === childId));
    assert.ok(!trashAfterPermDel.json.bookmarks.some((b) => b.title === 'ChildBookmark'));

    // 12. Empty search query returns folders: [] and bookmarks: []
    const emptySearch = await req('GET', '/api/search?q=');
    assert.equal(emptySearch.status, 200);
    assert.deepEqual(emptySearch.json, { folders: [], bookmarks: [] });

    // 13. Import nested sibling-named & same-named folders
    const importHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
    <DT><H3>Work</H3>
    <DL><p>
        <DT><H3>Docs</H3>
        <DL><p><DT><A HREF="https://work.example.com">Work Doc</A></DL><p>
    </DL><p>
    <DT><H3>Study</H3>
    <DL><p>
        <DT><H3>Docs</H3>
        <DL><p><DT><A HREF="https://study.example.com">Study Doc</A></DL><p>
    </DL><p>
    <DT><H3>Archive</H3>
    <DL><p>
        <DT><H3>Archive</H3>
        <DL><p><DT><A HREF="https://archive.example.com">Archive Doc</A></DL><p>
    </DL><p>
</DL><p>`;
    const importRes = await req('POST', '/api/import', importHtml);
    assert.equal(importRes.status, 200, `import failed: ${importRes.text}`);
    assert.deepEqual(importRes.json?.imported, { folders: 6, bookmarks: 3 });

    // 14. Delete everything and empty trash -> empty home & empty trash
    const allData = await req('GET', '/api/data');
    assert.equal(allData.status, 200);
    for (const bookmark of allData.json.bookmarks) {
        assert.equal((await req('DELETE', `/api/bookmarks/${bookmark.id}`)).status, 200);
    }
    for (const rootFolder of allData.json.folders.filter((f) => f.parent_id === null)) {
        assert.equal((await req('DELETE', `/api/folders/${rootFolder.id}`)).status, 200);
    }
    assert.equal((await req('DELETE', '/api/trash/empty')).status, 200);

    const finalData = await req('GET', '/api/data');
    assert.equal(finalData.status, 200);
    assert.deepEqual(finalData.json.folders, []);
    assert.deepEqual(finalData.json.bookmarks, []);

    const finalTrash = await req('GET', '/api/trash');
    assert.equal(finalTrash.status, 200);
    assert.deepEqual(finalTrash.json.folders, []);
    assert.deepEqual(finalTrash.json.bookmarks, []);
}

async function main() {
    if (process.env.SMOKE_BASE_URL) {
        await runApiSmoke(process.env.SMOKE_BASE_URL.replace(/\/$/, ''));
        console.log('Real D1 API smoke test passed against', process.env.SMOKE_BASE_URL);
        return;
    }

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-bookmarks-d1-smoke-'));
    const logs = [];
    const wranglerBin = path.join(rootDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    const child = spawn(
        process.execPath,
        [wranglerBin, 'dev', 'src/index.ts', '--ip', '127.0.0.1', '--port', String(port), '--persist-to', tempDir],
        {
            cwd: rootDir,
            stdio: ['ignore', 'pipe', 'pipe'],
        },
    );
    child.stdout.on('data', (chunk) => logs.push(chunk.toString()));
    child.stderr.on('data', (chunk) => logs.push(chunk.toString()));

    try {
        await waitForServer(baseUrl, child, () => logs.join(''));
        await runApiSmoke(baseUrl);
        console.log(`Real D1 API smoke test passed (14 checks on ${baseUrl}).`);
    } finally {
        stopChild(child);
        await new Promise((r) => setTimeout(r, 500));
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error('Real D1 API smoke test failed:', error);
    process.exitCode = 1;
});
