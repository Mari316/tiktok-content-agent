import type { WordRange } from "./script-validation.js";

// A 7B model cannot count words precisely, so the validator window must be wide.
// Kokoro WAV duration is the real timing authority and recalibrates every round.
export const WORD_COUNT_TOLERANCE = 8;

// ---------------------------------------------------------------------------
// Product facts
// ---------------------------------------------------------------------------
// Product files can distinguish physical facts from manufacturer benefit claims.
// The latter are context, NOT authorization to make medical advertising claims.
export function productClaimSources(features: string[]): {
  factualDetails: string[];
  manufacturerBenefits: string[];
} {
  const factualDetails: string[] = [];
  const manufacturerBenefits: string[] = [];
  let section: "facts" | "benefits" = "facts";

  for (const raw of features) {
    const line = raw.trim();
    if (!line) continue;
    if (/^manufacturer[- ]reported benefits(?: requiring careful claim review)?:?$/i.test(line)) {
      section = "benefits";
      continue;
    }
    if (/^(?:verified product specifications|product description|product features|specifications):?$/i.test(line)) {
      section = "facts";
      continue;
    }
    (section === "benefits" ? manufacturerBenefits : factualDetails).push(line);
  }

  return { factualDetails, manufacturerBenefits };
}

// ---------------------------------------------------------------------------
// Style examples
// ---------------------------------------------------------------------------
// An example header may carry a "[product: <PRODUCT_ID>]" tag. Examples written for the product being
// scripted are left out so the writer cannot copy that product's own earlier script. The tag itself
// is never sent to the model. Untagged examples are always kept.
export function selectStyleExamples(examplesText: string, productId?: string): string {
  const blocks = examplesText.split(/^(?=EXAMPLE \d+)/m);
  return blocks
    .filter((block) => {
      const tag = /^EXAMPLE[^\n]*\[product:\s*([^\]\s]+)\s*\]/.exec(block);
      return !(tag && productId && tag[1] === productId);
    })
    .map((block) => block.replace(/^(EXAMPLE[^\n]*?)\s*\[product:[^\]]*\]/, "$1"))
    .join("")
    .trim();
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------
export function relaxRange(range: WordRange): WordRange {
  return {
    min: Math.max(1, range.midpoint - WORD_COUNT_TOLERANCE),
    max: range.midpoint + WORD_COUNT_TOLERANCE,
    midpoint: range.midpoint
  };
}

// LLMs are much better at following a sentence structure than at counting words.
export function lengthPlan(midpoint: number): string[] {
  const hookWords = Math.max(6, Math.round(midpoint * 0.17));
  const ctaWords = Math.max(6, Math.round(midpoint * 0.15));
  const bodyWords = Math.max(20, midpoint - hookWords - ctaWords);
  return [
    "LENGTH PLAN (a guide for the total length; the structure inside it is up to you):",
    `- hook: 1-2 short spoken sentences, about ${hookWords} words. It can be a question, a direct statement, a surprising observation or a conversational opening, whichever fits this product best.`,
    `- body: as many short sentences as this product needs (usually 3-5), about ${bodyWords} words total. Let the order follow what is most appealing about the product.`,
    `- cta: 1 short sentence, about ${ctaWords} words.`,
    `- The whole script must be about ${midpoint} words. Do NOT exceed ${midpoint + WORD_COUNT_TOLERANCE} words.`
  ];
}

// Task lines of the default (mode new) prompt. Other modes pass their own lines.
export const NEW_TASK_LINES: string[] = [
  "Write a persuasive, conversational TikTok Shop script for THIS product. Write it the way an enthusiastic American TikTok creator would tell a friend about something they love. Open with a strong, immediate hook that is specific to the product and makes the viewer curious: a personal reaction, a surprising discovery, a relatable frustration, a vivid image or a quick demonstration. The hook does not have to start with a verified feature. Vary the hook style naturally from script to script; never open with a vague or philosophical question about life, feelings or \"things\". The first 3 seconds decide everything: keep the hook short and punchy (about 8 to 12 spoken words), give the viewer an immediate reason to keep watching, and choose a hook the footage can show right away (a visible detail, action or reaction) rather than a claim the facts or footage cannot back up.",
  "Follow the progression HOOK, INTEREST, DESIRE, CTA: stop the scroll, show why this product is worth a look, then build desire with concrete verified details and say why each one matters in everyday life; avoid plain feature lists, filler and artificial enthusiasm. Distinguish the most visually unusual detail from the strongest reason to buy: build the story on the overall product value and buyer motivation, and use unusual details (accessories, gimmicks) only to support it, never as the main angle.",
  "Sound like a real creator: first-person opinions and subjective reactions (\"I love how...\", \"I can't stop...\"), natural spoken language, personality and a little humor, ordinary promotional exaggeration and sensory comparisons. These are the narrator's own opinions only: never invent real customer testimonials, things other people said, specific personal stories or results, or objective claims.",
  "Hook ideas (STRUCTURE only; never copy these words, and do not make every hook follow the same pattern): name the product together with its most distinctive verified feature; open with one specific verified detail; speak to the kind of person it suits when the facts say who that is; make a short, concrete statement about what it is; a surprising observation; a vivid scene the viewer can picture; a specific question that leads straight to a real feature.",
  "Choose the selling angle that fits the product category, using only the PRODUCT FACTS: for example scent notes and mood for a fragrance, texture or ingredients for skincare, materials, fit and care for clothing, how it works and what it saves for a gadget or appliance. Use only the verified facts that exist, even if there are just one or two strong selling points, each stated once in plain spoken words. Never add filler details to reach a number of features.",
  "Give the viewer a clear reason to want it by tying a verified fact to an everyday moment, without promising any result the facts do not state. When the facts are few, spend the words on the verified scent, look or mood and on the reason to want it, never on invented details.",
  "Never invent features, forms, textures, ingredients, sizes, numbers, specifications or benefits. If a feature is not in the PRODUCT FACTS, leave it out. Do not invent a product form the facts do not name (for example a spray, a cream or a pill). You may mention normal, obvious use that fits the actual product type, but do not invent application methods, usage steps or specific situations to use it (a time of day, an activity, a place) that the PRODUCT FACTS do not support.",
  "Do not mention a bundle, set, collection or number of items unless the PRODUCT FACTS say so.",
  "End with one short, natural call to action that points to the product link or the orange cart, in casual spoken words and fresh wording each time (for example \"I linked it for you below\" or \"you can find it in the orange cart\"; invent your own and do not repeat the same sentence from script to script). Do not mention discounts, coupons, limited stock or urgency, and do not invent customer testimonials, real personal stories or medical problems.",
];

// Mode rewrite: same product, same meaning, different words.
export function rewriteTaskLines(source: { hook: string; body: string; cta: string }): string[] {
  return [
    "REWRITE TASK: Below is an existing script for this product. Write a new version that says the same things in different words.",
    "Keep the same product facts, selling points and meaning. Use different sentence structure and wording, a different hook sentence and a different closing line.",
    "Do not add any fact, feature, benefit, price, discount, claim or personal experience that the original script does not already contain. Naming the product is not a new fact. Keep a simple shop CTA.",
    "ORIGINAL SCRIPT (preserve the meaning, do NOT copy its wording):",
    `Hook: ${source.hook}`,
    `Body: ${source.body}`,
    `CTA: ${source.cta}`,
  ];
}

// Mode new-angle: hook styles are assigned in rotation so each new variant opens differently.
export const HOOK_STYLES: string[] = [
  "a sensory or visual scene the viewer can picture, built only from the product facts",
  "a direct statement about one specific detail of the product",
  "a short invitation to look closely at one real detail (do not copy example wording)",
  "a quick comparison of two real features of this same product (never other products)",
  "a simple question that leads to one real feature (never about pain, health or medical problems)",
];

export function hookStyleFor(earlierScriptCount: number): string {
  const n = HOOK_STYLES.length;
  return HOOK_STYLES[((earlierScriptCount % n) + n) % n];
}

export type EarlierScript = { hook: string; cta: string };

export function newAngleTaskLines(earlier: EarlierScript[], hookStyle: string): string[] {
  return [
    "NEW ANGLE TASK: Write a fresh TikTok Shop script for this product with a clearly DIFFERENT selling angle from the earlier scripts listed below.",
    `Hook style for this version: ${hookStyle}.`,
    "Use a different structure and emphasize different product features than the earlier scripts, where the product facts allow. Use only the PRODUCT FACTS above; invent nothing. Naming the product is not a new fact.",
    "Do not reuse the earlier hooks, openings or closing lines.",
    "Use a simple shop CTA. Do not invent personal experiences or medical problems.",
    ...(earlier.length
      ? [
          "EARLIER SCRIPTS (do NOT repeat their hooks or closing lines):",
          ...earlier.map((script) => `- Hook: ${script.hook} | CTA: ${script.cta}`),
        ]
      : []),
  ];
}

export function baseUserPrompt(
  product: string, features: string[], duration: number, range: WordRange,
  taskLines: string[] = NEW_TASK_LINES
): string {
  const { factualDetails } = productClaimSources(features);
  const relaxed = relaxRange(range);
  return [
    `Product name: ${product}`, "",
    "PRODUCT FACTS (for non-medical product descriptions):",
    ...factualDetails.map(x => `- ${x}`), "",
    // Manufacturer-reported benefit claims are deliberately NOT given to the writer.
    ...taskLines,
    "Name the product naturally once or twice (for example in the hook or the closing line), using a short, recognizable name for it. For a long title, do not read the full title aloud.",
    "Keep an energetic, natural TikTok Shop style with friendly, emotional, sensory language. Ordinary promotional words (luxurious, refreshing, rich, treat yourself, great for gifting, warm creamy scent) are welcome even if the PRODUCT FACTS do not use them word for word. Do not compare with other products, do not use \"best\", \"#1\", \"unique\" or \"ultimate\" as objective claims, and never invent numbers, specifications, certifications, performance figures or guarantees.",
    "Do not use the word \"perfect\" or its forms (perfectly, perfection, perfected) in the hook, body or call to action: the voice engine pronounces them poorly. Choose natural alternatives such as great, ideal, comfortable, designed for, or works well, depending on context.",
    "Never imply relief from pain, illness, symptoms, better sleep, corrected posture/alignment, pressure on nerves, circulation, or recovery, even if the manufacturer states them.",
    "Do not use medical outcomes as hooks or questions.",
    "Never convert an unverified outcome or manufacturer health claim into a promise, question, testimonial, or caption.",
    "",
    `Target audio duration: ${duration} seconds at the configured Kokoro speaking speed.`,
    `Hook + body + CTA combined should contain about ${range.midpoint} spoken words (acceptable: ${relaxed.min}-${relaxed.max}).`,
    ...lengthPlan(range.midpoint),
    "Write hook, then body, then CTA.",
    "Do not generate fullNarration; it is assembled automatically.",
    "Cover title: short and specific.",
    "Description: 1-2 natural caption sentences.",
    "Exactly 5 relevant hashtags.",
    "Use only verified product facts.", "",
    "JSON schema:",
    JSON.stringify({
      coverTitle: "string, max about 8 words",
      description: "string, 1-2 sentences",
      hashtags: ["#one", "#two", "#three", "#four", "#five"],
      hook: "string",
      body: "string",
      cta: "string"
    })
  ].join("\n");
}
