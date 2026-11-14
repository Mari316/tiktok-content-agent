import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  NEW_TASK_LINES,
  HOOK_STYLES,
  baseUserPrompt,
  hookStyleFor,
  lengthPlan,
  newAngleTaskLines,
  productClaimSources,
  relaxRange,
  rewriteTaskLines,
  selectStyleExamples,
} from "./script-prompts.js";

type GoldenCase = {
  id: string;
  product: string;
  features: string[];
  duration: number;
  range: { min: number; max: number; midpoint: number };
  prompt: string;
  claimSources: { factualDetails: string[]; manufacturerBenefits: string[] };
  relaxed: { min: number; max: number; midpoint: number };
  lengthPlan: string[];
};

// Captured from generate-script.ts before the prompt builders were moved out of it.
// These prompts drive the working `new` script mode, so they must never change silently.
const golden = JSON.parse(
  readFileSync(path.resolve("src", "script-prompts.golden.json"), "utf8"),
) as GoldenCase[];

describe("script prompts (mode new) stay identical to the captured originals", () => {
  for (const c of golden) {
    it(`${c.id}, ${c.range.midpoint} words`, () => {
      assert.equal(baseUserPrompt(c.product, c.features, c.duration, c.range), c.prompt);
      assert.deepEqual(productClaimSources(c.features), c.claimSources);
      assert.deepEqual(relaxRange(c.range), c.relaxed);
      assert.deepEqual(lengthPlan(c.range.midpoint), c.lengthPlan);
    });
  }

  it("covers both products", () => {
    assert.equal(golden.length, 6);
    assert.deepEqual([...new Set(golden.map((c) => c.id))], ["kneepillow", "moroccanoil"]);
  });
});

describe("productClaimSources", () => {
  it("keeps manufacturer benefit claims out of the factual details", () => {
    const result = productClaimSources([
      "Verified product specifications:",
      "- Memory foam filling",
      "Manufacturer-reported benefits requiring careful claim review:",
      "- Pressure-relieving support",
    ]);
    assert.deepEqual(result.factualDetails, ["- Memory foam filling"]);
    assert.deepEqual(result.manufacturerBenefits, ["- Pressure-relieving support"]);
  });
});

describe("rewrite prompt", () => {
  const source = {
    hook: "Watch how this pillow fits.",
    body: "The foam keeps its shape.",
    cta: "Tap the cart.",
  };
  const features = ["Verified product specifications:", "- Memory foam filling"];
  const range = { min: 63, max: 65, midpoint: 64 };
  const rewrite = baseUserPrompt("Pillow", features, 25, range, rewriteTaskLines(source));
  const original = baseUserPrompt("Pillow", features, 25, range);

  it("defaults to the current new-mode task lines", () => {
    assert.equal(original, baseUserPrompt("Pillow", features, 25, range, NEW_TASK_LINES));
    assert.ok(original.includes("Write a persuasive, conversational TikTok Shop script for THIS product"));
  });

  it("contains the original script and a no-new-facts rule, not the new-mode task", () => {
    for (const text of [source.hook, source.body, source.cta]) assert.ok(rewrite.includes(text));
    assert.ok(rewrite.includes("different words"));
    assert.ok(rewrite.includes("Do not add any fact"));
    assert.ok(!rewrite.includes("Write a persuasive, conversational TikTok Shop script for THIS product"));
  });

  it("keeps facts, length plan, schema and the medical-claims safety lines", () => {
    for (const line of [
      "- Memory foam filling",
      "Never imply relief from pain",
      "Do not use medical outcomes as hooks",
      "LENGTH PLAN",
      "JSON schema:",
    ]) {
      assert.ok(rewrite.includes(line), line);
    }
  });
});

describe("new-angle prompt", () => {
  const features = ["Verified product specifications:", "- Memory foam filling"];
  const range = { min: 63, max: 65, midpoint: 64 };
  const earlier = [
    { hook: "Watch how this pillow fits.", cta: "Tap the cart." },
    { hook: "Ever felt memory foam?", cta: "Grab yours below." },
  ];

  it("rotates hook styles deterministically and wraps around", () => {
    const styles = HOOK_STYLES.map((_, i) => hookStyleFor(i));
    assert.equal(new Set(styles).size, HOOK_STYLES.length);
    assert.equal(hookStyleFor(0), hookStyleFor(HOOK_STYLES.length));
    assert.equal(hookStyleFor(2), hookStyleFor(2));
  });

  it("lists earlier hooks and closings and forbids new facts", () => {
    const text = baseUserPrompt("Pillow", features, 25, range, newAngleTaskLines(earlier, hookStyleFor(2)));
    for (const item of earlier) {
      assert.ok(text.includes(`Hook: ${item.hook} | CTA: ${item.cta}`));
    }
    assert.ok(text.includes(hookStyleFor(2)));
    assert.ok(text.includes("invent nothing"));
    assert.ok(text.includes("clearly DIFFERENT selling angle"));
    assert.ok(!text.includes("Build a friendly product-demo script"));
  });

  it("keeps facts and the medical-claims safety lines", () => {
    const text = baseUserPrompt("Pillow", features, 25, range, newAngleTaskLines(earlier, hookStyleFor(0)));
    for (const line of ["- Memory foam filling", "Never imply relief from pain", "LENGTH PLAN", "JSON schema:"]) {
      assert.ok(text.includes(line), line);
    }
  });

  it("omits the earlier-scripts block when there are none", () => {
    assert.ok(!newAngleTaskLines([], hookStyleFor(0)).join("\n").includes("EARLIER SCRIPTS"));
  });
});

describe("product naming instruction", () => {
  const features = ["Verified product specifications:", "- Memory foam filling"];
  const range = { min: 63, max: 65, midpoint: 64 };
  const line = "Name the product naturally once or twice";

  it("is present in new, rewrite and new-angle prompts exactly once", () => {
    const prompts = [
      baseUserPrompt("Pillow", features, 25, range),
      baseUserPrompt("Pillow", features, 25, range, rewriteTaskLines({ hook: "h", body: "b", cta: "c" })),
      baseUserPrompt("Pillow", features, 25, range, newAngleTaskLines([], hookStyleFor(0))),
    ];
    for (const prompt of prompts) assert.equal(prompt.split(line).length - 1, 1);
  });

  it("tells rewrite and new-angle that naming the product is not a new fact", () => {
    assert.ok(rewriteTaskLines({ hook: "h", body: "b", cta: "c" }).join("\n").includes("Naming the product is not a new fact"));
    assert.ok(newAngleTaskLines([], hookStyleFor(0)).join("\n").includes("Naming the product is not a new fact"));
  });

  it("asks for a short recognizable name, not the full title", () => {
    const text = baseUserPrompt("Pillow", features, 25, range);
    assert.ok(text.includes("short, recognizable name"));
    assert.ok(text.includes("do not read the full title aloud"));
  });

  it("keeps an emotional TikTok style and only discourages unsupported claims", () => {
    const prompts = [
      baseUserPrompt("Pillow", features, 25, range),
      baseUserPrompt("Pillow", features, 25, range, rewriteTaskLines({ hook: "h", body: "b", cta: "c" })),
      baseUserPrompt("Pillow", features, 25, range, newAngleTaskLines([], hookStyleFor(0))),
    ];
    for (const prompt of prompts) {
      assert.equal(prompt.split("friendly, emotional, sensory language").length - 1, 1);
      assert.ok(prompt.includes("never invent numbers, specifications, certifications, performance figures or guarantees"));
      assert.ok(!/never use (?:emotional|enthusias)/i.test(prompt));
    }
  });
});

describe("the mode-new task lines (universal selling guidance)", () => {
  const text = NEW_TASK_LINES.join("\n");

  it("ask for a specific, immediate, varied hook and forbid vague openings", () => {
    assert.match(text, /strong, immediate hook that is specific to the product/);
    assert.match(text, /Vary the hook style naturally/);
    assert.match(text, /never open with a vague or philosophical question/);
    assert.match(text, /do not make every hook follow the same pattern/);
  });

  it("do not make any particular hook wording mandatory", () => {
    assert.ok(!/If you love/i.test(text));
    assert.ok(!/must (?:start|open|begin) with/i.test(text));
  });

  it("adapt the angle to the category and never require a number of features", () => {
    assert.match(text, /selling angle that fits the product category/);
    assert.match(text, /even if there are just one or two strong selling points/);
    assert.match(text, /Never add filler details to reach a number of features/);
    assert.ok(!/3-5|at least \d|minimum of/i.test(text));
  });

  it("forbid invented features, forms, usage steps and specifications, allow obvious use, and forbid unrequested bundle talk", () => {
    assert.match(text, /Never invent features, forms, textures, ingredients, sizes, numbers, specifications or benefits/);
    assert.match(text, /Do not invent a product form the facts do not name/);
    assert.match(text, /normal, obvious use that fits the actual product type/);
    assert.match(text, /do not invent application methods, usage steps or specific situations/);
    assert.match(text, /Do not mention a bundle, set, collection or number of items unless the PRODUCT FACTS say so/);
  });

  it("end with a short, natural call to action that points to the link or orange cart, worded freshly each time, with no invented urgency", () => {
    assert.match(text, /short, natural call to action that points to the product link or the orange cart/);
    assert.match(text, /do not repeat the same sentence from script to script/);
    assert.match(text, /Do not mention discounts, coupons, limited stock or urgency/);
  });

  it("make the first 3 seconds a short, footage-showable hook and follow HOOK, INTEREST, DESIRE, CTA", () => {
    assert.match(text, /first 3 seconds decide everything/);
    assert.match(text, /HOOK, INTEREST, DESIRE, CTA/);
    assert.match(text, /strongest reason to buy/);
  });

  it("let the writer sound like a creator (first-person opinions) without inventing testimonials or objective claims", () => {
    assert.match(text, /enthusiastic American TikTok creator/);
    assert.match(text, /first-person opinions and subjective reactions/);
    assert.match(text, /The hook does not have to start with a verified feature/);
    assert.match(text, /never invent real customer testimonials, things other people said/);
  });

  it("keep the medical and personal-experience guard", () => {
    assert.match(text, /do not invent customer testimonials, real personal stories or medical problems/);
  });

  it("name no product, brand or category-specific hook (it is universal)", () => {
    for (const word of ["Saltair", "Santal", "sandalwood", "Moroccanoil", "knee", "socks", "iced tea"]) assert.ok(!text.toLowerCase().includes(word.toLowerCase()), word);
  });

  it("the rewrite and new-angle modes do not use these lines", () => {
    const rewrite = rewriteTaskLines({ hook: "A hook.", body: "A body.", cta: "A cta." }).join("\n");
    const angle = newAngleTaskLines([], HOOK_STYLES[0]).join("\n");
    for (const lines of [rewrite, angle]) {
      assert.ok(!lines.includes("orange cart"));
      assert.ok(!lines.includes("Hook ideas (STRUCTURE only"));
    }
  });
});

describe("the shared instruction against the word 'perfect' (the voice engine pronounces it poorly)", () => {
  const features = ["Verified product specifications:", "- Memory foam filling"];
  const range = { min: 59, max: 61, midpoint: 60 };
  const line = 'Do not use the word "perfect" or its forms (perfectly, perfection, perfected) in the hook, body or call to action: the voice engine pronounces them poorly. Choose natural alternatives such as great, ideal, comfortable, designed for, or works well, depending on context.';
  const prompts = {
    new: baseUserPrompt("Pillow", features, 25, range),
    rewrite: baseUserPrompt("Pillow", features, 25, range, rewriteTaskLines({ hook: "A hook.", body: "A body.", cta: "A cta." })),
    "new-angle": baseUserPrompt("Pillow", features, 25, range, newAngleTaskLines([{ hook: "Earlier hook", cta: "Earlier cta" }], HOOK_STYLES[0])),
  };

  for (const [mode, prompt] of Object.entries(prompts)) {
    it(`is in the ${mode} prompt, exactly once`, () => {
      assert.equal(prompt.split(line).length - 1, 1);
    });
  }

  it("names the word, its forms and the alternatives, and is the same for every product", () => {
    for (const word of ["perfect", "perfectly", "perfection", "perfected", "great", "ideal", "comfortable", "designed for", "works well"]) assert.ok(line.includes(word), word);
    const other = baseUserPrompt("Different Product", ["- Cotton fabric"], 25, range);
    assert.ok(other.includes(line));
  });

  it("is a shared instruction: the three prompts differ only in their task lines", () => {
    const withoutTask = (prompt: string, lines: string[]) => lines.reduce((text, task) => text.replace(task, ""), prompt).replace(/\n+/g, "\n");
    const rewriteLines = rewriteTaskLines({ hook: "A hook.", body: "A body.", cta: "A cta." });
    const angleLines = newAngleTaskLines([{ hook: "Earlier hook", cta: "Earlier cta" }], HOOK_STYLES[0]);
    assert.equal(withoutTask(prompts.new, NEW_TASK_LINES), withoutTask(prompts.rewrite, rewriteLines));
    assert.equal(withoutTask(prompts.new, NEW_TASK_LINES), withoutTask(prompts["new-angle"], angleLines));
  });

  it("only asks the writer: it does not appear in the validators or touch existing scripts", () => {
    assert.ok(!NEW_TASK_LINES.join("\n").includes("perfect"));
  });
});

describe("selectStyleExamples (leave out the current product's own examples)", () => {
  const text = [
    "EXAMPLE 1 — BAG",
    "Bag line.",
    "",
    "EXAMPLE 2 — PERFUME [product: alpha] (why it works: x)",
    "Alpha line.",
    "",
    "EXAMPLE 3 — SOAP [product: beta-2]",
    "Beta line.",
    "",
  ].join("\n");

  it("drops only the examples tagged with the current product and never shows the tag", () => {
    const result = selectStyleExamples(text, "alpha");
    assert.ok(result.includes("Bag line.") && result.includes("Beta line."));
    assert.ok(!result.includes("Alpha line."));
    assert.ok(!result.includes("[product:"));
    assert.ok(result.includes("EXAMPLE 3 — SOAP"));
  });

  it("keeps every example when no tag matches or no product is given", () => {
    for (const id of ["gamma", undefined]) {
      const result = selectStyleExamples(text, id);
      assert.ok(result.includes("Bag line.") && result.includes("Alpha line.") && result.includes("Beta line."));
      assert.ok(!result.includes("[product:"));
    }
  });

  it("works on the real examples file without hardcoded product names", () => {
    const real = readFileSync(path.resolve("prompts", "tiktok-examples.txt"), "utf8");
    assert.equal((real.match(/^EXAMPLE \d+/gm) ?? []).length, 10);
    assert.equal((selectStyleExamples(real, "saltair-santal-bloom").match(/^EXAMPLE \d+/gm) ?? []).length, 9);
    assert.equal((selectStyleExamples(real, "socks").match(/^EXAMPLE \d+/gm) ?? []).length, 10);
  });
});
