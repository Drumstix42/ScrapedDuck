# ScrapedDuck

ScrapedDuck scrapes Pokémon GO data from [LeekDuck.com](https://leekduck.com) (with permission) and
emits JSON + iCal files. A GitHub Actions job runs the pipeline and force-pushes the generated output
to the orphan `data` branch, which external apps consume. Fork of
[bigfoott/ScrapedDuck](https://github.com/bigfoott/ScrapedDuck).

## Tech stack

- Plain Node.js (no build step, no framework, no TypeScript).
- Node version is pinned in [.nvmrc](.nvmrc) (current LTS); CI reads it too. jsdom 31 needs Node
  `^22.22.2 || ^24.15.0 || >=26`.
- `jsdom` for DOM parsing (`JSDOM.fromURL()`), `moment` for dates, `ical-generator` for calendars.
- No test suite and no linter are configured — verify changes by running the pipeline locally.

## 3-stage pipeline

1. **[scrape.js](scrape.js)** → basic data (events, raids, research, eggs, rocket).
   - [pages/events.js](pages/events.js) scrapes the event list → `files/events.min.json`.
   - Other `pages/*.js` modules produce `files/raids.json`, `files/research.json`, `files/eggs.json`,
     `files/rocketLineups.json` (and `.min.json` variants).
2. **[detailedscrape.js](detailedscrape.js)** → visits each event URL for details.
   - Dispatches to `pages/detailed/*.js` based on `eventType`; always calls
     [pages/detailed/generic.js](pages/detailed/generic.js) for every event.
   - Writes temp files to `files/temp/`.
3. **[combinedetails.js](combinedetails.js)** → merges temp files into the `extraData` object.
   - Outputs the merged JSON files to `files/` and generates `files/calendars/*.ics`.

## Event structure

```javascript
{
  eventID, name, eventType, eventTypes, heading, link, image, start, end,
  extraData: {
    generic: { hasSpawns, hasFieldResearchTasks },  // ALL events
    bonuses: [{ title, description, startTime, endTime, items: [{ text, image, schedule }], notes }],  // ALL events
    spawns: [{ title, subtitle, description, schedule, pokemon: [{ name, image, canBeShiny }], notes }],  // ALL events
    maxbattles: { description },  // ALL events (only when the page has an h2#max-battles with text)
    spawnsDescription,     // ALL events (only when "Wild Encounters" has text but no Pokémon list)
    spotlight: {...},      // pokemon-spotlight-hour
    communityday: {...},   // community-day
    raidbattles: {...},    // raid-battles (and event-style pages with raids)
    breakthrough: {...},   // research-breakthrough
    promocodes: [...],     // research (only when the page has codes)
    season: {...},         // season
    raidSchedule, spotlightSchedule  // event-style pages, flattened in
  }
}
```

- `eventType` is the primary type, as shown on the events list. It drives detail-scraper dispatch
  and per-type calendars.
- `eventTypes` is every type tagged on the event page (e.g. `["event", "location-specific"]`), scraped
  by [pages/detailed/generic.js](pages/detailed/generic.js). It always starts with `eventType` and has no duplicates.
- `bonuses` is parsed for every event by [pages/detailed/generic.js](pages/detailed/generic.js) via
  [pages/bonuses.js](pages/bonuses.js), from the page's "Bonuses" section only (one group per
  `.bonus-list`; `[]` when there is none). Spotlight Hours have no such section, so
  [combinedetails.js](combinedetails.js) mirrors `spotlight.bonus` into it as a single item (empty
  `image`). Event-style pages also append a `"Raids"` group for raid notes (e.g. Crowned Sword
  Energy) about a boss raided all event long; a note about a day-specific boss only goes on that
  day's `raidSchedule` `bonuses`. `spotlight.bonus` and `communityday.bonuses` / `bonusDisclaimers`
  are kept as-is for compatibility.
- `spawns` is parsed for every event the same way, via [pages/spawns.js](pages/spawns.js), from the
  "Spawns" section (one group per `.pkmn-list-flex`; `[]` when there is none). `title` is the
  outermost sub-heading (the topic, e.g. "Mighty Pokémon"); a label heading nested under it
  ("Solid as Steel Hour") is the `subtitle`, while a nested date heading ("Saturday, November 14")
  goes into `schedule`. A sentence naming a single day right before a window ("featured on
  Saturday, December 12, 2026, from 2:00 p.m. to 5:00 p.m.") pins it to that day the same way, and
  wins over an overview's every-day windows, so December Community Day's per-day Pokémon land in
  one group per day. A follow-up list with no window of its own ("You might even encounter
  Piplup!") takes the window of the list above it in the same block. Consecutive lists with the
  same `title`, `subtitle` and `schedule` (e.g. a "You might also encounter Skarmory!" follow-up)
  are merged into one group, joining their descriptions/notes. A wild-only form ("Minior (Meteor
  Form)", which turns into a core once caught) is replaced by the same species' forms in the
  page's "Pokémon Debut" list ("Minior (Red Core)", "Minior (Blue Core)"); without a debut list
  it's kept, since a list of every core ("Minior Cores") doesn't say which ones the event has.
  `communityday.spawns` is kept as-is for compatibility.
- `maxbattles.description` and `spawnsDescription` hold pools the page describes in words instead of
  listing ("All Dynamax Pokémon that have previously appeared … may appear in Max Battles"). Also
  parsed by [pages/detailed/generic.js](pages/detailed/generic.js): the `<p>`s right under
  `h2#max-battles` / `h2#wild-encounters`, up to the next heading or HR, joined with a space. Both
  keys are omitted when there's no text. `spawnsDescription` is also omitted when Wild Encounters
  lists Pokémon, since its text is then already in that spawn group.
- `schedule` (on spawn groups and bonus items) is a list of windows parsed by
  [pages/schedule.js](pages/schedule.js): `[{ startDate, startTime, endDate, endTime, allDay, everyDay }]`.
  Dates/times keep the page's wording; `null` means no limit on that side. Minior's "from 5:00 p.m.
  to 9:00 p.m. local time each day" → `{ startDate: null, startTime: "5:00 p.m.", endDate: null,
  endTime: "9:00 p.m.", allDay: false, everyDay: true }` (`everyDay` is set on every undated window:
  it repeats on each event day); a "Saturday, November 14" heading → that date with null times,
  `allDay: true`, `everyDay: false`. `[]` means the whole event.
  A window spanning days ("from Saturday, December 12, at 9:00 a.m. to Sunday, December 13, at
  9:00 p.m.") is kept as one window with both dates.
  A bonus item only gets a schedule when its own text, or its `*` footnote, states one ("1-hour
  Lures*"); a group-wide window stays in the group's `startTime` / `endTime`, including one a
  footnote gives for "most bonuses" ("While most bonuses are only active … from 2:00 p.m. to
  5:00 p.m., these bonuses will be active from …").
- Dedicated detail scrapers: `research-breakthrough`, `pokemon-spotlight-hour`, `community-day`,
  `raid-battles`, `research`, `season`. `event`, `raid-day`, `raid-hour`, `pokemon-go-fest`,
  `pokemon-go-tour`, `wild-area` and `max-battles` use the event-style scraper
  [pages/detailed/event.js](pages/detailed/event.js). Each boss there has a `raidType` category
  (`"Raid"`, `"Shadow"`, `"Mega"`, `"Super Mega"`, `"Primal"`, `"Max Battle"`, `"Gigantamax"`)
  and a numeric `tier` (star count from the heading, e.g. "Two-Star Max Battles" → `2`; `null`
  when the page names none; Gigantamax defaults to `6`; Eternamax bosses are `"Gigantamax"` with
  no default tier), parsed by
  [pages/raidtype.js](pages/raidtype.js); `files/raids.json` uses the same two fields. Max Battles on those pages land in
  `raidSchedule` / `raidbattles` with a `Dynamax` / `Gigantamax` name prefix (an `Eternamax` name
  is kept as-is). A top-level `h2#max-battles` section (outside "Raids") is parsed the same way as
  "Raids", so its dated days land in `raidSchedule`; an H2 sub-section in it that links to
  another event's page (e.g. "Eternatus Returns" on Dynamax Trails) is skipped, since those bosses
  belong to that event. Lists under any other H2 whose id ends in
  `max-battles` (e.g. a Features "Eternamax Eternatus in Max Battles" on `max-battles` pages) are
  added to `raidbattles` too. Daily one-hour windows listed under dated headers
  ("Raid Hour: Monday, November 9", or "Five-Star Max Battles: Wednesday, November 11" after a
  "featured in Max Battles from …" paragraph) fill that day's `bosses` and `raidHours`. A Raid
  Hour boss also in an all-event tier list (e.g. "Five-Star Raids") keeps that list's tier, goes
  only in that day's `raidHours` (not its `bosses`, since it isn't limited to that day), and
  still counts as event-wide for the `"Raids"` bonus group. When a Raids sub-section's
  paragraph gives a raid window narrower than the event's hours (from the page header's schedule
  JSON), its boss lists go in timed `raidSchedule` entries `{ date, time, label, bosses, raidHours,
  bonuses }` instead of the day's untimed entry, the same shape habitat raid slots use: `time` is
  `"2:00 p.m. to 5:00 p.m."`, `label` the sub-section's H2. An `except` window is cut out, so Clone
  Special Raid Day's "6:00 a.m. to 9:00 p.m. …, except during 2:00 p.m. to 5:00 p.m." gives two
  "Clone Pokémon" entries around the "Armored Mewtwo" one. Each day's entries are ordered untimed
  first, then by start time. All other types still receive `generic` extraData.

## Adding a new event-type scraper

1. Create `pages/detailed/{type}.js` exporting a `get(url, id, bkp)` function.
2. Wire it into [detailedscrape.js](detailedscrape.js): `require` it + add the `eventType` condition.
3. Add merge logic for `extraData.{type}` in [combinedetails.js](combinedetails.js).
4. Always provide a fallback to the `bkp` data in the `.catch()` block (backup comes from the `data` branch).

## Key patterns

- Use `JSDOM.fromURL()` for scraping.
- Detect Pokémon lists with `classList.contains('pkmn-list-flex')`, never `className ===`:
  LeekDuck adds modifier classes (`pkmn-list-flex -cp`, `-dmax`). A shiny icon may sit beside
  `.pkmn-list-img` or inside it.
- Temp file naming: `{eventID}_generic.json` or `{eventID}.json`.
- Always fall back to backup data in `.catch()` so a single failed page doesn't drop existing data.
- Normalize CDN image URLs to `cdn.leekduck.com/assets/`.
- LeekDuck names Clone Pokémon like the normal form ("Pikachu") and marks them only by a
  `_copy2019` sprite. Raid boss parsers run names through [pages/clone.js](pages/clone.js), which
  prefixes `Clone ` when the sprite is a clone, so name-based sprite lookups don't pick the normal form.
- Run every event type slug through [pages/eventtype.js](pages/eventtype.js) (`é`→`e`, and maps
  slugs LeekDuck has renamed, e.g. `ticketed`→`ticketed-event`). Add new aliases there.
- Derive `eventID` from the event URL: `.split("/events/")[1]`.

## Local execution

```bash
nvm use              # or `fnm use`; picks up .nvmrc
npm install
npm run scrape:all   # runs scrape → detailedscrape → combinedetails in order
```

Generated `files/` output is gitignored and not committed; it is built only for the orphan `data`
branch, which the Actions job force-pushes. The `.catch()` fallbacks fetch backup/seed data from that
`data` branch at runtime.

## CI

[.github/workflows/scrape.yml](.github/workflows/scrape.yml) runs twice a day (cron `0 3,15 * * *`), on
push to `master`, and via manual dispatch. It uses the Node version from [.nvmrc](.nvmrc), runs all three scripts, then:

- **Snapshots:** saves the `files/*.json` output (not calendars) as a `YYYY-MM-DD_HHMMZ` (UTC) folder
  on the `snapshots` branch, keeping the newest 20. That branch has normal history, one commit per
  snapshot, listing the changed files. It's skipped, with a `Snapshot skipped` notice, when the
  output is identical to the latest snapshot. A run in the same minute as an existing snapshot
  overwrites that folder (`Snapshot replaced` notice). It's for inspecting how the data changed,
  not a restore mechanism.
- **`data` branch:** force-pushes only the generated files to the orphan `data` branch. It's skipped,
  with a `Data branch unchanged` notice, when the output matches the current `data` branch (ignoring
  the calendars' per-run `DTSTAMP` lines). Do not depend on the `data` branch having normal repo
  history.

## Commit messages

- Use a conventional prefix: `fix:`, `feat:`, `chore:`, `refactor:`, or `docs:`.
- Keep the subject under 50 characters, imperative mood.
- Body: bullet points covering high-level functional changes and why they matter; a single concise
  bullet is fine for small changes. Avoid low-level implementation detail in the body.
- Do not add a `Co-Authored-By` trailer or any AI attribution footer to commit messages.

## Maintaining this file

- This is the only agent-instructions file: `CLAUDE.md` imports it and Copilot reads it directly.
  Add guidance here; don't create tool-specific copies (e.g. `.github/copilot-instructions.md`).
- If anything here is outdated, inaccurate, or incomplete (renamed/removed file, changed pipeline
  step, new event type, different CI schedule, stale command), flag it and suggest the fix.
- When a code change alters behavior described here, update this file in the same change (or suggest an update if uncertain).
