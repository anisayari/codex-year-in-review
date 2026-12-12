# Codex Year in Review

How many tokens did you eat this year? Which typo kept coming back? When did you send the most prompts?

Get one **1122 × 2048 PNG** made from your own local Codex history. The poster is in English and ends with a 24-hour activity chart.

## Paste this into Codex

Open Codex on the computer where you usually use it. Copy this one line into a chat.

```text
Use https://github.com/anisayari/codex-year-in-review to generate my Codex Year in Review from my local history and show me the PNG.
```

<details>
<summary>En français</summary>

```text
Utilise https://github.com/anisayari/codex-year-in-review pour générer mon bilan Codex de l’année à partir de mon historique local et montre-moi le PNG.
```

</details>

For a one-time recap, Codex can clone this repository into a temporary directory, read [SKILL.md](.agents/skills/codex-year-in-review/SKILL.md), and run the generator. Ask for a specific year if you like. The default is January 1 through today in your local time zone.

<p align="center">
  <a href="preview.png"><img src="preview.png" width="430" alt="Example poster showing a chrome terminal key eating mint tokens, coding stats, a typo, a clock and a 24-hour activity chart"></a>
  <br>
  <em>Example made with fictional data.</em>
</p>

## Keep the skill

To use it again from other workspaces, give Codex this installation prompt.

```text
Use $skill-installer to install https://github.com/anisayari/codex-year-in-review/tree/main/.agents/skills/codex-year-in-review
```

In a new Codex chat, ask `Use $codex-year-in-review to generate my recap and show me the PNG.`

## Run it yourself

Use Node.js 24 and a local Chrome, Chromium or Edge browser. The generator uses built-in Node modules. The artwork, clock face and fonts ship with the skill.

```sh
git clone --depth 1 https://github.com/anisayari/codex-year-in-review.git
cd codex-year-in-review
node .agents/skills/codex-year-in-review/scripts/review.mjs
```

The PNG goes into the current directory as `codex-year-in-review-YYYY.png`. If the file exists, choose another name with `--output`. The generator checks the destination before scanning and verifies the dimensions, chunk checksums and final PNG marker before saving.

On Linux, the generator sends the self-contained poster to Chromium over a private pipe and waits for the fonts and images to load. This works on browsers where the standalone `--screenshot` command hangs. The browser must support `--remote-debugging-pipe`. No debugging port is opened.

Scanning large archives can take several minutes. The 60-second timeout starts when the browser launches. If the browser times out or exits without writing a PNG, try `--browser` with another local Chromium executable that supports headless screenshots. A failed capture leaves the output path available for a retry.

| Option | Purpose |
| --- | --- |
| `--year YYYY` | Choose a calendar year. |
| `--output FILE.png` | Choose a fresh filename for the poster. |
| `--codex-home DIR` | Read a specific local profile. Defaults to `CODEX_HOME` or `~/.codex`. |
| `--browser PATH` | Use a particular Chromium executable. |

## How the numbers work

The generator reads active and archived sessions (JSONL, gzip and Zstandard), CLI history and local SQLite indexes. It processes each conversation's files in order and uses read-only indexes to recover missing items. It renders a local page in a temporary browser profile. Raw conversations stay on your machine. The poster contains aggregate counts, a time zone and words selected from a fixed public vocabulary. Project names, paths, account details and prompt excerpts are excluded.

| Metric | What counts |
| --- | --- |
| Tokens | Unique responses, changes in older cumulative counters and eligible whole-thread totals. The generator reconciles repeated snapshots when a file rotates and excludes unverified inherited usage. Logged agent runs count. Cached input and reasoning each count once. |
| Projects | Projects registered during the year. Profiles without a registry show distinct workspaces used. |
| Activity | Personal messages grouped by local calendar day and hour. A matched CLI send uses its original time, even when saved after midnight or on January 1. Known automated turns stay excluded during recovery. Streaks use consecutive calendar days. |
| Code | Added and removed lines from successful recorded patches in recognized languages. The scanner filters generated files, dependencies and replayed patches. Separate edits count. Manual edits and shell writes without recorded diffs can be absent. |
| Typo | A recurring typo paired with its correct spelling. A limited vocabulary keeps the text shareable. Common words or day and night counts fill this section when a pair is unavailable. |

If the generator warns about missing or incomplete sessions, the poster uses the records it could verify. Local counts can differ from billing totals. If token counters are missing, the headline uses prompt volume. An empty profile produces an explanation.

## Test the generator

Run the history tests with Node.js 24. The export tests also require a local Chrome, Chromium or Edge browser.

```sh
node --test test/recap.test.mjs
node --test test/export.test.mjs
```

The tests use temporary synthetic profiles. GitHub Actions checks UTC, Paris, New York and Kathmandu on pull requests and pushes to `main`, and renders a sample PNG in Chrome.

This is an independent community project. The bundled fonts use the SIL Open Font License. [DM Sans](.agents/skills/codex-year-in-review/assets/OFL-DM-Sans.txt) · [Space Mono](.agents/skills/codex-year-in-review/assets/OFL-Space-Mono.txt)
