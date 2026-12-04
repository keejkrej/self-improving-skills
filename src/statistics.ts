import { randomUUID } from "node:crypto";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { Observation, TurnAssessment } from "./review.ts";

export interface StatisticsFinding {
	kind: "coverage-gap" | "friction" | "revision";
	key: string;
	label: string;
	evidenceIds: readonly string[];
}

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS catalogs (
		id INTEGER PRIMARY KEY,
		eligible TEXT NOT NULL UNIQUE
	) STRICT;
	CREATE TABLE IF NOT EXISTS observed_turns (
		id TEXT PRIMARY KEY,
		at TEXT NOT NULL,
		week TEXT NOT NULL,
		catalog INTEGER NOT NULL REFERENCES catalogs(id),
		used INTEGER NOT NULL,
		assessed INTEGER NOT NULL DEFAULT 0
	) STRICT;
	CREATE INDEX IF NOT EXISTS observed_turns_week ON observed_turns(week);
	CREATE TABLE IF NOT EXISTS skill_turns (
		observation_id TEXT NOT NULL REFERENCES observed_turns(id),
		skill TEXT NOT NULL,
		command INTEGER NOT NULL DEFAULT 0,
		read INTEGER NOT NULL DEFAULT 0,
		applicable INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (observation_id, skill)
	) STRICT;
	CREATE TABLE IF NOT EXISTS findings (
		kind TEXT NOT NULL,
		pattern_key TEXT NOT NULL,
		label TEXT NOT NULL,
		PRIMARY KEY (kind, pattern_key)
	) STRICT;
	CREATE TABLE IF NOT EXISTS finding_evidence (
		kind TEXT NOT NULL,
		pattern_key TEXT NOT NULL,
		observation_id TEXT NOT NULL REFERENCES observed_turns(id),
		PRIMARY KEY (kind, pattern_key, observation_id),
		FOREIGN KEY (kind, pattern_key) REFERENCES findings(kind, pattern_key)
	) STRICT;
`;

function saveObservations(db: DatabaseSync, observations: readonly Observation[]): void {
	const saveCatalog = db.prepare("INSERT INTO catalogs (eligible) VALUES (?) ON CONFLICT DO NOTHING");
	const getCatalog = db.prepare("SELECT id FROM catalogs WHERE eligible = ?");
	const saveTurn = db.prepare(`
		INSERT INTO observed_turns (id, at, week, catalog, used)
		VALUES (?, ?, date(?, 'weekday 0', '-6 days'), ?, ?) ON CONFLICT DO NOTHING
	`);
	const saveUse = db.prepare(`
		INSERT INTO skill_turns (observation_id, skill, command, read) VALUES (?, ?, ?, ?)
		ON CONFLICT (observation_id, skill) DO UPDATE SET
			command = max(command, excluded.command), read = max(read, excluded.read)
	`);
	const catalogs = new Map<string, number>();
	for (const turn of observations) {
		const at = new Date(turn.at);
		if (Number.isNaN(at.getTime())) continue;
		const timestamp = at.toISOString();
		if (timestamp.startsWith("+") || timestamp.startsWith("-")) continue;
		const eligible = JSON.stringify([...new Set(turn.skills
			.filter((skill) => !skill.disableModelInvocation)
			.map((skill) => skill.name))].sort());
		let catalogId = catalogs.get(eligible);
		if (catalogId === undefined) {
			saveCatalog.run(eligible);
			catalogId = Number(getCatalog.get(eligible)?.id);
			catalogs.set(eligible, catalogId);
		}
		const inserted = saveTurn.run(turn.id, timestamp, timestamp.slice(0, 10), catalogId, Number(turn.uses.length > 0));
		if (!inserted.changes) continue;
		for (const { name, method } of turn.uses) {
			saveUse.run(turn.id, name, Number(method === "command"), Number(method === "read"));
		}
	}
}

function saveAssessments(db: DatabaseSync, assessments: readonly TurnAssessment[]): void {
	const assess = db.prepare(`
		UPDATE observed_turns SET assessed = 1 WHERE id = ? AND assessed = 0
		RETURNING (SELECT eligible FROM catalogs WHERE catalogs.id = observed_turns.catalog) AS eligible
	`);
	const saveApplicable = db.prepare(`
		INSERT INTO skill_turns (observation_id, skill, applicable) VALUES (?, ?, 1)
		ON CONFLICT (observation_id, skill) DO UPDATE SET applicable = 1
	`);
	for (const { observationId, applicable } of assessments) {
		const row = assess.get(observationId);
		if (typeof row?.eligible !== "string") continue;
		const eligible = new Set<string>(JSON.parse(row.eligible));
		for (const skill of applicable) {
			if (eligible.delete(skill)) saveApplicable.run(observationId, skill);
		}
	}
}

function saveFindings(db: DatabaseSync, findings: readonly StatisticsFinding[]): void {
	const saveFinding = db.prepare("INSERT INTO findings VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
	const saveEvidence = db.prepare(`
		INSERT INTO finding_evidence (kind, pattern_key, observation_id)
		SELECT ?, ?, id FROM observed_turns WHERE id = ? ON CONFLICT DO NOTHING
	`);
	for (const { kind, key, label, evidenceIds } of findings) {
		saveFinding.run(kind, key, label);
		for (const observationId of evidenceIds) saveEvidence.run(kind, key, observationId);
	}
}

type Row = Record<string, SQLOutputValue>;

const WEEK_LIMIT = 12;
const TURN_TOTALS = "count(*) AS observed, coalesce(sum(assessed), 0) AS assessed, coalesce(sum(used), 0) AS used";
const SKILL_TOTALS = `
	skill,
	sum(command) AS commands, sum(read) AS reads, sum(command OR read) AS used,
	sum(applicable) AS applicable, sum(applicable AND (command OR read)) AS hits,
	sum(applicable AND NOT (command OR read)) AS misses,
	sum(applicable AND read) AS read_hits, sum(applicable AND command AND NOT read) AS command_only_hits
`;
const SKILL_COLUMNS = "Skill | Commands | Reads | Turns with use | Applicable | Hits | Misses | Hit rate | Read hits | Command-only hits |";
const SKILL_ALIGN = "--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |";
const FINDING_KINDS: Record<string, string> = {
	"coverage-gap": "Coverage gap",
	friction: "Recurring friction",
	revision: "Skill revision",
};

function markdown(value: SQLOutputValue): string {
	return String(value).replace(/\s+/g, " ").trim().replace(/[\\`*_\[\]<>|]/g, "\\$&");
}

function skillCells(row: Row): string {
	const rate = Number(row.applicable)
		? `${(Number(row.hits) / Number(row.applicable) * 100).toFixed(1).replace(/\.0$/, "")}%`
		: "—";
	return `${markdown(row.skill)} | ${row.commands} | ${row.reads} | ${row.used} | ${row.applicable} | `
		+ `${row.hits} | ${row.misses} | ${rate} | ${row.read_hits} | ${row.command_only_hits} |`;
}

function formatStatistics(db: DatabaseSync): string {
	const lifetime = db.prepare(`SELECT ${TURN_TOTALS} FROM observed_turns`).get()!;
	const skills = db.prepare(`SELECT ${SKILL_TOTALS} FROM skill_turns GROUP BY skill ORDER BY skill`).all();
	const weeks = db.prepare(`
		SELECT week, ${TURN_TOTALS} FROM observed_turns GROUP BY week ORDER BY week DESC LIMIT ${WEEK_LIMIT}
	`).all();
	const weeklySkills = db.prepare(`
		WITH recent_weeks AS (SELECT DISTINCT week FROM observed_turns ORDER BY week DESC LIMIT ${WEEK_LIMIT})
		SELECT week, ${SKILL_TOTALS} FROM skill_turns JOIN observed_turns ON observed_turns.id = observation_id
		WHERE week IN (SELECT week FROM recent_weeks) GROUP BY week, skill ORDER BY week DESC, skill
	`).all();
	const patterns = db.prepare(`
		SELECT kind, label, count(*) AS cited, min(at) AS first_seen, max(at) AS last_seen
		FROM findings JOIN finding_evidence USING (kind, pattern_key)
		JOIN observed_turns ON observed_turns.id = observation_id
		GROUP BY kind, pattern_key ORDER BY cited DESC, last_seen DESC, kind, pattern_key
	`).all();
	const lines = [
		"# Skill statistics", "", "## Lifetime", "",
		`Assessed ${lifetime.assessed}/${lifetime.observed} observed turns.`,
		`Skill use observed on ${lifetime.used}/${lifetime.observed} turns.`, "",
		"Estimated hit rate is observed use among model-assessed applicable skill and turn pairs. Explicit-only skills are excluded from that rate.",
		"Read hits include pairs with both methods. Commands and reads are counted once each per skill and turn.", "",
		`| ${SKILL_COLUMNS}`, `| ${SKILL_ALIGN}`,
		...skills.map((row) => `| ${skillCells(row)}`),
		"", "## Weekly history", "", `Latest ${WEEK_LIMIT} active weeks. Weeks begin on Monday in UTC.`, "",
		"| Week of | Observed turns | Assessed turns | Turns with skill use |", "| --- | ---: | ---: | ---: |",
		...weeks.map((row) => `| ${row.week} | ${row.observed} | ${row.assessed} | ${row.used} |`),
		"", `| Week of | ${SKILL_COLUMNS}`, `| --- | ${SKILL_ALIGN}`,
		...weeklySkills.map((row) => `| ${row.week} | ${skillCells(row)}`),
		"", "## Tracked findings", "", "| Finding | Pattern | Supporting turns | First evidence | Latest evidence |",
		"| --- | --- | ---: | --- | --- |",
		...patterns.map((row) => `| ${FINDING_KINDS[String(row.kind)]} | ${markdown(row.label)} | ${row.cited} | `
			+ `${String(row.first_seen).slice(0, 10)} | ${String(row.last_seen).slice(0, 10)} |`),
	];
	return `${lines.join("\n")}\n`;
}

function transaction(db: DatabaseSync, write: () => void): void {
	db.exec("BEGIN IMMEDIATE");
	try {
		write();
		db.exec("COMMIT");
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
}

function publish(directory: string, contents: string): void {
	const temporary = join(directory, `.statistics-${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
		renameSync(temporary, join(directory, "statistics.md"));
	} catch (error) {
		try { unlinkSync(temporary); } catch { /* The write may have failed before opening the file. */ }
		throw error;
	}
}

export async function updateStatistics(
	reportDirectory: string,
	observations: readonly Observation[],
	assessments: readonly TurnAssessment[],
	findings: readonly StatisticsFinding[] = [],
): Promise<void> {
	await mkdir(reportDirectory, { recursive: true, mode: 0o700 });
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(join(reportDirectory, "statistics.sqlite"));
	try {
		db.exec("PRAGMA busy_timeout = 2000");
		transaction(db, () => {
			db.exec(SCHEMA);
			saveObservations(db, observations);
			saveAssessments(db, assessments);
			saveFindings(db, findings);
		});
		// Serialize snapshots across Pi processes and keep the committed data if publishing fails.
		transaction(db, () => publish(reportDirectory, formatStatistics(db)));
	} finally {
		db.close();
	}
}
