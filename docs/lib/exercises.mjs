/**
 * Short, plain-language "how to" lines shown in small text under the dose.
 * A plan step may bring its own `description`; otherwise the first matching
 * pattern here is used. Matching is on the exercise name only.
 */
const LIBRARY = [
  [/rumänsk/i, "Höftfällning: stången nära benen, lätt böjda knän, skjut höften bakåt tills baksida lår sträcks, res dig genom att föra höften fram. Rak rygg hela vägen."],
  [/knäböj|goblet/i, "Fötter axelbrett, bröstet upp. Sätt dig ner mellan hälarna så djupt du kan med rak rygg, tryck upp genom hela foten."],
  [/benpress/i, "Fötter mitt på plattan. Sänk kontrollerat tills knäna är runt 90°, pressa upp utan att låsa knäna helt."],
  [/bulgariskt|utfall/i, "Bakre foten på bänken. Sänk dig rakt ner tills främre låret är vågrätt, tryck upp genom främre hälen. Knät följer tårna."],
  [/bänkpress|skivstångspress/i, "Skulderbladen ihop och ner, fötterna i golvet. Sänk stången kontrollerat till bröstet och pressa upp."],
  [/hantelpress/i, "Skulderbladen ihop mot bänken. Sänk hantlarna kontrollerat till bröstets sida och pressa upp mot varandra."],
  [/flyes/i, "Lätt böjda armbågar som låses i vinkeln. Öppna armarna i en båge tills bröstet sträcks, för ihop med bröstmusklerna."],
  [/dips/i, "Stöd på raka armar, luta dig lätt framåt. Sänk tills axeln är i höjd med armbågen, pressa upp utan att låsa hårt."],
  [/latsdrag/i, "Dra stången till övre bröstet genom att föra armbågarna ner mot sidorna. Bröstet upp, släpp upp kontrollerat."],
  [/rodd/i, "Rak rygg, dra hanteln/stången mot höften med armbågen nära kroppen. Kläm skulderbladet bakåt, sänk kontrollerat."],
  [/vadlyft|vadpress/i, "Framfoten på kanten. Sänk hälen långsamt till full stretch, pausa, pressa upp så högt du kan på tårna."],
  [/handledsflexion|handledscurl/i, "Underarmen vilar på låret, handflata upp. Låt hanteln rulla ner mot fingrarna, curla upp med handleden. Långsamt ner."],
  [/handledsextension/i, "Underarmen vilar på låret, handflata ner. Lyft handryggen uppåt med handleden, sänk långsamt."],
  [/pronation|supination/i, "Armbåge 90° mot sidan, hantel i ena änden. Vrid underarmen långsamt så handflatan vänds upp och ner."],
  [/armbåge/i, "Lätta rörelser utan vikt: böj och sträck armbågen, vrid underarmen fram och tillbaka. Ska inte göra ont."],
  [/sid(o)?planka/i, "Ligg på sidan på underarmen, armbågen under axeln. Lyft höften så kroppen blir en rak linje och håll."],
  [/farmar|bondgång|bärning/i, "Tung vikt i händerna, raka armar. Gå med korta, stadiga steg, rak rygg och spänd mage."],
  [/90\/90/i, "Sitt med båda knäna böjda 90°, ett ben framför och ett bakom. Luta dig lugnt fram över främre benet och andas."],
  [/bröstrygg|rotation/i, "På alla fyra eller sidliggande: vrid bröstkorgen uppåt och öppna armen mot taket. Lugnt, med utandning."],
  [/assault bike|intervall/i, "Tryck och dra med både armar och ben. Hårda delar: högt tempo du orkar hela tiden. Lugna delar: lätt, återhämtning."],
  [/rörlighet|nedvarvning|återhämtning/i, "Lugna rörelser i ett tempo där du kan andas lätt. Inget ska göra ont."],
];

export function exerciseDescription(step) {
  if (!step) return "";
  if (typeof step.description === "string" && step.description.trim()) return step.description.trim();
  const name = String(step.exercise || "");
  for (const [re, textValue] of LIBRARY) if (re.test(name)) return textValue;
  return "";
}
