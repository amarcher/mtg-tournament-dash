import { describe, expect, it } from "vitest";
import { buildVariantPrompt, buildWizardPrompt } from "./wizard";
import {
  HOBBIT_ARCHETYPES,
  DEFAULT_PORTRAIT_THEME,
  TMNT_ARCHETYPES,
  REALITY_FRACTURE_ARCHETYPES,
  STAR_TREK_ARCHETYPES,
  FINAL_FANTASY_ARCHETYPES,
  LOTR_ARCHETYPES,
  MARVEL_ARCHETYPES,
  PORTRAIT_THEMES,
  THEME_ARCHETYPES,
  archetypeForTheme,
  isPortraitTheme,
} from "./wizard-types";

describe("buildWizardPrompt — standard theme", () => {
  it("uses the archetype costume clause", () => {
    const prompt = buildWizardPrompt("standard", "pyromancer");
    expect(prompt).toContain("Dress them as a pyromancer");
    expect(prompt).toContain("Keep this exact person");
  });

  it("appends freeform detail", () => {
    const prompt = buildWizardPrompt("standard", "druid", "raven on shoulder");
    expect(prompt).toContain("Also: raven on shoulder.");
  });

  it("falls back to archmage for an unknown archetype", () => {
    const prompt = buildWizardPrompt("standard", "definitely-not-real");
    expect(prompt).toContain("glowing arcane sigils");
  });
});

describe("buildWizardPrompt — lotr theme", () => {
  it("has a transformation clause for every character in the pack", () => {
    for (const character of LOTR_ARCHETYPES) {
      const prompt = buildWizardPrompt("lotr", character);
      expect(prompt).toMatch(/transform (them|this person) into/i);
      expect(prompt).not.toContain("Dress them as a");
      expect(prompt).toContain("painterly oil-painting style");
    }
  });

  it("keeps the strict identity lock for costume characters", () => {
    for (const character of ["hobbit", "orc", "Sméagol"]) {
      const prompt = buildWizardPrompt("lotr", character);
      expect(prompt).toContain("Keep this exact person");
      expect(prompt).toContain("must stay identical");
    }
  });

  it("relaxes the identity lock for full transformations like the ent", () => {
    const prompt = buildWizardPrompt("lotr", "ent");
    // The strict lock overpowers the tree transformation — FLUX errs human —
    // so the ent trades it for a carve-the-likeness instruction.
    expect(prompt).not.toContain("must stay identical");
    expect(prompt).not.toContain("Do not change their face");
    expect(prompt).toContain("stays clearly recognizable");
    expect(prompt).toContain("walking tree-being");
  });

  it("selects the requested character, not a generic description", () => {
    expect(buildWizardPrompt("lotr", "hobbit")).toContain("hobbit of the Shire");
    expect(buildWizardPrompt("lotr", "Sméagol")).toContain("Sméagol");
    expect(buildWizardPrompt("lotr", "dwarf")).toContain("dwarf of Erebor");
    expect(buildWizardPrompt("lotr", "ent")).toContain("ent of Fangorn");
    expect(buildWizardPrompt("lotr", "orc")).toContain("orc of Mordor");
  });

  it("keeps freeform detail alongside the character", () => {
    const prompt = buildWizardPrompt("lotr", "elf", "red beard");
    expect(prompt).toContain("elf of Rivendell");
    expect(prompt).toContain("Also: red beard.");
  });

  it("falls back to the wizard character for an unknown value", () => {
    const prompt = buildWizardPrompt("lotr", "balrog");
    expect(prompt).toContain("wizard of Middle-earth");
  });
});

describe("buildWizardPrompt — marvel theme", () => {
  it("has a transformation clause for every hero in the pack", () => {
    for (const hero of MARVEL_ARCHETYPES) {
      const prompt = buildWizardPrompt("marvel", hero);
      expect(prompt).toMatch(/transform (them|this person) into/i);
      expect(prompt).toContain("painterly oil-painting style");
    }
  });

  it("relaxes the identity lock for the gamma titan's skin change", () => {
    const prompt = buildWizardPrompt("marvel", "gamma titan");
    expect(prompt).not.toContain("must stay identical");
    expect(prompt).toContain("stays clearly recognizable");
    expect(prompt).toContain("green-skinned giant");
  });

  it("selects the requested hero, not a generic description", () => {
    expect(buildWizardPrompt("marvel", "web-slinger")).toContain(
      "web-slinging masked hero"
    );
    expect(buildWizardPrompt("marvel", "thunder god")).toContain(
      "Asgardian thunder god"
    );
  });

  it("falls back to the armored genius for an unknown value", () => {
    const prompt = buildWizardPrompt("marvel", "definitely-not-real");
    expect(prompt).toContain("armored genius inventor");
  });
});

describe("buildWizardPrompt — hobbit theme", () => {
  it("has a transformation clause for every character in the pack", () => {
    for (const character of HOBBIT_ARCHETYPES) {
      const prompt = buildWizardPrompt("hobbit", character);
      expect(prompt).toMatch(/transform (them|this person) into/i);
      expect(prompt).toContain("painterly oil-painting style");
    }
  });

  it("keeps the strict identity lock for costume characters", () => {
    for (const character of [
      "hobbit burglar",
      "goblin of the Misty Mountains",
      "orc raider",
      "warg-rider",
      "Gollum, Riddle Master",
    ]) {
      const prompt = buildWizardPrompt("hobbit", character);
      expect(prompt).toContain("Keep this exact person");
      expect(prompt).toContain("must stay identical");
    }
  });

  it("relaxes the identity lock for full transformations", () => {
    for (const character of [
      "giant spider",
      "mountain troll",
      "skin-changer",
      "giant eagle",
      "dragon of the Lonely Mountain",
    ]) {
      const prompt = buildWizardPrompt("hobbit", character);
      expect(prompt).not.toContain("must stay identical");
      expect(prompt).toContain("stays clearly recognizable");
    }
  });

  it("selects the requested character, not a generic description", () => {
    expect(buildWizardPrompt("hobbit", "goblin of the Misty Mountains")).toContain(
      "goblin of the Misty Mountains"
    );
    expect(buildWizardPrompt("hobbit", "giant spider")).toContain(
      "many-legged spider-being"
    );
    expect(buildWizardPrompt("hobbit", "bard of Lake-town")).toContain(
      "bard of Lake-town"
    );
    expect(buildWizardPrompt("hobbit", "Gollum, Riddle Master")).toContain(
      "Riddle Master"
    );
    expect(buildWizardPrompt("hobbit", "giant eagle")).toContain(
      "Great Eagle"
    );
    expect(buildWizardPrompt("hobbit", "orc raider")).toContain(
      "orc raider of Gundabad"
    );
    expect(buildWizardPrompt("hobbit", "warg-rider")).toContain(
      "goblin warg-rider"
    );
  });

  it("falls back to the hobbit burglar for an unknown value", () => {
    const prompt = buildWizardPrompt("hobbit", "balrog");
    expect(prompt).toContain("hobbit burglar of Bag End");
  });
});

describe("TMNT portraits", () => {
  it("accepts every character", () => {
    expect(isPortraitTheme("tmnt")).toBe(true);
    for (const character of TMNT_ARCHETYPES) {
      expect(archetypeForTheme("tmnt", character)).toBe(character);
      expect(buildWizardPrompt("tmnt", character)).toContain(character);
    }
    expect(archetypeForTheme("tmnt", "hobbit burglar")).toBe("Leonardo");
    expect(buildWizardPrompt("tmnt", "unknown")).toBe(
      buildWizardPrompt("tmnt", "Leonardo")
    );
  });

  it.each([
    ["Leonardo", "blue cloth mask", "katana"],
    ["Raphael", "red cloth mask", "sai"],
    ["Donatello", "purple cloth mask", "bo staff"],
    ["Michelangelo", "orange cloth mask", "nunchaku"],
  ])("gives %s their signature color and weapon", (character, mask, weapon) => {
    const prompt = buildWizardPrompt("tmnt", character);
    expect(prompt).toContain(mask);
    expect(prompt).toContain(weapon);
    expect(prompt).toContain("shell");
  });

  it("repaints the reference photo for every Turtle across all life states", () => {
    for (const character of ["Leonardo", "Raphael", "Donatello", "Michelangelo"]) {
      for (const tier of ["fresh", "wounded", "critical", "victory", "defeat"] as const) {
        const prompt = buildVariantPrompt("tmnt", character, "gold trim", tier);
        expect(prompt).toMatch(/^Repaint the subject of this exact photo/);
        expect(prompt).toContain("their own two eyes showing through the eye holes");
        expect(prompt).toContain("Also: gold trim.");
        // Enumerated facial features read as a face description, and FLUX
        // drew the same bearded stranger for every reference photo.
        expect(prompt).not.toContain("Preserve their human face shape");
        expect(prompt).not.toContain("beard");
        expect(prompt).not.toContain("Fully transform");
        expect(prompt).not.toContain("turtle muzzle");
      }
    }
  });

  it("allows mutant faces while retaining the player's likeness", () => {
    for (const character of ["Splinter", "Bebop", "Rocksteady"]) {
      const prompt = buildWizardPrompt("tmnt", character);
      expect(prompt).toContain("stays clearly recognizable");
      expect(prompt).not.toContain("must stay identical");
      expect(prompt).toContain("Family-friendly");
    }
    for (const character of ["April O'Neil", "Shredder", "Casey Jones"]) {
      expect(buildWizardPrompt("tmnt", character)).toContain("must stay identical");
    }
  });

  it("repaints the reference photo into Krang's belly cockpit across all life states", () => {
    for (const tier of ["fresh", "wounded", "critical", "victory", "defeat"] as const) {
      const prompt = buildVariantPrompt("tmnt", "Krang", "green lights", tier);
      expect(prompt).toMatch(/^Repaint the subject of this exact photo/);
      expect(prompt).toContain("belly cockpit of an android body");
      expect(prompt).not.toContain("Preserve their human face shape");
      expect(prompt).not.toContain("Fully transform");
      expect(prompt).not.toContain("living pink brain-being");
      expect(prompt).toContain("Also: green lights.");
    }
  });
});

describe("Reality Fracture portraits", () => {
  it("accepts every character and falls back to the Theorist", () => {
    expect(isPortraitTheme("reality-fracture")).toBe(true);
    for (const character of REALITY_FRACTURE_ARCHETYPES) {
      expect(archetypeForTheme("reality-fracture", character)).toBe(character);
    }
    expect(archetypeForTheme("reality-fracture", "Leonardo")).toBe("the Theorist");
    expect(buildWizardPrompt("reality-fracture", "unknown")).toBe(
      buildWizardPrompt("reality-fracture", "the Theorist")
    );
  });

  it("locks the face for human characters and carves it for non-human ones", () => {
    for (const character of ["the Theorist", "Chandra, Chill of Compliance", "Liliana the Faultless", "Hexhaven cadet", "Echoverse twin", "Ajani Unrelenting", "Vraska, Soul of Stone"]) {
      expect(buildWizardPrompt("reality-fracture", character)).toContain("must stay identical");
    }
    for (const character of ["Karn, Gilded Guardian", "Kiora, dragon rider"]) {
      const prompt = buildWizardPrompt("reality-fracture", character);
      expect(prompt).toContain("Fully transform");
      expect(prompt).toContain("stays clearly recognizable");
    }
  });

  it("keeps Garruk's Chain Veil off the face", () => {
    expect(buildWizardPrompt("reality-fracture", "Garruk, Veiled Butcher")).toContain(
      "pushed back over their head"
    );
  });
});

describe("Star Trek portraits", () => {
  it("defaults to Star Trek and validates character choices with a Picard fallback", () => {
    expect(DEFAULT_PORTRAIT_THEME).toBe("star-trek");
    expect(PORTRAIT_THEMES[0]).toBe("star-trek");
    expect(isPortraitTheme("star-trek")).toBe(true);
    for (const character of STAR_TREK_ARCHETYPES) {
      expect(archetypeForTheme("star-trek", character)).toBe(character);
    }
    for (const invalid of ["", "unknown", "the Theorist", "Leonardo"]) {
      expect(archetypeForTheme("star-trek", invalid)).toBe("Jean-Luc Picard");
      expect(buildWizardPrompt("star-trek", invalid)).toBe(
        buildWizardPrompt("star-trek", "Jean-Luc Picard")
      );
    }
  });

  it.each(STAR_TREK_ARCHETYPES)("preserves the player's likeness as %s across all five states", (character) => {
    const tiers = ["fresh", "wounded", "critical", "victory", "defeat"] as const;
    const prompts = tiers.map((tier) =>
      buildVariantPrompt("star-trek", character, "  a tribble on my shoulder  ", tier)
    );
    expect(new Set(prompts).size).toBe(5);
    for (const prompt of prompts) {
      expect(prompt).toContain(character);
      expect(prompt).toContain("keeping their likeness, age, facial proportions");
      expect(prompt).toContain("rather than replacing it with an actor's likeness");
      expect(prompt).toContain("Also: a tribble on my shoulder.");
      expect(prompt).toContain("no blood or gore");
      expect(prompt).not.toMatch(/robes|magical|motes|Fully transform|undefined/);
    }
  });

  it("allows specific species accents while keeping Borg faces visible", () => {
    expect(buildWizardPrompt("star-trek", "Spock")).toContain("pointed Vulcan ear tips");
    expect(buildWizardPrompt("star-trek", "Worf")).toContain("Klingon ridges");
    expect(buildWizardPrompt("star-trek", "Data")).toContain("pale-gold synthetic sheen");
    for (const character of ["Seven of Nine", "Borg drone"]) {
      expect(buildWizardPrompt("star-trek", character)).toContain("both eyes and the central face unobstructed");
    }
    expect(buildWizardPrompt("star-trek", "Jean-Luc Picard", "  ")).not.toContain("Also:");
  });
});

describe("Final Fantasy portraits", () => {
  it("is offered but not the default, and falls back to Cloud", () => {
    expect(isPortraitTheme("final-fantasy")).toBe(true);
    expect(DEFAULT_PORTRAIT_THEME).not.toBe("final-fantasy");
    for (const character of FINAL_FANTASY_ARCHETYPES) {
      expect(archetypeForTheme("final-fantasy", character)).toBe(character);
    }
    expect(archetypeForTheme("final-fantasy", "Spock")).toBe("Cloud Strife");
    expect(buildWizardPrompt("final-fantasy", "unknown")).toBe(
      buildWizardPrompt("final-fantasy", "Cloud Strife")
    );
  });

  it.each(FINAL_FANTASY_ARCHETYPES)("draws the player as %s in the set's anime key-art style", (character) => {
    const prompt = buildWizardPrompt("final-fantasy", character, "  a Materia orb  ");
    expect(prompt).toContain("cosplaying a Final Fantasy character");
    expect(prompt).toContain("keeping their skin tone, age, gender, face, hair and expression exactly as in the photo");
    expect(prompt).toContain("Their skin color matches the photo exactly.");
    expect(prompt).toContain("anime-influenced digital painting");
    expect(prompt).toContain("Also: a Materia orb.");
    expect(prompt).not.toMatch(/oil-painting|Fully transform|glasses|wrinkles|undefined/);
  });

  it("keeps the names that pull toward the canon face out of the costume text", () => {
    expect(buildWizardPrompt("final-fantasy", "Aerith Gainsborough")).not.toContain("Aerith");
    expect(buildWizardPrompt("final-fantasy", "Yuffie Kisaragi")).not.toContain("Yuffie");
    expect(buildWizardPrompt("final-fantasy", "moogle")).toContain("hood up framing their face");
    expect(buildWizardPrompt("final-fantasy", "black mage")).toContain("whole face stays clearly lit");
    expect(buildWizardPrompt("final-fantasy", "Cloud Strife")).toContain("rests across the backs of their shoulders");
  });
});

describe("buildVariantPrompt", () => {
  it("threads the theme through to tier variants", () => {
    const prompt = buildVariantPrompt("lotr", "hobbit", undefined, "victory");
    expect(prompt).toContain("hobbit of the Shire");
    expect(prompt).toContain("won the duel");
  });
});

describe("theme helpers", () => {
  it("isPortraitTheme accepts only known themes", () => {
    expect(isPortraitTheme("lotr")).toBe(true);
    expect(isPortraitTheme("standard")).toBe(true);
    expect(isPortraitTheme("marvel")).toBe(true);
    expect(isPortraitTheme("hobbit")).toBe(true);
    expect(isPortraitTheme("starwars")).toBe(false);
    expect(isPortraitTheme("")).toBe(false);
  });

  it("archetypeForTheme validates against the right pack", () => {
    expect(archetypeForTheme("lotr", "Sméagol")).toBe("Sméagol");
    expect(archetypeForTheme("lotr", "pyromancer")).toBe("wizard");
    expect(archetypeForTheme("standard", "pyromancer")).toBe("pyromancer");
    expect(archetypeForTheme("standard", "hobbit")).toBe("archmage");
    expect(archetypeForTheme("marvel", "thunder god")).toBe("thunder god");
    expect(archetypeForTheme("marvel", "pyromancer")).toBe("armored genius");
    expect(archetypeForTheme("hobbit", "giant spider")).toBe("giant spider");
    expect(archetypeForTheme("hobbit", "orc")).toBe("hobbit burglar");
  });

  it("every pack member produces a distinct prompt", () => {
    for (const theme of PORTRAIT_THEMES) {
      const prompts = THEME_ARCHETYPES[theme].map((a) =>
        buildWizardPrompt(theme, a)
      );
      expect(new Set(prompts).size).toBe(prompts.length);
    }
  });
});
