/**
 * The pinned render clock shared by `preview` and its Antigravity and Claude synthetic fixtures.
 *
 * Preview renders against this instant, and both payloads compute their reset times from it. The
 * Claude transcript's record timestamps and its modification time are literals written in the
 * minutes before it (`./claudeFixture.ts`), so they have to be rewritten if it moves. With the
 * clock pinned and every timestamp fixed against it, two runs on any machine produce identical
 * bytes.
 */
export const PREVIEW_RENDER_TIME = new Date("2026-08-10T12:00:00.000Z");
