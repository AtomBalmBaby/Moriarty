//
// seed-mission12-db.mjs — seeds the isolated Mission 12 verification database.
//
// The isolated engine storage root must already contain the engine's established
// schema (the engine is run once against the empty root before seeding). This
// script commits the Mission 12 verification session's 3,678 records and a small
// second session directly through SQLite, exactly as the engine's own additive
// session schema stores them. Originating timestamps are deliberately not in
// record-sequence order, so retrieval order and originating chronology differ:
// the verification must preserve originating-time chronology independently of
// retrieval order.
//
// Usage: node scripts/mission12/seed-mission12-db.mjs --db=/tmp/m12-storage/engine.db [--records=3678]
//

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = Object.fromEntries(
    process.argv.slice(2).map((argument) =>
    {
        const match = /^--([^=]+)=(.*)$/.exec(argument);
        return match !== null ? [match[1], match[2]] : [argument, ""];
    })
);

const databasePath = args.db ?? "/tmp/m12-storage/engine.db";
const recordCount = Number(args.records ?? 3678);

const kinds = ["user_message", "mission_instruction", "assistant_response",
               "thinking", "tool_invocation", "tool_result", "event"];

// Originating epoch milliseconds. Deliberately shuffled so originating order
// differs from commit-sequence order.
const baseOriginMs = Date.parse("2026-12-20T08:00:00Z");

// Originating epoch milliseconds are deliberately not in record-sequence order:

function sqlText(value)
{
    return "'" + String(value).replace(/'/g, "''") + "'";
}

const lines = [];

lines.push("PRAGMA foreign_keys = ON;");
lines.push("INSERT INTO sessions (id, project_scope, title, status, mission, metadata, created_at, updated_at)"
    + " VALUES ('mission12-session', 'default', 'Mission 12 verification session', 'active',"
    + " 'The isolated Mission 12 session with 3,678 committed records', '{}',"
    + " '2026-12-20T08:00:00Z', '');");
lines.push("INSERT INTO sessions (id, project_scope, title, status, mission, metadata, created_at, updated_at)"
    + " VALUES ('mission12-other', 'default', 'Mission 12 small session', 'active',"
    + " 'A small second session for switching during retrieval', '{}',"
    + " '2026-12-20T09:00:00Z', '');");

for (let index = 1; index <= recordCount; ++index)
{
    const kind = kinds[index % kinds.length];
        const originMs = baseOriginMs + (Math.floor((index - 1) / 2) * 2 + (index % 2 === 1 ? 1 : 0)) * 1000;
    const recordedAt = new Date(baseOriginMs + index * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const content = kind === "thinking"
                ? "reasoning segment " + index + " — the model considered the committed record sequence and its originating timestamps carefully"
        : "committed record body " + index;

    lines.push("INSERT INTO session_records (id, session_id, seq, kind, role, request_id, parent_id,"
        + " content, payload, recorded_at, origin_at_ms, origin_seq)"
        + " VALUES (" + sqlText("m12-record-" + index) + ", 'mission12-session', " + index + ", "
        + sqlText(kind) + ", " + sqlText(kind === "user_message" ? "user" : kind === "assistant_response" ? "assistant" : kind === "tool_result" ? "tool" : "")
        + ", " + sqlText("") + ", " + sqlText("") + ", " + sqlText(content) + ", '{}', "
        + sqlText(recordedAt) + ", " + originMs + ", 0);");
}

for (let index = 1; index <= 20; ++index)
{
    const originMs = baseOriginMs + 4000000 + index * 1000;
    const recordedAt = new Date(baseOriginMs + 4000000 + index * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

    lines.push("INSERT INTO session_records (id, session_id, seq, kind, role, request_id, parent_id,"
        + " content, payload, recorded_at, origin_at_ms, origin_seq)"
        + " VALUES (" + sqlText("m12-other-" + index) + ", 'mission12-other', " + index + ", "
        + sqlText("assistant_response") + ", 'assistant', " + sqlText("") + ", " + sqlText("") + ", "
        + sqlText("small session response " + index) + ", '{}', " + sqlText(recordedAt) + ", "
        + originMs + ", 0);");
}

const sqlPath = "/tmp/m12-seed.sql";
writeFileSync(sqlPath, lines.join("\n") + "\n");

execFileSync("sqlite3", [databasePath, ".read " + sqlPath], { stdio: "inherit" });

const count = execFileSync("sqlite3", [databasePath,
    "SELECT COUNT(*) FROM session_records WHERE session_id = 'mission12-session';"]).toString().trim();

console.log("seeded mission12-session records: " + count);

if (Number(count) !== recordCount)
{
    console.error("seeded record count does not match the requested count");
    process.exitCode = 1;
}