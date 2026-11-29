# مرجع متغیرهای محیطی و تنظیمات جدید (از نسخهٔ 0.40.15 تا 0.40.34)

این سند فهرست دقیق چیزهایی است که از نسخهٔ 0.40.15 به بعد (پلن زمانی، صدای کلیپ، کلیپ‌ساز، نمونه‌ها، Higgsfield، همزمانی Remotion) اضافه یا مهم شده‌اند. هر ردیف مقدار پیش‌فرض، اجباری یا اختیاری بودن و جایی را که در کد خوانده می‌شود (`فایل:خط`) دارد. شمارهٔ خط‌ها مربوط به نسخهٔ 0.40.34 است. هیچ مقدار محرمانه‌ای در این سند نیست؛ کلیدها را فقط در Coolify بنویسید.

## خلاصه: چه چیزی را حتماً باید بگذارید

- **اجباری برای بالا آمدن اپ:** فقط `OPENROUTER_KEY` (`docker-compose.yml:58`، با `:?` یعنی بدون آن استقرار شروع نمی‌شود). همین کلید مدل‌های چت، پیش‌نویس استوری‌بورد، تصویر هوش مصنوعی و صدای پولی کلیپ را پوشش می‌دهد.
- **خودکار (Coolify می‌سازد):** `SERVICE_HEX_64_REMOTION`. توکن مشترک بین `api` و `remotion` است و باید دست‌کم ۳۲ نویسه باشد.
- **اختیاری، با پیش‌فرض امن:** همهٔ بقیه. اگر هیچ‌کدام را نگذارید، کلیپ‌ساز با صدای رایگان Edge و تصویر داخلی کار می‌کند، فقط هزینه‌بر‌ترین قابلیت‌ها (Pexels، Higgsfield، پلن زمانی Claude) خاموش می‌مانند.
- **هیچ متغیر محیطی تازه‌ای برای صدای OpenRouter، پیش‌نویس هوش مصنوعی، نمونه‌ها، صدای خود کاربر یا تصویر صحنه لازم نیست.** اینها با فایل `config/librechat.saas.yaml` (بخش `clipTools`) تنظیم می‌شوند و از همان `OPENROUTER_KEY` استفاده می‌کنند.

## ۱. متغیرهای محیطی سرویس `api`

| متغیر | پیش‌فرض | اجباری؟ | کجا خوانده می‌شود |
|---|---|---|---|
| `OPENROUTER_KEY` | بدون مقدار | **اجباری** | `docker-compose.yml:58`؛ `config/librechat.saas.yaml:976` (endpoint `OpenRouter`)، `:1049` (`OpenRouterPrivate`)؛ پیش‌فرض `serviceStatus.openRouterApiKey` در `packages/data-provider/src/config.ts:3889` |
| `REMOTION_SERVICE_URL` | `http://remotion:3200` (در compose ثابت است) | لازم ولی خودکار | `docker-compose.yml:92`؛ خوانده می‌شود در `packages/api/src/clip/config.ts:46`؛ هشدار تشخیصی در `packages/api/src/clip/probe.ts:77-80`. باید با `http://` یا `https://` شروع شود، وگرنه ابزار کلیپ خاموش است |
| `REMOTION_SERVICE_TOKEN` | `${SERVICE_HEX_64_REMOTION}` | لازم ولی خودکار | `docker-compose.yml:93`؛ `packages/api/src/clip/config.ts:47`؛ کمتر از ۳۲ نویسه یعنی ابزار کلیپ خاموش (`config.ts:48`، `probe.ts:82`). باید با توکن سرویس `remotion` یکی باشد، وگرنه کد 401 می‌دهد (`probe.ts:96`) |
| `PEXELS_API_KEY` | خالی | اختیاری | `docker-compose.yml:95`؛ `packages/api/src/clip/images.ts:432`. خالی یعنی عکس‌های استوک خاموش |
| `UNSPLASH_ACCESS_KEY` | خالی | اختیاری | `docker-compose.yml`؛ `packages/api/src/clip/stock.ts`. فقط Access Key لازم است (Secret Key و Application ID استفاده نمیشوند) و فقط از محیط خوانده میشود. خالی یعنی Unsplash خاموش |
| `PIXABAY_API_KEY` | خالی | اختیاری | `docker-compose.yml`؛ `packages/api/src/clip/stock.ts`. خالی یعنی Pixabay خاموش |
| `HIGGSFIELD_API_KEY_ID` | خالی | اختیاری | `docker-compose.yml:137`؛ از طریق `config/librechat.saas.yaml:515` (`mediaGeneration.higgsfield.apiKeyId`) |
| `HIGGSFIELD_API_KEY_SECRET` | خالی | اختیاری | `docker-compose.yml:138`؛ `config/librechat.saas.yaml:516`. هر دو کلید باید با هم باشند؛ بدون آن، مسیر API هیگزفیلد خاموش است (`packages/data-provider/src/types/status.ts:102`) |
| `HIGGSFIELD_SHARED_OWNER_EMAIL` | خالی | اختیاری | `docker-compose.yml:139`؛ `config/librechat.saas.yaml:261` (`sharedOAuth.ownerEmail`). فقط جایگزین است؛ انتخاب پنل ادمین (وضعیت سرویس‌ها ← Higgsfield) مقدم است (`packages/api/src/admin/higgsfield.ts:25`) |
| `CLAUDE_TIME_KEY` | خالی | اختیاری (برای پلن زمانی لازم) | `docker-compose.yml:63`؛ `config/librechat.saas.yaml:1010` (endpoint `ClaudeTime`) |
| `CLAUDE_TIME_BASE_URL` | خالی | اختیاری (برای پلن زمانی لازم) | `docker-compose.yml:64`؛ `config/librechat.saas.yaml:1011`. آدرس میزبان SDK بدون `/v1`. این آدرس را در متن‌های کاربر یا CHANGELOG ننویسید |

### محدودکننده‌های نرخ جادوگر کلیپ (اختیاری، در Coolify به `api` اضافه کنید)

اینها در `docker-compose.yml` نیستند و فقط در صورت افزودن دستی در محیط `api` اثر دارند. خوانده می‌شوند در `api/server/middleware/limiters/clipWizardLimiters.js:4-14`. «پنجره» به دقیقه و «سقف» برای هر کاربر در هر پنجره است.

| متغیر | پیش‌فرض | کاربرد |
|---|---|---|
| `CLIP_WIZARD_WINDOW` / `CLIP_WIZARD_MAX` | ۱ / ۶۰ | همهٔ فراخوانی‌های جادوگر |
| `CLIP_WIZARD_SAMPLE_WINDOW` / `CLIP_WIZARD_SAMPLE_MAX` | ۱۰ / ۱۰ | نمونهٔ صدا (هر بار که نمونه نباشد، به ارائه‌دهندهٔ پولی می‌رود) |
| `CLIP_WIZARD_PREVIEW_WINDOW` / `CLIP_WIZARD_PREVIEW_MAX` | ۱۰ / ۲۰ | پیش‌نمایش کلیدفریم |
| `CLIP_WIZARD_STYLE_WINDOW` / `CLIP_WIZARD_STYLE_MAX` | ۱۰ / ۶۰ | تصویر نمونهٔ سبک |
| `CLIP_WIZARD_LLM_WINDOW` / `CLIP_WIZARD_LLM_MAX` | ۱۰ / ۲۰ | پیش‌نویس و ویرایش با هوش مصنوعی |

## ۲. متغیرهای سرویس `remotion` (کارگر رندر)

این‌ها از compose به کانتینر می‌رسند یا پیش‌فرض داخل کد دارند. همهٔ عددها در `deploy/remotion/src/server.mjs` با `intEnv(نام، پیش‌فرض، کمینه، بیشینه)` خوانده و به بازه محدود می‌شوند.

| متغیر | پیش‌فرض مؤثر | بازه | اجباری؟ | کجا |
|---|---|---|---|---|
| `REMOTION_SERVICE_TOKEN` | `${SERVICE_HEX_64_REMOTION}` | دست‌کم ۳۲ نویسه | لازم ولی خودکار | `docker-compose.yml:298`؛ `server.mjs:31`؛ بدون آن سرویس بالا نمی‌آید (`server.mjs:1219`) |
| `REMOTION_MAX_CONCURRENT` | **۲** در compose (`${REMOTION_MAX_CONCURRENT:-2}`). پیش‌فرض خود کد و Dockerfile ۱ است | ۱ تا ۴ | اختیاری | `docker-compose.yml:299`؛ `server.mjs:51`؛ `deploy/remotion/Dockerfile:37` |
| `REMOTION_RENDER_CONCURRENCY` | خالی = `min(8، (CPU − 1) ÷ REMOTION_MAX_CONCURRENT)` (دست‌کم ۱) | ۱ تا ۱۶ | اختیاری | `docker-compose.yml:301`؛ `server.mjs:52-58` |
| `REMOTION_JOB_TIMEOUT_MAX_MS` | ۱٬۸۰۰٬۰۰۰ (۳۰ دقیقه) | ۶۰٬۰۰۰ تا ۳٬۶۰۰٬۰۰۰ | اختیاری | `docker-compose.yml:302`؛ `server.mjs:62` |
| `REMOTION_JOB_TIMEOUT_MS` | ۶۰۰٬۰۰۰ | ۳۰٬۰۰۰ تا ۳٬۶۰۰٬۰۰۰ | اختیاری، در compose نیست | `server.mjs:61` |
| `REMOTION_MAX_DURATION_SEC` | ۳۰۰ (سقف سخت) | ۵ تا ۳۰۰ | اختیاری، در compose نیست | `server.mjs:63`؛ سقف سخت در `deploy/remotion/src/storyboard.mjs:9` |
| `REMOTION_CRF` | ۲۳ | ۱۸ تا ۳۵ | اختیاری، در compose نیست | `server.mjs:64` |
| `REMOTION_MAX_QUEUE` | ۱۰ | ۱ تا ۴۰ | اختیاری، در compose نیست | `server.mjs:65` |
| `REMOTION_RESULT_TTL_MS` | ۱٬۸۰۰٬۰۰۰ (۳۰ دقیقه) | ۶۰٬۰۰۰ تا ۲۱٬۶۰۰٬۰۰۰ | اختیاری، در compose نیست | `server.mjs:67` |
| `REMOTION_BODY_LIMIT_MB` | ۸۰ | ۵ تا ۲۰۰ | اختیاری، در compose نیست | `server.mjs:68` |
| `REMOTION_STILLS_TIMEOUT_MS` | ۱۵۰٬۰۰۰ | ۵٬۰۰۰ تا ۶۰۰٬۰۰۰ | اختیاری، در compose نیست | `server.mjs:70` |
| `REMOTION_GL` | `angle` | | داخل ایمیج | `server.mjs:361`، `:649`؛ `Dockerfile:38` |
| `REMOTION_BROWSER_EXECUTABLE` | `/usr/bin/chromium` | | داخل ایمیج | `server.mjs:362`، `:781`، `:1202`؛ `Dockerfile:41` |
| `REMOTION_TTS_PYTHON` | `python3` | | داخل ایمیج | `deploy/remotion/src/tts.mjs:18`؛ `server.mjs:1203`؛ `Dockerfile:39` |
| `REMOTION_FFPROBE` | بدون مقدار | | اختیاری | `deploy/remotion/src/tts.mjs:75` |
| `PORT` | ۳۲۰۰ | | داخل ایمیج | `server.mjs:30`؛ `Dockerfile:36` |

### متغیرهای compose برای منابع کانتینر `remotion`

| متغیر | پیش‌فرض | اجباری؟ | کجا |
|---|---|---|---|
| `REMOTION_CPUS` | ۶ | اختیاری | `docker-compose.yml:316` |
| `REMOTION_MEMORY` | `8g` | اختیاری | `docker-compose.yml:317` |

### همزمانی رندر: چه عددی بگذارم؟

- در 0.40.34 پیش‌فرض compose دو کار همزمان است (`REMOTION_MAX_CONCURRENT=2`). **فایل قدیمی `.env.coolify.example` مقدار ۱ را نشان می‌داد و اگر آن را در Coolify وارد کرده‌اید، همان ۱ اثر می‌کند.** برای دو کار همزمان، مقدار را ۲ بگذارید یا متغیر را پاک کنید.
- فرمول CPU: `REMOTION_CPUS` را برابر `۱ + REMOTION_MAX_CONCURRENT × نخ‌های هر کار` بگیرید. با ۶ CPU و ۲ کار همزمان، هر کار ۲ نخ می‌گیرد (`floor((6−1)÷2)`). `REMOTION_RENDER_CONCURRENCY` را خالی بگذارید تا خودکار حساب شود.
- حافظه: یک کلیپ ۶۰ ثانیه‌ای ۷۲۰p حدود ۲ تا ۳ گیگابایت می‌خواهد؛ برای دو کار همزمان `REMOTION_MEMORY=8g` کم‌حاشیه است. اگر کارگر با OOM کشته شد، `REMOTION_RENDER_CONCURRENCY` یا `REMOTION_MAX_CONCURRENT` را کم کنید (پیام تشخیصی `probe.ts:116`).
- تنظیم سمت `api` که با آن هماهنگ است: `clipTools.maxConcurrent` (پایین). مقدار پیش‌فرض کد ۱ و در YAML ما ۲ است؛ با `REMOTION_MAX_CONCURRENT` یکی نگه دارید.

## ۳. تنظیمات YAML: بخش `clipTools`

فایل: `config/librechat.saas.yaml:581` به بعد. طرح (schema) و پیش‌فرض‌ها: `packages/data-provider/src/clip.ts:61-112` و `packages/data-provider/src/clipWizard.ts:29-96`. خواندن: `packages/api/src/clip/config.ts:8-10` (`getClipConfig`، مقدار نامعتبر به پیش‌فرض برمی‌گردد). همهٔ این‌ها اختیاری‌اند؛ ستون «در YAML ما» مقداری است که الان در `librechat.saas.yaml` هست.

| کلید | پیش‌فرض کد | در YAML ما | توضیح |
|---|---|---|---|
| `clip` | `true` | `true` | ابزار کلیپ (نیاز به `REMOTION_SERVICE_URL/TOKEN` معتبر) |
| `maxDurationSec` | ۹۰ (۵ تا ۳۰۰) | ۲۴۰ | بیشترین طول کلیپ؛ سقف سخت ۳۰۰ |
| `height` | ۷۲۰ (۳۶۰ تا ۱۰۸۰) | ۷۲۰ | |
| `maxScenes` | ۲۰ (۱ تا ۳۰) | ۳۰ | |
| `maxJobsPerUser` | ۱ (۱ تا ۵) | ۳ | کار نیمه‌تمام هر کاربر (`packages/api/src/clip/start.ts:189`) |
| `renderTimeoutSec` | ۶۰۰ (۶۰ تا ۱۸۰۰) | ۱۲۰۰ | باید از `renderSecPerClipSec × طول` بزرگ‌تر باشد |
| `renderSecPerClipSec` | ۲ (۰٫۱ تا ۶۰) | ۲ | فقط برای تخمین زمان نمایش‌داده‌شده |
| `queueTimeoutSec` | ۹۰۰ (۶۰ تا ۳۶۰۰) | ۱۸۰۰ | |
| `preview` / `previewTimeoutSec` / `previewStills` | `true` / ۱۲۰ / ۶ | همان | پیش‌نمایش کلیدفریم |
| `maxAssetMb` | ۵۵ (۱ تا ۱۵۰) | ۵۵ | بدنهٔ کارگر ۸۰ مگابایت است (`REMOTION_BODY_LIMIT_MB`) |
| `submitRetries` | ۳ (۰ تا ۱۰) | ۳ | |
| `captions` / `music` | `true` | `true` | |
| `aiImages` / `maxAiImages` | `false` / ۳ | `false` / ۳ | تصویر هوش مصنوعی در ابزار چت |
| `stockImages` / `maxStockImages` | `true` / ۶ | `true` / ۶ | کلید مستر عکس استوک |
| `stockSources.pexels` / `unsplash` / `pixabay` / `openverse` | `true` / `true` / `true` / `false` | همان | هر منبع کلید خودش را میخواهد (`PEXELS_API_KEY`، `UNSPLASH_ACCESS_KEY`، `PIXABAY_API_KEY`)؛ Openverse بدون کلید است و فقط نتایج CC0 و مالکیت عمومی را میآورد |
| `maxConcurrent` | ۱ (۱ تا ۴) | ۲ | |
| `voices` | فهرست پیش‌فرض داخل کد | هشت صدا؛ اولین صدای فارسی `eleven-sarah` | هر صدا: `provider: edge` رایگان یا `provider: openrouter` پولی با `model`، `voice`، `format`، `estimateUsdPerKChar`. Edge فارسی (دیلارا) آخرین جایگزین رایگان است |

### `clipTools.wizard`

| کلید | پیش‌فرض کد | در YAML ما | توضیح |
|---|---|---|---|
| `enabled` | `false` | `true` | صفحهٔ `/clip` |
| `access` | `pack` | `everyone` | `pack` یعنی همان قاعدهٔ دسترسی رسانه |
| `llm.endpoint` | `OpenRouter` | `OpenRouter` | اندپوینت همین YAML؛ بسته‌های زمانی هرگز استفاده نمی‌شوند |
| `llm.maxOutputTokens` | ۶۰۰۰ | ۶۰۰۰ | |
| `llm.scriptMaxOutputTokens` | ۱۶۰۰۰ | ۱۶۰۰۰ | پیش‌نویس از متن چسبانده‌شده |
| `llm.timeoutMs` | ۹۰٬۰۰۰ | ۹۰٬۰۰۰ | |
| `llm.repairAttempts` | ۱ | ۱ | |
| `llm.chatHistoryTurns` | ۱۰ | ۱۰ | |
| `llm.maxChatChars` | ۲۰۰۰ | ۲۰۰۰ | موضوع بلندتر رد می‌شود (`topic_too_long`) |
| `llm.maxScriptChars` | ۱۲٬۰۰۰ | ۱۲٬۰۰۰ | بیشترین طول متن در تب «متن من» |
| `duration.auto` | `true` | `true` | مدت کلیپ خودکار: بدون مدت هدف، مدل از عمق موضوع مدت را برمی‌گزیند؛ `false` یعنی پیش‌فرض ۳۰ ثانیه |
| `images.enabled` | `false` | `true` | مدل‌های تصویر در جادوگر؛ نیاز به `mediaGeneration` تصویر با کلید OpenRouter |
| `images.maxCreditsPerClip` | ۰ | ۰ | ۰ = فقط `maxAiImages` |
| `images.modelSamples` | `false` | `true` | نمونهٔ تصویر هر مدل، به هزینهٔ پلتفرم. برای توقف هزینه `false` کنید |
| `sceneImages.svg` / `.upload` | `false` | `true` | SVG مدل و بارگذاری تصویر |
| `sceneImages.maxSvgKb` | ۶۰ | ۶۰ | |
| `sceneImages.maxUploadMb` | ۲ (سقف ۲) | ۲ | |
| `ownVoice.enabled` | `false` | `true` | صدای خود کاربر؛ بدون هزینهٔ صدا |
| `ownVoice.maxUploadMb` | ۲ (سقف ۲) | ۲ | |
| `ownVoice.maxSeconds` | ۹۰ | ۹۰ | |
| `sampleCharge` | `platform` | (نیست) | منسوخ و نادیده‌گرفته‌می‌شود؛ نمونه‌ها همیشه به هزینهٔ پلتفرم‌اند |

## ۴. رسانه: `mediaGeneration` (صدا و Higgsfield)

| کلید | پیش‌فرض / مقدار ما | توضیح |
|---|---|---|
| `mediaGeneration.endpoint` | `OpenRouter` (`librechat.saas.yaml:477`) | اندپوینتی که کلیدش `OPENROUTER_KEY` است؛ صدای پولی کلیپ و تصاویر از همین‌جا پرداخت می‌شوند |
| `mediaGeneration.speech` | مدل `google/gemini-3.8-flash-tts`، صدا `Kore` (`:504-510`) | صدای پیش‌فرض تبدیل متن به گفتار؛ هزینهٔ حدودی `estimateUsd: 0.03` |
| `mediaGeneration.higgsfield.apiKeyId` / `.apiKeySecret` | `${HIGGSFIELD_API_KEY_ID}` / `${HIGGSFIELD_API_KEY_SECRET}` (`:515-516`) | تا هر دو کلید نباشند خاموش است |
| `mcpServers.higgsfield.sharedOAuth.ownerEmail` | `${HIGGSFIELD_SHARED_OWNER_EMAIL}` (`:261`) | حساب اشتراکی MCP؛ انتخاب پنل ادمین مقدم است |

## ۵. بستهٔ زمانی (`balance.packs` با `kind: time` و `timePack`)

بسته: `config/librechat.saas.yaml:151` (`claude-time`، ۳۰ روز، اندپوینت `ClaudeTime`). بخش `timePack` از `:156` به بعد؛ طرح و پیش‌فرض‌ها در `packages/data-provider/src/config.ts:4152-4237`. شرط لازم در محیط: `CLAUDE_TIME_KEY` و `CLAUDE_TIME_BASE_URL` (بخش ۱). بدون آن‌ها اپ بالا می‌آید ولی بستهٔ زمانی کار نمی‌کند.

| کلید `timePack` | پیش‌فرض کد | در YAML ما | توضیح |
|---|---|---|---|
| `maxSeats` | ۴ (۱ تا ۳۲) | ۴ | تولید همزمان در کل سرور |
| `maxSeatsPerUser` | ۱ (۱ تا ۴) | ۱ | |
| `restMinutes` | ۶۰ | ۶۰ | |
| `usageWindowHours` | ۲۴ | ۲۴ | پنجرهٔ عدالت از اولین مصرف |
| `oversellMinMeteredCredits` | ۵٬۰۰۰٬۰۰۰ | ۵٬۰۰۰٬۰۰۰ | |
| `leaseSeconds` | ۱۲۰ (۳۰ تا ۳۶۰۰) | ۱۲۰ | |
| `redisFailure` | `memory` (`config.ts:4150`) | `memory` | `memory` یا `reject` |
| `requestsPerMinute` | ۶۰ | ۶۰ | سقف دروازه برای کل کلید |
| `userSharePerMinute` | ۲۰ | ۲۰ | سهم هر کاربر |
| `rateWaitMs` | ۱۵٬۰۰۰ | ۱۵٬۰۰۰ | |
| `emptyRetry` | `false` | `true` | پاسخ خالی یک بار دوباره اجرا می‌شود |
| `emptyRetryMinChars` | ۱ | ۱ | |
| `sideModel` | خالی | `claude-haiku-5-5` | حافظه، خلاصه‌سازی و عنوان روی همین مدل زمانی می‌روند |

## ۶. چک‌لیست Coolify برای هر قابلیت

1. **کلیپ‌ساز با صدای Edge:** هیچ چیز اضافه‌ای لازم نیست؛ سرویس `remotion` را بدون دامنه نگه دارید.
2. **صدای پولی ElevenLabs و Gemini، پیش‌نویس هوش مصنوعی، تصویر هوش مصنوعی:** فقط `OPENROUTER_KEY` و اعتبار حساب OpenRouter.
3. **همزمانی رندر:** `REMOTION_MAX_CONCURRENT=2`، `REMOTION_CPUS`، `REMOTION_MEMORY`، `REMOTION_RENDER_CONCURRENCY` خالی.
4. **عکس استوک:** `PEXELS_API_KEY`، `UNSPLASH_ACCESS_KEY`، `PIXABAY_API_KEY` (هر کدام اختیاری).
5. **Higgsfield:** `HIGGSFIELD_API_KEY_ID` و `HIGGSFIELD_API_KEY_SECRET` برای مسیر API؛ ایمیل حساب اشتراکی را ترجیحاً از پنل ادمین انتخاب کنید و `HIGGSFIELD_SHARED_OWNER_EMAIL` فقط جایگزین است.
6. **پلن نامحدود Claude:** `CLAUDE_TIME_KEY` و `CLAUDE_TIME_BASE_URL`.
7. پس از تغییر هر متغیر، سرویس مربوط را دوباره مستقر کنید (`api` برای بخش ۱، `remotion` برای بخش ۲). تغییر `librechat.saas.yaml` هم فقط با استقرار مجدد از `main` اثر می‌کند.

## چه چیزی بررسی نشد

این سند از روی کد و فایل‌های پیکربندی نوشته شده است. در محیط ساخت، Docker، Coolify و کلید ارائه‌دهنده‌ها نبود؛ بنابراین اجرای واقعی سرویس‌ها، رندر ویدیو و شنیدن صداها بررسی نشده است. جدول‌ها با `grep` روی `api/`، `packages/api/`، `deploy/remotion/`، `config/` و `docker-compose.yml` ساخته شده‌اند.
