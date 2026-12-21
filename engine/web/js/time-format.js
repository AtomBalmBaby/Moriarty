//
// time-format.js — the single presentation boundary for timestamps.
//
// Persistent storage stays timezone-independent: an originating epoch-millisecond
// value captured when the information actually originated, kept beside the
// database commitment time. Nothing in storage is converted to a local zone.
//
// Formatting into the operator's browser-local timezone happens only here, at
// the presentation boundary, so WAS, NOW and FlexTool present one consistent
// format and no widget reinvents it.
//
// Each item displays its own originating creation timestamp. Where an originating
// timestamp was never captured, the actual recorded timestamp is used: an earlier
// value is never fabricated, and commitment time never stands in for origin.
//

// The operator's browser-local timezone name, reported when the environment
// provides one. Absence stays absence.
function localTimeZoneName()
{
    try
    {
        const resolved = Intl.DateTimeFormat().resolvedOptions();

        if (typeof resolved.timeZone === "string" && resolved.timeZone !== "")
            return resolved.timeZone;
    }
    catch (resolutionError)
    {
        // An environment without timezone resolution reports no zone name.
    }

    return "";
}

function padded(value)
{
    return String(value).padStart(2, "0");
}

// One instant formatted in the operator's browser-local timezone. An unusable
// instant reports absence rather than an invented value.
function formatEpochMillis(millis)
{
    if (typeof millis !== "number" || !Number.isFinite(millis) || millis <= 0)
        return "";

    const date = new Date(millis);

    if (Number.isNaN(date.getTime()))
        return "";

    const stamp = date.getFullYear() + "-" + padded(date.getMonth() + 1) + "-" + padded(date.getDate())
        + " " + padded(date.getHours()) + ":" + padded(date.getMinutes()) + ":" + padded(date.getSeconds());

    const zone = localTimeZoneName();

    return zone === "" ? stamp : stamp + " " + zone;
}

// A stored timestamp text parsed and formatted in the browser-local timezone.
// An unparseable value is presented exactly as stored: nothing is invented.
function formatStoredTimestamp(text)
{
    if (typeof text !== "string" || text === "")
        return "";

    const parsed = Date.parse(text);

    if (Number.isNaN(parsed))
        return text;

    return formatEpochMillis(parsed);
}

// The record's own originating creation timestamp, when it was captured.
// Absence is reported as absence.
function recordOriginMillis(record)
{
    if (record === null || record === undefined)
        return 0;

    const origin = record.originAtMs;

    return typeof origin === "number" && Number.isFinite(origin) && origin > 0 ? origin : 0;
}

// The timestamp one committed record displays: its own originating creation
// timestamp when that was captured, otherwise the actual recorded timestamp.
function formatRecordTimestamp(record)
{
    const origin = recordOriginMillis(record);

    if (origin > 0)
        return formatEpochMillis(origin);

    const recorded = formatStoredTimestamp(record?.recordedAt);

    return recorded;
}

// Whether a record's displayed timestamp is its own origin or its recorded time.
function timestampIsOrigin(record)
{
    return recordOriginMillis(record) > 0;
}