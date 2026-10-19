# TikTok Content Agent — полный handoff для Claude Code

> Прочитай этот документ ПЕРЕД изменением кода. Это контекст проекта, его проверенная история и требования владельца. **Источником истины для текущей реализации остаются реальные файлы репозитория**: этот handoff составлен по нашим обсуждениям, присланному коду и логам, а не после полного чтения файлов на Mac. Если handoff и код расходятся, сначала покажи различие, а не исправляй вслепую.

## 1. Цель и ограничения

Мы строим **локального AI-агента для создания вертикальных рекламных видео TikTok Shop** из обычных видео товара. Пользователь снимает товар самостоятельно, кладёт видео в папку; система создаёт продающий английский текст, голос и автоматически монтирует ролик, подбирая фрагменты под смысл речи.

- **Офлайн при использовании**, без платных облачных AI API для runtime агента. После установки локальных моделей и зависимостей работа должна обходиться без оплаты запросов.
- MacBook Apple Silicon M1, 16 GB RAM — учитывать скорость и ресурсы.
- TypeScript + Node.js/tsx для оркестрации, Python в `.venv` для Kokoro, FFmpeg/ffprobe для кадров, звука и рендера.
- Ollama `qwen2.5:7b` — сценарии/редактирование/часть ранжирования; `qwen2.5vl:3b` — анализ видео/кадров. Kokoro TTS — голос `af_heart`, скорость `0.9`.
- Target video 1080×1920, речь примерно **23–26 секунд** (настройка проекта targetDurationSeconds около 25; проверять конфиг).
- Агент **универсальный**, не hardcode для knee pillow или парфюма. Новые товары добавляются папкой и `product.txt`; глобальная логика общая.
- Оставлять рабочую архитектуру и уже проверенные файлы нетронутыми без необходимости. Не дублировать генератор целиком ради новых режимов.
- Пользователь общается **по-русски**, просит объяснения **очень просто, как новичку**, и предпочитает **строго по одному действию/команде за раз**, ждать лог/`done` перед следующим шагом. Не перегружать инструкциями.
- Claude Code нужен как помощник для **чтения нескольких взаимосвязанных файлов, внесения минимальных изменений непосредственно в локальный репозиторий, тестирования**. Claude Code может требовать интернет/подписку, но **runtime самого видеоагента должен остаться локальным/офлайн**.

## 2. Где проект и что с чем связано

Root на Mac: `~/Projects/tiktok-content-agent`.

Известный pipeline:

```text
products/<PRODUCT_ID>/product.txt + products/<PRODUCT_ID>/videos/*.MOV
                  │
                  ├─ src/config.ts + project.config.json (параметры, пути, модель, voice)
                  │
                  ├─ src/generate-script.ts
                  │    ├─ prompts/tiktok-examples.txt (образцы СТИЛЯ, не факты товара)
                  │    ├─ src/script-validation.ts (JSON/слова/правила)
                  │    ├─ Ollama qwen2.5:7b (создать английский сценарий)
                  │    ├─ лёгкая проверка явных опасных медицинских обещаний
                  │    ├─ src/generate-voice.py → Kokoro af_heart speed 0.9
                  │    └─ products/<id>/output/script.json + voice.wav
                  │
                  ├─ src/select-candidates.ts
                  │    └─ products/<id>/analysis/selected-candidates.json
                  │
                  ├─ src/analyze-actions.ts → Qwen Vision 3b
                  │    └─ products/<id>/analysis/<id>/actions-analysis.json
                  │
                  ├─ src/filter-product-visibility.ts [отдельная, иногда пропускается]
                  │    └─ products/<id>/analysis/<id>/visibility-validation.json
                  │
                  ├─ src/create-smart-edit-plan.ts
                  │    └─ интеллектуальный план фрагментов под речь
                  │
                  └─ src/render-smart-video.ts → FFmpeg → готовый вертикальный ролик
```

**Пути и формат данных проверяй по `src/config.ts`, `project.config.json` и исходникам**; конкретное имя JSON монтажного плана/финального mp4 в handoff не установлено. `PRODUCT_ID` влияет на разрешение всех путей. Все шаги запускаются из корня проекта.

Команды, используемые по отдельности:

```bash
PRODUCT_ID=kneepillow npx tsx src/select-candidates.ts
PRODUCT_ID=kneepillow npx tsx src/generate-script.ts
PRODUCT_ID=kneepillow npx tsx src/analyze-actions.ts
PRODUCT_ID=kneepillow npx tsx src/filter-product-visibility.ts
PRODUCT_ID=kneepillow npx tsx src/create-smart-edit-plan.ts
PRODUCT_ID=kneepillow npx tsx src/render-smart-video.ts
```

`generate-script.ts` можно запускать раньше или позже выборки кадров, но **до монтажного плана должны быть готовые `script.json` и `voice.wav`**, а также проанализированные кандидаты. Вариант workflow выше отражает применявшиеся команды, а не подтверждённую строгую dependency graph: Claude должен прочитать входные файлы каждого шага.

Другие файлы, присутствовавшие в выводе `ls src` на предыдущем этапе: `analyze-frames.ts`, `build-usable-segments.ts`, `convert.ts`, `plan-video.ts`, `render-unique-video.ts`, `render-video.ts`, `script-validation.test.ts`, а также `.bak` для монтажного плана и рендера. **Не считать все эти ветки активными**, разберись по imports/CLI/конфигу. Во время разработки появлялись экспериментальные версии `refine-actions` и правки `create-smart-edit-plan`; они могут отсутствовать в рабочем src.

## 3. Конфигурация и данные товаров

`src/config.ts` читает `project.config.json`, при наличии `PRODUCT_ID` находит `products/<id>/product.txt`, видео в `products/<id>/videos/`, размещает output/analysis относительно продукта. Известные настройки включают `config.models.vision`, `config.models.ollamaUrl`, `config.voice.voiceId`, `config.voice.speed`, `config.editing.targetDurationSeconds`, clip duration/playback speed, `config.media.scriptFile` / `voiceFile`. Сверь точную структуру.

Желаемый onboarding товара: только создать `products/<id>/product.txt`, положить исходники в `products/<id>/videos/`; не править код каждого товара.

Для **KneePillow** использован следующий `product.txt` (история: пользователь уже сохранил его на Mac):

```text
Product name: TranquilMoments Knee Pillow
Product description:
Ergonomic heart-shaped knee pillow designed to fit between thighs and calves while sleeping.
Verified product specifications:
- Manufacturer: TranquilMoments
- Heart-shaped ergonomic design
- Memory foam filling that adapts to body contours and retains its shape
- CertiPUR-US and OEKO-TEX STANDARD 100 certifications claimed by manufacturer
- Smooth, breathable ice silk cooling cover
- Removable cover with hidden zipper
- Cover can be hand washed or machine washed
- Dimensions: 11.02 x 10.62 x 7.2 inches
- One pillow per pack
- Allow 24 hours for full foam expansion after unpacking
- Designed for side and back sleepers
Manufacturer-reported benefits requiring careful claim review:
- Pressure-relieving support
- Hip, knee, and spinal alignment
- Knee pain relief
- Reduced pressure on lower back and sciatic nerve
- Post-surgery recovery use
```

В `src/generate-script.ts` есть `productClaimSources(features)`, разделяющая проверенные физические спецификации и секцию заявленных производителем benefits. **Такие заявления производителя — не разрешение заявлять лечебные эффекты**. Сертификаты тоже всего лишь заявления производителя, пока не проверены независимо. Не добавлять в сценарий неподтверждённые детали, скидки, цены, запасы, обещания бесплатной доставки и прочее.

## 4. Script generation: важнейший рабочий компонент

`src/generate-script.ts` — общий генератор на TS. **Не переписывать с нуля без согласования**, не ломать работающую генерацию новых товаров. Здесь есть:

1. `systemPrompt()` — стиль и общие ограничения;
2. `productClaimSources()` — отделение физических фактов от медицинских claims производителя;
3. `baseUserPrompt()` — product facts, длительность, JSON-схема;
4. `chatWithOllama()` — локальный `/api/chat`, `format:"json"`, `stream:false`, таймаут;
5. `parseAndValidateScript()` из `src/script-validation.ts` — структурная/словесная проверка;
6. `validateProductClaims()` — текущая лёгкая автоматическая проверка;
7. `generateValidScript()` — генерация и точечные исправления;
8. `prepareTtsNarration()` — пунктуационная подготовка речи без изменения слов, с fallback;
9. `makeScriptFile()` — JSON полей script/cover/description/hashtags;
10. `automaticProductMode()` — staging `.working.json` и `.working.wav`, реальная TTS, `ffprobe` для проверки WAV, `rename` только после успеха; `finally` очищает рабочие файлы.

Обычный JSON содержит `coverTitle`, `description`, `hashtags`, `script.hook`, `script.body`, `script.cta`, `script.fullNarration`, `script.ttsNarration`, `actualVoiceDurationSeconds` и метаданные. `fullNarration` собирается программно, Kokoro получает готовый текст.

### Последние решения владельца по валидатору — ОЧЕНЬ ВАЖНО

Было несколько неудачных итераций, когда LLM-аудитор **слишком строго** оценивал даже обычные слова и хэштеги. После этого пользователь явно потребовал:

- **Максимально лёгкая проверка**, блокирующая только **самые явные, серьёзные медицинские обещания** — излечит болезнь, уберёт боль, гарантированный медицинский результат, послеоперационное восстановление и т.п.
- **НЕ блокировать** `soft`, `comfortable`, `support`, `ergonomic`, `breathable`, обычное описание сна и назначение товара, если не обещается лечение.
- **Вообще НЕ отправлять hashtags в claims validator.** Структурная JSON-проверка количества/формата hashtags может остаться, но semantic/claims audit хэштегов отключён по прямому решению пользователя.
- Валидация не должна порождать лишние обращения к Qwen. Последний отданный `generate-script-light-claims.ts` реализовывал `validateProductClaims()` как короткий список **регулярных выражений**, **без второго вызова Ollama**. Проверяются `coverTitle`, `description`, `hook`, `body`, `cta`, **не hashtags**.
- **При трёх неудачных попытках исправить серьёзные claims ОСТАНАВЛИВАТЬСЯ** (`MAX_CLAIM_FAILURES = 3`), **не затирать** старый script/voice. Это решение пользователь специально подтвердил.
- В более строгой ранней версии Qwen автоматически отклонял `#kneepillow`, `#ergonomicdesign`, `#sleepcomfort`, `implied comfort`. Это **ложные положительные срабатывания**, не возвращать такое поведение.

**Важное ограничение**: лёгкая regex-проверка не гарантирует полного соответствия TikTok Shop или законодательства; спорные/завуалированные claims могут пройти. Не утверждай обратного и не отключай защиту при очевидных угрозах. Улучшения предлагай осторожно, без возврата к блокированию нормальной рекламы. Также systemPrompt может оставаться строже, чем runtime regex-проверка; исследовать, не мешает ли это генерации.

### Слова и Kokoro — история ошибок и предпочтения

Жёсткий required range сильно замедлял генерацию. В разные итерации были требования `64–72`, `56–80`, `61–67`, затем `64–76` слов; Qwen постоянно выдавал 120, 91, 80 и т.д. Параллельно Kokoro не попадал по секундомеру.

Измерения на KneePillow при Kokoro `af_heart`, speed `0.9`:

| Word count | WAV duration |
|---|---|
| 80 | 28.90s |
| 78 | 28.13s |
| 77 | 28.35s |
| 69 | 26.38s |
| 69 | 26.43s |

Предыдущие пять озвучек не достигли 23–26 s (самая близкая 26.38), и финальные файлы были сохранены. Ранее успешный Moroccanoil: **67 слов, 24.50 s**. Вывод: количество слов — **приближение**, длительность WAV зависит от текста/пунктуации; абсолютный критерий — фактическая озвучка, полученная через Kokoro и измеренная `ffprobe`.

Пользователь говорил «увеличь до 70», позже уточнил, что имел в виду **required range**, а не calibrated target. Последний отданный файл всё-таки установил `INITIAL_WORD_TARGET = 70`, tolerance около 2 (пользователь также менял tolerance в Cursor, поэтому проверь текущие значения). Важно отличать:

- **target word count** — ориентир для Qwen,
- **required range** — диапазон, за пределами которого отказывается принимать черновик,
- **23–26 seconds** — фактическая длительность готового WAV.

**Не заставлять модель повторять генерацию по 5–6 раз только из-за 1–3 слов.** При корректировке длительности пересчитывать target по реальному аудио и не накладывать старый фиксированный диапазон на новый target. Не менять speed 0.9 без согласования.

Последний зафиксированный успешный запуск (после облегчения валидатора):

```text
SUCCESS: 25.80s. Saved .../products/kneepillow/output/script.json
and .../products/kneepillow/output/voice.wav
```

Таким образом, **рабочая генерация и озвучка для KneePillow уже завершены успешно**. Не запускать повторно и не переписывать файлы просто ради косметики. Сохранять их.

### Примеры проблем, чтобы понимать причины

**Пример A: чрезмерные медицинские формулировки у писателя.** Генератор выдавал `Ready to say goodbye to sore knees?` или `helps keep your knees aligned for a better night's sleep`. Это рекламные обещания, которых следует избегать (особенно pain relief и медицинские outcomes). Исправлять конкретную фразу, не начинать всю генерацию заново.

**Пример B: неверные отказы AI-аудитора.** Qwen отклонял `#kneepillow`, `#ergonomicdesign`, `#sleepcomfort`, `implied comfort` и общее описание memory foam как терапевтические обещания. Итог: ненужные три REJECTED и отсутствие ролика. Исправили отключением второго LLM-claims-review и сокращением блокируемого набора до явных серьёзных claims.

**Пример C: зацикливание на количестве слов.** `Narration is too long: 73 words. Required range is 64–72 words.` или 61 вместо 64 — модель переписывает почти тот же текст, тратя минуты. Избегать сверхузких требований.

**Пример D: Ollama API HTTP 500** `prediction aborted, token repeat limit reached` во время LLM-аудита. Это техническая ошибка генерации Ollama, а не факт наличия медицинского обещания. Не смешивать ошибки сервиса и policy violation. После удаления второго LLM-аудита риск уменьшился.

**Пример E: слишком частый full regeneration audio.** Пять запусков Kokoro дали 28.90, 28.13, 28.35, 26.38, 26.43 s — без 23–26. Помогла настройка/облегчение; последний successful audio 25.80 s.

## 5. Vision & candidate pipeline

### `src/select-candidates.ts`

- Использует FFmpeg/ffprobe, определяет сцены/смены, предлагает короткие фрагменты, балансирует кандидатов между исходниками.
- Для KneePillow: 3 MOV: `IMG_1691.MOV` ~28.3 s, `IMG_1692.MOV` ~17.5 s, `IMG_1693.MOV` ~14.2 s.
- Последний запуск: `0 change markers, 1 usable scenes` для КАЖДОГО исходника; `Generated 21 options; selected 15`; сохранено `products/kneepillow/analysis/selected-candidates.json`.
- Выбранные 15 фрагментов по **3.5 s**, по 5 из каждого исходника. Пример start seconds: 1691 → 0, 8.144, 10.972, 16.625, 24.77; 1692 → 0, 2.617, 5.529, 11.352, 13.97; 1693 → 0, 2.52, 5.367, 8.214, 10.735.
- `0 change markers` означает, что базовый детектор не нашёл монтажных склеек, но это **не обязательно ошибка** (длинные непрерывные сцены). Качество и разнообразие итогового монтажа проверить визуально.

### `src/analyze-actions.ts`

- Qwen Vision `qwen2.5vl:3b` анализирует выбранные фрагменты по кадрам, описывает действие и оценивает видимость/монтажную ценность.
- Анализ 15 фрагментов в прошлом занимал ~20 мин на M1; желаемая будущая оптимизация: меньше повторных AI-вызовов, кеш, батчинг/кадры, но **не менять, пока не сделаем рабочий финальный ролик**.
- При повторном запуске для KneePillow все 15 были `Skipping completed clip ...`, то есть кеш действительно работает; завершился мгновенно, сохранил `products/kneepillow/analysis/kneepillow/actions-analysis.json`.
- Все 15 оценены `visibility: medium`, `editing: medium`; описания почти одинаковые (человек на кровати, подушка между коленями). Для одного фрагмента Qwen описывает человека, лежащего без явной подушки, но оценки всё равно средние. **Это возможное ограничение vision-модели**, не факт, что все 15 кадров визуально одинаково хороши.

### `src/filter-product-visibility.ts`

- Проверяет, виден ли продукт в нескольких sampled frames. Ранний вариант браковал **4 из 15** фрагментов, потому что требовал видимость во всех 3 точках.
- В ходе эксперимента изменяли условие на **виден не менее чем в 2 из 3** точек, что по сохранённым данным дало 14 approved, 1 rejected. Уточни, установлена ли эта правка в текущем коде, и обновляет ли кеш пересчёт автоматически.
- **На текущем этапе пользователь явно сказал `skip it next`** — пропустить повторную проверку видимости и перейти сразу к созданию smart edit plan. Поэтому **не запускать этот шаг без причины**. Возможно, create-smart-edit-plan использует прежний visibility JSON — если есть зависимость, проверить и объяснить.

### `src/create-smart-edit-plan.ts`

- Сопоставляет смысл фраз сценария с `actions-analysis.json`, выбирает и выстраивает короткие фрагменты, подбирает длительности, старается обеспечить синхронизацию с `voice.wav`. В ранее присланных реализациях есть `splitNarration`, `sentenceTimings`, `similarity`, `rankClips`, `selectClip`, использование Qwen и playback speed.
- У проекта были несколько версий/исправлений планировщика. **Открыть именно активный `src/create-smart-edit-plan.ts`**, проверить реальные входные JSON и наличие/отсутствие visibility dependency, не брать наугад `.bak` или экспериментальные v2.

### `src/render-smart-video.ts`

- Использует план и FFmpeg для финального монтажа видео под голос. Ожидаемый вертикальный выход 1080×1920, синхронизация к Kokoro, отсутствие ошибок с путями и длительностями. Детали фильтров/названия mp4 проверить в исходнике.

## 6. Текущий статус проекта — момент передачи

### Уже успешно

- Moroccanoil `products/moroccanoil`: ранее был смонтирован готовый рекламный ролик около 23.45 s, что подтверждает, что end-to-end pipeline в принципе работал. Также в одном из логов успешная генерация script+voice на **24.50 s, 67 words**. Это разные этапы/логи; не путать.
- KneePillow: script и voice созданы **успешно, 25.80 s**, сохранены.
- KneePillow: select-candidates завершился; 15 кандидатов сохранены.
- KneePillow: analyze-actions завершился, 15 клипов из кеша проанализированы, actions JSON сохранён.

### Сейчас делаем

**Следующий запланированный шаг** —

```bash
PRODUCT_ID=kneepillow npx tsx src/create-smart-edit-plan.ts
```

Пользователь попросил пропустить `filter-product-visibility.ts` на этом проходе. **В нашей переписке ещё нет лога запуска `create-smart-edit-plan.ts` после пропуска**, так что статус его запуска неизвестен. Следом (если план успешно создан) — `PRODUCT_ID=kneepillow npx tsx src/render-smart-video.ts`, затем **посмотреть и оценить получившийся mp4**. Нельзя заявлять, что KneePillow уже смонтирован.

### Ближайший приоритет после запуска

1. Прочитать реальные исходники и конфиг проекта, построить фактическую dependency graph.
2. Проверить наличие `script.json`, `voice.wav`, `selected-candidates.json`, `actions-analysis.json` и наличие старых `visibility-validation.json`.
3. Запустить/починить только `create-smart-edit-plan.ts` и затем `render-smart-video.ts` (с согласия пользователя, по одной команде). Не перезапускать 20-минутный Qwen Vision без необходимости.
4. Посмотреть видео, оценить насколько кадры действительно соответствуют фразам, нет ли повторов/скрытого товара, кривых переходов, странного crop, слишком долгих статичных сцен, потери начала/конца речи.
5. Только после стабильного render оптимизировать длительную vision-аналитику и улучшать выбор сцен.

## 7. Будущие функции — уже согласованное направление

### Script generation modes

Планируются **три независимых режима** в той же системе:

- `new` — текущая работающая генерация нового рекламного сценария для продукта. **Существующую работающую ветку НЕ менять.**
- `rewrite` — тот же продукт и рекламный смысл, но другими словами; не менять исходные факты/benefits.
- `new-angle` — тот же продукт, но существенно другой hook, selling angle и структура, **без выдумывания характеристик**.

Не создавать копии целого `generate-script.ts` для каждого режима; добавить модульно, разделяя общие зависимости/валидацию, сохраняя `new` и интерфейсы downstream. Режимы пока **планы, не считай реализованными**.

### Video modes

- `Voiceover Video` — текущий pipeline: AI script → Kokoro → action analysis → FFmpeg с голосом.
- `Music Only Video` — **будущий режим внутри ТОЙ ЖЕ архитектуры**, без второго AI-агента: AI анализирует кадры, выбирает лучшие ракурсы/фрагменты, FFmpeg монтирует **без озвучки**, пользователь добавляет музыку потом в TikTok. По возможности ритмичные смены планов, фокус на самом товаре. Пока **идея, не готовая функция**.

Общие правила: никаких платных API, никаких дубликатов архитектуры, понятная конфигурация через один режим, не ломать существующий render.

## 8. UX, стиль и рекламная логика

- Сценарии **на английском**, общение с разработчиком **на русском**.
- Стиль: натуральная устная рекомендация, продающая, не роботизированная, сильный hook, короткие фразы, чёткий CTA «tap the cart / linked below». Не начинать скрипты с `Okay` без явной просьбы.
- Примеры из `prompts/tiktok-examples.txt` задают стиль, НЕ разрешают копировать чужие характеристики/заявления.
- **Не придумывать** материалы, цену, скидку, наличие, сертификаты, эффекты, отзывы или личный опыт.
- В основном TikTok Shop контенте пользователь любит первым хэштегом `#TikTokShopBlackFriday`; это редакционное предпочтение пользователя, **не считать автоматически частью текущей реализации**. Не форсировать Black Friday для всех товаров без обсуждения, если он не указан в конфиге.
- Генерация `coverTitle`, `description` и hashtags встроена в генератор; хэштеги **не участвуют в semantic medical claims validation** по последнему решению.

## 9. Технические и процедурные правила для Claude Code

**Сначала — исследование, затем минимальный патч.**

- Прочитать `project.config.json`, `src/config.ts`, `src/generate-script.ts`, `src/script-validation.ts`, `src/generate-voice.py`, `src/select-candidates.ts`, `src/analyze-actions.ts`, `src/filter-product-visibility.ts`, `src/create-smart-edit-plan.ts`, `src/render-smart-video.ts`, `package.json` и `products/kneepillow/product.txt`.
- Проверить `git status` и сделать безопасный checkpoint/backup **до** изменения важных файлов; не удалять пользовательскую работу, `.bak`, media и generated outputs.
- Показывать коротко: **что обнаружено → что конкретно меняем → один следующий шаг**. Не перестраивать систему без согласования.
- Не требовать постоянной полной регенерации большого числа AI-запросов. Использовать готовый кеш, локальные тесты, маленькие smoke tests и проверку TypeScript.
- Учитывать, что Ollama на M1 медленная, а Vision-анализ может идти десятки минут.
- Любые исправления должны быть **универсальными**, не вставлять `if (product === "kneepillow")`.
- Важные safety invariants: не пропустить очевидное медицинское обещание; при неустранимых claims остановиться; staging сохраняет последние готовые script/audio; TTS narration не меняет слов; output JSON не ломает editor/render.
- После правок пояснять, изменялся ли wording policy, required range, target, timing check, number of attempts, или обработка ошибок.
- Не считать approval regex или AI аудитора гарантией прохождения TikTok moderation. Итоговая проверка рекламы человеком полезна.

## 10. Первое задание для Claude Code

**Сначала без редактирования кода** изучи репозиторий и текущие результаты KneePillow. Скажи по-русски простыми словами:

1. Какие файлы и outputs реально существуют, что читает `create-smart-edit-plan.ts`.
2. Может ли монтажный план выполниться **без нового запуска** `filter-product-visibility.ts`, как хочет пользователь.
3. Если может — предложи **одну команду** `PRODUCT_ID=kneepillow npx tsx src/create-smart-edit-plan.ts` и дождись лога.
4. Если не может — покажи точную блокирующую зависимость и **минимальный безопасный способ** использовать уже существующие данные, без повторного длительного анализа.

**Главное правило:** сначала завершить KneePillow end-to-end, затем улучшать проект. Не ломать успешно работающие генератор сценариев, Kokoro и кеш анализатора ради абстрактного рефакторинга.
