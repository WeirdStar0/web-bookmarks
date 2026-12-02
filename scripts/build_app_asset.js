const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const appTemplatePath = path.join(repoRoot, 'src', 'client', 'app.js');
const fragmentsDir = path.join(repoRoot, 'src', 'client', 'fragments');
const outputPath = path.join(repoRoot, 'src', 'templates', 'appAsset.ts');
const fragmentNames = ['state', 'data', 'views', 'helpers', 'actions', 'imports', 'drag'];

const appTemplate = fs.readFileSync(appTemplatePath, 'utf8');
const fragments = fragmentNames.map((name) => {
    const fragmentPath = path.join(fragmentsDir, `${name}.js`);
    return fs.readFileSync(fragmentPath, 'utf8').trim();
});

/**
 * Fragments are joined with a comma to form one object literal. If a fragment's
 * last line is a `//` comment, the separating comma lands INSIDE that comment
 * and the object literal stops parsing — a SyntaxError pointing at an unrelated
 * line. Give such a fragment a trailing newline so the comma starts its own
 * line. Fragments that do not end in a line comment are left byte-identical, so
 * this guard does not churn the committed bundle.
 */
const endsInLineComment = (text) => {
    const lastLine = text.slice(text.lastIndexOf('\n') + 1);
    const marker = lastLine.indexOf('//');
    if (marker === -1) return false;
    // Ignore a `//` that is inside a quoted string, e.g. url: 'https://x'.
    const before = lastLine.slice(0, marker);
    const quotes = (before.match(/['"`]/g) || []).length;
    return quotes % 2 === 0;
};

const source = appTemplate.replace(
    '__APP_FRAGMENTS_PLACEHOLDER__',
    fragments.map((fragment) => (endsInLineComment(fragment) ? `${fragment}\n` : fragment)).join(',\n\n'),
);

try {
    new Function(source);
} catch (error) {
    // Surface which fragment is at fault instead of an anonymous offset.
    throw new Error(
        `build_app_asset: assembled client source is not valid JavaScript (${error.message}). `
        + `Check src/client/app.js and src/client/fragments/*.js (order: ${fragmentNames.join(', ')}).`,
    );
}

const output = `// Generated from src/client/app.js by scripts/build_app_asset.js
export const appAssetSource = ${JSON.stringify(source)};
`;

fs.writeFileSync(outputPath, output, 'utf8');
