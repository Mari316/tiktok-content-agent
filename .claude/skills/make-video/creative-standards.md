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
- 20–25 seconds target. Default Mari (`eleven_v4`, `--el-max-pause 0.3`) reads at a natural creator pace (~2.6–2.9 words/s): aim for **58–70 words** (if Zara is requested, she reads faster at ~3.5–3.8 words/s: aim for **75–90 words**). If the first take is clearly off target, adjust the text once (not the speed). Budget credits: at most one regeneration per product.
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
- Default: ElevenLabs **Mari**, Voice ID `LnI9i9uodIAtSvAF2xax`, model `eleven_v4`, stability `0.35`, similarity `0.77`, speed `1.0`, selected explicitly. Another voice only if the owner asks (Zara `jqcCZkN6Knx8BJ5TBdYR` uses `eleven_multilingual_v2` and `--el-max-pause 0.1`; Pocket TTS Azelma stays independent and offline: `VOICE_PROVIDER=pocket`).
- One continuous request for the whole narration; existing pause reduction (`--el-max-pause 0.3` for Mari, `0.1` for Zara); never change speed or pitch; never auto-switch voices on errors — report them.
- Cache is checked automatically before every request (`.elevenlabs-cache/`); no duplicate requests; never buy credits or enable extra billing. If credits run out, stop and report.

## 6. Report honestly
Always include real limitations (e.g. duration slightly under 20 s, seller-listed features not shown, similar-looking but different footage). Never claim success before the MP4 file exists and `ffprobe` confirms its duration.

## 7. TikTok publishing package (after every finished video)
Text suggestions only, in natural American English, written after the MP4 is verified. The owner places the hook and cover text by hand: never burn text into the MP4, never re-render or spend credits for this.

**Think first (creative alignment).** Answer silently before writing: What is the strongest selling angle of the finished video? Which customer motivation does it address? What happens on screen in the first 3 seconds? What would make someone curious enough to keep watching? What would make them interested enough to check the product? Which short cover line communicates the product's value? The hook, description and cover serve ONE selling strategy but do DIFFERENT jobs: the hook stops the scroll, the description builds desire, the cover says what the video is about. They must not be three rewrites of the same line.

**On-screen hook — stop the scroll.** One text for the first 3 seconds. It creates curiosity or names a relatable problem of the target customer, is readable at a glance, and complements the spoken hook and the opening shot (it adds to them; it does not repeat the narration word for word or contradict the picture). Prefer 2–6 words, but a short punchy sentence or a two-line question is fine when it hooks harder: marketing impact beats word count. Never generic ("Must Have!", "Check This Out!", "Best Product Ever!").

**Description — create purchase desire.** One caption that starts from a real customer problem, desire or motivation, positions the product as the appealing answer, and carries its strongest actual benefit. It sounds like an authentic American creator: conversational, relatable, persuasive. It gives the viewer another reason to buy beyond the video: no feature list, no word-for-word narration. An emoji where it feels natural. End with a CTA in fresh wording (check the recent ones first). Mention a deal or promotion ONLY when verified; never invent discounts or imply one exists.

**Hashtags — relevance and discovery.** EXACTLY five. The first is currently `#TikTokShopBlackFriday` (the owner changes this when the season ends). The other four are product-specific, natural and searchable: category, benefit, target customer or shopping intent. They follow the description immediately, in ONE copy-ready block. Never promise that hashtags bring reach or sales.

**Cover — sell the main idea.** THREE genuinely different short options (different selling approaches, not rewordings). Each tells what the video is about and names a useful benefit or desirable outcome, reads easily on the profile grid, and means more than clickbait. The cover does not need to repeat the on-screen hook.

**Rules for all of it.** Brand-neutral by default (ingredient, material and category words are fine; manufacturer and brand names only when the owner asks). Nothing invented: no benefits, customer experiences, prices, offers or results that the facts and footage do not support; the claim rules of §3 apply to this copy too. No "perfect". No generic AI marketing phrases.

**Style reference (understand why it works; never copy its wording or structure onto another product):**
- Hook: "Your skincare shelf is full. Where do you even start?" — a relatable problem, phrased as the customer's own thought.
- Description: "From double cleansing to a dewy finish, this Centella bundle takes the guesswork out of putting a skincare routine together 🤍 Tap the orange cart to see if the deal is still available." — the motivation (no guesswork) leads, the product is the answer, the CTA is specific.
- Hashtags: #TikTokShopBlackFriday #Centella #KoreanSkincare #SkincareBundle #DewySkin
- Cover: "A whole routine in a box" — the core appeal of the product in five words.
