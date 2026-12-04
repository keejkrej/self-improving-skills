import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { SkillUse } from "../src/review.ts";

const extensionPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const skillName = "review-notes";
const skillDescription = "Use when asked to prepare weekly review notes.";

interface RequestEvidence {
	id: string;
	request: string;
}

interface ReviewEvidence {
	current: (RequestEvidence & { catalog: number })[];
	previous: RequestEvidence[];
	catalogs: { name: string }[][];
	activity: { id: string; trace: string[] }[];
}

function assertObservation(session: SessionManager, request: string, uses: SkillUse[]) {
	const observation = session.getEntries().findLast((entry) =>
		entry.type === "custom" && entry.customType === "self-improving-skills.observation.v1");
	assert.ok(observation?.type === "custom" && observation.data && typeof observation.data === "object");
	assert.ok("request" in observation.data && "uses" in observation.data);
	assert.equal(observation.data.request, request);
	assert.deepEqual(observation.data.uses, uses);
}

test("Pi reviews each settled run once and keeps project skill statistics across sessions", { timeout: 15_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-skill-observer-"));
	t.after(() => rm(root, { force: true, recursive: true }));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const sessionDir = join(agentDir, "sessions");
	const relativeSkillPath = join(".pi", "skills", skillName, "SKILL.md");
	const skillPath = join(cwd, relativeSkillPath);
	const unrelatedPath = join(cwd, "archive", skillName, "SKILL.md");
	const skillFile = `---\nname: ${skillName}\ndescription: ${skillDescription}\n---\n\nSummarize the week's updates.\n`;
	await mkdir(dirname(skillPath), { recursive: true });
	await mkdir(dirname(unrelatedPath), { recursive: true });
	await writeFile(skillPath, skillFile);
	await writeFile(unrelatedPath, skillFile);

	const faux = fauxProvider();
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	runtime.registerNativeProvider(faux.provider);

	const explicitRequest = "Prepare weekly review notes for June.";
	const automaticRequest = "Prepare weekly review notes for July.";
	const missedRequest = "Prepare weekly review notes for August.";
	const unassessedRequest = "Prepare weekly review notes for September.";
	const expectedTrace = new Map([
		[explicitRequest, ["Assistant: Done with June."]],
		[automaticRequest, ["Tool: read (success)", "Tool: read (error)", "Assistant: Done with July."]],
		[missedRequest, ["Tool: read (success)", "Tool: read (error)", "Assistant: Done with August."]],
		[unassessedRequest, ["Assistant: Done with September."]],
	]);
	const extensionErrors: unknown[] = [];
	let reviewCalls = 0;
	let settledRuns = 0;
	let malformedReplies = 0;

	function judge(request: string, previous: string[], malformed = false): FauxResponseFactory {
		return ({ messages }) => {
			reviewCalls++;
			assert.deepEqual(messages.map(({ role }) => role), ["system", "user"]);
			const [system, user] = messages;
			assert.ok(system.role === "system" && user.role === "user");
			assert.equal(system.toolsAdded?.length ?? 0, 0);
			const content = typeof user.content === "string" ? user.content : user.content.map((block) => {
				assert.equal(block.type, "text");
				return block.text;
			}).join("");
			const evidence: ReviewEvidence = JSON.parse(content);
			assert.equal(evidence.current.length, 1);
			const [turn] = evidence.current;
			assert.equal(turn.request, request);
			assert.ok(!Object.hasOwn(turn, "uses"));
			assert.ok(evidence.catalogs[turn.catalog].some(({ name }) => name === skillName));
			assert.deepEqual(evidence.previous.map(({ request }) => request).sort(), [...previous].sort());
			for (const { id, request } of [...evidence.current, ...evidence.previous]) {
				const activity = evidence.activity.find((item) => item.id === id);
				assert.ok(activity);
				for (const line of expectedTrace.get(request) ?? []) assert.ok(activity.trace.includes(line), line);
			}
			assert.doesNotMatch(JSON.stringify(evidence.activity), /Summarize the week's updates\.|missing\.md/);
			if (malformed) {
				malformedReplies++;
				return fauxAssistantMessage("This reply is deliberately not JSON.");
			}

			const earlierError = evidence.previous.find(({ request }) => request === automaticRequest);
			return fauxAssistantMessage(JSON.stringify({
				turns: [{ id: turn.id, applicable: [skillName] }],
				gaps: [],
				revisions: [],
				friction: earlierError ? [{
					summary: "Repeated file lookup failures",
					workaround: null,
					evidence: [earlierError.id, turn.id],
				}] : [],
			}));
		};
	}

	async function createSession() {
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			additionalExtensionPaths: [extensionPath],
		});
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getExtensions().errors, []);
		assert.ok(resourceLoader.getSkills().skills.some(({ name }) => name === skillName));
		const sessionManager = SessionManager.create(cwd, sessionDir);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: faux.getModel(),
			modelRuntime: runtime,
			resourceLoader,
			sessionManager,
			settingsManager,
			tools: ["read"],
		});
		await session.bindExtensions({ onError: (error) => extensionErrors.push(error) });
		session.subscribe(({ type }) => {
			if (type === "agent_settled") settledRuns++;
		});
		return { session, sessionManager };
	}

	const first = await createSession();
	try {
		faux.setResponses([
			({ messages }) => {
				const request = messages.findLast(({ role }) => role === "user");
				assert.match(JSON.stringify(request), /\[Image omitted:/);
				return fauxAssistantMessage("Done with June.");
			},
			judge(explicitRequest, []),
		]);
		await first.session.prompt(`/skill:${skillName} ${explicitRequest}`, {
			images: [{ type: "image", mimeType: "image/x-test", data: "AA==" }],
		});
		assert.equal(first.session.getLastAssistantText(), "Done with June.");
		assert.equal(first.session.messages.filter(({ role }) => role === "assistant").length, 1);
		assertObservation(first.sessionManager, explicitRequest, [{ name: skillName, method: "command" }]);
		assert.equal(reviewCalls, 1);
		assert.equal(settledRuns, 1);
	} finally {
		first.session.dispose();
	}

	const second = await createSession();
	try {
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("read", { path: relativeSkillPath }),
				fauxToolCall("read", { path: skillPath }),
				fauxToolCall("read", { path: join(cwd, "archive", "missing.md") }),
			], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done with July."),
			judge(automaticRequest, [explicitRequest]),
		]);
		await second.session.prompt(automaticRequest);
		assert.equal(second.session.getLastAssistantText(), "Done with July.");
		assertObservation(second.sessionManager, automaticRequest, [{ name: skillName, method: "read" }]);
		assert.equal(reviewCalls, 2);
		assert.equal(settledRuns, 2);

		await rm(skillPath);
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("read", { path: skillPath }),
				fauxToolCall("read", { path: unrelatedPath }),
			], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done with August."),
			judge(missedRequest, [explicitRequest, automaticRequest]),
		]);
		await second.session.prompt(missedRequest);
		assert.equal(second.session.getLastAssistantText(), "Done with August.");
		assert.equal(second.session.messages.filter(({ role }) => role === "assistant").length, 4);
		assertObservation(second.sessionManager, missedRequest, []);
		assert.equal(reviewCalls, 3);
		assert.equal(settledRuns, 3);
	} finally {
		second.session.dispose();
	}

	const reportRoot = join(sessionDir, "skills-reviews");
	const projects = await readdir(reportRoot);
	assert.equal(projects.length, 1);
	assert.match(projects[0], /^project-/);
	const reportDir = join(reportRoot, projects[0]);
	const reports = (await readdir(reportDir)).filter((name) => name.endsWith(".md") && name !== "statistics.md");
	assert.equal(reports.length, 3);
	const reportTexts = await Promise.all(reports.map((name) => readFile(join(reportDir, name), "utf8")));
	const missedReport = reportTexts.find((report) => report.includes(missedRequest));
	assert.ok(missedReport);
	assert.match(missedReport, /## Missed opportunities/);
	assert.match(missedReport, /\| review-notes \| 3 \| 2 \| 1 \| 1 \| 1 \| 66\.7% \|/);
	assert.match(missedReport, /## Recurring friction/);
	assert.match(missedReport, /Repeated file lookup failures/);

	const statisticsPath = join(reportDir, "statistics.md");
	assert.match(await readFile(statisticsPath, "utf8"), /Assessed 3\/3 observed turns\./);
	const firstTranscript = first.sessionManager.getSessionFile();
	assert.ok(firstTranscript);
	await rename(firstTranscript, join(root, "archived-first-session.jsonl"));
	await writeFile(skillPath, skillFile);

	const third = await createSession();
	try {
		faux.setResponses([
			fauxAssistantMessage("Done with September."),
			judge(unassessedRequest, [automaticRequest, missedRequest], true),
		]);
	await third.session.prompt(`/skill:${skillName} ${unassessedRequest}`);
		assert.equal(third.session.getLastAssistantText(), "Done with September.");
	assertObservation(third.sessionManager, unassessedRequest, [{ name: skillName, method: "command" }]);
		assert.equal(reviewCalls, 4);
		assert.equal(settledRuns, 4);
	} finally {
		third.session.dispose();
	}

	assert.deepEqual(extensionErrors, []);
	assert.equal(faux.getPendingResponseCount(), 0);
	assert.equal(faux.state.callCount, 10);
	assert.equal(malformedReplies, 1);
	const statistics = await readFile(statisticsPath, "utf8");
	assert.match(statistics, /Assessed 3\/4 observed turns\./);
	assert.match(statistics, /Skill use observed on 3\/4 turns\./);
	assert.match(statistics, /\| review-notes \| 2 \| 1 \| 3 \| 3 \| 2 \| 1 \| 66\.7% \|/);
	assert.match(statistics, /\| Recurring friction \| Repeated file lookup failures \| 2 \|/);
	assert.doesNotMatch(statistics, /Prepare weekly review notes for|Done with September/);
	const finalReports = (await readdir(reportDir)).filter((name) => name.endsWith(".md") && name !== "statistics.md");
	assert.deepEqual(finalReports.sort(), reports.sort());
});
