<!-- Generated from README.md by .github/workflows/readme-translate.yml. Do not edit by hand. -->

<p align="center">
  <a href="https://librechat.ai">
    <img src="client/public/assets/logo.svg" height="256">
  </a>
  <h1 align="center">
    <a href="https://librechat.ai">LibreChat</a>
  </h1>
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh.md">中文</a> ·
  <strong>Русский</strong>
</p>

<p align="center">
  <a href="https://discord.librechat.ai"> 
    <img
      src="https://img.shields.io/discord/1086345563026489514?label=&logo=discord&style=for-the-badge&logoWidth=20&logoColor=white&labelColor=000000&color=blueviolet">
  </a>
  <a href="https://www.youtube.com/@LibreChat"> 
    <img
      src="https://img.shields.io/badge/YOUTUBE-red.svg?style=for-the-badge&logo=youtube&logoColor=white&labelColor=000000&logoWidth=20">
  </a>
  <a href="https://docs.librechat.ai"> 
    <img
      src="https://img.shields.io/badge/DOCS-blue.svg?style=for-the-badge&logo=read-the-docs&logoColor=white&labelColor=000000&logoWidth=20">
  </a>
  <a aria-label="Спонсоры" href="https://github.com/sponsors/danny-avila">
    <img
      src="https://img.shields.io/badge/SPONSORS-brightgreen.svg?style=for-the-badge&logo=github-sponsors&logoColor=white&labelColor=000000&logoWidth=20">
  </a>
</p>

<p align="center">
<a href="https://railway.com/deploy/librechat-official?referralCode=HI9hWz&utm_medium=integration&utm_source=readme&utm_campaign=librechat">
  <img src="https://railway.com/button.svg" alt="Развернуть на Railway" height="30">
</a>
<a href="https://template.cloud.sealos.io/deploy?templateName=librechat">
  <img src="https://raw.githubusercontent.com/labring-actions/templates/main/Deploy-on-Sealos.svg" alt="Развернуть на Sealos" height="30">
</a>
</p>

<p align="center">
  <a href="https://www.librechat.ai/docs/translation">
    <img 
      src="https://img.shields.io/badge/dynamic/json.svg?style=for-the-badge&color=2096F3&label=locize&query=%24.translatedPercentage&url=https://api.locize.app/badgedata/4cb2598b-ed4d-469c-9b04-2ed531a8cb45&suffix=%+translated" 
      alt="Прогресс перевода">
  </a>
</p>

## 🚀 Что нового в v0.9.0

- **Общие проекты:** предоставляйте доступ к проекту отдельным людям или группам. Участники используют его инструкции и файлы, а чаты остаются приватными, пока их автор сам не поделится ими.
- **Slack (бета):** упомяните агента в канале или напишите ему напрямую. Он отвечает в треде, читает файлы и запрашивает подтверждения прямо в Slack.
- **Автоматизации (экспериментальная функция):** запускайте агента однократно, по расписанию или при наступлении события в GitHub или Linear, а также при вызове вебхука.
- **Секреты агентов:** сохраняйте ключи и токены в агенте и выбирайте, каким инструментам разрешено их использовать. Значения не попадают в промпт, и после сохранения никто не сможет их прочитать.
- **Артефакты:** агенты сохраняют страницы, документы и диаграммы на отдельной странице с версиями, возможностью делиться, публичными ссылками и актуальными данными из MCP-серверов. Рисуйте пометки на артефакте, чтобы показать агенту, что вы имеете в виду, или оставляйте заметки для других. Артефакты в чатах остаются прежними.
- **Редактирование изображений:** с помощью OpenAI Image Tools вы можете отметить область изображения и описать, что в ней нужно изменить.
- **Библиотека:** публикуйте свои промпты, навыки, MCP-серверы и агентов, а также устанавливайте то, чем делятся другие.
- **Навыки:** устанавливайте навыки из GitHub, а агенты смогут предлагать улучшения, которые вы одобряете.
- **Боковые чаты:** откройте второй чат рядом с текущим, чтобы цитировать выделенный текст, задавать по нему вопросы или надиктовывать ответ на него.
- **Ваш собственный компьютер (экспериментально):** запустите `lc-code setup` из `@librechat/code`, и агенты смогут работать в папке на вашем компьютере с тем доступом, который вы выберете.
- **A2A и Agents API:** общайтесь с агентами, которые работают в других системах, открывайте им доступ к своим агентам и обращайтесь к своим агентам через любой OpenAI SDK. Теперь файлы можно передавать в обе стороны.
- **Модели:** Claude Opus 5.6 и Sonnet 5.6, GPT-6.3 Astra, GPT-6.2 Astra и Sol, Gemini 4 Carbon и Neon, а также Gemini Helium. Mistral 5 Flash и Nano тоже работают, если ваш администратор добавил Mistral.

Перед обновлением ознакомьтесь с тем, [что нужно изменить в первую очередь](https://www.librechat.ai/changelog/v0.9.0#upgrade-notes), и с изменёнными настройками в [Config v1.3.21](https://www.librechat.ai/changelog/config_v1.3.21).

Ознакомьтесь с [полным списком изменений v0.9.0](https://www.librechat.ai/changelog/v0.9.0).

# ✨ Возможности

- 🖥️ **Интерфейс и пользовательский опыт**, вдохновлённые ChatGPT, с улучшенным дизайном и расширенными возможностями

- 🤖 **Выбор моделей ИИ**:  
  - Anthropic (Claude), AWS Bedrock, OpenAI, Azure OpenAI, Google, Vertex AI, OpenAI Responses API (включая Azure)
  - [Пользовательские эндпоинты](https://www.librechat.ai/docs/quick_start/custom_endpoints): используйте с LibreChat любой OpenAI-совместимый API без прокси
  - Совместимость с [локальными и удалёнными провайдерами ИИ](https://www.librechat.ai/docs/configuration/librechat_yaml/ai_endpoints):
    - Ollama, [AMD Lemonade](https://lemonade-server.ai/), groq, Cohere, Mistral AI, Apple MLX, koboldcpp, together.ai,
    - OpenRouter, Helicone, Perplexity, ShuttleAI, Deepseek, Qwen, Scaleway и другие

- 🔧 **[Code Interpreter API](https://www.librechat.ai/docs/features/code_interpreter)**: 
  - Безопасное выполнение кода в изолированной среде: Python, Node.js (JS/TS), Go, C/C++, Java, PHP, Rust и Fortran
  - Удобная работа с файлами: загружайте, обрабатывайте и скачивайте файлы прямо в интерфейсе
  - Никаких рисков для конфиденциальности: полностью изолированное и безопасное выполнение
  - Открытый исходный код и возможность самостоятельного развёртывания: работает на базе [ClickHouse/code-interpreter](https://github.com/ClickHouse/code-interpreter)

- 🔦 **Интеграция агентов и инструментов**:  
  - **[LibreChat Agents](https://www.librechat.ai/docs/features/agents)**:
    - Конструктор агентов без кода: создавайте специализированных помощников на базе ИИ
    - Библиотека агентов: находите и разворачивайте агентов, созданных сообществом
    - Совместный доступ: делитесь агентами с отдельными пользователями и группами
    - Гибкость и расширяемость: используйте MCP-серверы, инструменты, поиск по файлам, выполнение кода и многое другое
    - [Навыки](https://www.librechat.ai/docs/features/skills): создавайте многоразовые наборы инструкций `SKILL.md` для ручных, автоматических и постоянно включённых рабочих процессов агентов
    - [Плагины агентов](https://www.librechat.ai/docs/features/agent_plugins): в экспериментальном режиме объединяйте навыки уровня развёртывания и MCP-серверы в пакеты, загружаемые при запуске
    - [Субагенты](https://www.librechat.ai/docs/features/subagents): делегируйте узкие задачи изолированным дочерним запускам агентов с собственными контекстными окнами
    - API управления агентами: автоматизируйте управление агентами, файлами и навыками с помощью OIDC-клиентов, привязанных к развёртыванию
    - Подключаемые рабочие пространства для кода: позволяйте агентам просматривать файлы, искать по ним, редактировать их и выполнять команды в управляемых или личных рабочих пространствах (крайне экспериментальная функция)
    - Совместимость с пользовательскими эндпоинтами, OpenAI, Azure, Anthropic, AWS Bedrock, Google, Vertex AI, Responses API и другими
    - [Поддержка Model Context Protocol (MCP)](https://modelcontextprotocol.io/clients#librechat) для инструментов

- 🔍 **Веб-поиск**:  
  - Ищите информацию в интернете и получайте нужные данные, чтобы расширить контекст для ИИ
  - Для лучших результатов объединяет поисковые системы, скрапперы контента и средства переранжирования результатов
  - **Настраиваемое переранжирование Jina**: укажите собственные URL Jina API для сервисов переранжирования
  - **[Подробнее →](https://www.librechat.ai/docs/features/web_search)**

- 🪄 **Генеративный UI с Code Artifacts**:  
  - [Code Artifacts](https://youtu.be/GfTj7O4gmd0?si=WJbdnemZpJzBrJo3) создают React-, HTML- и Mermaid-контент прямо в чате
  - Открывайте превью в полноэкранном режиме и экспортируйте диаграммы Mermaid в SVG или PNG

- 🎨 **Создание и редактирование изображений**
  - Генерация изображений по тексту и по другим изображениям с помощью [GPT-Image-1](https://www.librechat.ai/docs/features/image_gen#1--openai-image-tools-recommended)
  - Генерация изображений по тексту с помощью [Stable Diffusion](https://www.librechat.ai/docs/features/image_gen#3--stable-diffusion-local), [Flux](https://www.librechat.ai/docs/features/image_gen#4--flux) или любого [MCP-сервера](https://www.librechat.ai/docs/features/image_gen#5--model-context-protocol-mcp)
  - Создавайте впечатляющие визуальные образы по промптам или дорабатывайте готовые изображения одной инструкцией

- 💾 **Пресеты и управление контекстом**:  
  - Создавайте, сохраняйте и передавайте другим пользователям собственные пресеты  
  - Переключайтесь между эндпоинтами ИИ и пресетами прямо во время чата
  - Редактируйте сообщения, отправляйте их повторно и продолжайте их с ветвлением диалогов  
  - Создавайте промпты и делитесь ими с отдельными пользователями и группами
  - [Ответвление сообщений и диалогов](https://www.librechat.ai/docs/features/fork) для расширенного управления контекстом
  - Сжимайте длинные диалоги по требованию, сохраняя недавний контекст

- 💬 **Мультимодальность и работа с файлами**:  
  - Загружайте и анализируйте изображения с помощью Claude 3, GPT-4.5, GPT-4o, o1, Llama-Vision и Gemini 📸  
  - Общайтесь с файлами через пользовательские эндпоинты, OpenAI, Azure, Anthropic, AWS Bedrock и Google 🗃️
  - Копируйте сообщения в виде форматированного текста для документов, электронной почты и приложений для совместной работы

- 🌎 **Многоязычный интерфейс**:
  - English, 中文 (简体), 中文 (繁體), العربية, Deutsch, Español, Français, Italiano
  - Polski, Português (PT), Português (BR), Русский, 日本語, Svenska, 한국어, Tiếng Việt
  - Türkçe, Nederlands, עברית, Català, Čeština, Dansk, Eesti, فارسی
  - Suomi, Magyar, Հայերեն, Bahasa Indonesia, ქართული, Latviešu, ไทย, ئۇيغۇرچە

- 🧠 **Интерфейс рассуждений**:  
  - Динамический интерфейс рассуждений для ИИ-моделей с цепочкой мыслей (Chain-of-Thought), таких как DeepSeek-R1

- 🎨 **Настраиваемый интерфейс**:  
  - Настраиваемое выпадающее меню и интерфейс, который подходит как опытным пользователям, так и новичкам
  - Светлая, тёмная, системная и высококонтрастная темы оформления

- 📈 **Наблюдаемость**:
  - Экспортируйте трассировки и логи с помощью OpenTelemetry и подключайте Langfuse, чтобы получать аналитику по работе агентов и моделей

- 🌊 **[Возобновляемые потоки](https://www.librechat.ai/docs/features/resumable_streams)**:  
  - Ответы не потеряются: ответы ИИ автоматически восстанавливают соединение и продолжаются, если подключение прервалось
  - Синхронизация между вкладками и устройствами: откройте один и тот же чат в нескольких вкладках или продолжите работу на другом устройстве
  - Готовность к промышленной эксплуатации: работает как на одиночных серверах, так и в горизонтально масштабируемых развёртываниях с Redis

- 🗣️ **Речь и аудио**:  
  - Общайтесь в чате без помощи рук с функциями преобразования речи в текст и текста в речь  
  - Автоматическая отправка и воспроизведение аудио  
  - Поддержка OpenAI, Azure OpenAI и Elevenlabs

- 📥 **Импорт и экспорт диалогов**:  
  - Импорт диалогов из LibreChat, ChatGPT, Chatbot UI  
  - Экспорт диалогов в виде скриншотов, а также в форматах markdown, text и JSON

- 🔍 **Поиск и обнаружение**:  
  - Поиск по всем сообщениям и диалогам

- 👥 **Многопользовательский режим и безопасный доступ**:
  - Многопользовательский режим и безопасная аутентификация с поддержкой OAuth2, LDAP и входа по электронной почте
  - Встроенные инструменты модерации и контроля расходов токенов

- 🎛️ **[Панель администратора](https://www.librechat.ai/docs/features/admin_panel)**:
  - Браузерный интерфейс для управления пользователями, группами, ролями и переопределениями конфигурации
  - Настройка параметров и разрешений для отдельных ролей и групп на лету, без повторного развёртывания
  - Входит в состав стеков Docker Compose, поэтому устанавливается одной командой

- ⚙️ **Настройка и развёртывание**:  
  - Настройка прокси, обратного прокси, Docker и множество других вариантов развёртывания  
  - Используйте [S3 с CloudFront](https://www.librechat.ai/docs/configuration/cdn/cloudfront) для стабильных ссылок на медиафайлы, доставки с периферийных узлов, подписанных cookie и защищённой загрузки файлов
  - Работайте полностью локально или развёртывайте в облаке

- 📖 **Открытый исходный код и сообщество**:  
  - Полностью открытый исходный код и разработка в открытом режиме  
  - Разработка, поддержка и обратная связь строятся на участии сообщества

[Подробный обзор наших функций вы найдёте в документации](https://docs.librechat.ai/) 📚

## 🪶 Все ИИ-диалоги в одном месте с LibreChat

LibreChat — это ИИ-чат с возможностью самостоятельного развёртывания, который объединяет всех крупных провайдеров ИИ в едином интерфейсе с упором на конфиденциальность.

Помимо обычного общения в чате, LibreChat предлагает ИИ-агентов, поддержку Model Context Protocol (MCP), артефакты, Code Interpreter, пользовательские действия, поиск по диалогам и многопользовательскую аутентификацию корпоративного уровня.

Проект с открытым исходным кодом, который активно развивается и создан для тех, кому важен контроль над своей ИИ-инфраструктурой.

---

## 🌐 Ресурсы

**Репозиторий на GitHub:**

- **RAG API:** [github.com/LibreChat-AI/rag-api](https://github.com/LibreChat-AI/rag-api)
- **Сайт:** [github.com/LibreChat-AI/librechat.ai](https://github.com/LibreChat-AI/librechat.ai)

**Прочее:**

- **Сайт:** [librechat.ai](https://librechat.ai)
- **Документация:** [librechat.ai/docs](https://librechat.ai/docs)
- **Блог:** [librechat.ai/blog](https://librechat.ai/blog)

---

## 📝 Список изменений

Будьте в курсе последних обновлений: загляните на страницу релизов и в примечания к ним:

- [Релизы](https://github.com/LibreChat-AI/LibreChat/releases)
- [Список изменений](https://www.librechat.ai/changelog)

**⚠️ Перед обновлением ознакомьтесь со [списком изменений](https://www.librechat.ai/changelog): в нём указаны критические изменения.**

---

## ⭐ История звёзд

<p align="center">
  <a href="https://www.star-history.com/?type=date&repos=danny-avila%2FLibreChat">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=danny-avila/LibreChat&type=date&theme=dark&legend=top-left&sealed_token=CXsk3L39t1nlibOv3pQloYwrz8R_yXxCAe1X3DG8sEnmu3PZvzSRZGf7JvisknF83yXqMwR6IcuKLolIQBulChAOseTYP1TDglfT6clOHXzspF-DJhmmsnGasrGpLfCeOEU56Bx761CJp9xDxza5rbyXW3F1GqWNtDf9pMroBq86vS70ilRWu16VyucF" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=danny-avila/LibreChat&type=date&legend=top-left&sealed_token=CXsk3L39t1nlibOv3pQloYwrz8R_yXxCAe1X3DG8sEnmu3PZvzSRZGf7JvisknF83yXqMwR6IcuKLolIQBulChAOseTYP1TDglfT6clOHXzspF-DJhmmsnGasrGpLfCeOEU56Bx761CJp9xDxza5rbyXW3F1GqWNtDf9pMroBq86vS70ilRWu16VyucF" />
      <img alt="График истории звёзд" src="https://api.star-history.com/chart?repos=danny-avila/LibreChat&type=date&legend=top-left&sealed_token=CXsk3L39t1nlibOv3pQloYwrz8R_yXxCAe1X3DG8sEnmu3PZvzSRZGf7JvisknF83yXqMwR6IcuKLolIQBulChAOseTYP1TDglfT6clOHXzspF-DJhmmsnGasrGpLfCeOEU56Bx761CJp9xDxza5rbyXW3F1GqWNtDf9pMroBq86vS70ilRWu16VyucF" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/4685" target="_blank" style="padding: 10px;">
    <img src="https://trendshift.io/api/badge/repositories/4685" alt="LibreChat-AI%2FLibreChat | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/>
  </a>
  <a href="https://runacap.com/ross-index/q1-24/" target="_blank" rel="noopener" style="margin-left: 20px;">
    <img style="width: 260px; height: 56px" src="https://runacap.com/wp-content/uploads/2024/04/ROSS_badge_white_Q1_2024.svg" alt="Индекс ROSS — самые быстрорастущие стартапы с открытым исходным кодом в первом квартале 2024 года | Runa Capital" width="260" height="56"/>
  </a>
</p>

---

## ✨ Вклад в проект

Мы будем рады вашим вкладам, предложениям, сообщениям об ошибках и исправлениям!

Если вы хотите предложить новую функциональность, компонент или расширение, сначала создайте issue и обсудите идею, а уже потом отправляйте PR.

Если вы хотите помочь перевести LibreChat на свой язык, мы будем рады вашему вкладу! Улучшая переводы, вы не только делаете LibreChat доступнее для пользователей по всему миру, но и повышаете удобство работы с ним. Подробнее читайте в [руководстве по переводу](https://www.librechat.ai/docs/translation).

---

## 💖 Этот проект стал таким, какой он есть, благодаря всем, кто вносит свой вклад

<a href="https://github.com/LibreChat-AI/LibreChat/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=LibreChat-AI/LibreChat" />
</a>

---

## 🎉 Особая благодарность

Мы благодарим [Locize](https://locize.com) за инструменты управления переводами, которые обеспечивают поддержку нескольких языков в LibreChat.

<p align="center">
  <a href="https://locize.com" target="_blank" rel="noopener noreferrer">
    <img src="https://github.com/user-attachments/assets/d6b70894-6064-475e-bb65-92a9e23e0077" alt="Логотип Locize" height="50">
  </a>
</p>
