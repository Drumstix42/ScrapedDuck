// "between 10:00 a.m. and 6:00 p.m." / "(from) 5:00 p.m. to 9:00 p.m." windows within a single line of text;
// habitat hours list bare "10:00 a.m. to 11:00 a.m." lines
const TIME_WINDOW = /(?:between\s+([\d:]+\s+[ap]\.m\.)\s+and|([\d:]+\s+[ap]\.m\.)\s+to)\s+([\d:]+\s+[ap]\.m\.)/ig;

// "Saturday, November 14" / "November 14, 2026"; the weekday is kept as part of the date when present
const DATE = "((?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day,\\s+)?"
    + "(?:January|February|March|April|May|June|July|August|September|October|November|December)\\s+\\d{1,2}(?:,\\s*\\d{4})?)";
const TIME = "([\\d:]+\\s+[ap]\\.m\\.)";

// "October 13 at 10:00 a.m. to October 16 at 10:00 a.m. local time"
const DATE_RANGE_HEADING = new RegExp("^" + DATE + "\\s+at\\s+" + TIME + "\\s+to\\s+" + DATE + "\\s+at\\s+" + TIME + "$", "i");
// "Saturday, November 14", optionally followed by a time window ("Saturday, November 14, 10:00 a.m. to 1:00 p.m.")
const DAY_HEADING = new RegExp("^" + DATE + "(?:[,:]?\\s+(.*))?$", "i");

// The same range within a sentence: "from Saturday, December 12, at 9:00 a.m. to Sunday, December 13, at 9:00 p.m."
const DATE_RANGE = new RegExp(DATE + ",?\\s+at\\s+" + TIME + "\\s+to\\s+" + DATE + ",?\\s+at\\s+" + TIME, "ig");
// A date right before a time window: "featured on Saturday, December 12, 2026, from 2:00 p.m. to 5:00 p.m."
const DATE_BEFORE_WINDOW = new RegExp(DATE + ",?\\s+(?:from\\s+)?$", "i");
const ANY_DATE = new RegExp(DATE, "ig");

function timeWindow(startDate, startTime, endDate, endTime)
{
    return {
        startDate: startDate,
        startTime: startTime,
        endDate: endDate,
        endTime: endTime,
        allDay: startTime === null && endTime === null,
        // undated windows ("each day", "on both event days", or no mention at all) repeat on every event day
        everyDay: startDate === null
    };
}

/**
 * Parse the time windows stated in a line of text (e.g. "Minior encounters are more likely
 * from 5:00 p.m. to 9:00 p.m. local time each day."). Windows without a date apply to every
 * day of the event (everyDay).
 *
 * A window is pinned to a date only when that date comes right before it and is the only one in
 * the line ("featured on Saturday, December 12, 2026, from 2:00 p.m. to 5:00 p.m."); a line naming
 * several days ("on each event day—Saturday, December 12, and Sunday, December 13—from ...") keeps
 * the window on every day. Ranges across days ("from Saturday, December 12, at 9:00 a.m. to Sunday,
 * December 13, at 9:00 p.m.") are kept as one window.
 *
 * @param {string} text a single line/sentence of page text.
 * @return {Array} windows: { startDate, startTime, endDate, endTime, allDay, everyDay }; [] when the text has none
 */
function parse(text)
{
    text = text || "";
    var singleDate = [...text.matchAll(ANY_DATE)].length == 1;

    var windows = [...text.matchAll(TIME_WINDOW)].map(m =>
    {
        var date = singleDate ? text.slice(0, m.index).match(DATE_BEFORE_WINDOW) : null;
        return { index: m.index, window: timeWindow(date ? date[1] : null, m[1] || m[2], date ? date[1] : null, m[3]) };
    });
    [...text.matchAll(DATE_RANGE)].forEach(m =>
        windows.push({ index: m.index, window: timeWindow(m[1], m[2], m[3], m[4]) }));

    return windows.sort((a, b) => a.index - b.index).map(w => w.window);
}

/**
 * Parse a sub-heading that is a date or date range rather than a label, e.g. "Saturday, November 14"
 * (all day) or "October 13 at 10:00 a.m. to October 16 at 10:00 a.m. local time".
 *
 * @param {string} text heading text.
 * @return {Array} windows (see parse); [] when the heading isn't a date
 */
function parseHeading(text)
{
    text = (text || "").trim().replace(/\s+local time\.?$/i, "");

    var range = text.match(DATE_RANGE_HEADING);
    if (range)
        return [timeWindow(range[1], range[2], range[3], range[4])];

    var day = text.match(DAY_HEADING);
    if (!day)
        return [];
    // anything after the date must be a time window, otherwise it's a label that starts with a date
    var times = parse(day[2]);
    if (day[2] && times.length == 0)
        return [];
    return times.length > 0 ? onDate(times, day[1]) : [timeWindow(day[1], null, day[1], null)];
}

/**
 * Pin undated windows to a single day, e.g. "10:00 a.m. to 1:00 p.m." listed under a
 * "Saturday, November 14" heading.
 */
function onDate(windows, date)
{
    return windows.map(w => w.startDate ? w : timeWindow(date, w.startTime, date, w.endTime));
}

module.exports = { parse, parseHeading, onDate }
