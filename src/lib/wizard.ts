import { fal } from "@fal-ai/client";
import { put } from "@vercel/blob";
import sharp from "sharp";
// heic-convert ships no types; declare a minimal ambient signature inline.
// Sharp's bundled libheif on macOS Apple Silicon does NOT ship the HEVC
// decoder plugin, so iPhone HEIC photos (which are HEVC-compressed) crash
// with "Support for this compression format has not been built in". We sniff
// for HEIC magic bytes and round-trip through heic-convert (pure JS) first,
// then hand a JPEG to Sharp. ~3-5s per HEIC; non-HEIC inputs skip this.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const heicConvert = require("heic-convert") as (args: {
  buffer: ArrayBufferLike | Uint8Array;
  format: "JPEG" | "PNG";
  quality?: number;
}) => Promise<ArrayBufferLike>;
import {
  THEME_FALLBACK_ARCHETYPE,
  archetypeForTheme,
  WIZARD_ARCHETYPES,
  type FinalFantasyArchetype,
  type HobbitArchetype,
  type LotrArchetype,
  type MarvelArchetype,
  type PortraitTheme,
  type RealityFractureArchetype,
  type StarTrekArchetype,
  type TmntArchetype,
  type WizardArchetype,
} from "./wizard-types";

export { WIZARD_ARCHETYPES, type WizardArchetype };

const IMAGE_GEN_URL =
  process.env.IMAGE_GEN_URL ?? "http://127.0.0.1:8000";

/**
 * Detect HEIC/HEIF by ISO BMFF box magic (bytes 4-7 == "ftyp" and brand 8-11
 * matches a known HEIC variant). Cheaper and more reliable than trusting the
 * MIME type or filename, both of which iOS sometimes drops.
 */
function isHeic(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  if (buf.toString("ascii", 4, 8) !== "ftyp") return false;
  const brand = buf.toString("ascii", 8, 12);
  return ["heic", "heix", "hevc", "hevx", "mif1", "msf1", "heim", "heis"].includes(brand);
}

/**
 * Normalize any iPhone-friendly input (HEIC, HEIF, JPEG, PNG, WebP) to a
 * 1024×1024 letterboxed JPEG. HEIC inputs are pre-converted via heic-convert
 * because Sharp's libheif on this build can't handle HEVC. `fit: contain`
 * keeps the whole frame so we never accidentally chop a face out of an
 * off-center selfie.
 */
async function selfieToSquareJpeg(input: Buffer): Promise<Buffer> {
  let decoded = input;
  if (isHeic(input)) {
    const out = await heicConvert({ buffer: input, format: "JPEG", quality: 0.95 });
    decoded = Buffer.from(out as ArrayBuffer);
  }
  return sharp(decoded, { failOn: "none" })
    .rotate() // honor EXIF orientation (iPhone defaults to landscape sensor)
    .resize({
      width: 1024,
      height: 1024,
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 1 },
    })
    .jpeg({ quality: 92, mozjpeg: true })
    .toBuffer();
}

// Each archetype is described as additions/changes only — costume + setting.
// The face/skin/hair come from the reference image. FLUX.2 Klein edit is
// instruction-based, so we lead with "Keep the person's face exactly the same"
// rather than describing the whole subject.
const ARCHETYPE_DETAILS: Record<WizardArchetype, string> = {
  pyromancer:
    "deep crimson and gold wizard robes; embers and sparks drifting around their head; warm orange firelight on their face; smouldering ash background",
  "frost mage":
    "ice-blue and silver robes with white fur trim; pale blue magical glow on their skin; frost crystals on their shoulders; misty cold-blue background",
  druid:
    "moss-green hooded cloak with leaf and antler accents; ivy threaded through their hair; soft golden forest light on their face; blurred forest background",
  necromancer:
    "tattered black and bone-white robes; faint violet glow underlighting their face; wisps of green spirit smoke nearby; dim candlelit crypt background",
  illusionist:
    "iridescent purple and silver silken robes; soft prismatic light playing across their face; small mirror shards floating beside their head; dreamy haze background",
  stormcaller:
    "stormcloud-grey robes; arcs of blue lightning crackling around their shoulders; wind tousling their hair; turbulent stormy sky background",
  "blood mage":
    "deep burgundy robes with iron clasps; faint red ritual sigils glowing on their skin; warm candlelight on their face; dark stone chamber background",
  archmage:
    "ornate royal-blue robe trimmed with gold runes; glowing arcane sigils orbiting their head; warm golden light on their face; arcane library background",
};

// LOTR characters are full transformations, not just costumes, so each entry
// is a complete noun phrase. Same additive framing as the wizard archetypes:
// costume + setting only, the face stays locked. Family-friendly throughout.
const LOTR_DETAILS: Record<LotrArchetype, string> = {
  hobbit:
    "a hobbit of the Shire: homespun waistcoat with brass buttons over a linen shirt, slightly pointed ears, warm afternoon sun, a round green hobbit-hole door and rolling green hills behind them",
  elf:
    "an elf of Rivendell: gracefully pointed ears, flowing silver-embroidered robes, a delicate circlet across their brow, ethereal golden light through autumn leaves and waterfalls behind them",
  dwarf:
    "a dwarf of Erebor: a magnificent thick braided beard with metal clasps, heavy fur-trimmed leather armor, a war axe resting on their shoulder, torch-lit carved stone halls behind them",
  ranger:
    "a ranger of the North: weathered dark-green hooded cloak, worn leather jerkin, a sword hilt visible at their shoulder, stubble and windswept hair, misty wilds and pines behind them",
  wizard:
    "a wizard of Middle-earth: long grey robes, a wide-brimmed pointed grey hat, a long flowing beard, a gnarled wooden staff in hand, warm pipe-smoke light in a cozy study behind them",
  "rider of Rohan":
    "a rider of Rohan: burnished scale-and-leather horse-lord armor with a horsehair-plumed helm tucked under one arm, braided hair, golden grass plains and distant mountains behind them",
  "king of Gondor":
    "a king of Gondor: a silver winged crown, black-and-silver royal regalia embroidered with a white tree, a fur-lined mantle, the white stone citadel of Minas Tirith behind them",
  ent:
    "an ent of Fangorn Forest — a walking tree-being: their entire head and shoulders formed of ancient gnarled bark and living wood with deep cracks, knots, and patches of moss and lichen, a leafy branching canopy sprouting from their crown instead of hair, a long beard of twigs and hanging moss, deep-set glowing amber eyes in the wood, ancient forest and dappled light behind them",
  orc:
    "an orc of Mordor: mottled green-grey weathered skin, pointed ears, jagged crude iron-and-leather armor with rough stitching, a few battle scars, smoky torchlight and dark crags behind them — fierce but family-friendly, keep their facial features clearly recognizable",
  Sméagol:
    "Sméagol: gaunt and pale with huge round pleading eyes, a few sparse strands of hair, a ragged simple garment, hunched posture, cradling a small golden ring in their hands, moonlit cave pool behind them — endearing and family-friendly, never frightening",
};

// Marvel heroes are named by power-set, not by trademarked character name —
// same additive costume framing as the LOTR pack: full noun phrase, face
// stays locked. Family-friendly throughout.
const MARVEL_DETAILS: Record<MarvelArchetype, string> = {
  "web-slinger":
    "a web-slinging masked hero: a skintight red-and-blue costume with a black web pattern and a stylized spider emblem on the chest, a form-fitting mask pushed back to reveal their face, wrist web-shooters, swinging between skyscrapers at golden hour behind them",
  "armored genius":
    "an armored genius inventor: sleek red-and-gold powered battle armor with a glowing chest reactor, the faceplate raised to reveal their face, a high-tech workshop with glowing holographic schematics behind them",
  "super soldier":
    "a shield-bearing super soldier: a form-fitting star-spangled blue-and-red uniform with a white star on the chest, a round shield slung on one arm, short cropped hair, a war-torn city skyline behind them",
  "thunder god":
    "an Asgardian thunder god: gleaming silver-pauldroned armor with a flowing red cape, a coiled leather-wrapped hammer resting on one shoulder, crackling blue lightning arcing through storm clouds behind them",
  "gamma titan":
    "a towering gamma-powered titan — a hulking green-skinned giant: bulging muscled physique bursting from the seams of torn purple trousers, veins glowing faintly with barely-contained energy, a crumbling cityscape behind them — powerful but family-friendly, keep their facial features clearly recognizable",
  "master of the mystic arts":
    "a master of the mystic arts: a flowing blue tunic and a crimson cloak billowing behind them as if alive, a rune-etched amulet at their throat, glowing orange mystic circles spiraling around their hands, a swirling astral portal behind them",
  "master assassin":
    "an elite master assassin: a sleek black tactical bodysuit with a utility harness, twin sidearms holstered at the hips, a rain-slicked rooftop city skyline behind them",
  "clawed mutant":
    "a clawed mutant hero: a rugged brown-and-tan bodysuit, three gleaming claws extended from each fist, a wild tousled hairstyle, a smoky forest battlefield behind them — fierce but family-friendly, keep their facial features clearly recognizable",
  "weather witch":
    "a weather-commanding mutant hero: a flowing white-and-gold cloak billowing as if caught in wind, a lightning-bolt circlet across their brow, eyes glowing storm-white, swirling clouds and crackling lightning behind them",
  "cosmic guardian":
    "a roguish cosmic guardian: a worn red leather jacket over a tactical vest, twin blaster pistols holstered at the hips, a retro headset around their neck, a starfield and distant nebula behind them",
};

// The Hobbit adds Mirkwood's giant spiders and keeps orcs alongside goblins
// (the real set treats them as distinct tribes); no ents here. Same
// additive framing as the other packs, full noun phrases, family-friendly
// throughout.
const HOBBIT_DETAILS: Record<HobbitArchetype, string> = {
  "hobbit burglar":
    "a hobbit burglar of Bag End: a patched brown waistcoat with brass buttons over a linen shirt, a small dagger at their belt, slightly pointed ears, curly hair, warm firelight from a round green door and garden behind them",
  "dwarf of the Company":
    "a dwarf of a wandering company: a thick braided beard, layered leather-and-mail armor under a hooded travel cloak, a war-hammer slung across their back, misty mountain foothills behind them",
  "grey wizard":
    "a grey wizard of the wandering folk: long grey robes and a tall pointed grey hat, a gnarled wooden staff topped with a faint blue glow, a long grey beard, warm pipe-smoke light in a cozy hobbit-hole behind them",
  "elf of Mirkwood":
    "a woodland elf of Mirkwood: dark green-and-brown leaf-mail armor, a recurve bow slung across their back, gracefully pointed ears, a silver circlet, shadowy dense forest with shafts of green light behind them",
  "bard of Lake-town":
    "a bard of Lake-town, its famed bowman: a weathered grey cloak over a fisherman's tunic, a longbow and quiver of black-fletched arrows slung on their back, windswept hair, wooden stilt-houses and grey lake water behind them",
  "goblin of the Misty Mountains":
    "a goblin of the Misty Mountains: sallow grey-green mottled skin, jagged yellowed teeth in a wide grin, ragged leather scraps and bone trinkets, torch-lit cave tunnels behind them — mischievous but family-friendly, keep their facial features clearly recognizable",
  "orc raider":
    "an orc raider of Gundabad: mottled grey-green weathered skin, jagged crude armor scavenged from broken steel, a wicked curved blade at their hip, torch-lit mountain passes behind them — fierce but family-friendly, keep their facial features clearly recognizable",
  "warg-rider":
    "a goblin warg-rider: rough leather riding gear, a spiked collar and reins gripped in one hand, perched astride a snarling grey warg, wind-torn banners and rocky crags behind them",
  "Gollum, Riddle Master":
    "Gollum, Riddle Master: gaunt and pale skin, huge round calculating eyes, a few sparse strands of hair, a tattered ragged garment, hunched posture, perched on a rock beside a dark underground riddle-cave pool with faint glimmers of gold nearby — eerie but family-friendly, never frightening, keep their facial features clearly recognizable",
  "giant spider":
    "a giant spider of Mirkwood — a monstrous many-legged spider-being: a swollen bulbous abdomen covered in coarse bristling black hair with pale markings, several gleaming clustered eyes arranged across their brow, sharp curved mandibles framing their mouth, thick spindly legs sprouting from their shoulders, dense spider-webbed forest shadows behind them",
  "mountain troll":
    "a mountain troll: a hulking boulder-like frame, craggy grey stone-textured skin cracked with lichen and moss, small beady deep-set eyes, blunt worn tusks, a massive club slung over one shoulder, misty dawn-lit hillside behind them",
  "skin-changer":
    "a skin-changer of the Vale, part man and part bear: a towering brawny figure, coarse black fur covering muscled forearms and shoulders, a heavy bear-like brow and nose, sharp claws in place of fingernails, a massive log-built hall and honeycombs behind them",
  "giant eagle":
    "a Great Eagle of the Misty Mountains, part eagle: powerful russet-and-gold feathers cloaking their shoulders and arms in place of sleeves, sharp keen amber eyes, a proud hooked-beak brow, wind-swept mountain peaks and open sky behind them",
  "dragon of the Lonely Mountain":
    "a dragon of the Lonely Mountain, part-drake: burnished copper-red scales creeping across their cheeks and brow, faint smoke curling from their nostrils, a hoard of gold coins and jewels glowing behind them in molten firelight",
};

const TMNT_DETAILS: Record<TmntArchetype, string> = {
  Leonardo:
    "Leonardo's gear: a blue cloth mask tied across their eyes, their own two eyes showing through the eye holes, green shoulder armor and a turtle-shell chest plate, twin katana hilts over the shoulders, with moonlit New York rooftops behind them",
  Raphael:
    "Raphael's gear: a red cloth mask tied across their eyes, their own two eyes showing through the eye holes, green shoulder armor and a turtle-shell chest plate, twin sai at their shoulders, with gritty brick walls and warm city lights behind them",
  Donatello:
    "Donatello's gear: a purple cloth mask tied across their eyes, their own two eyes showing through the eye holes, green shoulder armor and a turtle-shell chest plate, a wooden bo staff over one shoulder, with a sewer workshop of glowing monitors behind them",
  Michelangelo:
    "Michelangelo's gear: an orange cloth mask tied across their eyes, their own two eyes showing through the eye holes, green shoulder armor and a turtle-shell chest plate, nunchaku over one shoulder, with a cozy sewer lair behind them",
  Splinter:
    "Splinter, the wise mutant rat sensei: warm brown fur, rounded rat ears, a whiskered muzzle, a worn burgundy martial-arts robe, a wooden walking staff beside one shoulder, a candlelit sewer dojo behind them",
  "April O'Neil":
    "April O'Neil, the courageous reporter and friend of the Turtles: a yellow reporter's jumpsuit with a white collar, a handheld news microphone, a camera strap over one shoulder, bustling New York streets behind them",
  Bebop:
    "Bebop, the punk mutant warthog: coarse brown fur, a broad warthog snout, curved ivory tusks framing their mouth, a vivid purple mohawk, small purple sunglasses lowered to keep the eyes visible, a red vest and chunky chain necklace, neon-lit graffiti behind them",
  Rocksteady:
    "Rocksteady, the burly mutant rhinoceros: thick textured grey hide, rounded rhino ears, a prominent horn above a broad muzzle, a tan military tank top and camouflage shoulder straps, an industrial New York alley behind them",
  Shredder:
    "Shredder, the armored leader of the Foot Clan: a polished steel kabuto helmet, angular bladed shoulder armor and a purple cape, the metal face guard lowered to reveal their entire recognizable face, a shadowy rooftop dojo behind them",
  Krang:
    "a Krang-inspired sci-fi setting: seat them inside the transparent belly cockpit of an android body, a soft pink brain-shaped halo with small tentacles behind their head, with a glowing Technodrome control room behind them",
  "Casey Jones":
    "Casey Jones, the streetwise hockey vigilante: a hockey mask pushed up onto their forehead to leave their entire face visible, a weathered sleeveless sports vest, hockey sticks rising over one shoulder from a gear bag, a floodlit New York street hockey court behind them",
};

// Echoverse looks are partly inferred from key art — the set's story articles
// describe roles, not costumes — so these lean on the confirmed hooks (ice
// Chandra, healer Liliana, Chain Veil Garruk, golden Karn) and a shared
// cracked-mirror motif.
const REALITY_FRACTURE_DETAILS: Record<RealityFractureArchetype, string> = {
  "the Theorist":
    "the Theorist, the cold Echoverse mind-mage who rebuilt reality: severe deep-blue high-collared robes with silver geometric trim, glowing cyan runes tracing along the collar, a halo of floating cracked-mirror shards each reflecting a slightly different version of them, a vast impossible tower of stacked lecture halls behind them",
  "Jace, Reality Sculptor":
    "a mind-sculpting planeswalker: a deep-blue hooded cloak with silver trim over a fitted tunic, faint cyan illusion-light playing across their face, translucent blue geometric shapes folding and unfolding around their raised hand, a fractured sky split into two mirrored worlds behind them",
  "Chandra, Chill of Compliance":
    "an Echoverse cryomancer enforcer of the Consulate: polished ice-blue and white plate armor with frost-rimed filigree, pale frost glittering across their shoulders, a crackling shard of blue ice held at their side, calm disciplined expression, a frozen marble plaza under a cold sky behind them",
  "Liliana the Faultless":
    "an Echoverse healer of flawless radiance: pristine white-and-gold vestments with a high lace collar, a thin golden circlet, soft golden healing light glowing from their open palm, a serene composed expression, a luminous marble sanctuary of white lilies behind them",
  "Garruk, Veiled Butcher":
    "a demon-cursed Echoverse hunter: a battered black-leather hunting harness over bare muscular shoulders, glowing violet curse-tattoos winding up their neck and arms, a veil of fine dark chain links pushed back over their head and hanging behind their shoulders, a massive double-bladed axe over one shoulder, a shadowy thorn-choked forest with glowing predator eyes behind them",
  "Ajani Unrelenting":
    "an unrelenting leonin-inspired champion: a great lion's-head pelt worn as a hood, its thick white mane framing their face and spilling over their shoulders, battered red-and-gold armor with a torn crimson cloak, a twin-bladed axe over one shoulder, embers drifting across a smoky battlefield behind them",
  "Vraska, Soul of Stone":
    "a gorgon protector: a crown of writhing dark-green tendrils rising behind and above their own hairline, a faint stone-grey and emerald sheen across their skin, glowing golden eyes, a weathered leather captain's coat with brass buttons, a gleaming curved cutlass, a mossy ruined courtyard with half-finished stone statues behind them",
  "Karn, Gilded Guardian":
    "a golden golem guardian: a body of polished engraved gold metal plates with visible seams and rivets, a broad sculpted metallic brow and jaw, softly glowing eyes, five colored suns burning in a chrome-silver sky behind them",
  "Kiora, dragon rider":
    "an Echoverse merfolk dragon rider: sea-green skin with iridescent scales along the cheekbones and neck, fin-like ears, a coral-and-bronze riding harness, a smoke-wreathed dragon's horned head rising beside one shoulder, a burning coastline and ash-filled sky behind them",
  "Hexhaven cadet":
    "a cadet of Hexhaven Academy, the dark mirror of Strixhaven: a sharply tailored black dark-academia uniform with a high collar, a tarnished silver house crest, a grinning living spellbook with glowing violet pages tucked under one arm, a candlelit gothic library tower with floating tomes behind them",
  "Echoverse twin":
    "their own fractured reflection: the portrait split vertically down the center by a glowing crack of white light, as if seen through a shattered mirror; the left half in heroic Multiverse regalia of warm gold and crimson, the right half in cold Echoverse regalia of deep blue and silver, the same person on both sides, mirrored shards drifting in a void of two overlapping skies behind them",
};

const TURTLE_ARCHETYPES = new Set<string>([
  "Leonardo", "Raphael", "Donatello", "Michelangelo",
]);

const STAR_TREK_DETAILS: Record<StarTrekArchetype, string> = {
  "Jean-Luc Picard":
    "Jean-Luc Picard's captain attire: a burgundy-and-black Starfleet command uniform with four gold collar pips and a delta communicator badge, seated upright in the Enterprise-D captain's chair with warm bridge consoles and stars behind them",
  "James T. Kirk":
    "James T. Kirk's captain attire: a gold command tunic with a black collar, gold sleeve braid and a Starfleet delta badge, an original-series Enterprise bridge with colorful illuminated controls behind them",
  Spock:
    "Spock's science officer attire: a blue science tunic with a black collar and a Starfleet delta badge, subtly pointed Vulcan ear tips as the only facial alteration, a blue-lit science scanner and starfield behind them",
  "Nyota Uhura":
    "Nyota Uhura's communications officer attire: a red Starfleet uniform with a black collar and delta badge, a small silver communications earpiece, colorful subspace signals glowing on the communications station behind them",
  "Montgomery Scott":
    "Montgomery Scott's chief engineer attire: a red engineering tunic with a black collar and delta badge, a handheld engineering scanner near their shoulder, glowing engine-room machinery behind them",
  Worf:
    "Worf's Klingon security officer attire: a gold-and-black Starfleet uniform with a diagonal silver segmented baldric, subtle Klingon ridges added only to their forehead without reshaping the rest of their face, the Enterprise tactical station behind them",
  Data:
    "Data's android officer attire: a gold-and-black Starfleet operations uniform with a delta communicator badge, a subtle pale-gold synthetic sheen on their skin and amber irises as the only facial alterations, softly glowing analytical displays behind them",
  "Seven of Nine":
    "Seven of Nine's reclaimed Borg attire: a structured Voyager-era Starfleet field jacket, a small silver implant above one eyebrow and a fine implant at the temple, both eyes and the central face unobstructed, a blue-lit Voyager astrometrics lab behind them",
  "Kathryn Janeway":
    "Kathryn Janeway's captain attire: a black Starfleet uniform with burgundy shoulders, a grey undershirt, four gold collar pips and a delta communicator badge, Voyager's sweeping bridge and a colorful distant nebula behind them",
  "Borg drone":
    "a Borg drone's gear: black segmented biomechanical armor, small metallic implants at the temple and along one cheek with green indicator lights, both eyes and the central face unobstructed, a Borg cube interior with green-lit geometric conduits behind them; no exposed tissue or body horror",
};

// Costumes only, never hair or faces: the identity lock keeps the player's own
// hair, so Cloud's spikes and Sephiroth's silver mane are left out on purpose.
// Cloud's pose and blade shape come from the set's Cloud cards (resting the
// sword across the shoulders, as on Cloud, Ex-SOLDIER). Every back-carry
// wording split the sword in two: a grip over one shoulder and a blade over
// the other, or two blades crossed in an X.
// Hats and helmets are pushed back so the face stays in view (a black mage's
// face is canonically shadowed, which FLUX would otherwise copy). Red XIII
// and the moogle are costumes: as full transforms FLUX drew a plain lion and a
// faceless moogle. The anime style the set's art uses pulls hard toward the
// canon faces (Tifa and Aerith came out as themselves), hence the cosplay
// framing. Name the traits to keep without example values: "grey hair,
// glasses, wrinkles" gave every face grey hair, glasses and wrinkles.
// Known trade-off, chosen deliberately: the anime look still lightens dark
// skin and makes older players younger; the painted style the other themes
// use kept every test face but did not look like the set's cards.
const FINAL_FANTASY_DETAILS: Record<FinalFantasyArchetype, string> = {
  "Cloud Strife":
    "Cloud Strife, the mercenary ex-SOLDIER: a dark navy sleeveless knit top, a single steel pauldron on one shoulder, a brown leather belt harness, facing the viewer, the Buster Sword, one enormous cleaver-like broadsword: a flat slab of dark gunmetal steel with a bright sharpened edge, the same width all the way down to a squared, angled tip, a raised rectangular plate with two round holes near the small block-shaped guard, and a long wrapped grip, one gloved hand gripping its handle beside their head while the flat of the huge blade rests across the backs of their shoulders behind their neck and sticks out past their other shoulder, the green-lit smokestacks of Midgar's Mako reactors behind them",
  "Tifa Lockhart":
    "Tifa Lockhart's martial-artist outfit: a white tank top with black suspenders, red-and-black fighting gloves raised in a ready stance near their shoulder, a warm lamplit slum bar with bottles on the shelves behind them",
  "Aerith Gainsborough":
    "the flower-selling healer's outfit of the last of the Cetra: a cropped red jacket over a long pink tunic, a pink ribbon tied into their own hair, a slender healer's staff and a basket of yellow lilies, a ruined church with sunlight falling on a bed of yellow and white flowers behind them",
  "Barret Wallace":
    "Barret Wallace, the leader of AVALANCHE: a dark sleeveless vest over a fitted shirt, olive cargo strap and dog tags, a heavy mechanical gun-arm prosthetic raised beside them, a gritty Midgar slum street under the metal plate behind them",
  "Vincent Valentine":
    "Vincent Valentine, the brooding gunslinger: a tattered high-collared crimson cloak with buckled straps, a red headband, a gleaming golden gauntlet with pointed fingers, a long triple-barreled revolver, a dim candlelit mansion basement with a closed coffin behind them",
  "Yuffie Kisaragi":
    "the outfit of a materia-hunting ninja from Wutai: a green sleeveless ninja top with a forehead protector, an armguard on one arm, a giant flat four-pointed throwing star as wide as their shoulders held up beside them, pagodas and cherry blossoms of Wutai behind them",
  "Red XIII":
    "Red XIII, the wise beast of Cosmo Canyon: a flame-red lion's-mane pelt worn as a hood, its thick mane framing their face and spilling over their shoulders, an eagle-feather headdress tied into the mane, glowing red tribal markings on their cheeks, ornate golden bracelets, a flickering flame-tipped tail curling over one shoulder, the red-rock canyon and its great bonfire under a starry sky behind them",
  Sephiroth:
    "Sephiroth, the legendary SOLDIER: a long black leather coat with silver pauldrons and crossed chest straps, the impossibly long thin blade of the Masamune held upright beside them, a single black wing unfurling behind one shoulder, the burning town of Nibelheim behind them",
  "black mage":
    "a classic black mage: a wide-brimmed pointed straw hat tilted back so their whole face stays clearly lit and visible, a deep-blue high-collared mage coat with yellow trim, a gnarled staff, a crackling ball of fire and lightning in one hand, a starry crystal cavern behind them",
  "white mage":
    "a classic white mage: a flowing white hooded robe with red triangular trim along the hem and sleeves, the hood lowered to frame their face, a slender healing staff, soft green healing light swirling from their open palm, a sunlit crystal shrine behind them",
  dragoon:
    "a dragoon: sleek dark-blue dragon-scaled plate armor, a horned dragon-faced helm tucked under one arm so their whole face and hair are bare, a long ornate lance over one shoulder, mid-leap against a sky of soaring dragons over a stone fortress behind them",
  summoner:
    "a summoner: layered ceremonial robes in white, blue and gold with long patterned sleeves, a carved summoner's staff hung with charms, a towering winged summoned beast silhouetted in luminous blue light behind them, a misty temple of glowing pyreflies",
  "chocobo knight":
    "a chocobo knight: light leather riding armor with a yellow feathered cape and riding gloves, a big friendly yellow chocobo bird with fluffy plumage nuzzling beside their shoulder, rolling green fields and a windmill behind them",
  moogle:
    "a plush moogle costume: a fluffy cream-white kigurumi with the hood up framing their face, a bobbing red pom-pom on an antenna above the hood, tiny purple bat wings on the back, a little mail satchel over one shoulder, a cozy wooden airship cabin behind them",
};

// Characters whose transformation must rebuild the face itself (bark, fur,
// scales, feathers, chitin — not skin). The strict identity lock overpowers
// the costume clause and FLUX errs human, so these swap it for a softer
// carve-the-likeness instruction. Scoped per theme since archetype strings
// aren't unique across packs.
const FULL_TRANSFORM_ARCHETYPES: Record<PortraitTheme, ReadonlySet<string>> = {
  "star-trek": new Set(),
  standard: new Set(),
  "final-fantasy": new Set(),
  tmnt: new Set([
    "Splinter", "Bebop", "Rocksteady",
  ]),
  "reality-fracture": new Set([
    "Karn, Gilded Guardian", "Kiora, dragon rider",
  ]),
  lotr: new Set(["ent"]),
  marvel: new Set(["gamma titan"]),
  hobbit: new Set([
    "giant spider",
    "mountain troll",
    "skin-changer",
    "giant eagle",
    "dragon of the Lonely Mountain",
  ]),
};

const TRANSFORM_THEME_DETAILS: Record<
  Exclude<PortraitTheme, "standard">,
  Record<string, string>
> = {
  "star-trek": STAR_TREK_DETAILS,
  lotr: LOTR_DETAILS,
  marvel: MARVEL_DETAILS,
  hobbit: HOBBIT_DETAILS,
  tmnt: TMNT_DETAILS,
  "reality-fracture": REALITY_FRACTURE_DETAILS,
  "final-fantasy": FINAL_FANTASY_DETAILS,
};

export function buildWizardPrompt(
  theme: PortraitTheme,
  archetype: string,
  freeform?: string
): string {
  if (theme === "star-trek") {
    const character = archetypeForTheme(theme, archetype) as StarTrekArchetype;
    const extra = freeform?.trim() ? ` Also: ${freeform.trim()}.` : "";
    return (
      "Repaint this exact person as a Star Trek character, keeping their likeness, age, facial proportions, hair, and expression recognizable. " +
      `Add ${STAR_TREK_DETAILS[character]}.${extra} ` +
      "Preserve their own face rather than replacing it with an actor's likeness. Only apply the alien, android, or cybernetic accents explicitly described; otherwise keep their facial features and skin tone unchanged. " +
      "Shoulders-up portrait, painterly oil-painting style, dramatic starship lighting. Family-friendly science-fiction adventure, no blood or gore."
    );
  }
  if (theme === "final-fantasy") {
    const character = archetypeForTheme(theme, archetype) as FinalFantasyArchetype;
    const extra = freeform?.trim() ? ` Also: ${freeform.trim()}.` : "";
    return (
      "Repaint the person in this exact photo cosplaying a Final Fantasy character, keeping their skin tone, age, gender, face, hair and expression exactly as in the photo; only the outfit, props and setting change. " +
      "Their skin color matches the photo exactly. " +
      `Add ${FINAL_FANTASY_DETAILS[character]}.${extra} ` +
      "Painted like Magic: The Gathering Final Fantasy card art: a polished anime-influenced digital painting with crisp outlines, vivid saturated jewel-tone colors, glowing rim light, sparkles and sweeping streaks of light. " +
      "Shoulders-up portrait, no text or lettering. Family-friendly fantasy adventure, no blood or gore."
    );
  }
  if (theme === "tmnt") archetype = archetypeForTheme(theme, archetype);
  const extra = freeform?.trim() ? ` Also: ${freeform.trim()}.` : "";
  const style =
    "Shoulders-up portrait, painterly oil-painting style, dramatic chiaroscuro lighting." +
    (theme === "tmnt" ? " Family-friendly comic-book adventure, no blood or gore." : "");
  if (theme === "tmnt" && (TURTLE_ARCHETYPES.has(archetype) || archetype === "Krang")) {
    // Phrased as a repaint of the photo with a short costume clause. Listing
    // facial features to "preserve" (or long costume/scene descriptions) makes
    // FLUX draw a generic face from the words and ignore the reference entirely.
    return (
      `Repaint the subject of this exact photo as a painterly oil-painting portrait, keeping their face, age, skin tone, hair color and hairstyle exactly as in the photo. ` +
      `Add ${TMNT_DETAILS[archetype as TmntArchetype]}.${extra} ` +
      `Family-friendly comic-book style, no blood or gore.`
    );
  }
  if (theme !== "standard") {
    const details = TRANSFORM_THEME_DETAILS[theme];
    const detail =
      details[archetype] ?? details[THEME_FALLBACK_ARCHETYPE[theme]];
    if (FULL_TRANSFORM_ARCHETYPES[theme].has(archetype)) {
      return (
        `Fully transform this person into ${detail}.${extra} ` +
        `Carve their real facial structure, proportions, and expression into the transformation so the person stays clearly recognizable. ` +
        style
      );
    }
    return (
      `Keep this exact person — their face, skin tone, hair, and expression must stay identical. ` +
      `Transform them into ${detail}.${extra} ` +
      `${style} ` +
      `Do not change their face or facial features.`
    );
  }
  const costume = `Dress them as a ${archetype}: ${
    ARCHETYPE_DETAILS[archetype as WizardArchetype] ??
    ARCHETYPE_DETAILS.archmage
  }.`;
  // Instruction-style: identity lock first, then additive costume/setting.
  return (
    `Keep this exact person — their face, skin tone, hair, and expression must stay identical. ` +
    `${costume}${extra} ` +
    `${style} ` +
    `Do not change their face or facial features.`
  );
}

/**
 * Load a previously stored seed selfie so a regen doesn't require
 * re-uploading. Handles both absolute Blob URLs and legacy `/files/...`
 * paths served by the image-gen server.
 */
export async function fetchStoredSelfie(url: string): Promise<File> {
  const resolved = url.startsWith("http") ? url : `${IMAGE_GEN_URL}${url}`;
  const res = await fetch(resolved, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(
      `Couldn't load your saved selfie (HTTP ${res.status}) — upload a new one instead.`
    );
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength < 1024) {
    throw new Error(
      "Your saved selfie looks corrupt — upload a new one instead."
    );
  }
  return new File([buf], "saved-selfie.jpg", { type: "image/jpeg" });
}

export type WizardTier =
  | "fresh"
  | "wounded"
  | "critical"
  | "victory"
  | "defeat";

const TIER_SUFFIX: Record<WizardTier, string> = {
  fresh: "",
  wounded:
    " They look battle-weary: robes dusted and slightly torn at the shoulders, soft motes of light drifting around them, expression strained but determined, tired eyes.",
  // Family-friendly: weariness and weathered robes, no blood or gore.
  critical:
    " They are exhausted and weathered from a long duel: robes scorched and frayed at the edges, faint glowing motes of magic dimming around them, brow furrowed with focused resolve, eyes still bright with fight. Painterly, dramatic but never gory — no blood, no wounds, no fear, suitable for all ages.",
  victory:
    " They have just won the duel: a wry, satisfied smile playing at the corner of their mouth, eyes alight with quiet triumph, posture relaxed and confident, soft golden rim-light glowing around them, a faint shower of magical sparks rising in celebration.",
  defeat:
    " The duel is over and they have been vanquished: head hung slightly, chin lowered toward their chest, eyes cast downward in quiet resignation, no smile, expression solemn and accepting. Robes scorched and frayed at the shoulders just like in the critical state — visibly weathered from the fight. The magical glow around them has dimmed to almost nothing, ambient light cool and somber. Family-friendly, no blood, no anguish, no tears — dignified defeat.",
};

const STAR_TREK_TIER_SUFFIX: Record<WizardTier, string> = {
  fresh: "",
  wounded:
    " After a difficult away mission, their uniform or armor is dusty and lightly scuffed, their expression tired but determined, with soft amber console lighting. Keep the same character outfit and equipment; no blood or injuries.",
  critical:
    " After a long starship emergency, their uniform or armor is scorched and worn, their expression exhausted but resolute, with dim red alert lighting and faint background haze. Keep the same character outfit and equipment; no blood, wounds, or gore.",
  victory:
    " The mission is a success: a quiet triumphant smile, relaxed confident posture, warm golden bridge lighting and bright stars behind them. Keep the same character outfit and equipment.",
  defeat:
    " The mission is over: chin lowered, eyes downcast, a solemn dignified expression, weathered uniform or armor and cool dim console lighting. Keep the same character outfit and equipment; no blood, anguish, or tears.",
};

/**
 * Like buildWizardPrompt, but appends a tier-specific suffix so the same
 * archetype renders five life and outcome states with the same identity and costume.
 */
export function buildVariantPrompt(
  theme: PortraitTheme,
  archetype: string,
  freeform: string | undefined,
  tier: WizardTier
): string {
  const suffixes = theme === "star-trek" ? STAR_TREK_TIER_SUFFIX : TIER_SUFFIX;
  return buildWizardPrompt(theme, archetype, freeform) + suffixes[tier];
}

export type WizardVariantResult = {
  selfiePath: string;
  freshPath: string;
  woundedPath: string;
  criticalPath: string;
  victoryPath: string;
  defeatPath: string;
};

/**
 * Single-shot identity-preserving image edit: take a normalized selfie and a
 * prompt, return the generated JPEG bytes. The wizard pipeline calls this
 * once per tier with the same selfie buffer, so re-encoding is avoided.
 *
 * Lifted behind a type so the FLUX-on-Mac implementation can be swapped for
 * a hosted provider (e.g. fal.ai's FLUX.2 Klein edit) by setting
 * IMAGE_GEN_PROVIDER. Today only "local" exists.
 */
export type ImageEditor = (
  selfie: Buffer,
  prompt: string,
  seed: number,
  signal?: AbortSignal
) => Promise<Buffer>;

const localFluxEditor: ImageEditor = async (selfieBuf, prompt, seed, signal) => {
  const fd = new FormData();
  fd.set("prompt", prompt);
  fd.set("width", "1024");
  fd.set("height", "1024");
  fd.set("steps", "4");
  fd.set("guidance", "1.0");
  fd.set("seed", String(seed));
  fd.set(
    "images",
    new Blob([new Uint8Array(selfieBuf)], { type: "image/jpeg" }),
    "selfie.jpg"
  );

  const res = await fetch(`${IMAGE_GEN_URL}/edit`, {
    method: "POST",
    body: fd,
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`/edit returned ${res.status}: ${text.slice(0, 500)}`);
  }
  const out = Buffer.from(await res.arrayBuffer());
  if (out.length < 1024) {
    throw new Error(
      `/edit returned only ${out.length} bytes — likely an error JSON.`
    );
  }
  return out;
};

// Hosted alternative — fal.ai's FLUX.2 Klein /edit. Same model checkpoint as
// the Mac runs, so prompts port without re-tuning. The flow is:
//   1. Upload the normalized selfie buffer to fal.storage → get a URL
//   2. POST { prompt, image_urls } to the model endpoint
//   3. Download the result image bytes from the URL fal returns
// The `signal` is honored on the result download so a `after()` budget kill
// cancels the in-flight bytes; the subscribe poll itself runs sub-second on
// Klein in practice so isn't worth threading.
const falFluxEditor: ImageEditor = async (selfieBuf, prompt, seed, signal) => {
  if (!process.env.FAL_KEY) {
    throw new Error("IMAGE_GEN_PROVIDER=fal but FAL_KEY is not set");
  }
  const selfieBlob = new File(
    [new Uint8Array(selfieBuf)],
    "selfie.jpg",
    { type: "image/jpeg" }
  );
  const imageUrl = await fal.storage.upload(selfieBlob);
  let result;
  try {
    result = await fal.subscribe("fal-ai/flux-2/klein/4b/edit", {
      input: {
        prompt,
        image_urls: [imageUrl],
        seed,
      },
      logs: false,
    });
  } catch (err) {
    // fal's ValidationError surfaces { status, body: { detail: [...] } } where
    // detail describes which field failed. Node's default console depth
    // truncates the nested array to `[Object]` — re-throw with the body
    // expanded so the runtime logs tell us *what* fal rejected.
    const e = err as { status?: number; body?: unknown; message?: string };
    const bodyJson =
      e.body !== undefined ? JSON.stringify(e.body, null, 2) : "(no body)";
    throw new Error(
      `fal.subscribe failed (status=${e.status ?? "?"}): ${e.message ?? "(no msg)"}\n` +
        `prompt(${prompt.length} chars): ${prompt.slice(0, 200)}…\n` +
        `body: ${bodyJson}`
    );
  }
  const outUrl = (
    result.data as { images?: Array<{ url: string }> } | undefined
  )?.images?.[0]?.url;
  if (!outUrl) {
    throw new Error("fal.ai returned no image URL");
  }
  const res = await fetch(outUrl, { signal });
  if (!res.ok) {
    throw new Error(`fetching fal output failed: ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
};

function getImageEditor(): ImageEditor {
  const provider = process.env.IMAGE_GEN_PROVIDER ?? "local";
  switch (provider) {
    case "local":
      return localFluxEditor;
    case "fal":
      return falFluxEditor;
    default:
      throw new Error(
        `Unknown IMAGE_GEN_PROVIDER: ${provider} (expected "local" or "fal")`
      );
  }
}

/**
 * Persist a generated JPEG to Vercel Blob and return the DB-bound URL.
 *
 * Keys are versioned per generation (see keyPrefix at the call site), so
 * `allowOverwrite` only matters for a retried upload of the same generation.
 * The query-string cache buster forces browsers to drop a stale copy when a
 * player re-applies a cataloged set whose URL they've seen before.
 */
async function uploadPortrait(blobKey: string, buf: Buffer): Promise<string> {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    throw new Error(
      "BLOB_READ_WRITE_TOKEN not set — `vercel env pull` or provision " +
        "the Blob marketplace integration first"
    );
  }
  const result = await put(blobKey, buf, {
    access: "public",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "image/jpeg",
  });
  return `${result.url}?v=${Date.now()}`;
}

/**
 * Normalize the uploaded selfie, run FLUX.2 Klein /edit three times
 * (fresh, wounded, critical) against the same normalized selfie buffer, then
 * upload all four images (selfie + three tiers) to the image-gen server's
 * /files endpoint. Returned paths are `/files/<name>?v=<ts>` — relative URLs
 * that the Next.js app proxies through to the image-gen server.
 *
 * Storing images on the image-gen server (not Next.js's `/public`) decouples
 * them from the build manifest, so newly generated portraits show up
 * immediately without a rebuild.
 */
export async function generateWizardVariantsFromSelfie(args: {
  playerId: string;
  /** Versioned Blob-key segment — one per generation, so older cataloged
   * portrait sets are never overwritten by a regen. */
  portraitId: string;
  selfie: File;
  theme: PortraitTheme;
  archetype: string;
  freeform?: string;
  signal?: AbortSignal;
}): Promise<WizardVariantResult> {
  const { playerId, portraitId, selfie, theme, archetype, freeform, signal } =
    args;

  // Normalize whatever the phone uploaded (HEIC, JPEG, PNG, WebP, …) into a
  // 1024² JPEG. We persist this normalized copy and feed it to FLUX as-is
  // for all three tier passes.
  const rawBuf = Buffer.from(await selfie.arrayBuffer());
  const selfieBuf = await selfieToSquareJpeg(rawBuf);

  // Probe the local FLUX server so we fail with a friendly "start the Mac"
  // message before committing to five sequential ~30s requests. Skipped on
  // hosted providers (fal.ai) since their /health surface isn't ours and a
  // failed call there will surface its own error anyway.
  if ((process.env.IMAGE_GEN_PROVIDER ?? "local") === "local") {
    try {
      const health = await fetch(`${IMAGE_GEN_URL}/health`, {
        cache: "no-store",
        signal,
      });
      if (!health.ok) throw new Error(`status ${health.status}`);
    } catch (err) {
      throw new Error(
        `Local image-gen server not reachable at ${IMAGE_GEN_URL}. Start it with: ~/Programs/image-gen/bin/imagegen start\n(${(err as Error).message})`
      );
    }
  }

  // Five sequential /edit calls, same input buffer, five tier-specific
  // prompts. ~30 s each on the local FLUX server (~2.5 min total) or
  // sub-second each on fal.ai (~5 s total).
  const tiers: WizardTier[] = [
    "fresh",
    "wounded",
    "critical",
    "victory",
    "defeat",
  ];
  const buffers: Record<WizardTier, Buffer> = {} as Record<WizardTier, Buffer>;
  const edit = getImageEditor();
  // One seed per generation, shared by all tiers: a fixed seed made every
  // player's costume and background come out in the same layout, while
  // per-tier seeds would make the five life states drift apart.
  const seed = Math.floor(Math.random() * 2 ** 31);
  for (const tier of tiers) {
    const prompt = buildVariantPrompt(theme, archetype, freeform, tier);
    buffers[tier] = await edit(selfieBuf, prompt, seed, signal);
  }

  // Versioned keys per generation: the portraitId segment means a regen
  // writes fresh Blob objects, so every set in the player_portraits catalog
  // keeps rendering forever. (Pre-catalog sets live at the old un-versioned
  // avatars/<playerId>/<tier>.jpg keys, which nothing writes to anymore.)
  const keyPrefix = `avatars/${playerId}/${portraitId}`;
  const selfiePath = await uploadPortrait(`${keyPrefix}/selfie.jpg`, selfieBuf);
  const tierPaths = await Promise.all(
    tiers.map(
      async (tier) =>
        [
          tier,
          await uploadPortrait(`${keyPrefix}/${tier}.jpg`, buffers[tier]),
        ] as const
    )
  );
  const byTier = Object.fromEntries(tierPaths) as Record<WizardTier, string>;

  return {
    selfiePath,
    freshPath: byTier.fresh,
    woundedPath: byTier.wounded,
    criticalPath: byTier.critical,
    victoryPath: byTier.victory,
    defeatPath: byTier.defeat,
  };
}
