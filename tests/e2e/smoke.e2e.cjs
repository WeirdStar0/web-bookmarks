const { test, expect } = require('@playwright/test');

const ADMIN_PASSWORD = 'local-development-only';
const EXPECTED_PRELOGIN_401 = 'Failed to load resource: the server responded with a status of 401 (Unauthorized)';

function alpineClick(page, expression) {
    return page.locator(`button[\\@click="${expression}"]`).first();
}

// This smoke test mutates the local D1 database, so CI intentionally runs it once
// against the fresh per-job Wrangler local state instead of retrying in place.
test('critical browser journey works without Alpine or CSP errors', async ({ page }) => {
    const pageErrors = [];
    const consoleErrors = [];
    let signedIn = false;

    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
        if (message.type() !== 'error') return;
        const text = message.text();
        // Chrome logs the expected unauthenticated auth probe as a resource error.
        // Ignore only that exact 401 before login; the same error after login still fails the smoke test.
        if (!signedIn && text === EXPECTED_PRELOGIN_401) return;
        consoleErrors.push(text);
    });

    await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (event) => {
            window.__cspViolations.push({
                blockedURI: event.blockedURI,
                violatedDirective: event.violatedDirective,
            });
        });
    });

    await page.goto('/');

    await expect(page.locator('#loginUsername')).toBeVisible();
    await page.locator('#loginUsername').fill('admin');
    await page.locator('#loginPassword').fill(ADMIN_PASSWORD);
    await page.locator('#loginUsername').locator('xpath=ancestor::form').locator('button[type="submit"]').click();

    await expect(page.locator('[x-show="loggedIn"]')).toBeVisible();
    signedIn = true;

    // Exercise method calls, modal state, writes, and x-for rendering.
    await alpineClick(page, 'openFolderModal()').click();
    await expect(page.locator('#folderNameInput')).toBeVisible();
    await page.locator('#folderNameInput').fill('E2E Folder');
    await alpineClick(page, 'createFolder()').click();
    await expect(page.locator('#folderNameInput')).toBeHidden();
    await expect(page.getByText('E2E Folder', { exact: true }).first()).toBeVisible();

    await alpineClick(page, 'openBookmarkModal()').click();
    await expect(page.locator('#bookmarkTitleInput')).toBeVisible();
    await page.locator('#bookmarkTitleInput').fill('E2E Bookmark');
    await page.locator('#bookmarkUrlInput').fill('https://example.com/e2e');
    await page.locator('#bookmarkFolderSelect').click();
    await page.getByRole('option', { name: 'E2E Folder', exact: true }).click();
    await alpineClick(page, 'createBookmark()').click();
    await expect(page.locator('#bookmarkTitleInput')).toBeHidden();

    // Enter the folder through rendered UI and verify the bookmark binding.
    await page.getByText('E2E Folder', { exact: true }).first().click();
    await expect(page.locator('a[href="https://example.com/e2e"]')).toBeVisible();

    // Exercise assignment expressions and settings modal wiring.
    await alpineClick(page, 'settingsMenuOpen = !settingsMenuOpen').click();
    await alpineClick(page, 'openSettingsModal()').click();
    await expect(page.locator('#settingsUsernameInput')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#settingsUsernameInput')).toBeHidden();

    // Exercise the trash view switch.
    await alpineClick(page, 'goToTrash()').click();

    // Return home, delete the folder, verify it moves to trash, restore it, delete again, and permanently delete it.
    await alpineClick(page, 'goToAllBookmarks()').click();
    const folderCard = page.locator('.folder-item', { hasText: 'E2E Folder' }).first();
    await expect(folderCard).toBeVisible();
    await folderCard.hover();
    await folderCard.locator('button[\\@click\\.stop="deleteFolder(folder.id)"]').click();
    await alpineClick(page, 'executeConfirm()').click();
    await expect(folderCard).toBeHidden();

    await alpineClick(page, 'goToTrash()').click();
    const trashedFolderCard = page.locator('.folder-item', { hasText: 'E2E Folder' }).first();
    await expect(trashedFolderCard).toBeVisible();
    await trashedFolderCard.hover();
    await trashedFolderCard.locator('button[\\@click\\.stop="restoreFolder(folder.id)"]').click();
    await expect(trashedFolderCard).toBeHidden();

    await alpineClick(page, 'goToAllBookmarks()').click();
    await expect(folderCard).toBeVisible();
    await folderCard.hover();
    await folderCard.locator('button[\\@click\\.stop="deleteFolder(folder.id)"]').click();
    await alpineClick(page, 'executeConfirm()').click();
    await expect(folderCard).toBeHidden();

    await alpineClick(page, 'goToTrash()').click();
    await expect(trashedFolderCard).toBeVisible();
    await trashedFolderCard.hover();
    await trashedFolderCard.locator('button[\\@click\\.stop="permanentDeleteFolder(folder.id)"]').click();
    await alpineClick(page, 'executeConfirm()').click();
    await expect(trashedFolderCard).toBeHidden();

    const cspViolations = await page.evaluate(() => window.__cspViolations);
    expect(cspViolations, 'CSP violations').toEqual([]);
    expect(pageErrors, 'uncaught browser errors').toEqual([]);
    expect(consoleErrors, 'unexpected browser console errors').toEqual([]);
});
