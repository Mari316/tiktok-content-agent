# Creative standards for /make-video (product-agnostic)

Read this whole file before any production. These are judgment principles, not templates: never copy a hook, CTA or angle from an earlier product.

## 1. Understand the product first
- Sources of truth, in order: `product.txt` (seller listing / owner facts) → what the footage actually shows → nothing else.
- Separate three lists before writing: **verified in footage**, **seller-listed (not tested)**, **unknown**. Only the first two may be mentioned. Seller-listed functions can be named in the script but must not be shown with footage that does not demonstrate them.
- The product name may mislead (a "juice maker" can be a nut milk maker). Never infer function from the name alone.
- Exclude footage that shows another product, is blurry, repetitive or unusable. State what was excluded and why.
- If the product cannot be identified reliably or essential facts are missing, ask ONE concise question before spending ElevenLabs credits.

## 2. Three angles, then choose
Develop at least three genuinely different concepts (not three rewrites). For each: buyer motivation, spoken hook, visual hook, progression to the CTA.
Name explicitly: (1) the most visually unusual detail, (2) the strongest reason to buy, (3) the angle that connects both. The unusual detail supports the story; it does not replace the reason to buy. For sets/bundles sell the set as a whole; mention items in a natural flow, never as an inventory.
Score the angles on: first 3 seconds, purchase motivation, American UGC authenticity, emotional appeal/curiosity, footage support, credibility. Pick one, improve it once, move on. No endless revisions.

## 3. Script
- 20–25 seconds target. Zara reads fast (~3.5–3.8 words/s after pause reduction): aim for **75–90 words**. If the first take is under ~19.5 s, adjust the text once (not the speed). Budget credits: at most one regeneration per product.
- Natural, conversational American English; short punchy lines; strong rhythm; sounds like a creator, not an ad.
- HOOK → INTEREST → DESIRE → CTA, told as a mini-story. Explain **why each feature matters** in everyday life; no feature dumping, filler or artificial enthusiasm.
- Hook ≈ 8–12 words, creates curiosity/recognition/surprise, can be shown on screen in the first seconds. Vary hook structure between consecutive videos (before writing, look at the last scripts in `products/*/output/variants/*/script.input.json`).
- CTA: short, confident, natural, points to the link or the orange cart; fresh wording every time (check the last CTAs first). No discounts, coupons, scarcity or urgency unless verified.
- Forbidden: the word "perfect" and its forms; invented personal experiences or reactions ("I was so curious…"); invented specs, materials, sizes, results, guarantees; medical/therapeutic/guaranteed cosmetic claims (skincare and health especially).
- **Brand rule:** no manufacturer or brand names in the spoken script or any promo text unless the owner explicitly asks. Brands may be used internally (product.txt, fact checks). Use generic names ("nut milk maker", "face cream").
- Quality check before paid narration: would the first line stop a scroll? sounds natural aloud? sells a benefit, not a list? every claim verifiable? footage can show the whole story? CTA fresh? Revise silently if not.

## 4. Visuals (use the existing vision-guided workflow)
- Review ALL source footage (contact sheets at 1 fps; zoom with 2–4 fps strips where needed). Understand actions over time, not single frames.
- Opening 0–3 s: one coordinated moment with the spoken hook — a real action/demonstration that supports the hook's meaning, not just the first pretty clip, not an automatic unboxing, never a static intro.
- Match each narration sentence to footage that shows what is said. Inspect the whole selected segment (no empty frames, no cut-off actions, no awkward ends).
- Avoid: repeated clips, distracting backgrounds, artificial zooms/aggressive crops, awkward cuts, shots that contradict the narration, implying a feature is demonstrated when it is not.
- Keep the product visible and prominent; rhythm engaging and natural (typical 1.3–2.5 s per shot); the ending stays product-focused during the CTA.
- Do not claim a demonstration the footage does not contain (e.g. strawberry drink footage must not be passed off as nut milk).

## 5. Voice
- Default: ElevenLabs Zara, Voice ID `jqcCZkN6Knx8BJ5TBdYR`, selected explicitly. Another voice only if the owner asks (Mari `LnI9i9uodIAtSvAF2xax` has its own settings in `project.config.json`; Pocket TTS Azelma stays independent and offline: `VOICE_PROVIDER=pocket`).
- One continuous request for the whole narration; existing pause reduction (`--el-max-pause 0.1`); never change speed or pitch; never auto-switch voices on errors — report them.
- Cache is checked automatically before every request (`.elevenlabs-cache/`); no duplicate requests; never buy credits or enable extra billing. If credits run out, stop and report.

## 6. Report honestly
Always include real limitations (e.g. duration slightly under 20 s, seller-listed features not shown, similar-looking but different footage). Never claim success before the MP4 file exists and `ffprobe` confirms its duration.
