export const WIZARD_ARCHETYPES = [
  "pyromancer",
  "frost mage",
  "druid",
  "necromancer",
  "illusionist",
  "stormcaller",
  "blood mage",
  "archmage",
] as const;

export type WizardArchetype = (typeof WIZARD_ARCHETYPES)[number];

export const LOTR_ARCHETYPES = [
  "hobbit",
  "elf",
  "dwarf",
  "ranger",
  "wizard",
  "rider of Rohan",
  "king of Gondor",
  "ent",
  "orc",
  "Sméagol",
] as const;

export type LotrArchetype = (typeof LOTR_ARCHETYPES)[number];

// Power-set archetypes rather than literal character names — mirrors how the
// standard pack uses "pyromancer" instead of a specific named wizard — for
// the hero types well represented in the Marvel set.
export const MARVEL_ARCHETYPES = [
  "web-slinger",
  "armored genius",
  "super soldier",
  "thunder god",
  "gamma titan",
  "master of the mystic arts",
  "master assassin",
  "clawed mutant",
  "weather witch",
  "cosmic guardian",
] as const;

export type MarvelArchetype = (typeof MARVEL_ARCHETYPES)[number];

// The Hobbit adds Mirkwood's giant spiders and keeps orcs alongside goblins
// (the real set treats them as distinct tribes); it predates the Ents
// joining the story, so no ent here.
export const HOBBIT_ARCHETYPES = [
  "hobbit burglar",
  "dwarf of the Company",
  "grey wizard",
  "elf of Mirkwood",
  "bard of Lake-town",
  "goblin of the Misty Mountains",
  "orc raider",
  "warg-rider",
  "Gollum, Riddle Master",
  "giant spider",
  "mountain troll",
  "skin-changer",
  "giant eagle",
  "dragon of the Lonely Mountain",
] as const;

export type HobbitArchetype = (typeof HOBBIT_ARCHETYPES)[number];

export const TMNT_ARCHETYPES = [
  "Leonardo",
  "Raphael",
  "Donatello",
  "Michelangelo",
  "Splinter",
  "April O'Neil",
  "Bebop",
  "Rocksteady",
  "Shredder",
  "Krang",
  "Casey Jones",
] as const;

export type TmntArchetype = (typeof TMNT_ARCHETYPES)[number];

// Reality Fracture's hook is "echoed pairs": each legend has a twisted
// Echoverse counterpart. The pack leans on the Echoverse side (the new looks)
// plus Hexhaven, the set's dark mirror of Strixhaven.
export const REALITY_FRACTURE_ARCHETYPES = [
  "the Theorist",
  "Jace, Reality Sculptor",
  "Chandra, Chill of Compliance",
  "Liliana the Faultless",
  "Garruk, Veiled Butcher",
  "Ajani Unrelenting",
  "Vraska, Soul of Stone",
  "Karn, Gilded Guardian",
  "Kiora, dragon rider",
  "Hexhaven cadet",
  "Echoverse twin",
] as const;

export type RealityFractureArchetype =
  (typeof REALITY_FRACTURE_ARCHETYPES)[number];

export const STAR_TREK_ARCHETYPES = [
  "Jean-Luc Picard",
  "James T. Kirk",
  "Spock",
  "Nyota Uhura",
  "Montgomery Scott",
  "Worf",
  "Data",
  "Seven of Nine",
  "Kathryn Janeway",
  "Borg drone",
] as const;

export type StarTrekArchetype = (typeof STAR_TREK_ARCHETYPES)[number];

// The Final Fantasy set spans the whole series but leans hardest on VII, so
// the pack is the VII party and Sephiroth plus the classic jobs that recur
// across the set (mages, dragoon, summoner) and its two mascots.
export const FINAL_FANTASY_ARCHETYPES = [
  "Cloud Strife",
  "Tifa Lockhart",
  "Aerith Gainsborough",
  "Barret Wallace",
  "Vincent Valentine",
  "Yuffie Kisaragi",
  "Red XIII",
  "Sephiroth",
  "black mage",
  "white mage",
  "dragoon",
  "summoner",
  "chocobo knight",
  "moogle",
] as const;

export type FinalFantasyArchetype = (typeof FINAL_FANTASY_ARCHETYPES)[number];

// A theme is a themed pack of selectable archetypes; the player picks the
// theme first, then a character within it.
export const PORTRAIT_THEMES = ["star-trek", "standard", "lotr", "marvel", "hobbit", "tmnt", "reality-fracture", "final-fantasy"] as const;

export type PortraitTheme = (typeof PORTRAIT_THEMES)[number];

export const PORTRAIT_THEME_LABELS: Record<PortraitTheme, string> = {
  "star-trek": "Star Trek",
  standard: "Standard",
  lotr: "Lord of the Rings",
  marvel: "Marvel Super Heroes",
  hobbit: "The Hobbit",
  tmnt: "Teenage Mutant Ninja Turtles",
  "reality-fracture": "Reality Fracture",
  "final-fantasy": "Final Fantasy",
};

export const THEME_ARCHETYPES: Record<PortraitTheme, readonly string[]> = {
  "star-trek": STAR_TREK_ARCHETYPES,
  standard: WIZARD_ARCHETYPES,
  lotr: LOTR_ARCHETYPES,
  marvel: MARVEL_ARCHETYPES,
  hobbit: HOBBIT_ARCHETYPES,
  tmnt: TMNT_ARCHETYPES,
  "reality-fracture": REALITY_FRACTURE_ARCHETYPES,
  "final-fantasy": FINAL_FANTASY_ARCHETYPES,
};

// What the wizardize form pre-selects. Hardcoded to the current draft's set
// for now — TBD whether this later derives from the upcoming event.
export const DEFAULT_PORTRAIT_THEME: PortraitTheme = "star-trek";

export const THEME_FALLBACK_ARCHETYPE: Record<PortraitTheme, string> = {
  "star-trek": "Jean-Luc Picard",
  standard: "archmage",
  lotr: "wizard",
  marvel: "armored genius",
  hobbit: "hobbit burglar",
  tmnt: "Leonardo",
  "reality-fracture": "the Theorist",
  "final-fantasy": "Cloud Strife",
};

export function isPortraitTheme(value: unknown): value is PortraitTheme {
  return PORTRAIT_THEMES.includes(value as PortraitTheme);
}

/** Validate a submitted archetype against its theme's pack, with a fallback. */
export function archetypeForTheme(theme: PortraitTheme, raw: string): string {
  return THEME_ARCHETYPES[theme].includes(raw)
    ? raw
    : THEME_FALLBACK_ARCHETYPE[theme];
}
