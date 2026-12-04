# Generate a Codex Year in Review

When the user asks for their personal recap, follow [the bundled skill](.agents/skills/codex-year-in-review/SKILL.md) and run its local generator. A one-time review works from a clone. Keep the output in the user's original workspace and show them the finished PNG.

For code changes, run `node --test test/recap.test.mjs` with the synthetic fixtures. Run `node --test test/export.test.mjs` with a local Chromium browser to verify the CLI and PNG export. Use fictional numbers for public examples.
