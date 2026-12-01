/**
 * LeekDuck names Clone Pokémon (the 2019 "copy" costume, e.g. on Clone Special
 * Raid Day) like the normal form ("Pikachu") and only marks them through the
 * sprite, which ends in "_copy2019". Prefix the name so consumers that match
 * Pokémon by name don't fall back to the normal-form sprite.
 *
 * @param {string} name Pokémon name as shown on the page.
 * @param {string} image sprite URL from the page.
 * @return {string} "Clone {name}" for a clone sprite, otherwise the name as-is.
 */
function name(name, image)
{
    if (!/_copy2019\b/i.test(image || '') || /^clone\b/i.test(name)) return name;
    return 'Clone ' + name;
}

module.exports = { name }
