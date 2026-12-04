import assert from "node:assert/strict";
import test from "node:test";
import {
	buildReviewPrompt,
	formatReview,
	formatUsage,
	parseReview,
	type Observation,
	type ReviewInput,
	type TurnAssessment,
} from "../src/review.ts";

const debugging = { name: "debugging", description: "Investigate recurring defects." };
const manual = { name: "manual-check", description: "Confirm a deployment.", disableModelInvocation: true };

function turn(id: string, request: string, uses: Observation["uses"] = []): Observation {
	return { id, at: "2026-12-04T12:00:00Z", request, skills: [debugging, manual], uses };
}



const first = turn("a", "Find the cause of the recurring crash.", [
		{ name: "debugging", method: "read" },
		{ name: "debugging", method: "command" },
		{ name: "debugging", method: "read" },
]);
first.trace = ["The test runner picked up a stale environment. Reloading the fixture environment and rerunning worked."];
const explicit = turn("b", "Diagnose the stuck queue.", [{ name: "debugging", method: "command" }]);
const missed = turn("c", "Why does this worker hang on startup?");
missed.trace = ["The same test runner used stale environment variables. Refreshing the fixture environment fixed the rerun."];
const historicalGap = turn("d", "Summarize the changes for a release.", [{ name: "manual-check", method: "command" }]);
historicalGap.trace = ["I listed changes since the last release tag, grouped them by impact, then checked for omissions."];
const currentGap = turn("e", "Draft release notes for this week's changes.");
const isolatedGap = turn("f", "Prepare a translation glossary.");

const input: ReviewInput = {
	current: [missed, currentGap, isolatedGap],
	previous: [first, explicit, historicalGap],
	catalog: [debugging, manual],
};
const assessments: TurnAssessment[] = [
	{ observationId: "a", applicable: ["debugging"] },
	{ observationId: "b", applicable: ["debugging"] },
	{ observationId: "d", applicable: [] },
];

function modelReview() {
	return {
		turns: input.current.map(({ id }, index) => ({
			id,
			applicable: index === 0 ? ["debugging"] : [],
		})),
		gaps: [
			{
				summary: "Draft release notes",
				evidence: ["d", "e"],
				draft: {
					name: "release-notes",
					description: "Summarize changes for each release.",
					instructions: "# Release notes\n\nRead the changed files.\n\n```text\nrelease\n```",
				},
			},
			{ summary: "Prepare a translation glossary", evidence: ["f"], draft: null },
		],
		revisions: [
			{
				skill: "debugging",
				description: "Investigate defects, including processes stuck on startup.",
				rationale: "The current description does not mention processes that hang.",
				evidence: ["c"],
			},
		],
		friction: [
			{
				summary: "The test runner repeatedly picked up stale environment variables",
				workaround: "Refresh the fixture environment before running the affected test.",
				evidence: ["a", "c"],
			},
		],
	};
}

test("counts a command and read once each per turn, independently of applicability", () => {
	const usage = formatUsage([...input.previous, ...input.current]);
	assert.match(usage, /\| debugging \| 2 \| 1 \| 2 \|/);
	assert.match(usage, /\| manual-check \| 1 \| 0 \| 1 \|/);
	assert.match(usage, /3\/6 turns/);
});

test("uses historical assessments in hit rates without asking the model to reassess them", () => {
	const review = parseReview(`\`\`\`json\n${JSON.stringify(modelReview())}\n\`\`\``, input, assessments);
	assert.deepEqual(review.turns, [
		{ observationId: "c", applicable: ["debugging"] },
		{ observationId: "e", applicable: [] },
		{ observationId: "f", applicable: [] },
	]);
	const report = formatReview(review, input, assessments, [...input.previous, turn("old", "Unassessed request")]);
	assert.match(report, /Assessed 6\/7 observed turns/);
	assert.match(report, /\| debugging \| 3 \| 2 \| 1 \| 1 \| 1 \| 66\.7% \|/);
	assert.match(report, /`debugging`.*`c`/);
	assert.match(report, /Draft release notes.*`d`, `e`/);
	assert.match(report, /Prepare a translation glossary.*`f`/);
	assert.match(report, /````markdown\n---\nname: release-notes\ndescription: "Summarize changes for each release\."\n---/);
	assert.match(report, /Proposed description.*processes stuck on startup/);
	assert.match(report, /## Recurring friction/);
	assert.match(report, /stale environment variables.*`a`, `c`/);
	assert.match(report, /Refresh the fixture environment/);
	assert.match(report, /## Cited requests and activity/);
	assert.match(report, /`a`\. Find the cause of the recurring crash\.\n  - Recorded activity\n    - The test runner picked up a stale environment/);
});

test("shares effective catalogs and traces separately from the request and without sending use counters", () => {
	const prompt = JSON.parse(buildReviewPrompt(input));
	assert.deepEqual(prompt.catalogs, [[debugging, manual]]);
	assert.equal(prompt.catalog, 0);
	assert.deepEqual(prompt.current[0], { id: missed.id, request: missed.request, catalog: 0 });
	assert.deepEqual(prompt.previous[0], { id: first.id, request: first.request });
	assert.deepEqual(prompt.activity, [missed, first, historicalGap].map(({ id, trace }) => ({ id, trace })));
});

test("rejects manual-only applicability, missing rows, and reassessing previous turns", () => {
	const disabledSkill = modelReview();
	disabledSkill.turns[0].applicable.push("manual-check");
	assert.throws(() => parseReview(JSON.stringify(disabledSkill), input, assessments), /eligible skill/);

	const missingTurn = modelReview();
	missingTurn.turns.pop();
	assert.throws(() => parseReview(JSON.stringify(missingTurn), input, assessments), /each current turn/);

	const previousTurn = modelReview();
	previousTurn.turns.push({ id: "a", applicable: ["debugging"] });
	assert.throws(() => parseReview(JSON.stringify(previousTurn), input, assessments), /each current turn/);
});

test("keeps valid assessments when proposals lack evidence or target stale skills", () => {
	const oneOffDraft = modelReview();
	oneOffDraft.gaps[0].evidence = ["e"];
	oneOffDraft.revisions[0].evidence = ["a", "c"];
	const active = parseReview(JSON.stringify(oneOffDraft), input, assessments);
	assert.equal(active.gaps[0].draft, null);
	assert.deepEqual(active.revisions[0].evidence, ["c"]);

	const revisedCatalog = [
		{ ...debugging, description: "Updated since this observation." },
		{ name: "release-notes", description: "Summarize release changes." },
	];
	const stale = parseReview(JSON.stringify(modelReview()), { ...input, catalog: revisedCatalog }, assessments);
	assert.deepEqual(stale.turns, active.turns);
	assert.deepEqual(stale.revisions, []);
	assert.deepEqual(stale.gaps.map(({ summary }) => summary), ["Prepare a translation glossary"]);
});

test("reports unsupported workflows without inventing drafts or recurring problems", () => {
	const noRecurringEvidence = modelReview();
	noRecurringEvidence.friction.push({ summary: "One-time friction", workaround: "Use an alternative.", evidence: ["e"] });
	const noTrace = { ...input, previous: [first, explicit, { ...historicalGap, trace: undefined }] };
	const review = parseReview(JSON.stringify(noRecurringEvidence), noTrace, assessments);
	assert.deepEqual(review.gaps[0], { summary: "Draft release notes", evidence: ["d", "e"], draft: null });
	assert.deepEqual(review.friction.map(({ evidence }) => evidence), [["a", "c"]]);

	const noActivity = {
		...input,
		current: input.current.map((item) => ({ ...item, trace: undefined })),
		previous: input.previous.map((item) => ({ ...item, trace: undefined })),
	};
	const recurring = parseReview(JSON.stringify(noRecurringEvidence), noActivity, assessments);
	assert.equal(recurring.friction.length, 1);
	assert.equal(recurring.friction[0].workaround, null);
});

test("keeps valid turn assessments when optional finding collections are absent or malformed", () => {
	const output = { turns: modelReview().turns, revisions: { invalid: true }, friction: [null] };
	const review = parseReview(JSON.stringify(output), input, assessments);
	assert.equal(review.turns.length, input.current.length);
	assert.deepEqual(review.gaps, []);
	assert.deepEqual(review.revisions, []);
	assert.deepEqual(review.friction, []);
});
