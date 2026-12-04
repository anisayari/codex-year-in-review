---
name: codex-year-in-review
description: "Generate a single shareable Codex Year in Review PNG from local Codex sessions. Use for a personal Codex Wrapped, annual coding recap, or year-in-review infographic."
---

# Codex Year in Review

Create the poster on the computer that holds the user's Codex history. Use the script next to this file for both the measurements and the finished artwork.

1. Select the requested calendar year or use the current year by default. Choose a writable PNG path in the user's original workspace, outside any temporary checkout. Use a fresh filename if it already exists.
2. Locate Node.js 24 and Chrome, Chromium or Edge. Prefer available local runtimes, including a bundled Node binary. The generator uses built-in modules and the included artwork and fonts. With an older Node and downloads available, `npx --yes node@24` can run the same script. If the browser lives outside the usual locations, including a Playwright cache, add `--browser "/absolute/path/to/executable"`.
3. Run this command from the skill folder, substituting the chosen output path. When running elsewhere, resolve `scripts/review.mjs` relative to this SKILL.md.

   ```sh
   node scripts/review.mjs --output "/absolute/path/to/codex-year-in-review.png"
   ```

   Add `--year YYYY` for a specific year. The script reads `CODEX_HOME` or `~/.codex`. Use `--codex-home DIR` for a profile the user identifies. A large profile can take several minutes. Let both the session scan and any local index recovery finish.
4. Check the resulting 1122 × 2048 PNG, including the 24 bars and the final row of hour labels. Display the image inline and include its file link. If the generator warns about missing or incomplete records, explain in the user's language that the poster uses the local activity it could verify. Avoid presenting token counts as a billing statement.

The output is one anonymous English poster. Keep all raw history on the user's machine. Use the bundled assets directly. The script handles missing counters and fallback sections. If no personal history is accessible, explain what was missing and ask for the correct local profile. Keep the example image for illustration only.
