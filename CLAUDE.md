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

Варианты (`VARIANT`) и режимы (`SCRIPT_MODE`, `VIDEO_MODE`) описаны в §7; сканирование всего исходного материала (T0, `scan-footage.ts`) — в §5; команды ниже — основной pipeline.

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

Особенности текущих данных (на 18.10.2026):
- Разделы `product.txt` с пожеланиями к тексту (`Content requirements:`, `Script requirements:`, `Writing instructions:`, `Copy notes:`, `Writer notes:`) агентом **игнорируются** (`stripWriterNotes` в `config.ts`): ни в факты, ни в описание они не попадают; правила текста заданы в коде. Обычный раздел `Requirements:` (например, батарейки) не затрагивается.
- `products/kneepillow/product.txt` сейчас без раздела «Manufacturer-reported benefits»: медицинские заявления производителя модели не передаются.
- В `products/` появилась папка `iceteamaker` (пока только видео, игнорируется Git).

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
8. `prepareTtsNarration()` — пунктуационная подготовка речи без изменения слов и **без многоточий** (если модель их добавила, берётся исходный текст), с fallback;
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

Пользователь говорил «увеличь до 70», позже уточнил, что имел в виду **required range**, а не calibrated target. Одна из промежуточных версий файла ставила `INITIAL_WORD_TARGET = 70` (историческая справка; актуальные значения — в блоке ниже). Важно отличать:

- **target word count** — ориентир для Qwen,
- **required range** — диапазон, за пределами которого отказывается принимать черновик,
- **23–26 seconds** — фактическая длительность готового WAV.

**Не заставлять модель повторять генерацию по 5–6 раз только из-за 1–3 слов.** При корректировке длительности пересчитывать target по реальному аудио и не накладывать старый фиксированный диапазон на новый target. Не менять speed 0.9 без согласования.

**Фактические значения в `src/generate-script.ts` (сверено с кодом 18.10.2026):**

| Константа | Значение | Смысл |
|---|---|---|
| `INITIAL_WORD_TARGET` | 64 | стартовый ориентир слов для Qwen |
| `WORD_COUNT_TOLERANCE` | 8 | ширина допустимого окна вокруг target |
| `FALLBACK_WORD_TOLERANCE` | 14 | запасной допуск, если все строгие попытки не попали |
| `MAX_GENERATION_ATTEMPTS` | 6 | попыток написания сценария за один раунд |
| `MAX_VOICE_ATTEMPTS` | 5 | раундов озвучки с пересчётом target по реальному WAV |
| `MAX_CLAIM_FAILURES` | 3 | отказов по claims до остановки |

Claims-проверка — только regex, без второго вызова Qwen. Но на каждый раунд озвучки идёт 1 вызов Qwen для пунктуации TTS (`prepareTtsNarration`); при изменении слов используется исходный текст.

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
- В коде установлено условие **виден не менее чем в 2 из 3** точек (`>= 2`). Кеш считается готовым, если у записи 3 проверки для того же источника, старта и длительности.
- Шаг необязателен: планировщик работает и без `visibility-validation.json`. **Не запускать его без причины** (45 вызовов Vision для 15 клипов). Если файл уже есть, планировщик его использует (см. ниже).

### `src/create-smart-edit-plan.ts`

- Сопоставляет смысл фраз сценария с `actions-analysis.json`, выбирает и выстраивает короткие фрагменты, подбирает длительности, старается обеспечить синхронизацию с `voice.wav`. В ранее присланных реализациях есть `splitNarration`, `sentenceTimings`, `similarity`, `rankClips`, `selectClip`, использование Qwen и playback speed.
- Активный файл — `src/create-smart-edit-plan.ts` (`.bak` — старые копии, не использовать). Читает `actions-analysis.json`, `script.json`, `voice.wav` и, если есть, `visibility-validation.json`; пишет `smart-edit-plan.json`.
- **Идентичность клипов:** внутри планировщика ранжирование и выбор идут по внутреннему `uid`; исходные `id` и JSON-файлы не меняются. У Moroccanoil в `actions-analysis.json` устаревшие `id` (повтор `11`) — данные не исправлены, планировщик с этим справляется.
- **Visibility** сопоставляется по `источник|старт|длительность`, не по `id`. Дубликаты ключей — ошибка. Клипы без записи или отклонённые исключаются с явным предупреждением. Нет файла — используются базовые проверки анализа.
- **Фильтры:** клипы с `editingValue: low` отбрасываются; клипы с `productVisibility: low` — тоже, если остальных хватает на всю длину голоса (иначе возвращаются с предупреждением).
- **Разнообразие источников:** мягкие бонусы/штрафы (`NEW_SOURCE_BONUS`, `SOURCE_STREAK_PENALTY`, `SOURCE_REPEAT_PENALTY*` в начале файла); принудительного чередования нет.
- **Момент кадра:** берётся из центра кандидата (`centeredStart`); это временное правило, позже — самый интересный момент действия.
- **Перед записью плана:** проверяется, что кадры внутри исходного видео и не пересекаются.
- План читается и пишется по `config.media.planFile` (с `VARIANT` — в папке варианта).
- **`VIDEO_MODE=music-only`:** без `script.json`, `voice.wav` и Ollama; оценка клипа только по полям Vision (`musicQuality`), порядок «начало → демонстрация → финал» (`storyBonus`), кадры ~1.6 с, `audioFile: null`. Подробнее — §7.
- **Длины кадров** считает `src/shot-durations.ts` (`planShotDurations`): каждый кадр ограничен длиной своего клипа, короткий клип не сокращает весь ролик; при одинаковых клипах результат совпадает с прежним алгоритмом (закреплено эталоном из 600 случаев). `selectClip` не отдаёт длинный клип короткому кадру, если потом для длинного кадра не останется клипа.
- **Смысл фразы (голосовой режим):** `src/clip-matching.ts` — намерение фразы (`sentenceIntent`), надёжность описания Vision (`descriptionConfidence`: none/low/ok) и осторожная поправка `intentBonus` (до +1.5 за совпадение, до −0.75 за несовпадение только при явном требовании фразы; непригодное описание получает штраф 3 и никогда не бонус; название товара в описании не считается признаком бренда). Работает через параметр `extraScore` функции `selectClip`; `music-only` не затронут.
- **Диагностика:** `PRODUCT_ID=<id> [VARIANT=<имя>] npx tsx src/match-report.ts` — только чтение, без AI: для каждого кадра готового плана показывает, подходит ли клип к фразе, и какого материала не хватает.
- Известное ограничение: Vision описывает клипы очень похоже, поэтому подбор кадра под смысл фразы слабый.

### `src/render-smart-video.ts`

- Читает только `smart-edit-plan.json` (ID клипов не использует), монтирует FFmpeg под `voice.wav`, выход 1080×1920 H.264/AAC. Имя файла — `products/<id>/output/<id>_NNN.mp4` с автоматическим увеличением номера; старые файлы не перезаписываются.


### Сканирование всего материала (T0): `scan-footage.ts`

**Зачем.** `select-candidates.ts` берёт 15 окон равномерно по файлам: у iceteamaker это было около 40% материала, и он пропустил момент «добавляют чай» (файл `copy_…`). T0 гарантирует, что **каждая секунда исходного видео принадлежит какому-то окну**, и расставляет окна по порядку обработки.

**Запуск** (без AI; около 5 с на 2 минуты видео):

```bash
PRODUCT_ID=iceteamaker npx tsx src/scan-footage.ts                  # использует кеш
PRODUCT_ID=iceteamaker npx tsx src/scan-footage.ts --force          # пересчитать всё
PRODUCT_ID=iceteamaker npx tsx src/scan-footage.ts --decoder=software   # или hardware / auto; также SCAN_DECODER
```

**Модули.** `src/footage-scan.ts` — чистые функции (окна, движение, приоритет); `src/footage-sampler.ts` — чтение кадров через FFmpeg; `src/scan-footage.ts` — команда, кеш, запись файлов. Тесты: `footage-scan.test.ts` (в том числе на реальных сигналах iceteamaker, `src/fixtures/footage-scan-iceteamaker.json`), `footage-sampler.test.ts` (искусственные видео), `scan-footage.test.ts`.

**Выходные файлы** — в общей папке анализа товара (`products/<id>/analysis/`), новые; существующие файлы анализа (`candidate-clips.json`, `selected-candidates.json`, `actions-analysis.json`, планы) **не трогаются**:
- `footage-scan.json` (`format: "footage-scan/1"`): `fps` (2), `frame` (90×160), `sources{<путь из конфига>: {fingerprint, durationSeconds, decoder, fallbackReason?, samples[{t, luma, motion, sharp, appearance[112]}]}}` — сигналы каждого кадра; служит кешем.
- `moments.json` (`format: "moments/1"`): `windowSeconds` (3), `quiet{fraction: 0.35, every: 4}`, `sources[{sourceVideo, durationSeconds, windows, decoder, error?}]` и `moments[{id, sourceVideo, startSeconds, durationSeconds, usable, peakSeconds, motionMean, motionMax, score, quiet, priority}]`. Поля `id`, `sourceVideo`, `startSeconds`, `durationSeconds` имеют ту же форму, что у кандидатов.

**Правила.**
- **Покрытие 100%:** каждый источник делится на `ceil(длительность/3)` равных окон без пропусков, перекрытий и крошечного остатка (до 3 с). Сканер проверяет, что сумма окон равна длительности. Источник короче 1 с даёт одно окно с `usable: false`.
- **Движение только упорядочивает** (`priority`, перестановка 1..N) и отмечает секунду пика (`peakSeconds`); **ни одно окно не отбрасывается**. Оценка окна = среднее относительного движения (движение минус локальная медиана ±3 с, убирает дрейф камеры) + половина максимума.
- **Тихие окна сохраняются:** нижние 35% по оценке помечены `quiet`; каждое 4-е место в порядке отдано тихому окну, картинка которого сильнее всего отличается от уже стоящих.
- **Границы окон не подгоняются под движение:** проверка на размеченном эталоне показала, что это не помогает.

**Декодирование.** Сначала аппаратный VideoToolbox, программное декодирование — запасной путь: при ошибке FFmpeg, неверном числе кадров (допуск 10%, не меньше 2), обрыве данных или отсутствии ускорителя. Причина отката пишется в `fallbackReason`. Параллельно до 4 файлов при аппаратном декодере, 1 при программном. На M1 116 с материала: 5 с (аппаратное), 15 с (программное); память меньше 100 МБ (кадры обрабатываются потоком по одному).

**Кеш и безопасность.** Кеш по отпечатку файла (размер и время изменения) и параметрам выборки; повторный запуск без изменений **ничего не переписывает** (байты и время изменения прежние). Источники пишутся в порядке конфигурации, поэтому результат детерминирован (`--force` даёт те же байты). Запись атомарная (временный файл, fsync, переименование); прогресс сохраняется после каждого источника, прерванный запуск продолжается с места остановки и убирает оставшиеся временные файлы. Повреждённый `footage-scan.json` откладывается как `.corrupt-<время>`; чужой файл с тем же именем не перезаписывается (ошибка). Ошибка в одном видео не останавливает остальные (код завершения 1); такой источник не кешируется, а его временная шкала всё равно покрыта окнами, если длительность известна. Результат не зависит от `SCRIPT_MODE`, `VIDEO_MODE` и `VARIANT`.

**Чего T0 пока НЕ делает.** Не распознаёт действия и не вызывает AI (ни Qwen, ни Vision). Не меняет `select-candidates`, `analyze-actions`, планировщик и рендер, существующие режимы и варианты. `moments.json` пока никто не читает: польза появится на следующем этапе (T1).

**Как впишется в процесс «сценарий → видео» (планируется, не реализовано).** Сценарий и голос (как сейчас) → визуальные требования из фраз → дешёвые признаки Vision по окнам из `moments.json` в порядке `priority` (в рамках бюджета, с квотой для тихих окон, отдельным файлом и кешем, не в `actions-analysis.json`) → подбор моментов под требования (кадр рядом с `peakSeconds`) плюс пул полезных моментов вне сценария → план (слой `clip-matching.ts` и длины `shot-durations.ts` сохраняются) → рендер. `SCRIPT_MODE`, `VIDEO_MODE`, `VARIANT` те же; `music-only` берёт тот же пул без требований.

**Что известно про Vision-признаки (микробенчмарки на iceteamaker, 16 окон).** Один кадр ≈ 15 с, время растёт почти линейно с числом кадров (2 кадра ≈ 27 с, 4 ≈ 52 с); больше кадров точность не повышает. Достаточно надёжны: `loose_tea_or_spoon_visible` (0 ложных), `liquid_being_poured` (ложных нет, но возможны пропуски). Ненадёжны: `tea_bags_visible` (ложные срабатывания на льде и белой корзинке) — только с подтверждением; `button_pressed` и общее поле «действие» не использовать (модель почти всегда отвечает «нажатие кнопки»). Остальные ограничения: окна по 3 с режут часть действий (около половины важных); эталон размечен вручную для одного товара.

## 6. Текущий статус проекта — момент передачи

### Уже успешно

- Moroccanoil `products/moroccanoil`: ранее был смонтирован готовый рекламный ролик около 23.45 s, что подтверждает, что end-to-end pipeline в принципе работал. Также в одном из логов успешная генерация script+voice на **24.50 s, 67 words**. Это разные этапы/логи; не путать.
- KneePillow: script и voice созданы **успешно, 25.80 s**, сохранены.
- KneePillow: select-candidates завершился; 15 кандидатов сохранены.
- KneePillow: analyze-actions завершился, 15 клипов из кеша проанализированы, actions JSON сохранён.

### Текущий статус (19.10.2026)

- KneePillow: весь pipeline пройден, ролик `products/kneepillow/output/kneepillow_001.mp4` (1080×1920, 25.80 s).
- Moroccanoil: основной ролик `final.mp4`, перемонтированные `moroccanoil_001.mp4` и `moroccanoil_002.mp4` (принят визуально), варианты в `output/variants/`: `music-001` (без звука), `rewrite-001`, `angle-001` (каждый с готовым видео). В Git лежат только `script.json` и `smart-edit-plan.json` вариантов `rewrite-001` и `angle-001` и план `music-001`.
- Реализованы все режимы из §7: `new`, `rewrite`, `new-angle`, `voiceover`, `music-only`; `VARIANT`, `SCRIPT_MODE`, `VIDEO_MODE`.
- Git: локальный репозиторий без remote, рабочее дерево чистое; медиа, WAV/MP4 и `.venv` в `.gitignore`. История коммитов: `git log --oneline`.
- Тесты: 187 из 187 проходят (`npm test`), `npx tsc --noEmit` чистый.
- Не запускать повторно без причины: генерацию сценария/голоса и Vision-анализ (длительные, результаты готовы).
- Третий товар `iceteamaker` (HomeCraft Iced Tea & Coffee Maker, 8 видео, 116 с): готовы сценарий и голос, анализ Vision 15 окон, план и ролик (`iceteamaker_001.mp4`, перенесён автором на Рабочий стол). Данные товара не в Git (только код и тесты).
- T0 (сканирование всего материала) реализован: `footage-scan.ts`, `footage-sampler.ts`, `scan-footage.ts` (подробности — §5). Для iceteamaker: 43 окна, покрытие 100%, 5 с, кеш работает. Планировщик и анализ его ещё не используют.
- Строка «назови товар» проверена на реальных генерациях (`angle-002`, `angle-003`): товар называется (в призыве читается полное название); необоснованные превосходные слова добавлены в запрос и в предупреждения (`findUnsupportedPraise`), без блокировки.

## 7. Режимы работы (реализовано)

### Переменные окружения (читает `src/config.ts`)

| Переменная | Значения | Назначение |
|---|---|---|
| `PRODUCT_ID` | имя папки в `products/` | выбирает товар |
| `VARIANT` | `[a-zA-Z0-9_-]+` | отдельная папка результата: `products/<id>/output/variants/<VARIANT>/` |
| `SCRIPT_MODE` | `new` (по умолчанию), `rewrite`, `new-angle` | как писать сценарий |
| `VIDEO_MODE` | `voiceover` (по умолчанию), `music-only` | с голосом или без |

Правила:
- **Пути определяет только `VARIANT`.** Режим пути не выбирает.
- `SCRIPT_MODE` не `new` и `VIDEO_MODE=music-only` **требуют `VARIANT`**, иначе ошибка: так нельзя затереть основной сценарий, голос или план. `VARIANT` без `PRODUCT_ID` — тоже ошибка.
- В папку варианта пишутся: `script.json`, `voice.wav`, `smart-edit-plan.json`, `<PRODUCT_ID>_NNN.mp4`. Общие входы (`selected-candidates.json`, `actions-analysis.json`, `visibility-validation.json`) остаются в папке анализа продукта.
- `config.media.planFile` — единый путь к плану; планировщик и рендер используют его.
- `generate-script.ts` не перезаписывает существующий вариант (нужно новое имя `VARIANT`).
- Без `VARIANT` и без режимов всё работает как раньше (регрессия проверена: план Moroccanoil идентичен).

### Режимы сценария (`src/generate-script.ts`, запросы — `src/script-prompts.ts`)

Общий цикл для всех режимов: попытки написания, regex-проверка claims, Kokoro, окно 23–26 с, временные `.working`-файлы. Различается только блок задания в запросе.

- **`new`** — прежняя генерация. Её запрос зафиксирован golden-тестом (`src/script-prompts.golden.json`): менять только осознанно, вместе с обновлением эталона и показом разницы.
- **`rewrite`** — перепись основного `script.json` другими словами, те же факты. Стартовая цель по словам берётся из исходника. В `script.json` пишутся `mode`, `sourceScript`, `similarityToSource` (предупреждение при > 0.6, без отказа).
- **`new-angle`** — другой hook и структура. Стиль hook'а выбирается ротацией (`hookStyleFor`, 5 стилей, по числу существующих сценариев); в запрос попадают hook'и и CTA прежних сценариев (до 4). Пишутся `mode`, `hookStyle`, `earlierScripts`, `similarityToSource` (предупреждение при > 0.4).
- **Во всех режимах:** запрос просит естественно назвать товар один-два раза; `mentionsProduct()` только предупреждает в логе (бренд, длинное слово названия 7+ букв или два слова подряд; одно короткое слово не считается). Подготовка TTS не вставляет многоточия.

### Режимы видео

- **`voiceover`** — pipeline: сценарий → Kokoro → план по смыслу фраз (1 вызов Qwen) → рендер с голосом.
- **`music-only`** (`VIDEO_MODE=music-only`) — без `script.json`, `voice.wav`, Kokoro и **без Ollama**. Длина = `editing.targetDurationSeconds`, кадры ~1.6 с. Клипы оцениваются только по полям анализа Vision и расставляются как «начало → демонстрация → финал» (`storyBonus`). В плане `audioFile: null`, `mode: "music-only"`; рендер ставит `-an` (видео без звука, музыку добавляют в TikTok). Выразительность ограничена тем, что Vision описывает клипы почти одинаково.

### Команды запуска (одна команда за раз; после каждого видео давать `open`, см. §9)

```bash
# основной pipeline
PRODUCT_ID=moroccanoil npx tsx src/generate-script.ts            # Qwen + Kokoro, минуты; перезаписывает основной сценарий
PRODUCT_ID=moroccanoil npx tsx src/create-smart-edit-plan.ts     # 1 вызов Qwen, ~1 мин
PRODUCT_ID=moroccanoil npx tsx src/render-smart-video.ts         # только FFmpeg

# перепись или новый угол в отдельной папке варианта
PRODUCT_ID=moroccanoil VARIANT=rewrite-001 SCRIPT_MODE=rewrite   npx tsx src/generate-script.ts
PRODUCT_ID=moroccanoil VARIANT=angle-001   SCRIPT_MODE=new-angle npx tsx src/generate-script.ts
PRODUCT_ID=moroccanoil VARIANT=rewrite-001 npx tsx src/create-smart-edit-plan.ts
PRODUCT_ID=moroccanoil VARIANT=rewrite-001 npx tsx src/render-smart-video.ts

# видео без озвучки (без Qwen и Kokoro)
PRODUCT_ID=moroccanoil VARIANT=music-001 VIDEO_MODE=music-only npx tsx src/create-smart-edit-plan.ts
PRODUCT_ID=moroccanoil VARIANT=music-001 npx tsx src/render-smart-video.ts

# сканирование всего материала товара (без AI, не зависит от режимов; подробности в §5)
PRODUCT_ID=iceteamaker npx tsx src/scan-footage.ts
PRODUCT_ID=iceteamaker npx tsx src/scan-footage.ts --force

# диагностика: как кадры готового плана подходят к фразам (чтение, без AI)
PRODUCT_ID=iceteamaker [VARIANT=<имя>] npx tsx src/match-report.ts

# проверки (без AI)
npm test                         # компилирует и запускает все тесты из dist/ (то же, что ниже)
npx tsc --noEmit
npx tsx --test src/*.test.ts
```

Общие правила: никаких платных API, никаких дубликатов архитектуры, не ломать существующий render.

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
- Процесс: перед правкой кода показать план и дождаться подтверждения; затем `tsc --noEmit`, `git diff`, и только после проверки результата — отдельный коммит по слову пользователя.
- Не запускать Qwen, Kokoro, Vision и рендер без явного разрешения; одна команда за раз.
- **После каждого рендера всегда давать точную macOS-команду `open <полный путь к MP4>`**: путь брать из лога рендера (с `PRODUCT_ID` и `VARIANT`), имя файла не угадывать.
- Не перезаписывать готовые файлы: новые результаты — в новый `VARIANT`. Перед записью проверять, что цель не существует.

## 10. Очередь задач

Сделано: аудит, git-checkpoint, исправление фильтра видимости, `uid`/ключи/разнообразие/центральное смещение в планировщике, тесты, модель и URL из конфига, `VARIANT` и режимы (`rewrite`, `new-angle`, `music-only`), запрет многоточий в TTS, просьба назвать товар и предупреждения о необоснованных превосходных, очистка `product.txt` от служебных разделов, `npm test` для всех тестов, длины кадров по длине клипа (`shot-durations.ts`), диагностика и осторожный выбор по смыслу фразы (`clip-matching.ts`, `match-report.ts`), третий товар `iceteamaker`, **T0: сканирование всего материала** (T0-a окна и приоритет, T0-b чтение кадров с VideoToolbox, T0-c команда и кеш, T0-d документация).

Осталось (каждая задача — отдельным шагом, с планом до правки и подтверждением):

1. **T1:** дешёвые признаки Vision по окнам из `moments.json` (1 кадр на окно, ≈15 с; булевы признаки; «кнопке» и общему полю действия не доверять; «чайные пакетики» только с подтверждением), по порядку `priority` в рамках бюджета и с квотой для тихих окон, отдельный файл и кеш (не `actions-analysis.json`).
2. Визуальные требования из сценария и планировщик на моментах (переключатель; прежний конвейер остаётся по умолчанию); кадр рядом с `peakSeconds` вместо центра.
3. Точные тайминги фраз из Kokoro вместо оценки по числу слов.
4. «Резервирование» дефицитных клипов за фразами, которым они нужны (общие фразы не должны занимать единственные подходящие клипы).
5. Меньше вызовов Ollama: необязательная подготовка пунктуации TTS, проверка видимости, кеш скорости речи.
6. Решение владельца: хранить ли в Git данные `iceteamaker` (сейчас не отслеживаются; нужно также повторно проанализировать клип с шаблонным описанием Vision).

**Главное правило:** не ломать успешно работающие генератор сценариев, Kokoro и кеш анализатора ради абстрактного рефакторинга.
