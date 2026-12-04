# Self-improving skills for Pi

This Pi extension records skill use while you work and automatically reviews recent conversation history after each completed run. It tracks usage and estimated hit rates over time and reports missed skill opportunities, recurring work that could use a new skill, and repeated problems that cost time.

## Try it

Use Pi 1.8.0 and Node.js 22.19 or later. From this checkout, start an interactive session with the extension loaded.

```sh
pi -e ./src/index.ts
```

To monitor a different project, start Pi in that project and pass the absolute path to this checkout’s `src/index.ts`. The working directory determines which project’s observations are recorded and reviewed. [Pi extension documentation](https://docs.pi.dev/latest/extensions)

Work normally for a few requests. For an explicit use, invoke an installed skill with `/skill:<name>` and include a task for it. After a successful run with user input, Pi asks your current model to assess the run and its recent history. Failed or interrupted runs can still contribute observations.

For ongoing use, run `pi install ./self-improving-skills` from the directory above this checkout. Start Pi as usual in later sessions to load the local package. [Install a local Pi package](https://docs.pi.dev/latest/packages#install-and-manage-packages)

## Find the reports and statistics

Open `skills-reviews/<project-name>-<hash>/` inside your Pi session directory. `statistics.md` shows the project’s history. Each timestamped Markdown file shows a single review and its recent evidence. Interactive Pi shows the review path when it finds a skill gap, a revision, or recurring friction. By default, Pi groups sessions by working directory under `~/.pi/agent/sessions/`. Using `--session-dir` to select a different directory gives the project a separate statistics history. [Pi session storage](https://docs.pi.dev/latest/sessions#control-session-storage)

## Statistics over time

The extension updates `statistics.md` from the local `statistics.sqlite` database after each run that records a request. It shows lifetime totals and per-skill rates, with the same breakdown for each of the latest 12 active weeks. Weeks begin on Monday in UTC. Older weeks remain in the database.

Observed request totals include requests with no assessment, such as a cancelled run or a failed review. A request with a valid judgment counts as assessed even when no skill applies. Only model-assessed applicable skill/request pairs contribute to estimated hit rates. For each skill, repeated reads on the same request count once, and a request that uses both a read and a command counts once in the combined total.

The extension can import up to 300 prior observations and their assessments from available session records. A stable request ID prevents double-counting when a session is rescanned or forked. Lifetime totals cover the records imported or collected by the extension.

Tracked findings come from reviews that recorded structured evidence. They count distinct supporting requests and show the first and latest evidence dates. Coverage gaps and recurring friction are grouped by normalized summary, which folds case, punctuation, and spacing. Revisions are grouped by skill name. Earlier Markdown reports remain available to read individually.

The model still reviews a bounded sample. A review uses the current session and up to 20 recent saved sessions from the same working directory. History from other sessions refreshes at most once per minute. Each review report includes rolling counts for up to 300 earlier requests. The model sees up to 12 earlier requests and their available activity as evidence of recurrence. Updating the statistics does not make additional model calls.

## What the review finds

| Finding | Evidence |
| --- | --- |
| Observed use | Pi expanded an explicit `/skill:<name>` command or recorded a successful `read` of the skill file. |
| Missed existing skill | The review model judged a skill available for automatic invocation to be applicable to a request with no observed use of that skill. |
| Coverage gap | The review model identified a reusable workflow for which none of the available skills were a good fit. |
| Recurring friction | Recent activity shows a repeated problem, such as retrying a failed step. The report includes a workaround when the history shows one that helped. This can surface independently of any skill proposal. |

The estimated hit rate is the share of applicable skill/request pairs with an observed use. The model is asked to judge applicability from each request and its skill catalog. The extension then matches those judgments against the skill-loading signals locally. A request can have multiple applicable skills. Explicit-only skills can appear in the usage totals and can count as existing coverage for a workflow. They are excluded from automatic misses and the estimated hit rate. Shell reads and references to instructions loaded in earlier turns can fall outside the observations. The rate depends on the review model’s judgment and the requests in the sample. [How Pi loads skills](https://docs.pi.dev/latest/skills#understand-how-skills-load)

Findings cite excerpts from the relevant requests. A single uncovered request can surface as a gap. A new `SKILL.md` draft requires at least two distinct requests and evidence of how the work was done. A recurring-friction finding also requires evidence from at least two requests. A revision proposal can supply a replacement `description` for the existing skill's frontmatter and explain which requests motivated it. Save an approved draft as `<skill-name>/SKILL.md` in one of your skills directories. Run `/reload` in Pi after applying your changes. [Apply and validate skills in Pi](https://docs.pi.dev/latest/skills#validate-and-share-a-skill)

## Data and model calls

Each assessment uses one extra, tool-free request to the active model through its configured provider. It runs outside the working conversation and uses the provider’s usual quota. Pi waits for bounded session history reads, up to 45 seconds for the model, and the report write. The assessment includes bounded excerpts of current and recent requests, visible assistant text, tool names and success or failure, and skill names and descriptions. Raw tool arguments and results, image contents, private reasoning, and structured records of which skills loaded stay out of the review payload. Details quoted in visible assistant replies can still appear in excerpts. [Pi model registry](https://docs.pi.dev/latest/extensions#ctxmodelregistry-ctxmodel-ctxthinkinglevel-ctxscopedmodels)

The prompt and evidence have a 30,000-byte budget, with a lower limit for smaller model contexts. The extension trims earlier requests first. If the current requests and skill catalog still exceed the budget, or the provider fails, the extension keeps the observations and reports that the assessment failed.

The extension stores observations and judgments as custom entries in Pi session files and writes the reports and statistics locally, including in headless mode. With `--no-session`, assessments still run in memory and leave no persistent statistics. Interactive Pi displays the report text in this mode.

## Verify locally

```sh
npm ci
npm run typecheck
npm test
```
