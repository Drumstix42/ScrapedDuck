const fs = require('fs');
const jsd = require('jsdom');
const { JSDOM } = jsd;
const raidtype = require('../raidtype');
const clone = require('../clone');
const schedule = require('../schedule');

/**
 * Collect event raid battles and/or raid schedule data from leekduck event page.
 *
 * @param {string} url leekduck.com url for event specific website.
 * @param {string} id unique event id string.
 * @param {dict} bkp parsed event_min.json. Used for fallback data, if anything goes wrong.
 * @returns {Promise}
 */
function get(url, id, bkp) {
  return new Promise(resolve => {
    JSDOM.fromURL(url, {})
      .then(dom => {
        var eventData = {
          raidSchedule: [],
          spotlightSchedule: [],
          raidbattles: { bosses: [], shinies: [] }
        };

        var pageContent = dom.window.document.querySelector('.page-content');

        // Global raid hour and bonus info to distribute to applicable days
        var globalInfo = {
          raidHourTime: null,
          raidHourSectionId: null, // Track which section had raid hour text
          raidTypesWithRaidHour: [],
          specialNotes: [],
          eventWideBossNames: [], // Raid Hour bosses also listed in an all-event tier list
          eventWindows: getEventWindowMinutes(dom) // The event's own hours, to tell a narrower raid window apart
        };

        // On single-day events, raid-type headers like "Super Mega Raids" or "1-Star Raids"
        // have no day prefix (there's only one day to begin with), so they'd otherwise never
        // get their own raidSchedule entry the way "Saturday Super Mega Raids" does on
        // multi-day events. Give processRaidsSection a day to fall back to in that case.
        var fallbackScheduleDay = isSingleDayEvent(dom) ? getEventStartDayName(dom) : null;

        // Process raid sections using DOM structure
        var raidsH2 = pageContent.querySelector('h2#raids');
        if (raidsH2) {
          var raidElements = collectSectionElementsThroughSubheadings(raidsH2);
          processRaidsSection(raidElements, 'raids', eventData, globalInfo, fallbackScheduleDay);
        }

        // Max Battles can be their own top-level section instead of a sub-heading inside
        // "Raids" (which collectSectionElementsThroughSubheadings would already include),
        // with dated five-star days ("Five-Star Max Battles: Wednesday, November 11")
        var maxBattlesSectionH2 = pageContent.querySelector('h2#max-battles.event-section-header');
        if (maxBattlesSectionH2) {
          var maxBattleElements = dropSubsectionsForOtherEvents(collectSectionElementsThroughSubheadings(maxBattlesSectionH2), id);
          processRaidsSection(maxBattleElements, 'max-battles', eventData, globalInfo, fallbackScheduleDay);
        }

        var fiveStarH2 = pageContent.querySelector('h2#appearing-in-5-star-raids');
        if (fiveStarH2) {
          var fiveStarElements = collectSectionElementsThroughSubheadings(fiveStarH2);
          processRaidsSection(fiveStarElements, 'appearing-in-5-star-raids', eventData, globalInfo, fallbackScheduleDay);
        }

        // Habitat raid sections are usually day-prefixed (e.g. "Saturday Habitat Raids",
        // "Sunday Habitat Raids", "Saturday Habitat Mega Raids") on multi-day events, but
        // single-day makeup events use a plain "Habitat Raids" header instead. Handle any
        // number of these generically and fall back to the event's own start day when the
        // header doesn't name one.
        var habitatH2s = Array.from(pageContent.querySelectorAll('h2')).filter(h2 => isHabitatRaidSectionId(h2.id));
        habitatH2s.forEach(habitatH2 => {
          var habitatHeaderText = habitatH2.textContent.trim();
          var habitatDayMatch = habitatHeaderText.match(/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)/i);
          var habitatDayName = habitatDayMatch ? habitatDayMatch[1] : getEventStartDayName(dom);
          var habitatElements = collectSectionElements(habitatH2);
          // Some habitat sections (e.g. "Habitat Mega Raids") cover a single raid tier for
          // the whole section instead of an H4 per habitat -- infer it from the header text
          // so processHabitatRaidSection has a tier to fall back to.
          var sectionRaidType = inferRaidTypeFromText(habitatHeaderText);
          processHabitatRaidSection(habitatElements, habitatDayName, eventData, sectionRaidType);
        });

        // Max Battle bosses listed outside the Raids section, e.g. under a Features
        // sub-heading on "max-battles" pages ("Eternamax Eternatus in Max Battles")
        pageContent.querySelectorAll('h2[id$="max-battles"]').forEach(maxBattlesH2 => {
          processMaxBattlesSection(maxBattlesH2, eventData);
        });

        var spotlightH2 = pageContent.querySelector('h2#spotlight-hours');
        if (spotlightH2) {
          var spotlightElements = collectSectionElements(spotlightH2);
          processSpotlightSection(spotlightElements, eventData);
        }

        // The "Bonuses" section is parsed for every event type by generic.js (see pages/bonuses.js)

        // Also check for day-based raid sections (e.g., "Monday, February 23: Kanto")
        // These events organize raids by day rather than in a single "raids" section
        var allH2 = pageContent.querySelectorAll('h2');
        allH2.forEach(h2 => {
          // Look for H2 headers that match day patterns
          var h2Text = h2.textContent.trim();
          var dayPattern = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+\w+\s+\d+/i;
          if (dayPattern.test(h2Text)) {
            var dayElements = collectSectionElements(h2);
            processDayRaidSection(dayElements, h2Text, eventData, globalInfo);
          }
        });

        // Distribute raid hour info to scheduled days if found in appearing-in-5-star-raids section
        if (globalInfo.raidHourTime && globalInfo.raidHourSectionId === 'appearing-in-5-star-raids') {
          eventData.raidSchedule.forEach(day => {
            if (day.raidHours.length === 0) {
              // Apply to all 5-star bosses
              var fiveStarBosses = day.bosses.filter(isFiveStarRaidBoss);
              
              if (fiveStarBosses.length > 0) {
                day.raidHours.push({
                  time: globalInfo.raidHourTime,
                  bosses: fiveStarBosses
                });
              }
            }
          });
        }

        // Distribute special bonuses to relevant raid days. Attach a bonus to a
        // day if the note explicitly references a matching boss appearing that day
        globalInfo.specialNotes.forEach(note => {
          eventData.raidSchedule.forEach(day => {
            // Check if any boss name from this day (or its Raid Hours) appears in the bonus text
            var dayBosses = day.bosses.concat(...day.raidHours.map(hour => hour.bosses));
            if (dayBosses.some(boss => noteMentionsBoss(note, boss))) {
              day.bonuses.push(note);
            }
          });
        });

        // A note about a boss that appears all event long (not tied to a single day's
        // boss list, e.g. Crowned Zacian in "Five-Star Raids" all week) is an event-wide
        // bonus too; combinedetails.js appends it to extraData.bonuses
        var dailyBossNames = eventData.raidSchedule
          .flatMap(day => day.bosses.map(boss => boss.name))
          .filter(name => !globalInfo.eventWideBossNames.includes(name));
        var eventWideBosses = eventData.raidbattles.bosses.filter(boss => !dailyBossNames.includes(boss.name));
        var eventWideNotes = globalInfo.specialNotes.filter(note =>
          eventWideBosses.some(boss => noteMentionsBoss(note, boss))
        );
        if (eventWideNotes.length > 0) {
          eventData.raidBonuses = {
            title: 'Raids',
            description: null,
            startTime: null,
            endTime: null,
            items: eventWideNotes.map(note => ({ text: note, image: '', schedule: schedule.parse(note) })),
            notes: []
          };
        }

        // A day header can open an entry whose lists all ended up in timed entries
        // (see raidWindowsFromText) -- drop it, then order each day's timed entries
        eventData.raidSchedule = sortRaidSchedule(
          eventData.raidSchedule.filter(entry => entry.bosses.length > 0 || entry.raidHours.length > 0)
        );

        fs.writeFile(`files/temp/${id}.json`, JSON.stringify({ id: id, type: 'event', data: eventData }), err => {
          if (err) {
            console.error(err);
          }
          resolve();
        });
      })
      .catch(_err => {
        console.log(`Error scraping event ${id}: ${_err}`);
        // On error, check backup data for fallback
        for (var i = 0; i < bkp.length; i++) {
          if (bkp[i].eventID == id && bkp[i].extraData != null) {
            // Check for existing event data in backup data -> use these data instead for temporary json file
            var fallbackData = {};

            // Handle both old nested structure and new flattened structure
            if ('event' in bkp[i].extraData) {
              fallbackData = bkp[i].extraData.event;
            } else {
              // Extract flattened structure
              if ('raidSchedule' in bkp[i].extraData) {
                fallbackData.raidSchedule = bkp[i].extraData.raidSchedule;
              }
              if ('raidbattles' in bkp[i].extraData) {
                fallbackData.raidbattles = bkp[i].extraData.raidbattles;
              }
              if ('spotlightSchedule' in bkp[i].extraData) {
                fallbackData.spotlightSchedule = bkp[i].extraData.spotlightSchedule;
              }
            }

            if (Object.keys(fallbackData).length > 0) {
              fs.writeFile(
                `files/temp/${id}.json`,
                JSON.stringify({
                  id: id,
                  type: 'event',
                  data: fallbackData
                }),
                err => {
                  if (err) {
                    console.error(err);
                  }
                  resolve();
                }
              );
            }
          }
        }
        resolve();
      });
  });
}

var DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Read the event's overall start/end as local "YYYY-MM-DD" date strings from the
 * schedule JSON embedded in the page header (<script data-event-schedule-json>).
 */
function getEventScheduleDates(dom) {
  var scriptEl = dom.window.document.querySelector('script[data-event-schedule-json]');
  if (!scriptEl) return null;

  try {
    var envelope = JSON.parse(scriptEl.textContent).envelope || {};
    var start = envelope.start_local || envelope.start;
    var end = envelope.end_local || envelope.end;
    if (!start || !end) return null;
    return { start: start.slice(0, 10), end: end.slice(0, 10) };
  } catch (err) {
    return null;
  }
}

/**
 * Determine the event's start-day name (e.g. "Sunday") from the page's date box,
 * used as a fallback when a habitat raid header doesn't name a day itself.
 */
function getEventStartDayName(dom) {
  var scheduleDates = getEventScheduleDates(dom);
  if (scheduleDates) {
    var parts = scheduleDates.start.split('-').map(Number);
    return DAY_NAMES[new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay()];
  }

  // Older page layout
  var startEl = dom.window.document.querySelector('#event-date-start');
  if (!startEl) return null;

  var match = startEl.textContent.match(/(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)/i);
  return match ? match[1] : null;
}

/**
 * Determine whether the event's start and end dates are the same calendar day.
 */
function isSingleDayEvent(dom) {
  var scheduleDates = getEventScheduleDates(dom);
  if (scheduleDates) {
    return scheduleDates.start === scheduleDates.end;
  }

  // Older page layout
  var startEl = dom.window.document.querySelector('#event-date-start');
  var endEl = dom.window.document.querySelector('#event-date-end');
  if (!startEl || !endEl) return false;

  return startEl.textContent.trim() === endEl.textContent.trim();
}

/**
 * Whether a raid note names the boss, with or without its form qualifier
 * (e.g. "Crowned Sword Zacian" matches "Zacian (Crowned Sword)").
 */
function noteMentionsBoss(note, boss) {
  var noteLower = note.toLowerCase();
  var bossNameVariants = [
    boss.name.toLowerCase(),
    boss.name.replace(/\s*\(.*\)/, '').toLowerCase()
  ];
  return bossNameVariants.some(variant => noteLower.includes(variant));
}

/**
 * Whether a parsed boss is in a five-star raid (regular or Shadow), the tier that
 * Raid Hours feature.
 */
function isFiveStarRaidBoss(boss) {
  return boss.tier === 5 && (boss.raidType === 'Raid' || boss.raidType === 'Shadow');
}

/**
 * Parse raid type and date from header text
 */
function parseRaidHeader(headerText, contextRaidType) {
  // Day name pattern for strict date matching
  var dayPattern = '(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
  var datePattern = dayPattern + ',\\s+\\w+\\s+\\d+'; // e.g., "Monday, November 10"
  
  // Try to parse "Type: Date" format first
  // Examples: "Five-Star Raids: Tuesday, November 11" or "Five-Star Shadow Raids: Monday, November 10"
  var typeAndDateMatch = headerText.match(/([^:]+):\s*(.+)/);
  if (typeAndDateMatch) {
    var dateRegex = new RegExp(datePattern, 'i');
    if (dateRegex.test(typeAndDateMatch[2])) {
      return {
        raidType: typeAndDateMatch[1].trim(),
        date: typeAndDateMatch[2].trim()
      };
    }
  }
  
  // Try date-only format when we have context from section headers
  // Examples: "Tuesday, November 19" when contextRaidType is "Five-Star Raids"
  // Must start with a day name to avoid matching "Appearing in X-Star Raids"
  var dateOnlyRegex = new RegExp('^' + datePattern, 'i');
  var dateOnlyMatch = headerText.match(dateOnlyRegex);
  if (dateOnlyMatch && contextRaidType) {
    return {
      raidType: contextRaidType,
      date: dateOnlyMatch[0].trim()
    };
  }
  
  // Try bare day name when we have context from section headers, e.g. a lone
  // "Saturday" H3 (no date, no raid-type suffix) under a section whose intro
  // paragraph already named the raid type (contextRaidType).
  var bareDayRegex = new RegExp('^' + dayPattern + '$', 'i');
  if (bareDayRegex.test(headerText.trim()) && contextRaidType) {
    return {
      raidType: contextRaidType,
      date: headerText.trim()
    };
  }

  // Try "Appearing in X-Star Raids (DayName)" format
  // Examples: "Appearing in 5-Star Raids (Saturday)", "Appearing in 3-Star Raids (Sunday)"
  var dayInParensRegex = new RegExp('appearing in\\s+([\\w-]+[\\s-]*star[\\s-]*(?:shadow\\s+)?raids?)\\s*\\((' + dayPattern + ')\\)', 'i');
  var dayInParensMatch = headerText.match(dayInParensRegex);
  if (dayInParensMatch) {
    return {
      raidType: dayInParensMatch[1].trim(),
      date: dayInParensMatch[2].trim() // Just the day name, no full date
    };
  }

  // Try "Day RaidType" format
  // Example: "Saturday Super Mega Raids", "Sunday Five-Star Raids"
  var dayFirstRegex = new RegExp('^' + dayPattern + '\\s+(.+?raids?)$', 'i');
  var dayFirstMatch = headerText.match(dayFirstRegex);
  if (dayFirstMatch) {
    return {
      raidType: dayFirstMatch[2].trim(),
      date: dayFirstMatch[1].trim()
    };
  }
  
  return null; // Could not parse
}

/**
 * Shiny markers on a .pkmn-list-item: the classic sibling icon
 * (<img class="shiny-icon">), the same icon nested in the image wrapper (Max
 * Battle frames), and the newer "pokemon-cutout" badge nested in the image
 * wrapper (<span class="pokemon-cutout-shiny">).
 */
var SHINY_MARKER_SELECTOR = ':scope > .shiny-icon, :scope > .pkmn-list-img > .shiny-icon, :scope > .pkmn-list-img > .pokemon-cutout-shiny';

/**
 * Parse all bosses from a pokemon list element
 */
function parseBossesFromList(pokemonList, raidType) {
  var bosses = pokemonList.querySelectorAll(':scope > .pkmn-list-item');
  
  return Array.from(bosses)
    .map(boss => parseBossFromElement(boss, raidType))
    .filter(parsed => parsed !== null);
}

/**
 * Parse boss data from DOM element
 */
function parseBossFromElement(bossElement, raidType) {
  var nameElement = bossElement.querySelector(':scope > .pkmn-name');
  var imageElement = bossElement.querySelector(':scope > .pkmn-list-img > img');

  if (!nameElement || !imageElement) return null;

  var baseName = clone.name(nameElement.innerHTML.trim(), imageElement.src);
  var finalName = baseName;
  
  // Prepend Shadow/Mega/Primal prefix if the raid type indicates it but the name doesn't already have it
  if (raidType) {
    var raidTypeLower = raidType.toLowerCase();
    
    // Add "Shadow" prefix for Shadow raids if not already present
    if (raidTypeLower.includes('shadow') && !baseName.toLowerCase().startsWith('shadow')) {
      finalName = 'Shadow ' + baseName;
    }
    // Add "Mega" prefix for Mega raids if not already present
    else if (raidTypeLower.includes('mega') && !baseName.toLowerCase().startsWith('mega')) {
      finalName = 'Mega ' + baseName;
    }
    // Add "Primal" prefix for Primal raids if not already present
    else if (raidTypeLower.includes('primal') && !baseName.toLowerCase().startsWith('primal')) {
      finalName = 'Primal ' + baseName;
    }
    // Add "Gigantamax" / "Dynamax" prefix for Max Battles if not already present
    // (an "Eternamax" name already says which form it is)
    else if (raidTypeLower.includes('gigantamax') && !/^(gigantamax|eternamax)\b/i.test(baseName)) {
      finalName = 'Gigantamax ' + baseName;
    }
    else if ((raidTypeLower.includes('max battle') || raidTypeLower.includes('dynamax')) &&
             !/^(dynamax|gigantamax|eternamax)\b/i.test(baseName)) {
      finalName = 'Dynamax ' + baseName;
    }
  }

  var typeAndTier = raidtype.parse(raidType, finalName);
  return {
    name: finalName,
    image: imageElement.src,
    canBeShiny: bossElement.querySelector(SHINY_MARKER_SELECTOR) !== null,
    raidType: typeAndTier.raidType,
    tier: typeAndTier.tier
  };
}

/**
 * Parse simple Pokemon data (used for Spotlight Hours sections in event pages)
 */
function parsePokemonFromElement(pokemonElement) {
  var nameElement = pokemonElement.querySelector(':scope > .pkmn-name');
  var imageElement = pokemonElement.querySelector(':scope > .pkmn-list-img > img');

  if (!nameElement || !imageElement) return null;

  return {
    name: nameElement.textContent.trim(),
    image: imageElement.src,
    canBeShiny: pokemonElement.querySelector(SHINY_MARKER_SELECTOR) !== null
  };
}

/**
 * Parse boss data from simple list markup used by some event pages.
 * Expected structure: UL/OL with LI items containing image(s) + text label.
 */
function parseBossesFromSimpleList(listElement, raidType) {
  var listItems = listElement.querySelectorAll(':scope > li');

  return Array.from(listItems)
    .map(listItem => {
      var name = '';
      var nameElement = listItem.querySelector('.pkmn-name');

      if (nameElement) {
        name = nameElement.textContent.trim();
      } else {
        // Remove media before extracting text to avoid noisy labels.
        var textNode = listItem.cloneNode(true);
        textNode.querySelectorAll('img, svg').forEach(node => node.remove());
        name = textNode.textContent.replace(/\s+/g, ' ').trim();
      }

      if (!name) return null;

      var imageCandidates = Array.from(listItem.querySelectorAll('img'));
      var imageElement = imageCandidates.find(img => {
        var alt = (img.getAttribute('alt') || '').toLowerCase();
        var src = (img.getAttribute('src') || '').toLowerCase();
        return alt !== 'shiny' && !src.includes('shiny');
      });

      // Guard against context bullets (region notes, schedule notes, etc.)
      // that may appear in UL/OL elements but are not actual boss entries.
      if (!imageElement) return null;

      var imageSrc = imageElement.src || '';
      var looksLikePokemonImage = /pokemon_icons|poke_capture|pm\d+/i.test(imageSrc);
      if (!looksLikePokemonImage) return null;

      name = clone.name(name, imageSrc);
      var typeAndTier = raidtype.parse(raidType, name);
      return {
        name: name,
        image: imageSrc,
        canBeShiny: listItem.querySelector('.shiny-icon, .pokemon-cutout-shiny, img[alt="shiny" i], img[title="shiny" i]') !== null,
        raidType: typeAndTier.raidType,
        tier: typeAndTier.tier
      };
    })
    .filter(boss => boss !== null);
}

/**
 * Match habitat raid section ids like "habitat-raids", "saturday-habitat-raids",
 * or "saturday-habitat-mega-raids" -- the tier word (if any) sits between
 * "habitat" and "raids", so a literal "habitat-raids" substring check misses it.
 */
function isHabitatRaidSectionId(id) {
  return !!id && /habitat.*raids/i.test(id);
}

/**
 * Extract the days mentioned in a tier-announcement paragraph, e.g.
 * "will appear in five-star raids on both Saturday and Sunday" -> ["Saturday", "Sunday"].
 * Keeps the full date when the text gives one ("on both Saturday, November 14, and
 * Sunday, November 15" -> ["Saturday, November 14", "Sunday, November 15"]) so it
 * lines up with raidSchedule entries created from dated headers.
 */
function extractDayNamesFromText(text) {
  var dayRegex = /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b(?:,\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\b)?/gi;
  var capitalize = word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  var seen = [];
  Array.from((text || '').matchAll(dayRegex)).forEach(match => {
    var dayName = capitalize(match[1]);
    if (match[2]) {
      dayName += ', ' + capitalize(match[2]) + ' ' + match[3];
    }
    if (!seen.includes(dayName)) {
      seen.push(dayName);
    }
  });
  return seen;
}

/**
 * Find the raidSchedule entry for a day, creating it if needed. A bare day name
 * ("Saturday") reuses an existing dated entry for that day ("Saturday, November 14")
 * rather than adding a second entry for the same day.
 */
function findOrCreateDayEntry(eventData, day) {
  var dayEntry = eventData.raidSchedule.find(entry => entry.date === day);
  if (!dayEntry && !day.includes(',')) {
    dayEntry = eventData.raidSchedule.find(entry => !entry.time && entry.date.startsWith(day + ','));
  }
  if (!dayEntry) {
    dayEntry = { date: day, bosses: [], raidHours: [], bonuses: [] };
    eventData.raidSchedule.push(dayEntry);
  }
  return dayEntry;
}

function inferRaidTypeFromText(text) {
  var textLower = (text || '').toLowerCase();

  if (textLower.includes('super mega raids')) return 'Super Mega Raids';
  if (textLower.includes('mega raids')) return 'Mega Raids';
  if (textLower.includes('primal raids')) return 'Primal Raids';
  if (textLower.includes('five-star raids') || textLower.includes('5-star raids')) return 'Five-Star Raids';
  if (textLower.includes('shadow raids')) return 'Shadow Raids';
  if (textLower.includes('gigantamax battles')) return 'Gigantamax Battles';
  if (textLower.includes('max battles')) return 'Max Battles';

  return null;
}

function normalizeName(name) {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function parseSpotlightTimeFromText(text) {
  var timeMatch = text.match(/from\s+([\d:]+\s+[ap]\.?(?:m\.?)?\s+to\s+[\d:]+\s+[ap]\.?(?:m\.?)?)\s+local time/i);
  if (timeMatch) {
    return timeMatch[1] + ' local time';
  }

  return null;
}

function parseSpotlightNameAfterDate(strongNode) {
  var text = '';
  var node = strongNode.nextSibling;

  while (node) {
    if (node.nodeType === 1 && node.tagName === 'STRONG') {
      break;
    }

    if (node.nodeType === 3) {
      text += node.textContent;
    } else if (node.nodeType === 1 && node.tagName !== 'BR') {
      text += node.textContent;
    }

    node = node.nextSibling;
  }

  return text
    .replace(/[—–]/g, '-')
    .replace(/^[\s:-]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Process event-specific Spotlight Hours schedules.
 */
function processSpotlightSection(elements, eventData) {
  var spotlightTime = null;
  var scheduleParagraph = null;
  var pokemonLookup = {};

  elements.forEach(element => {
    if (element.tagName === 'P') {
      var paragraphText = element.textContent.trim();

      if (!spotlightTime) {
        spotlightTime = parseSpotlightTimeFromText(paragraphText);
      }

      if (!scheduleParagraph && element.querySelector(':scope > strong')) {
        scheduleParagraph = element;
      }
    }

    if (element.classList.contains('pkmn-list-flex')) {
      var pokemonItems = element.querySelectorAll(':scope > .pkmn-list-item');
      pokemonItems.forEach(item => {
        var pokemon = parsePokemonFromElement(item);
        if (pokemon) {
          pokemonLookup[normalizeName(pokemon.name)] = pokemon;
        }
      });
    }
  });

  if (!scheduleParagraph) {
    return;
  }

  var dateNodes = scheduleParagraph.querySelectorAll(':scope > strong');
  dateNodes.forEach(dateNode => {
    var date = dateNode.textContent.trim();
    var pokemonName = parseSpotlightNameAfterDate(dateNode);

    if (!date || !pokemonName) {
      return;
    }

    var details = pokemonLookup[normalizeName(pokemonName)] || {
      name: pokemonName,
      image: '',
      canBeShiny: false
    };

    eventData.spotlightSchedule.push({
      date: date,
      time: spotlightTime,
      pokemon: {
        name: details.name,
        image: details.image,
        canBeShiny: details.canBeShiny
      }
    });
  });
}

/**
 * Match a boss name against a raid hour name, handling parenthetical qualifiers.
 * e.g. "Kyurem (Black)" should match "Black Kyurem" from raid hour text.
 */
function bossNamesMatch(bossName, raidHourName) {
  var bossLower = bossName.toLowerCase();
  var hourLower = raidHourName.toLowerCase();

  // Direct inclusion check (either string contains the other)
  // e.g. "Shadow Lugia" (raid hour) contains "Lugia" (boss name stored without prefix)
  if (bossLower.includes(hourLower) || hourLower.includes(bossLower)) {
    return true;
  }

  // Handle parenthetical qualifiers: "Kyurem (Black)" vs "Black Kyurem"
  // Extract base name and qualifier from boss name
  var parenMatch = bossLower.match(/^(.+?)\s*\((.+?)\)$/);
  if (parenMatch) {
    var baseName = parenMatch[1].trim();
    var qualifier = parenMatch[2].trim();
    // Match if raid hour name contains both the base name and the qualifier
    if (hourLower.includes(baseName) && hourLower.includes(qualifier)) {
      return true;
    }
  }

  return false;
}

function bossMatchesRaidHourType(boss, raidHourType) {
  if (!raidHourType || !boss.raidType) return false;

  var bossTypeLower = boss.raidType.toLowerCase();
  var raidHourTypeLower = raidHourType.toLowerCase();

  if (raidHourTypeLower === 'five-star' || raidHourTypeLower === '5-star') {
    return isFiveStarRaidBoss(boss);
  }
  if (raidHourTypeLower === 'mega') {
    return bossTypeLower.includes('mega') || bossTypeLower.includes('super mega');
  }
  if (raidHourTypeLower === 'primal') {
    return bossTypeLower.includes('primal');
  }
  if (raidHourTypeLower === 'shadow') {
    return bossTypeLower.includes('shadow');
  }

  return false;
}

/**
 * Add bosses to a day's raidHours entry for the given time window, creating it if needed.
 */
function addRaidHourBosses(dayEntry, time, bosses) {
  var raidHour = dayEntry.raidHours.find(hour => hour.time === time);
  if (!raidHour) {
    raidHour = { time: time, bosses: [] };
    dayEntry.raidHours.push(raidHour);
  }

  bosses.forEach(boss => {
    var dayBoss = dayEntry.bosses.find(existing => existing.name === boss.name) || boss;
    if (!raidHour.bosses.some(existing => existing.name === dayBoss.name)) {
      raidHour.bosses.push(dayBoss);
    }
  });
}

/**
 * Collect all elements between an H2 and the next H2
 */
function collectSectionElements(startH2) {
  var elements = [];
  var current = startH2.nextElementSibling;
  
  while (current && current.tagName !== 'H2') {
    elements.push(current);
    current = current.nextElementSibling;
  }
  
  return elements;
}

/**
 * Collect elements until next top-level section header.
 * Some event pages use additional H2 subheadings inside a section (e.g.,
 * Raids -> Featured Pokemon), so stopping at any H2 can skip valid data.
 */
function collectSectionElementsThroughSubheadings(startH2) {
  var elements = [];
  var current = startH2.nextElementSibling;

  while (current) {
    if (current.tagName === 'H2') {
      var classes = current.className || '';
      // Habitat raid sections are handled by their own dedicated processor (see
      // habitatH2s in get()), so treat them as a section boundary here too --
      // otherwise their H3/H4 sub-headers leak into processRaidsSection, which
      // doesn't understand them and mis-tags their bosses with a stale raid tier.
      var isHabitatSection = isHabitatRaidSectionId(current.id);
      var isTopLevelSection = current.id && classes.includes('event-section-header');
      if (isTopLevelSection || isHabitatSection) {
        break;
      }
    }

    elements.push(current);
    current = current.nextElementSibling;
  }

  return elements;
}

/**
 * Drop H2 sub-sections that defer to another event's page, e.g. "Eternatus Returns"
 * under Dynamax Trails' Max Battles ("View the Eternamax Eternatus event details"):
 * those bosses belong to that other event, not this one's Max Battle pool.
 */
function dropSubsectionsForOtherEvents(elements, eventId) {
  var linksOtherEvent = el => Array.from(el.querySelectorAll ? el.querySelectorAll('a[href*="/events/"]') : [])
    .some(a => {
      var slug = (a.getAttribute('href').split('/events/')[1] || '').replace(/\/.*$/, '');
      return slug && slug !== eventId;
    });

  var result = [];
  var block = [];
  var flush = () => {
    if (!block.some(linksOtherEvent)) {
      result.push(...block);
    }
    block = [];
  };
  elements.forEach(el => {
    if (el.tagName === 'H2') {
      flush();
    }
    block.push(el);
  });
  flush();
  return result;
}

/**
 * Process a day-based raid section (e.g., "Monday, February 23: Kanto")
 * Creates one entry per date with all bosses and raid hour info
 */
function processDayRaidSection(elements, dayHeader, eventData, globalInfo) {
  // Extract base date from headers like "Friday, February 27: Unova (Black Kyurem)" → "Friday, February 27"
  var baseDate = dayHeader.split(':')[0].trim();
  
  var currentRaidType = null;
  var pendingRaidHours = [];
  var inRaidHourSection = false;

  // Created lazily -- day-pattern H2 headers of this shape also appear on
  // non-raid sections (e.g. a Spawns "Saturday, September 5" sub-heading), so
  // don't add a raidSchedule entry unless this section actually named bosses.
  var dateEntry = null;
  function getOrCreateDateEntry() {
    if (!dateEntry) {
      dateEntry = eventData.raidSchedule.find(entry => entry.date === baseDate);
      if (!dateEntry) {
        dateEntry = {
          date: baseDate,
          bosses: [],
          raidHours: [],
          bonuses: []
        };
        eventData.raidSchedule.push(dateEntry);
      }
    }
    return dateEntry;
  }

  elements.forEach(element => {
    // Handle H3 headers for raid types
    if (element.tagName === 'H3' && element.textContent) {
      var h3Text = element.textContent.trim();
      var h3Lower = h3Text.toLowerCase();
      
      // Check if it's a raid hours section
      if (h3Lower.includes('raid hour')) {
        inRaidHourSection = true;
        currentRaidType = null;
      }
      // Check for raid type headers
      else if (h3Lower.includes('star') && h3Lower.includes('raids')) {
        currentRaidType = h3Text;
        inRaidHourSection = false;
      }
      else if (h3Lower.includes('primal') && h3Lower.includes('raids')) {
        currentRaidType = 'Primal Raids';
        inRaidHourSection = false;
      }
      else if (h3Lower.includes('mega') && h3Lower.includes('raids')) {
        currentRaidType = 'Mega Raids';
        inRaidHourSection = false;
      }
      else if (h3Lower.includes('shadow') && h3Lower.includes('raids')) {
        currentRaidType = 'Shadow Raids';
        inRaidHourSection = false;
      }
    }
    
    // Handle Pokemon lists for scheduled raids
    if (element.classList.contains('pkmn-list-flex') && currentRaidType && !inRaidHourSection) {
      var bosses = parseBossesFromList(element, currentRaidType);
      if (bosses.length > 0) {
        var entry = getOrCreateDateEntry();
        bosses.forEach(boss => {
          // Add boss if not already in the date entry (avoid duplicates)
          if (!entry.bosses.some(existing => existing.name === boss.name)) {
            entry.bosses.push(boss);
          }
        });
      }
    }
    
    // Handle raid hour details - extract time and featured Pokemon from text
    if (element.tagName === 'P' && inRaidHourSection) {
      var text = element.textContent.trim();
      var textLower = text.toLowerCase();
      
      if (textLower.includes('raid hour')) {
        var pendingRaidHour = {
          time: null,
          bossNames: [],
          bossType: null
        };

        // Extract time
        var timeMatch = text.match(/from ([\d:]+\s+[ap]\.?m\.?\s+to\s+[\d:]+\s+[ap]\.?m\.?)/i);
        if (timeMatch) {
          pendingRaidHour.time = timeMatch[1] + ' local time';
        }

        var allBossesMatch = text.match(/featuring\s+all\s+.+?\b(five-star|5-star|mega|primal|shadow)\s+raid bosses/i);
        if (allBossesMatch) {
          pendingRaidHour.bossType = allBossesMatch[1];
        }
        
        // Extract Pokemon names from "featuring X, Y, and Z" pattern
        var featuringMatch = text.match(/featuring\s+([^.]+?)(?:\s+from|\s*\.)/i);
        if (featuringMatch && !pendingRaidHour.bossType) {
          var pokemonText = featuringMatch[1];
          // Split by commas and "and" to get individual Pokemon names
          var pokemonNames = pokemonText
            .split(/,|\s+and\s+/)
            .map(name => name.trim())
            .filter(name => name.length > 0);
          
          pendingRaidHour.bossNames = pokemonNames;
        }

        if (pendingRaidHour.time && (pendingRaidHour.bossType || pendingRaidHour.bossNames.length > 0)) {
          pendingRaidHours.push(pendingRaidHour);
        }
      }
    }
  });

  if (!dateEntry) {
    return; // Section had no raid bosses -- not actually a raid schedule day.
  }

  pendingRaidHours.forEach(raidHour => {
    var raidHourBosses = [];

    if (raidHour.bossType) {
      raidHourBosses = dateEntry.bosses.filter(boss => bossMatchesRaidHourType(boss, raidHour.bossType));
    } else {
      raidHourBosses = dateEntry.bosses.filter(boss => {
        return raidHour.bossNames.some(raidHourName => {
          return bossNamesMatch(boss.name, raidHourName);
        });
      });
    }

    if (raidHourBosses.length > 0) {
      dateEntry.raidHours.push({
        time: raidHour.time,
        bosses: raidHourBosses
      });
    }
  });
}

/**
 * Extract one or more "X to Y" time windows out of a block of text. Habitat
 * sections sometimes list multiple appearance windows for the same habitat in
 * a single <p>, separated by <br> (e.g. "10:00 a.m. to 11:00 a.m." and
 * "2:00 p.m. to 3:00 p.m."). <br> leaves no separator in textContent, but the
 * regex still finds each window correctly since matches don't need
 * surrounding whitespace.
 */
function parseTimeWindowsFromText(text) {
  var windowRegex = /([\d:]+\s+[ap]\.m\.\s+to\s+[\d:]+\s+[ap]\.m\.)/gi;
  return Array.from((text || '').matchAll(windowRegex)).map(match => match[1]);
}

/**
 * Minutes past midnight for a "2:00 p.m." style time; null when it doesn't parse.
 */
function timeToMinutes(text) {
  var match = (text || '').match(/(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?/i);
  if (!match) return null;
  return (Number(match[1]) % 12 + (match[3].toLowerCase() === 'p' ? 12 : 0)) * 60 + Number(match[2] || 0);
}

/**
 * The event's own hours ({ start, end } in minutes past midnight) from the page
 * header's schedule JSON, one per listed window.
 */
function getEventWindowMinutes(dom) {
  var scriptEl = dom.window.document.querySelector('script[data-event-schedule-json]');
  if (!scriptEl) return [];

  try {
    var json = JSON.parse(scriptEl.textContent);
    var windows = (json.windows || []).concat(json.envelope ? [json.envelope] : []);
    var minutes = iso => {
      var match = (iso || '').match(/T(\d{2}):(\d{2})/);
      return match ? Number(match[1]) * 60 + Number(match[2]) : null;
    };
    return windows
      .map(window => ({ start: minutes(window.start_local || window.start), end: minutes(window.end_local || window.end) }))
      .filter(window => window.start !== null && window.end !== null);
  } catch (err) {
    return [];
  }
}

/**
 * The raid windows a paragraph gives for the boss lists below it, as "X to Y"
 * strings, when they're narrower than the event's own hours: "Clone Pokémon appear
 * in raids ... from approximately 6:00 a.m. to 9:00 p.m. local time, except during
 * 2:00 p.m. to 5:00 p.m." -> ["6:00 a.m. to 2:00 p.m.", "5:00 p.m. to 9:00 p.m."].
 * [] when the paragraph has no window, or only repeats the event's hours.
 */
function raidWindowsFromText(text, eventWindows) {
  var windowRegex = /([\d:]+\s+[ap]\.m\.)\s+to\s+([\d:]+\s+[ap]\.m\.)/gi;
  var toRanges = part => Array.from(part.matchAll(windowRegex)).map(match => ({
    startText: match[1],
    endText: match[2],
    start: timeToMinutes(match[1]),
    end: timeToMinutes(match[2])
  }));

  var parts = (text || '').split(/\bexcept\b/i);
  var windows = toRanges(parts[0]);
  var cuts = toRanges(parts.slice(1).join(' '));

  if (cuts.length === 0) {
    windows = windows.filter(window =>
      !(eventWindows || []).some(event => event.start === window.start && event.end === window.end)
    );
  }

  cuts.forEach(cut => {
    windows = windows.flatMap(window => {
      if (cut.end <= window.start || cut.start >= window.end) return [window];
      var pieces = [];
      if (cut.start > window.start) {
        pieces.push({ startText: window.startText, endText: cut.startText, start: window.start, end: cut.start });
      }
      if (cut.end < window.end) {
        pieces.push({ startText: cut.endText, endText: window.endText, start: cut.end, end: window.end });
      }
      return pieces;
    });
  });

  return windows.map(window => window.startText + ' to ' + window.endText);
}

/**
 * Find the raidSchedule entry for a day + time window, creating it if needed (the
 * same shape habitat raid slots use).
 */
function findOrCreateTimedEntry(eventData, day, time, label) {
  var entry = eventData.raidSchedule.find(existing => existing.date === day && existing.time === time);
  if (!entry) {
    entry = { date: day, time: time, label: label || null, bosses: [], raidHours: [], bonuses: [] };
    eventData.raidSchedule.push(entry);
  } else if (!entry.label && label) {
    entry.label = label;
  }
  return entry;
}

/**
 * Order raidSchedule so each day's entries sit together (days keep page order),
 * with the day's untimed entry first and timed entries by start time.
 */
function sortRaidSchedule(entries) {
  var days = [];
  entries.forEach(entry => {
    if (!days.includes(entry.date)) days.push(entry.date);
  });
  var startOf = entry => (entry.time ? timeToMinutes(entry.time) : -1);
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) =>
      days.indexOf(a.entry.date) - days.indexOf(b.entry.date) ||
      startOf(a.entry) - startOf(b.entry) ||
      a.index - b.index
    )
    .map(item => item.entry);
}

/**
 * Process habitat raid sections that are grouped by day and time windows.
 * Two header layouts are supported:
 *  - Inline: "Stormfire Peaks (Saturday, 10:00 a.m. to 1:00 p.m.)", with an H4
 *    tier header (Mega Raids / Five-Star Raids) before the boss list.
 *  - Split: a bare habitat label H3 (e.g. "Verdant Overgrowth") followed by a
 *    <p> listing one or more time windows, then the boss list directly --
 *    there's no H4 because the whole section (e.g. "Habitat Mega Raids")
 *    covers a single tier, passed in as sectionRaidType.
 */
function processHabitatRaidSection(elements, dayName, eventData, sectionRaidType) {
  var currentRaidType = null;
  var currentTimeWindows = [];
  var currentHabitatLabel = null;

  elements.forEach(element => {
    if (element.tagName === 'H3') {
      var h3Text = element.textContent.trim();
      var labelMatch = h3Text.match(/^(.+?)\s*\(/);
      var timeMatch = h3Text.match(/\((?:[^,]+,\s*)?([\d:]+\s+[ap]\.m\.\s+to\s+[\d:]+\s+[ap]\.m\.)\)/i);

      if (labelMatch && timeMatch) {
        // Inline layout: label and time window are both in the H3 itself.
        currentHabitatLabel = labelMatch[1].trim();
        currentTimeWindows = [timeMatch[1]];
      } else {
        // Split layout: bare label; time window(s) come from the next <p>.
        currentHabitatLabel = h3Text || null;
        currentTimeWindows = [];
      }

      currentRaidType = null;
      return;
    }

    // H4 sets raid tier context for the next boss list (Mega Raids / Five-Star Raids)
    if (element.tagName === 'H4') {
      currentRaidType = element.textContent.trim();
      return;
    }

    // Split layout: pick up the time window(s) that follow a bare habitat label.
    if (element.tagName === 'P' && currentHabitatLabel && currentTimeWindows.length === 0) {
      var parsedWindows = parseTimeWindowsFromText(element.textContent);
      if (parsedWindows.length > 0) {
        currentTimeWindows = parsedWindows;
      }
      return;
    }

    // Parse habitat boss lists and attach them to both the day and each time window
    if (element.classList.contains('pkmn-list-flex') && currentTimeWindows.length > 0) {
      var effectiveRaidType = currentRaidType || sectionRaidType;
      var bosses = parseBossesFromList(element, effectiveRaidType);

      if (bosses.length > 0) {
        currentTimeWindows.forEach(timeWindow => {
          // Habitat raids belong to schedule slots, not one-hour raidHours.
          // Keep one raidSchedule entry per day + time window.
          var timeSlotEntry = eventData.raidSchedule.find(entry =>
            entry.date === dayName && entry.time === timeWindow
          );
          if (!timeSlotEntry) {
            timeSlotEntry = {
              date: dayName,
              time: timeWindow,
              label: currentHabitatLabel,
              bosses: [],
              raidHours: [],
              bonuses: []
            };
            eventData.raidSchedule.push(timeSlotEntry);
          } else if (!timeSlotEntry.label && currentHabitatLabel) {
            // Keep label optional, but populate it when available.
            timeSlotEntry.label = currentHabitatLabel;
          }

          bosses.forEach(boss => {
            if (!timeSlotEntry.bosses.some(existing => existing.name === boss.name)) {
              timeSlotEntry.bosses.push(boss);
            }
          });
        });

        bosses.forEach(boss => {
          if (!eventData.raidbattles.bosses.some(existing => existing.name === boss.name)) {
            eventData.raidbattles.bosses.push(boss);
          }
        });
      }
    }
  });
}

/**
 * Add the bosses listed under a Max Battles sub-heading (id ending in "max-battles")
 * to the raidbattles aggregate. Bosses a raids section already parsed (h2#max-battles
 * inside "Raids", with its day schedule) are left as they are.
 */
function processMaxBattlesSection(startH2, eventData) {
  var raidType = maxBattleLabel(startH2.textContent);

  for (var element = startH2.nextElementSibling; element && element.tagName !== 'H2'; element = element.nextElementSibling) {
    if (element.tagName === 'H3' || element.tagName === 'H4') {
      // A tier sub-heading ("Five-Star Max Battles") applies to the lists below it;
      // any other sub-heading ("Special Background") ends the boss lists
      if (!/max battles?/i.test(element.textContent)) {
        break;
      }
      raidType = maxBattleLabel(element.textContent);
    }
    else if (element.classList.contains('pkmn-list-flex')) {
      parseBossesFromList(element, raidType).forEach(boss => {
        if (!eventData.raidbattles.bosses.some(existing => existing.name === boss.name)) {
          eventData.raidbattles.bosses.push(boss);
        }
      });
    }
  }
}

/**
 * Raid type label for a Max Battles heading, keeping only the battle kind and star
 * tier: headings often name the boss too ("Dynamax Meganium in Max Battles"), which
 * parseBossFromElement would otherwise read as a Mega raid.
 */
function maxBattleLabel(text) {
  if (/gigantamax battles?/i.test(text)) return 'Gigantamax Battles';
  var starMatch = text.match(/\b(one|two|three|four|five|six|[1-6])[\s-]*star\b/i);
  return (starMatch ? starMatch[0] + ' ' : '') + 'Max Battles';
}

/**
 * Process a raids section (either "raids" or "appearing-in-5-star-raids")
 */
function processRaidsSection(elements, sectionId, eventData, globalInfo, fallbackScheduleDay) {
  var contextRaidType = sectionId === 'appearing-in-5-star-raids' ? 'Five-Star Raids' : null;
  var currentDate = null;
  var currentRaidType = null;
  var currentDateEntry = null;
  // Days named by a tier-announcement paragraph for a boss list that has no day
  // headers of its own (e.g. "Armored Mewtwo will appear in five-star raids on both
  // Saturday and Sunday" followed directly by a single static boss list) -- lets that
  // static list still land in raidSchedule instead of only the raidbattles aggregate.
  var pendingStaticDays = [];
  // Daily one-hour windows announced by an intro paragraph and then listed under
  // dated headers, e.g. "Raid Hour: Monday, November 9" (time from the "Raid Hours
  // from 6:00 p.m. to 7:00 p.m." paragraph) or "Five-Star Max Battles: Wednesday,
  // November 11" (time from "featured in Max Battles from 6:00 p.m. to 7:00 p.m.").
  var maxBattleHourTime = null;
  var currentIsRaidHour = false;
  var currentHourTime = null;
  // Raid windows a sub-section's intro paragraph gives its boss lists, narrower than
  // the event's hours (e.g. "Armored Mewtwo" from 2:00 p.m. to 5:00 p.m. on an
  // all-day event); those lists go in timed raidSchedule entries labeled by the H2.
  var sectionLabel = null;
  var sectionWindows = [];

  elements.forEach(element => {
    if (element.tagName === 'H2') {
      sectionLabel = element.textContent.trim() || null;
      sectionWindows = [];
    }

    // Handle raid sub-section headers. LeekDuck uses H3 on some pages and H2 on
    // others (e.g. <h2 id="one-star-raids">). Top-level section H2s are filtered
    // out by collectSectionElementsThroughSubheadings, so any H2 here is a subheader.
    if ((element.tagName === 'H3' || element.tagName === 'H2') && element.textContent) {
      var h3Text = element.textContent.trim();
      
      // Try to parse as a date header first
      var parsedHeader = parseRaidHeader(h3Text, contextRaidType);
      if (parsedHeader) {
        // This is a daily schedule header
        currentDate = parsedHeader.date;
        currentRaidType = parsedHeader.raidType;

        // "Raid Hour: <date>" names that day's Raid Hour boss rather than a tier.
        // Raid Hours feature five-star bosses; the boss's own tier list (parsed
        // above it) takes precedence when it has one.
        currentIsRaidHour = /^raid hours?$/i.test(currentRaidType);
        if (currentIsRaidHour) {
          currentRaidType = 'Five-Star Raids';
        }
        var headerType = raidtype.parse(currentRaidType).raidType;
        if (currentIsRaidHour) {
          currentHourTime = globalInfo.raidHourTime;
        } else if (headerType === 'Max Battle' || headerType === 'Gigantamax') {
          currentHourTime = maxBattleHourTime;
        } else {
          currentHourTime = null;
        }

        // Find or create entry for this date
        currentDateEntry = eventData.raidSchedule.find(entry => entry.date === currentDate);
        if (!currentDateEntry) {
          currentDateEntry = {
            date: currentDate,
            bosses: [],
            raidHours: [],
            bonuses: []
          };
          eventData.raidSchedule.push(currentDateEntry);
        }
      } else {
        // Not a date header, might be a raid type header like "Appearing in 3-Star Raids" or "Three-Star Raids"
        currentDate = null;
        currentRaidType = null;
        currentDateEntry = null;
        currentIsRaidHour = false;
        currentHourTime = null;

        // Update context if it's a raid type header
        var h3Lower = h3Text.toLowerCase();
        var matchedRaidType = null;

        // Check for "Appearing in X-Star Raids" format
        if (h3Lower.includes('appearing in') && h3Lower.includes('raids')) {
          var typeMatch = h3Text.match(/appearing in\s+([\w-]+)[\s-]*raids?/i);
          if (typeMatch) {
            var base = typeMatch[1]
              .toLowerCase()
              .replace(/-star$/i, '')
              .replace(/\s+star$/i, '')
              .trim();
            matchedRaidType = base.charAt(0).toUpperCase() + base.slice(1) + '-Star Raids';
          }
        }
        // Check for direct "X-Star Raids" format (e.g., "One-Star Raids", "Three-Star Raids")
        else if (h3Lower.includes('star') && h3Lower.includes('raids')) {
          // Match patterns like "One-Star Raids", "3-Star Raids", "Five-Star Shadow Raids"
          var directMatch = h3Text.match(/([\w-]+[\s-]*star[\s-]*(?:shadow\s+)?raids?)/i);
          if (directMatch) {
            matchedRaidType = directMatch[1].trim();
          }
        }
        // Check for Primal Raids
        else if (h3Lower.includes('primal') && h3Lower.includes('raids')) {
          matchedRaidType = 'Primal Raids';
        }
        // Check for Super Mega Raids (before the generic Mega check below, which
        // would otherwise collapse this to plain "Mega Raids" and lose the tier)
        else if (h3Lower.includes('super mega') && h3Lower.includes('raids')) {
          matchedRaidType = 'Super Mega Raids';
        }
        // Check for Mega Raids
        else if (h3Lower.includes('mega') && h3Lower.includes('raids')) {
          matchedRaidType = 'Mega Raids';
        }
        // Check for Shadow Raids (standalone, not "Five-Star Shadow Raids")
        else if (h3Lower.includes('shadow') && h3Lower.includes('raids') && !h3Lower.includes('star')) {
          matchedRaidType = 'Shadow Raids';
        }
        // Check for Max Battles (e.g. "Max Battles", "Gigantamax Battles"), keeping
        // any star count ("Two-Star Max Battles") for the boss tier
        else if (h3Lower.includes('gigantamax') && h3Lower.includes('battles')) {
          matchedRaidType = h3Text;
        }
        else if (h3Lower.includes('max battles')) {
          matchedRaidType = h3Text;
        }

        if (matchedRaidType) {
          contextRaidType = matchedRaidType;

          // On single-day events this header has no day prefix to parse a date
          // from, but it still describes that one day's schedule -- mirror what
          // "Saturday Super Mega Raids" would have produced on a multi-day event.
          if (fallbackScheduleDay) {
            currentDate = fallbackScheduleDay;
            currentRaidType = matchedRaidType;

            currentDateEntry = eventData.raidSchedule.find(entry => entry.date === currentDate);
            if (!currentDateEntry) {
              currentDateEntry = {
                date: currentDate,
                bosses: [],
                raidHours: [],
                bonuses: []
              };
              eventData.raidSchedule.push(currentDateEntry);
            }
          }
        }
      }
    }
    
    // Handle Pokemon lists
    if (element.classList.contains('pkmn-list-flex')) {
      if (currentDate && currentDateEntry && sectionWindows.length > 0 && !currentIsRaidHour) {
        // This day's list only runs during the sub-section's window(s)
        var timedBosses = parseBossesFromList(element, currentRaidType);
        sectionWindows.forEach(time => {
          var timedEntry = findOrCreateTimedEntry(eventData, currentDate, time, sectionLabel);
          timedBosses.forEach(boss => {
            if (!timedEntry.bosses.some(existing => existing.name === boss.name)) {
              timedEntry.bosses.push(boss);
            }
          });
        });
        timedBosses.forEach(boss => {
          if (!eventData.raidbattles.bosses.some(existing => existing.name === boss.name)) {
            eventData.raidbattles.bosses.push(boss);
          }
        });
      } else if (currentDate && currentDateEntry) {
        // This list is part of a daily schedule
        var bossData = parseBossesFromList(element, currentRaidType);
        bossData.forEach(boss => {
          var isEventWideBoss = false;
          if (currentIsRaidHour) {
            var listedBoss = eventData.raidbattles.bosses.find(existing => existing.name === boss.name);
            if (listedBoss) {
              if (listedBoss.raidType) {
                boss.raidType = listedBoss.raidType;
                boss.tier = listedBoss.tier;
              }
              // Already in an event-wide tier list (e.g. Crowned Zacian in "Five-Star
              // Raids" all week): it's that day's Raid Hour boss, but not a boss for
              // that day only, so it goes in raidHours and not the day's bosses.
              // Remember it so its raid notes count as event-wide too
              isEventWideBoss = true;
              if (!globalInfo.eventWideBossNames.includes(boss.name)) {
                globalInfo.eventWideBossNames.push(boss.name);
              }
            }
          }

          // Add boss if not already in the date entry (avoid duplicates)
          if (!isEventWideBoss && !currentDateEntry.bosses.some(existing => existing.name === boss.name)) {
            currentDateEntry.bosses.push(boss);
          }

          // Also keep an aggregate list for consumers that read raidbattles.
          if (!eventData.raidbattles.bosses.some(existing => existing.name === boss.name)) {
            eventData.raidbattles.bosses.push(boss);
          }
        });

        if (currentHourTime && bossData.length > 0) {
          addRaidHourBosses(currentDateEntry, currentHourTime, bossData);
        }
      } else {
        // This is a static raid list
        var bosses = parseBossesFromList(element, contextRaidType);
        bosses.forEach(bossData => {
          if (!eventData.raidbattles.bosses.some(existing => existing.name === bossData.name)) {
            eventData.raidbattles.bosses.push(bossData);
          }
        });

        // A preceding paragraph named specific days for this list (no day headers
        // of its own) -- give it a raidSchedule entry per day too, e.g. Armored
        // Mewtwo appearing in five-star raids "on both Saturday and Sunday".
        if (pendingStaticDays.length > 0) {
          pendingStaticDays.forEach(day => {
            if (sectionWindows.length > 0) {
              sectionWindows.forEach(time => {
                var timedEntry = findOrCreateTimedEntry(eventData, day, time, sectionLabel);
                bosses.forEach(bossData => {
                  if (!timedEntry.bosses.some(existing => existing.name === bossData.name)) {
                    timedEntry.bosses.push(bossData);
                  }
                });
              });
              return;
            }
            var dayEntry = findOrCreateDayEntry(eventData, day);
            bosses.forEach(bossData => {
              if (!dayEntry.bosses.some(existing => existing.name === bossData.name)) {
                dayEntry.bosses.push(bossData);
              }
            });
          });
          pendingStaticDays = [];
        }
      }
    }
    
    // Handle raid hour information
    if (element.tagName === 'P' && element.textContent.includes('Raid Hour')) {
      var raidHourText = element.textContent.trim();
      var raidHourLower = raidHourText.toLowerCase();
      
      // Track which section this raid hour belongs to
      globalInfo.raidHourSectionId = sectionId;
      
      // Extract time
      var timeMatch = raidHourText.match(/from ([\d:]+\s+[ap]\.m\.\s+to\s+[\d:]+\s+[ap]\.m\.)/i);
      if (timeMatch) {
        globalInfo.raidHourTime = timeMatch[1] + ' local time';
      }
      
      // Extract raid type keywords mentioned in the raid hour text
      // Look for common raid type indicators
      if (raidHourLower.includes('five-star') || raidHourLower.includes('5-star')) {
        if (!globalInfo.raidTypesWithRaidHour.includes('five-star')) {
          globalInfo.raidTypesWithRaidHour.push('five-star');
        }
      }
      if (raidHourLower.includes('shadow')) {
        if (!globalInfo.raidTypesWithRaidHour.includes('shadow')) {
          globalInfo.raidTypesWithRaidHour.push('shadow');
        }
      }
      if (raidHourLower.includes('mega')) {
        if (!globalInfo.raidTypesWithRaidHour.includes('mega')) {
          globalInfo.raidTypesWithRaidHour.push('mega');
        }
      }
      if (raidHourLower.includes('primal')) {
        if (!globalInfo.raidTypesWithRaidHour.includes('primal')) {
          globalInfo.raidTypesWithRaidHour.push('primal');
        }
      }
      // Add more raid types as needed
    }

    // Max Battle equivalent of a Raid Hour, e.g. "Pokémon appearing in five-star Max
    // Battles will also be featured in Max Battles from 6:00 p.m. to 7:00 p.m. local
    // time for one day each on the following schedule."
    if (element.tagName === 'P') {
      var maxHourMatch = element.textContent.match(/max battles\s+from\s+([\d:]+\s+[ap]\.m\.\s+to\s+[\d:]+\s+[ap]\.m\.)/i);
      if (maxHourMatch) {
        maxBattleHourTime = maxHourMatch[1] + ' local time';
      }
      // A sub-section's raid window ("Armored Mewtwo appears in five-star raids on
      // December 19, 2026 from 2:00 p.m. to 5:00 p.m. local time"); Raid Hour and
      // Max Battle hour paragraphs are handled above
      else if (!/raid hour/i.test(element.textContent) && /\braids?\b|\bmax battles?\b/i.test(element.textContent)) {
        var raidWindows = raidWindowsFromText(element.textContent, globalInfo.eventWindows);
        if (raidWindows.length > 0) {
          sectionWindows = raidWindows;
        }
      }
    }

    // Learn raid type context from paragraph text for list-based layouts. Skip the
    // recurring catch-bonus boilerplate ("Pokémon caught from Mega Raids ... may have
    // a Special Background") -- it mentions a raid type only in passing and can
    // clobber a more specific tier context (e.g. "Super Mega Raids") that a preceding
    // paragraph already established for the boss list that follows.
    if (element.tagName === 'P' && !currentRaidType && !/caught from/i.test(element.textContent)) {
      var inferredRaidType = inferRaidTypeFromText(element.textContent);
      if (inferredRaidType) {
        contextRaidType = inferredRaidType;
        // Remember any days this same sentence named, so a static boss list with no
        // day headers of its own (see pendingStaticDays above) still gets scheduled.
        pendingStaticDays = extractDayNamesFromText(element.textContent);

        // No specific days named, but the sentence says the boss appears the whole
        // event through (e.g. "Mega Latias and Mega Latios may also appear in Mega
        // Raids throughout the Mega Ascension event") -- schedule it onto every day
        // already known from the day-by-day list above it, instead of dropping it
        // into the raidbattles aggregate only. Require "throughout" to land near a
        // word like "event"/"weekend" in the same clause, not just anywhere in the
        // sentence -- otherwise an unrelated mention (e.g. "bosses rotate hourly
        // throughout the day") would wrongly trigger this too.
        if (pendingStaticDays.length === 0 && /\bthroughout\b[^.]{0,40}\b(event|weekend|celebration)\b/i.test(element.textContent)) {
          pendingStaticDays = eventData.raidSchedule.map(entry => entry.date);
        }
      }
    }

    // Handle simple list-based raid layouts (UL/OL) used by some Raid Day pages.
    // pkmn-list-flex lists can be ULs too, but they're already handled above.
    if ((element.tagName === 'UL' || element.tagName === 'OL') &&
        !element.classList.contains('bonus-list') && !element.classList.contains('pkmn-list-flex')) {
      var listBosses = parseBossesFromSimpleList(element, currentRaidType || contextRaidType);
      if (listBosses.length > 0) {
        if (currentDate && currentDateEntry) {
          listBosses.forEach(boss => {
            if (!currentDateEntry.bosses.some(existing => existing.name === boss.name)) {
              currentDateEntry.bosses.push(boss);
            }
            if (!eventData.raidbattles.bosses.some(existing => existing.name === boss.name)) {
              eventData.raidbattles.bosses.push(boss);
            }
          });
        } else {
          listBosses.forEach(boss => {
            if (!eventData.raidbattles.bosses.some(existing => existing.name === boss.name)) {
              eventData.raidbattles.bosses.push(boss);
            }
          });
        }
      }
    }
    
    // Handle special bonus notes
    if (element.tagName === 'P') {
      var noteTextLower = element.textContent.toLowerCase();
      if (
        noteTextLower.includes('fusion energy') ||
        noteTextLower.includes('mega energy') ||
        noteTextLower.includes('primal energy') ||
        noteTextLower.includes('crowned sword energy') ||
        noteTextLower.includes('crowned shield energy') ||
        noteTextLower.includes('adventure effect move')
      ) {
        var noteText = element.textContent.trim();
        if (noteText.length > 10) {
          globalInfo.specialNotes.push(noteText);
        }
      }
    }
  });
  
  // Create raid hour entries for scheduled days
  if (globalInfo.raidHourTime) {
    eventData.raidSchedule.forEach(entry => {
      if (entry.raidHours.length === 0) {
        // Find bosses that match raid hour criteria
        var raidHourBosses = entry.bosses.filter(boss => {
          var bossTypeLower = boss.raidType ? boss.raidType.toLowerCase() : '';
          return globalInfo.raidTypesWithRaidHour.some(keyword => {
            if (keyword === 'five-star') {
              return isFiveStarRaidBoss(boss);
            }
            if (keyword === 'shadow') {
              return bossTypeLower.includes('shadow');
            }
            if (keyword === 'mega') {
              return bossTypeLower.includes('mega');
            }
            if (keyword === 'primal') {
              return bossTypeLower.includes('primal');
            }
            return bossTypeLower.includes(keyword);
          });
        });
        
        if (raidHourBosses.length > 0) {
          entry.raidHours.push({
            time: globalInfo.raidHourTime,
            bosses: raidHourBosses
          });
        }
      }
    });
  }
}

module.exports = { get };
