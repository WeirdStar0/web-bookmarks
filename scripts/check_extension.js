const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const extensionDir = path.join(rootDir, 'extension');
const distDir = path.join(rootDir, 'dist_extensions');
const packageJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const sourceManifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
const localeDir = path.join(extensionDir, '_locales');
const prohibitedRemoteReferences = /google\.com\/s2|fonts\.googleapis\.com|fonts\.gstatic\.com/i;
const workerEntryPath = path.join(rootDir, 'src', 'index.ts');

function fail(message) {
    throw new Error(`Extension quality check failed: ${message}`);
}

function readJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
        fail(`invalid JSON at ${path.relative(rootDir, filePath)}: ${error.message}`);
    }
}

if (sourceManifest.version !== packageJson.version) {
    fail(`extension manifest version ${sourceManifest.version} does not match package version ${packageJson.version}`);
}
if (!Array.isArray(sourceManifest.optional_host_permissions) || !sourceManifest.optional_host_permissions.includes('https://*/*')) {
    fail('source manifest must retain HTTPS optional host permission for user-selected servers');
}
if (sourceManifest.host_permissions) {
    fail('source manifest must not request install-time host permissions');
}

const sourceFiles = ['popup.html', 'popup.js', 'styles.css'].map((name) => path.join(extensionDir, name));
const popupSource = fs.readFileSync(path.join(extensionDir, 'popup.js'), 'utf8');
const workerEntry = fs.readFileSync(workerEntryPath, 'utf8');
for (const requiredFragment of ["'Idempotency-Key'", 'flushPendingSaves', 'queuePendingSavesOperation', 'pendingSavesOperation', 'includeBookmarks=false', 'offlineCachedMode', 'getExtensionOrigin', 'renderPendingSaves', 'pendingStorageFailed', 'apiBaseGeneration', 'setActiveApiBase', "state: 'superseded'", 'BOOKMARK_REQUEST_TIMEOUT_MS', 'signal: controller.signal', 'result.then(finish, fail)', 'Failed to read extension storage', 'withPendingSavesStorageLock', "navigator.locks.request('web-bookmarks-pending-saves'", 'refreshPendingSavesFromStorage', 'handleStorageChanges', 'chrome.storage?.onChanged?.addListener(handleStorageChanges)', 'Failed to persist folder cache', 'Failed to persist extension login state', 'Failed to persist last selected folder']) {
    if (!popupSource.includes(requiredFragment)) fail(`missing required offline sync behavior ${requiredFragment}`);
}
execFileSync(process.execPath, [path.join(rootDir, 'scripts', 'test_extension_pending_queue.js')], { stdio: 'inherit' });
if (!workerEntry.includes("'Idempotency-Key'")) {
    fail('Worker CORS configuration must allow the Idempotency-Key header');
}
for (const filePath of sourceFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    if (prohibitedRemoteReferences.test(content)) {
        fail(`prohibited third-party favicon or font reference found in ${path.relative(rootDir, filePath)}`);
    }
}

const popupHtml = fs.readFileSync(path.join(extensionDir, 'popup.html'), 'utf8');
for (const requiredFragment of ['role="tablist"', 'role="tree"', 'role="alert"', 'aria-live="polite"', 'id="retryPendingSavesBtn"', 'id="extensionOrigin"', 'id="pendingSavesPanel"']) {
    if (!popupHtml.includes(requiredFragment)) {
        fail(`missing required accessibility marker ${requiredFragment}`);
    }
}

execFileSync(process.execPath, ['--check', path.join(extensionDir, 'popup.js')], { stdio: 'inherit' });

const locales = fs.readdirSync(localeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
const defaultMessages = readJson(path.join(localeDir, 'zh_CN', 'messages.json'));
const expectedKeys = Object.keys(defaultMessages).sort();

// Compare the FULL union of keys in both directions. The previous check only
// looked for keys missing relative to zh_CN, so a locale carrying an extra key
// passed silently — which is how `language` survived in 5 locales and was
// absent from 6 without the gate noticing either way.
const allLocaleKeys = new Set();
const messagesByLocale = new Map();
for (const locale of locales) {
    const messages = readJson(path.join(localeDir, locale, 'messages.json'));
    messagesByLocale.set(locale, messages);
    for (const key of Object.keys(messages)) allLocaleKeys.add(key);
}
const unionKeys = [...allLocaleKeys].sort();

for (const locale of locales) {
    const messages = messagesByLocale.get(locale);
    const keys = new Set(Object.keys(messages));

    const missing = unionKeys.filter((key) => !keys.has(key));
    if (missing.length > 0) {
        fail(`${locale} is missing locale keys present in other locales: ${missing.join(', ')}`);
    }
    const extra = [...keys].filter((key) => !expectedKeys.includes(key));
    if (extra.length > 0) {
        fail(`${locale} defines keys absent from the default locale (zh_CN): ${extra.join(', ')}`);
    }

    for (const key of keys) {
        const entry = messages[key];
        if (typeof entry?.message !== 'string' || entry.message.length === 0) {
            fail(`${locale}.${key} must provide a non-empty message`);
        }
        const unsupported = Object.keys(entry).filter((field) => field !== 'message' && field !== 'description');
        if (unsupported.length > 0) {
            fail(`${locale}.${key} uses unsupported field(s): ${unsupported.join(', ')}`);
        }
    }
}

// Every key the UI actually references must resolve. A missing key makes
// chrome.i18n.getMessage() return "", and localizeDom() guards with `if (msg)`,
// so the element silently keeps its hardcoded English text — a failure mode no
// amount of locale-file comparison catches.
const popupHtmlSource = fs.readFileSync(path.join(extensionDir, 'popup.html'), 'utf8');
const referencedKeys = new Set();
for (const match of popupHtmlSource.matchAll(/data-i18n(?:-placeholder|-title|-aria-label)?="([^"]+)"/g)) {
    referencedKeys.add(match[1]);
}
for (const match of popupSource.matchAll(/getMessage\(\s*'([^']+)'\s*\)/g)) {
    referencedKeys.add(match[1]);
}
for (const match of popupSource.matchAll(/__MSG_([A-Za-z0-9_@]+)__/g)) {
    referencedKeys.add(match[1]);
}
const manifestSource = fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8');
for (const match of manifestSource.matchAll(/__MSG_([A-Za-z0-9_@]+)__/g)) {
    referencedKeys.add(match[1]);
}
const unresolved = [...referencedKeys].filter((key) => !allLocaleKeys.has(key)).sort();
if (unresolved.length > 0) {
    fail(`popup/manifest reference locale keys that no locale defines: ${unresolved.join(', ')}`);
}

// Keys defined everywhere but never referenced are dead weight in 11 files.
const deadKeys = unionKeys.filter((key) => !referencedKeys.has(key)
    && !/(^|_)ext(Name|Desc)$/.test(key));
if (deadKeys.length > 0) {
    fail(`locale keys are defined but never referenced by popup.html, popup.js or manifest.json: ${deadKeys.join(', ')}`);
}

// The product name is user-visible in the popup header and the store listing,
// so a stale brand in one locale is a real defect rather than a translation
// preference. Compare against the default locale's extName.
const brandName = defaultMessages.extName?.message;
if (!brandName) {
    fail('default locale must define extName');
} else {
    for (const locale of locales) {
        const name = messagesByLocale.get(locale).extName?.message;
        if (name && name !== brandName) {
            fail(`${locale}.extName is "${name}" but the default locale uses "${brandName}"; the product name must be identical in every locale`);
        }
    }
}

for (const browser of ['chrome', 'edge', 'firefox']) {
    const browserDir = path.join(distDir, browser);
    const manifestPath = path.join(browserDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) fail(`missing ${browser} build artifact`);
    const manifest = readJson(manifestPath);
    if (manifest.version !== packageJson.version) fail(`${browser} manifest version is out of sync`);
    if (!Array.isArray(manifest.optional_host_permissions)) fail(`${browser} artifact lost optional host permissions`);

    const popupPath = path.join(browserDir, 'popup.js');
    execFileSync(process.execPath, ['--check', popupPath], { stdio: 'inherit' });
    const artifactContent = `${fs.readFileSync(path.join(browserDir, 'popup.html'), 'utf8')}\n${fs.readFileSync(popupPath, 'utf8')}`;
    if (prohibitedRemoteReferences.test(artifactContent)) fail(`${browser} artifact contains prohibited third-party references`);

    // The built tree ships its own copy of _locales. Comparing only the manifest
    // version let a stale locale directory ship silently — the same class of
    // defect as a missing key, one layer further out.
    const artifactLocaleDir = path.join(browserDir, '_locales');
    if (!fs.existsSync(artifactLocaleDir)) fail(`${browser} artifact is missing its _locales directory`);
    for (const locale of locales) {
        const sourcePath = path.join(localeDir, locale, 'messages.json');
        const artifactPath = path.join(artifactLocaleDir, locale, 'messages.json');
        if (!fs.existsSync(artifactPath)) {
            fail(`${browser} artifact is missing locale ${locale}`);
            continue;
        }
        if (fs.readFileSync(sourcePath, 'utf8') !== fs.readFileSync(artifactPath, 'utf8')) {
            fail(`${browser} artifact locale ${locale} differs from extension/_locales; run "npm run build:ext"`);
        }
    }
    const artifactLocales = fs.readdirSync(artifactLocaleDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    const unexpected = artifactLocales.filter((name) => !locales.includes(name));
    if (unexpected.length > 0) {
        fail(`${browser} artifact ships unexpected locale(s): ${unexpected.join(', ')}`);
    }
}

const firefoxManifest = readJson(path.join(distDir, 'firefox', 'manifest.json'));
const firefoxMinVersion = firefoxManifest.browser_specific_settings?.gecko?.strict_min_version;
if (!firefoxMinVersion) {
    fail('Firefox build must define browser_specific_settings.gecko.strict_min_version');
} else {
    // The declared floor must actually support every manifest key the build
    // relies on, or the artifact installs on a browser that cannot run it.
    // Checking only for the key's PRESENCE let `strict_min_version: "109.0"`
    // ship alongside optional_host_permissions, which Firefox only gained in
    // 128 (MDN browser-compat-data) — leaving the popup permanently unable to
    // request host access on 109-127.
    const minimums = [];
    if (firefoxManifest.optional_host_permissions) {
        minimums.push({ key: 'optional_host_permissions', version: 128 });
    }
    if (firefoxManifest.host_permissions) {
        minimums.push({ key: 'host_permissions', version: 128 });
    }
    if (firefoxManifest.manifest_version === 3 && firefoxManifest.action) {
        minimums.push({ key: 'action (MV3)', version: 109 });
    }
    const declared = Number.parseFloat(String(firefoxMinVersion));
    if (!Number.isFinite(declared)) {
        fail(`Firefox strict_min_version "${firefoxMinVersion}" is not a parseable version`);
    }
    for (const requirement of minimums) {
        if (declared < requirement.version) {
            fail(
                `Firefox strict_min_version is ${firefoxMinVersion}, but the manifest uses `
                + `${requirement.key}, which Firefox supports only from ${requirement.version}. `
                + `Raise strict_min_version in scripts/build_extensions.js to at least ${requirement.version}.`,
            );
        }
    }
}

console.log(`Extension quality check passed for ${locales.length} locales and 3 browser artifacts.`);
