import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import app from '../../src/index';
import { resetInitState } from '../../src/middleware/init';
import { createEnv, TEST_INITIAL_ADMIN_PASSWORD, type TestEnv } from '../helpers';

/**
 * Username-enumeration timing oracle.
 *
 * /api/login used to gate the password verification behind `username === dbUser`,
 * so a request with a wrong username returned before any PBKDF2 derivation while
 * a wrong password for the RIGHT username paid the full cost (~4 ms at the 25k
 * default factor). Response time therefore revealed whether a username existed.
 *
 * Counting derivations is deterministic; measuring wall-clock time in CI is not.
 * These tests instrument crypto.subtle.deriveBits and assert that a login attempt
 * performs the same number of derivations regardless of whether the username
 * matches.
 */
describe('login timing oracle', () => {
    let env: TestEnv;
    let originalDeriveBits: SubtleCrypto['deriveBits'];
    let derivations: number;

    beforeEach(() => {
        env = createEnv();
        resetInitState();
        derivations = 0;
        // `crypto` is an ambient global in the Workers runtime; reference it
        // directly rather than via globalThis, which the configured lib types
        // do not declare a `crypto` member on.
        originalDeriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
        Object.defineProperty(crypto.subtle, 'deriveBits', {
            configurable: true,
            writable: true,
            value: (...args: Parameters<SubtleCrypto['deriveBits']>) => {
                derivations += 1;
                return originalDeriveBits(...args);
            },
        });
    });

    afterEach(() => {
        Object.defineProperty(crypto.subtle, 'deriveBits', {
            configurable: true,
            writable: true,
            value: originalDeriveBits,
        });
    });

    async function login(username: string, password: string) {
        return app.fetch(new Request('https://example.com/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
            body: JSON.stringify({ username, password }),
        }), env);
    }

    it('runs the same number of derivations for a wrong username as for a wrong password', async () => {
        // Establish the account with a real login first.
        const bootstrap = await login('admin', TEST_INITIAL_ADMIN_PASSWORD);
        expect(bootstrap.status).toBe(200);

        derivations = 0;
        const wrongPassword = await login('admin', 'definitely-the-wrong-password');
        const derivationsForWrongPassword = derivations;

        derivations = 0;
        const wrongUsername = await login('nobody-here', 'definitely-the-wrong-password');
        const derivationsForWrongUsername = derivations;

        // Both must fail identically...
        expect(wrongPassword.status).toBe(401);
        expect(wrongUsername.status).toBe(401);
        expect(await wrongPassword.json()).toEqual(await wrongUsername.json());

        // ...and must cost the same. Before the fix the wrong-username case
        // performed ZERO derivations, which is the oracle.
        expect(derivationsForWrongPassword).toBeGreaterThan(0);
        expect(derivationsForWrongUsername).toBe(derivationsForWrongPassword);
    });

    it('does not reveal a username through a differing response body', async () => {
        await login('admin', TEST_INITIAL_ADMIN_PASSWORD);

        const wrongUser = await login('some-other-user', 'wrong-password-here');
        const wrongPass = await login('admin', 'wrong-password-here');

        expect(wrongUser.status).toBe(wrongPass.status);
        expect(await wrongUser.json()).toEqual(await wrongPass.json());
    });

    it('still rejects a correct password paired with the wrong username', async () => {
        await login('admin', TEST_INITIAL_ADMIN_PASSWORD);

        // The critical regression risk of this fix: verifying unconditionally
        // must not accidentally authenticate on password alone.
        const response = await login('not-admin', TEST_INITIAL_ADMIN_PASSWORD);

        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ error: 'INVALID_CREDENTIALS' });
    });

    it('still authenticates the correct username and password', async () => {
        const response = await login('admin', TEST_INITIAL_ADMIN_PASSWORD);

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ success: true });
    });
});
