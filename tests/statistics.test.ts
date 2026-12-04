import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { Observation } from "../src/review.ts";
import { updateStatistics } from "../src/statistics.ts";

const skills = [
	{ name: "debugging", description: "Investigate failures." },
	{ name: "manual-check", description: "Confirm a deployment.", disableModelInvocation: true },
];

function turn(id: string, at: string, uses: Observation["uses"] = []): Observation {
	return { id, at, uses, skills, request: "Private request", trace: ["Private trace"] };
}

test("retains lifetime and weekly skill counts beyond the caller's current sample", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "skill-statistics-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const old = turn("old", "2026-07-26T23:59:59Z", [
		{ name: "debugging", method: "command" },
		{ name: "debugging", method: "read" },
		{ name: "debugging", method: "read" },
		{ name: "manual-check", method: "command" },
	]);
	const current = turn("current", "2026-07-27T00:00:00Z");
	const cancelled = turn("cancelled", "2026-07-28T00:00:00Z");
	await updateStatistics(dir, [old], [{ observationId: old.id, applicable: ["debugging", "manual-check"] }]);
	await updateStatistics(dir, [current, cancelled], []);
	await updateStatistics(dir, [], [{ observationId: current.id, applicable: ["debugging", "debugging"] }]);
	await updateStatistics(dir, [old], [{ observationId: old.id, applicable: ["debugging"] }]);

	const summary = await readFile(join(dir, "statistics.md"), "utf8");
	assert.match(summary, /Assessed 2\/3 observed turns\./);
	assert.match(summary, /Skill use observed on 1\/3 turns\./);
	assert.match(summary, /\| debugging \| 1 \| 1 \| 1 \| 2 \| 1 \| 1 \| 50% \| 1 \| 0 \|/);
	assert.match(summary, /\| manual-check \| 1 \| 0 \| 1 \| 0 \| 0 \| 0 \| — \| 0 \| 0 \|/);
	assert.match(summary, /\| 2026-07-20 \| debugging \| 1 \| 1 \| 1 \| 1 \| 1 \| 0 \| 100% \| 1 \| 0 \|/);
	assert.match(summary, /\| 2026-07-27 \| debugging \| 0 \| 0 \| 0 \| 1 \| 0 \| 1 \| 0% \| 0 \| 0 \|/);
	assert.doesNotMatch(summary, /Private request|Private trace/);
});

test("a recurring finding accumulates distinct cited turns across replays", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "skill-statistics-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const finding = { kind: "friction", key: "retry", label: "Repeated retry" } as const;
	await updateStatistics(dir, [turn("a", "2026-06-08T12:00:00Z")], [], [
		{ ...finding, evidenceIds: ["a", "a", "missing"] },
	]);
	await updateStatistics(dir, [turn("b", "2026-07-14T12:00:00Z")], [], [
		{ ...finding, evidenceIds: ["a", "b", "b"] },
	]);

	const summary = await readFile(join(dir, "statistics.md"), "utf8");
	assert.match(summary, /\| Recurring friction \| Repeated retry \| 2 \| 2026-06-08 \| 2026-07-14 \|/);
});

test("concurrent processes publish a cumulative snapshot of the shared store", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "skill-statistics-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const moduleUrl = new URL("../src/statistics.ts", import.meta.url).href;
	const script = `
		import { updateStatistics } from ${JSON.stringify(moduleUrl)};
		const [directory, id] = process.argv.slice(1);
		await updateStatistics(directory, [{ id, at: "2026-12-01T10:00:00Z", request: "", skills: [], uses: [] }],
			[{ observationId: id, applicable: [] }]);
	`;
	const writeFromProcess = (id: string) => promisify(execFile)(process.execPath, [
		"--disable-warning=ExperimentalWarning", "--input-type=module", "--eval", script, dir, id,
	]);
	await Promise.all([writeFromProcess("a"), writeFromProcess("b")]);

	const summary = await readFile(join(dir, "statistics.md"), "utf8");
	assert.match(summary, /Assessed 2\/2 observed turns\./);
	assert.match(summary, /\| 2026-11-30 \| 2 \| 2 \| 0 \|/);
});
