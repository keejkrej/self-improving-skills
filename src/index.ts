import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, open, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  formatSkillsForPrompt,
  parseSessionEntries,
  parseSkillBlock,
  type BeforeAgentStartEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type Skill as PiSkill,
} from "@earendil-works/pi-coding-agent";
import {
  buildReviewPrompt,
  formatReview,
  parseReview,
  REVIEW_SYSTEM_PROMPT,
  type Observation,
  type Review,
  type ReviewInput,
  type Skill,
  type TurnAssessment,
} from "./review.ts";
import { updateStatistics, type StatisticsFinding } from "./statistics.ts";

const OBSERVATION_ENTRY = "self-improving-skills.observation.v1";
const ASSESSMENT_ENTRY = "self-improving-skills.assessment.v1";
const REQUEST_LIMIT = 2_000;
const DESCRIPTION_LIMIT = 500;
const TRACE_ENTRIES = 10;
const TRACE_CHARACTERS = 1_500;
const TRACE_ENTRY_LIMIT = 500;
const HISTORY_SESSIONS = 20;
const HISTORY_CANDIDATES = 60;
const HISTORY_FILE_BYTES = 2 * 1024 * 1024;
const HISTORY_HEADER_BYTES = 64 * 1024;
const HISTORY_TURNS = 300;
const HISTORY_TIMEOUT = 5_000;
const HISTORY_REFRESH = 60_000;
const PREVIOUS_EVIDENCE_TURNS = 12;
const REVIEW_INPUT_LIMIT = 30_000;
const REVIEW_OUTPUT_LIMIT = 6_000;
const REVIEW_TIMEOUT = 45_000;

interface History {
  observations: Map<string, Observation>;
  assessments: Map<string, TurnAssessment>;
  findings: Map<string, Omit<StatisticsFinding, "evidenceIds"> & { evidenceIds: Set<string> }>;
  warning?: string;
}

function emptyHistory(): History {
  return { observations: new Map(), assessments: new Map(), findings: new Map() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isObservation(value: unknown): value is Observation {
  return isRecord(value) && typeof value.id === "string" && typeof value.at === "string"
    && typeof value.request === "string"
    && (value.trace === undefined || Array.isArray(value.trace)
      && value.trace.every((line: unknown) => typeof line === "string"))
    && Array.isArray(value.skills) && value.skills.every((skill: unknown) => isRecord(skill)
      && typeof skill.name === "string" && typeof skill.description === "string"
      && (skill.disableModelInvocation === undefined || typeof skill.disableModelInvocation === "boolean"))
    && Array.isArray(value.uses) && value.uses.every((use: unknown) => isRecord(use)
      && typeof use.name === "string" && (use.method === "command" || use.method === "read"));
}

function isAssessment(value: unknown): value is TurnAssessment {
  return isRecord(value) && typeof value.observationId === "string" && Array.isArray(value.applicable)
    && value.applicable.every((name: unknown) => typeof name === "string");
}

function isFinding(value: unknown): value is StatisticsFinding {
  return isRecord(value) && (value.kind === "coverage-gap" || value.kind === "friction" || value.kind === "revision")
    && typeof value.key === "string" && typeof value.label === "string" && Array.isArray(value.evidenceIds)
    && value.evidenceIds.every((id: unknown) => typeof id === "string");
}

function addEntries(history: History, entries: ReturnType<typeof parseSessionEntries>): void {
  for (const entry of entries) {
    if (!entry || entry.type !== "custom") continue;
    if (entry.customType === OBSERVATION_ENTRY && isObservation(entry.data)) {
      history.observations.set(entry.data.id, entry.data);
    } else if (entry.customType === ASSESSMENT_ENTRY && isRecord(entry.data) && Array.isArray(entry.data.turns)) {
      for (const turn of entry.data.turns) {
        if (isAssessment(turn)) history.assessments.set(turn.observationId, turn);
      }
      if (!Array.isArray(entry.data.findings)) continue;
      for (const finding of entry.data.findings) {
        if (!isFinding(finding)) continue;
        const key = `${finding.kind}\0${finding.key}`;
        const prior = history.findings.get(key);
        if (prior) {
          for (const id of finding.evidenceIds) prior.evidenceIds.add(id);
        } else {
          history.findings.set(key, { ...finding, evidenceIds: new Set(finding.evidenceIds) });
        }
      }
    }
  }
}

async function loadOtherSessions(ctx: ExtensionContext): Promise<History> {
  const history = emptyHistory();
  const manager = ctx.sessionManager;
  const activeFile = manager.getSessionFile();
  if (!activeFile) return history;

  const signal = AbortSignal.timeout(HISTORY_TIMEOUT);
  const dir = manager.getSessionDir();
  const activeKey = fileKey(activeFile, dir);
  const cwdKey = fileKey(manager.getCwd(), ctx.cwd);
  const candidates = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    signal.throwIfAborted();
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const path = join(dir, entry.name);
    if (fileKey(path, dir) === activeKey) continue;
    try {
      candidates.push({ path, modified: (await stat(path)).mtimeMs });
    } catch {
      // Other Pi instances can remove files while history is being scanned.
    }
  }
  candidates.sort((a, b) => b.modified - a.modified);

  // Inspect same-cwd headers first, then parse only recent tails of matching sessions.
  // This avoids rereading large transcripts or mixing projects in a shared --session-dir.
  let matched = 0;
  for (const { path } of candidates.slice(0, HISTORY_CANDIDATES)) {
    signal.throwIfAborted();
    try {
      const file = await open(path, "r");
      try {
        const header = Buffer.alloc(HISTORY_HEADER_BYTES);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        const endOfHeader = header.subarray(0, bytesRead).indexOf(10);
        if (endOfHeader < 0) continue;
        const [session] = parseSessionEntries(header.toString("utf8", 0, endOfHeader));
        if (session?.type !== "session" || typeof session.cwd !== "string"
          || fileKey(session.cwd, ctx.cwd) !== cwdKey) continue;

        const { size } = await file.stat();
        const start = Math.max(0, size - HISTORY_FILE_BYTES);
        const tail = Buffer.alloc(size - start);
        const read = await file.read(tail, 0, tail.length, start);
        const body = tail.subarray(0, read.bytesRead);
        const nextLine = start === 0 ? -1 : body.indexOf(10);
        if (start === 0 || nextLine >= 0) {
          addEntries(history, parseSessionEntries(body.toString("utf8", nextLine + 1)));
        }
        matched++;
      } finally {
        await file.close();
      }
    } catch {
      // A disappearing or unreadable peer file must not lose the active session's review.
    }
    if (matched >= HISTORY_SESSIONS) break;
  }
  return history;
}

function fileKey(path: string, cwd: string): string {
  const input = path.replace(/^@/, "").replace(/^~(?=[/\\]|$)/, () => homedir());
  let absolute = resolve(cwd, input);
  try {
    absolute = realpathSync.native(absolute);
  } catch {
    // Keep comparison meaningful if a skill was removed after discovery.
  }
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function locators(systemPrompt: string): Set<string> {
  const block = /<available_skills>\s*([\s\S]*?)<\/available_skills>/.exec(systemPrompt)?.[1] ?? "";
  return new Set([...block.matchAll(/<location>([^\n]+)<\/location>/g)].map((match) => match[1]));
}

function catalog(skills: readonly PiSkill[], systemPrompt: string): Skill[] {
  const shown = locators(systemPrompt);
  return skills.map((skill) => {
    const locator = /<location>([^\n]+)<\/location>/.exec(formatSkillsForPrompt([skill]))?.[1];
    return {
      name: skill.name,
      description: skill.description.slice(0, DESCRIPTION_LIMIT),
      disableModelInvocation: !locator || !shown.has(locator),
    };
  });
}

function commandKey(name: string, args: string): string {
  return `${name}\0${args.trim().slice(0, REQUEST_LIMIT)}`;
}

function requestExcerpt(text: string): string {
  return text.trim().slice(0, REQUEST_LIMIT) || "[No task text supplied]";
}

function withoutImageHints(text: string): string {
  return text.replace(/(?:^|\n\n)(?:\[Image(?: omitted:| converted from|: original) [^\]\n]+\](?:\n|$))+$/, "");
}

function extractRequest(
  text: string,
  skills: readonly PiSkill[],
  pending: Map<string, number>,
  cwd: string,
): { request: string; skillName?: string } {
  const block = parseSkillBlock(text);
  if (!block || !skills.some(({ name, filePath }) => name === block.name
    && fileKey(filePath, cwd) === fileKey(block.location, cwd))) return { request: text };

  // Use the raw command to find the real closing tag if the skill itself contains an example tag.
  // Pi appends generated image hints after expansion, so try the original args with and without them.
  let suffix = "";
  for (const closing of text.matchAll(/\n<\/skill>(?:\n\n|$)/g)) {
    suffix = text.slice(closing.index + closing[0].length);
    for (const args of [suffix, withoutImageHints(suffix)]) {
      const key = commandKey(block.name, args);
      const count = pending.get(key) ?? 0;
      if (!count) continue;
      if (count === 1) pending.delete(key);
      else pending.set(key, count - 1);
      return { request: args, skillName: block.name };
    }
  }

  // A validated expansion can contain skill instructions even when its raw input was missed.
  return { request: withoutImageHints(suffix) };
}

function addTrace(observation: Observation, line: string): void {
  const trace = observation.trace ??= [];
  trace.push(line.slice(0, TRACE_ENTRY_LIMIT));
  while (trace.length > TRACE_ENTRIES || trace.reduce((size, item) => size + item.length, 0) > TRACE_CHARACTERS) {
    trace.shift();
  }
}

async function reviewWithDeadline<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("Skill review timed out after 45 seconds.");
      reject(error);
      controller.abort(error);
    }, REVIEW_TIMEOUT);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function selectReviewInput(
  current: Observation[],
  previous: Observation[],
  currentCatalog: Skill[],
  inputLimit: number,
): { input: ReviewInput; prompt: string } {
  const recent = previous.slice(-PREVIOUS_EVIDENCE_TURNS);
  const input = { current, previous: recent, catalog: currentCatalog };
  let prompt = buildReviewPrompt(input);
  while (recent.length && Buffer.byteLength(prompt) + Buffer.byteLength(REVIEW_SYSTEM_PROMPT) > inputLimit) {
    recent.shift();
    prompt = buildReviewPrompt(input);
  }
  if (Buffer.byteLength(prompt) + Buffer.byteLength(REVIEW_SYSTEM_PROMPT) > inputLimit) {
    throw new Error("This loop's requests and skill catalog exceed the review input budget.");
  }
  return { input, prompt };
}

function reportDirectory(ctx: ExtensionContext): string | undefined {
  if (!ctx.sessionManager.getSessionFile()) return undefined;
  const cwd = fileKey(ctx.sessionManager.getCwd(), ctx.cwd);
  const label = basename(cwd).replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 40) || "project";
  const hash = createHash("sha256").update(cwd).digest("hex").slice(0, 12);
  return join(ctx.sessionManager.getSessionDir(), "skills-reviews", `${label}-${hash}`);
}

async function saveReport(dir: string, markdown: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(dir, `${timestamp}-${randomUUID()}.md`);
  await writeFile(file, markdown + "\n", { mode: 0o600, flag: "wx" });
  return file;
}

function findingKey(label: string): string {
  const lowercase = label.normalize("NFKC").toLowerCase();
  return lowercase.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim() || lowercase.trim();
}

function reviewFindings(review: Review): StatisticsFinding[] {
  return [
    ...review.gaps.map(({ summary, evidence }): StatisticsFinding => ({
      kind: "coverage-gap", key: findingKey(summary), label: summary, evidenceIds: evidence,
    })),
    ...review.friction.map(({ summary, evidence }): StatisticsFinding => ({
      kind: "friction", key: findingKey(summary), label: summary, evidenceIds: evidence,
    })),
    ...review.revisions.map(({ skill, evidence }): StatisticsFinding => ({
      kind: "revision", key: skill, label: skill, evidenceIds: evidence,
    })),
  ];
}

function warn(ctx: ExtensionContext, prefix: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const warning = `${prefix}: ${message}`;
  if (ctx.hasUI) ctx.ui.notify(warning, "warning");
  else process.stderr.write(`${warning}\n`);
}

export default function selfImprovingSkills(pi: ExtensionAPI): void {
  let options: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
  let loop: Observation[] = [];
  let active: Observation | undefined;
  let paths: Map<string, string> | undefined;
  let completed = false;
  const pendingCommands = new Map<string, number>();
  let otherSessions: { expires: number; history: Promise<History> } | undefined;

  function finishObservation(): void {
    if (!active) return;
    const observation = active;
    active = undefined;
    pi.appendEntry(OBSERVATION_ENTRY, observation);
  }

  pi.on("session_start", () => {
    options = undefined;
    loop = [];
    active = undefined;
    paths = undefined;
    completed = false;
    pendingCommands.clear();
    otherSessions = undefined;
  });

  pi.on("input", (event) => {
    if (!event.streamingBehavior) pendingCommands.clear();
    const command = /^\/skill:([^ ]+)(?: ([\s\S]*))?$/.exec(event.text);
    if (command) {
      const key = commandKey(command[1], command[2] ?? "");
      pendingCommands.set(key, (pendingCommands.get(key) ?? 0) + 1);
    }
  });

  pi.on("before_agent_start", (event) => {
    // Pi mutates these options in place as before_agent_start handlers run.
    options = event.systemPromptOptions;
    paths = undefined;
  });

  pi.on("message_start", ({ message }, ctx) => {
    if (message.role !== "user") return;
    finishObservation();
    const text = typeof message.content === "string" ? message.content
      : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    const skills = options?.skills ?? [];
    const { request, skillName } = extractRequest(text, skills, pendingCommands, ctx.cwd);
    active = {
      id: randomUUID(),
      at: new Date(message.timestamp).toISOString(),
      request: requestExcerpt(request),
      skills: catalog(skills, ctx.getSystemPrompt()),
      uses: skillName ? [{ name: skillName, method: "command" }] : [],
    };
    loop.push(active);
  });

  pi.on("message_end", ({ message }) => {
    if (!active || message.role !== "assistant") return;
    const text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
    if (text) addTrace(active, `Assistant: ${text}`);
  });

  pi.on("tool_result", (event, ctx) => {
    if (!active) return;
    addTrace(active, `Tool: ${event.toolName} (${event.isError ? "error" : "success"})`);
    if (event.toolName !== "read" || event.isError || typeof event.input.path !== "string") return;
    const builtin = pi.getAllTools().some(({ name, sourceInfo }) => name === "read" && sourceInfo.path === "builtin:read");
    if (!builtin) return;
    paths ??= new Map((options?.skills ?? []).map(({ filePath, name }) => [fileKey(filePath, ctx.cwd), name]));
    const name = paths.get(fileKey(event.input.path, ctx.cwd));
    if (name && !active.uses.some((use) => use.name === name && use.method === "read")) {
      active.uses.push({ name, method: "read" });
    }
  });

  pi.on("agent_end", ({ messages }) => {
    const last = messages.findLast(({ role }) => role === "assistant");
    completed = last?.role === "assistant" && last.stopReason !== "aborted" && last.stopReason !== "error";
  });

  pi.on("agent_settled", async (event, ctx) => {
    const current = loop;
    const shouldReview = completed && !event.aborted;
    loop = [];
    options = undefined;
    paths = undefined;
    completed = false;
    pendingCommands.clear();
    if (!current.length) return;

    const directory = reportDirectory(ctx);
    let statisticsObservations: readonly Observation[] = current;
    let statisticsAssessments: TurnAssessment[] = [];
    let statisticsFindings: StatisticsFinding[] = [];
    try {
      finishObservation();
      if (!shouldReview && !directory) return;

      // Refresh peer sessions at most once per minute. Always include current-session progress.
      if (shouldReview && (!otherSessions || Date.now() >= otherSessions.expires)) {
        const previousCache = otherSessions?.history;
        const history = loadOtherSessions(ctx).catch(async () => {
          const previous = await previousCache ?? emptyHistory();
          return { ...previous, warning: "Peer session history could not be refreshed for this review." };
        });
        otherSessions = { expires: Date.now() + HISTORY_REFRESH, history };
      }
      const cached = await otherSessions?.history ?? emptyHistory();
      const history = {
        observations: new Map(cached.observations),
        assessments: new Map(cached.assessments),
        findings: new Map([...cached.findings].map(([key, finding]) => [
          key, { ...finding, evidenceIds: new Set(finding.evidenceIds) },
        ])),
      };
      addEntries(history, ctx.sessionManager.getEntries());
      const currentIds = new Set(current.map(({ id }) => id));
      const previous = [...history.observations.values()].filter(({ id }) => !currentIds.has(id))
        .sort((a, b) => a.at.localeCompare(b.at)).slice(-HISTORY_TURNS);
      const previousAssessments = previous.flatMap(({ id }) => {
        const assessment = history.assessments.get(id);
        return assessment ? [assessment] : [];
      });
      if (directory) {
        statisticsObservations = [...previous, ...current];
        statisticsAssessments = previousAssessments;
        const observationIds = new Set(statisticsObservations.map(({ id }) => id));
        statisticsFindings = [...history.findings.values()].flatMap((finding) => {
          const evidenceIds = [...finding.evidenceIds].filter((id) => observationIds.has(id));
          return evidenceIds.length ? [{ ...finding, evidenceIds }] : [];
        });
      }
      if (!shouldReview) return;
      const model = ctx.model;
      if (!model) throw new Error("No Pi model is selected.");
      const maxTokens = Math.min(model.maxTokens, REVIEW_OUTPUT_LIMIT, Math.floor(model.contextWindow / 4));
      const inputLimit = Math.min(REVIEW_INPUT_LIMIT, (model.contextWindow - maxTokens) * 2);
      const { input, prompt } = selectReviewInput(current, previous, current.at(-1)?.skills ?? [], inputLimit);
      const response = await reviewWithDeadline((signal) => ctx.modelRegistry.streamSimple(model, {
        systemPrompt: REVIEW_SYSTEM_PROMPT,
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      }, { maxTokens, signal }).result());
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        throw new Error(response.errorMessage ?? "Skill review did not finish.");
      }
      pi.appendUsage({ kind: "skill_review", provider: response.provider, model: response.model, usage: response.usage });
      const body = response.content.filter((part) => part.type === "text").map(({ text }) => text).join("");
      const review = parseReview(body, input, previousAssessments);
      const findings = directory ? reviewFindings(review) : [];
      statisticsAssessments = [...statisticsAssessments, ...review.turns];
      statisticsFindings.push(...findings);
      const rendered = formatReview(review, input, previousAssessments, previous);
      const markdown = cached.warning ? `${rendered}\n\n> ${cached.warning}` : rendered;
      let report: string | undefined;
      try {
        if (directory) report = await saveReport(directory, markdown);
      } finally {
        pi.appendEntry(ASSESSMENT_ENTRY, { turns: review.turns, report, findings });
      }
      if (ctx.hasUI && (!report || review.gaps.length || review.revisions.length || review.friction.length)) {
        ctx.ui.notify(report ? `Skill review saved to ${report}` : markdown, "info");
      }
    } catch (error) {
      warn(ctx, "Skill review failed", error);
    } finally {
      if (directory) {
        try {
          await updateStatistics(directory, statisticsObservations, statisticsAssessments, statisticsFindings);
        } catch (error) {
          warn(ctx, "Skill statistics update failed", error);
        }
      }
    }
  });
}
