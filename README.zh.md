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
  <strong>中文</strong> ·
  <a href="README.ru.md">Русский</a>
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
  <a aria-label="赞助者" href="https://github.com/sponsors/danny-avila">
    <img
      src="https://img.shields.io/badge/SPONSORS-brightgreen.svg?style=for-the-badge&logo=github-sponsors&logoColor=white&labelColor=000000&logoWidth=20">
  </a>
</p>

<p align="center">
<a href="https://railway.com/deploy/librechat-official?referralCode=HI9hWz&utm_medium=integration&utm_source=readme&utm_campaign=librechat">
  <img src="https://railway.com/button.svg" alt="在 Railway 上部署" height="30">
</a>
<a href="https://template.cloud.sealos.io/deploy?templateName=librechat">
  <img src="https://raw.githubusercontent.com/labring-actions/templates/main/Deploy-on-Sealos.svg" alt="在 Sealos 上部署" height="30">
</a>
</p>

<p align="center">
  <a href="https://www.librechat.ai/docs/translation">
    <img 
      src="https://img.shields.io/badge/dynamic/json.svg?style=for-the-badge&color=2096F3&label=locize&query=%24.translatedPercentage&url=https://api.locize.app/badgedata/4cb2598b-ed4d-469c-9b04-2ed531a8cb45&suffix=%+translated" 
      alt="翻译进度">
  </a>
</p>

## 🚀 v0.9.0 新特性

- **共享项目：** 可将项目共享给个人或群组。成员可以使用项目的说明和文件，对话在其作者共享之前保持私密。
- **Slack（测试版）：** 在频道中提及某个 Agent，或直接向其发送消息。它会在对话串中回复、读取文件，并在 Slack 中请求批准。
- **自动化（实验性）：** 可单次运行 Agent，也可按计划运行，或在 GitHub 或 Linear 中发生某些事件、或有 webhook 被调用时触发运行。
- **Agent 密钥：** 将密钥和令牌保存在 Agent 上，并选择哪些工具可以使用它们。这些值不会被放入提示词中，保存后任何人都无法再读取。
- **Artifacts：** Agent 可将页面、文档和图表保存到各自独立的页面中，支持版本管理、共享、公开链接，并可获取来自 MCP 服务器的实时数据。您可以在 Artifact 上绘制标记，向 Agent 说明您的意图，也可以为他人留下备注。对话中的 Artifacts 保持不变。
- **图像编辑：** 借助 OpenAI Image Tools，您可以在图像上标出某个区域，并描述该区域需要做哪些修改。
- **市场：** 发布您的提示词、Skills、MCP 服务器和 Agent，并安装他人共享的内容。
- **Skills：** 从 GitHub 安装 Skills，并让 Agent 提出改进建议，由您批准后生效。
- **侧边对话：** 在当前对话旁边打开第二个对话，并可基于所选文本进行引用、提问或语音输入。
- **您自己的电脑（实验性）：** 通过 `@librechat/code` 运行 `lc-code setup`，Agent 即可在您机器上的某个文件夹中工作，访问权限由您自行选择。
- **A2A 与 Agents API：** 与运行在其他系统上的 Agent 对话，也可以将您的 Agent 提供给这些系统使用，还能通过任意 OpenAI SDK 调用您的 Agent，现已支持双向传输文件。
- **模型：** Claude Opus 5.6 和 Sonnet 5.6、GPT-6.3 Astra、GPT-6.2 Astra 和 Sol、Gemini 4 Carbon 和 Neon，以及 Gemini Helium。如果您的管理员已添加 Mistral，也可以使用 Mistral 5 Flash 和 Nano。

升级之前，请先阅读[需要优先更改的内容](https://www.librechat.ai/changelog/v0.9.0#upgrade-notes)，以及 [Config v1.3.21](https://www.librechat.ai/changelog/config_v1.3.21) 中变更的设置。

请阅读 [v0.9.0 完整更新日志](https://www.librechat.ai/changelog/v0.9.0)。

# ✨ 功能特性

- 🖥️ **UI 与体验**：灵感源自 ChatGPT，并在设计和功能上进行了增强

- 🤖 **AI 模型选择**：  
  - Anthropic (Claude)、AWS Bedrock、OpenAI、Azure OpenAI、Google、Vertex AI、OpenAI Responses API（含 Azure）
  - [自定义端点](https://www.librechat.ai/docs/quick_start/custom_endpoints)：在 LibreChat 中使用任何与 OpenAI 兼容的 API，无需代理
  - 兼容[本地和远程 AI 提供商](https://www.librechat.ai/docs/configuration/librechat_yaml/ai_endpoints)：
    - Ollama、[AMD Lemonade](https://lemonade-server.ai/)、groq、Cohere、Mistral AI、Apple MLX、koboldcpp、together.ai、
    - OpenRouter、Helicone、Perplexity、ShuttleAI、Deepseek、Qwen、Scaleway 等

- 🔧 **[Code Interpreter API](https://www.librechat.ai/docs/features/code_interpreter)**：
  - 安全的沙盒执行环境，支持 Python、Node.js（JS/TS）、Go、C/C++、Java、PHP、Rust 和 Fortran
  - 无缝的文件处理：可直接上传、处理和下载文件
  - 无需担心隐私问题：执行环境完全隔离，安全可靠
  - 开源且可自托管：由 [ClickHouse/code-interpreter](https://github.com/ClickHouse/code-interpreter) 提供支持

- 🔦 **Agent 与工具集成**：  
  - **[LibreChat Agents](https://www.librechat.ai/docs/features/agents)**：
    - 无代码 Agent 构建器：构建由 AI 驱动的专用助手
    - Agent 市场：发现并部署社区构建的 Agent
    - 协作共享：与特定用户和用户组共享 Agent
    - 灵活且可扩展：支持使用 MCP 服务器、工具、文件搜索、代码执行等功能
    - [Skills](https://www.librechat.ai/docs/features/skills)：创建可复用的 `SKILL.md` 指令包，用于手动、自动或始终启用的 Agent 工作流
    - [Agent 插件](https://www.librechat.ai/docs/features/agent_plugins)：实验性功能，可将部署级 Skills 和 MCP 服务器打包为启动时加载的软件包
    - [子 Agent](https://www.librechat.ai/docs/features/subagents)：将专项工作委派给拥有独立上下文窗口、相互隔离的子 Agent 运行
    - Agent 管理 API：通过绑定部署的 OIDC 客户端，自动化管理 Agent、文件和 Skills
    - 附加代码工作区：让 Agent 在受管或个人工作区中查看、搜索、编辑并运行命令（高度实验性）
    - 兼容自定义端点、OpenAI、Azure、Anthropic、AWS Bedrock、Google、Vertex AI、Responses API 等
    - 工具支持 [Model Context Protocol (MCP)](https://modelcontextprotocol.io/clients#librechat)

- 🔍 **网络搜索**：  
  - 搜索互联网并检索相关信息，丰富 AI 的上下文
  - 结合搜索提供商、内容抓取器和结果重排器，以获得最佳结果
  - **可自定义的 Jina 重排**：可为重排服务配置自定义的 Jina API URL
  - **[了解更多 →](https://www.librechat.ai/docs/features/web_search)**

- 🪄 **使用 Code Artifacts 的生成式 UI**：  
  - [Code Artifacts](https://youtu.be/GfTj7O4gmd0?si=WJbdnemZpJzBrJo3) 可直接在对话中创建 React、HTML 和 Mermaid 内容
  - 支持全屏打开预览，并可将 Mermaid 图表导出为 SVG 或 PNG

- 🎨 **图像生成与编辑**
  - 使用 [GPT-Image-1](https://www.librechat.ai/docs/features/image_gen#1--openai-image-tools-recommended) 进行文生图和图生图
  - 使用 [Stable Diffusion](https://www.librechat.ai/docs/features/image_gen#3--stable-diffusion-local)、[Flux](https://www.librechat.ai/docs/features/image_gen#4--flux) 或任意 [MCP 服务器](https://www.librechat.ai/docs/features/image_gen#5--model-context-protocol-mcp)进行文生图
  - 通过提示词生成精美的视觉作品，或只需一条指令即可优化现有图像

- 💾 **预设与上下文管理**：  
  - 创建、保存和共享自定义预设  
  - 在对话过程中随时切换 AI 端点和预设
  - 编辑、重新提交和继续消息，并支持对话分支  
  - 与指定用户和群组创建并共享提示词
  - [分叉消息和对话](https://www.librechat.ai/docs/features/fork)，实现更高级的上下文控制
  - 按需压缩较长的对话，同时保留最近的上下文

- 💬 **多模态与文件交互**：  
  - 使用 Claude 3、GPT-4.5、GPT-4o、o1、Llama-Vision 和 Gemini 上传并分析图片 📸  
  - 通过自定义端点、OpenAI、Azure、Anthropic、AWS Bedrock 和 Google 与文件对话 🗃️
  - 将消息以格式化富文本的形式复制到文档、邮件和协作应用中

- 🌎 **多语言界面**：
  - English, 中文 (简体), 中文 (繁體), العربية, Deutsch, Español, Français, Italiano
  - Polski, Português (PT), Português (BR), Русский, 日本語, Svenska, 한국어, Tiếng Việt
  - Türkçe, Nederlands, עברית, Català, Čeština, Dansk, Eesti, فارسی
  - Suomi, Magyar, Հայերեն, Bahasa Indonesia, ქართული, Latviešu, ไทย, ئۇيغۇرچە

- 🧠 **推理界面**：  
  - 为 DeepSeek-R1 等思维链/推理 AI 模型提供动态推理界面

- 🎨 **可自定义的界面**：  
  - 可自定义的下拉菜单和界面，既适合高级用户，也适合新手
  - 浅色、深色、跟随系统和高对比度外观模式

- 📈 **可观测性**：
  - 通过 OpenTelemetry 导出追踪数据和日志，并接入 Langfuse，以便深入了解 Agent 和模型的运行情况

- 🌊 **[可恢复流](https://www.librechat.ai/docs/features/resumable_streams)**：  
  - 不再丢失任何回复：如果连接中断，AI 回复会自动重新连接并继续生成
  - 多标签页与多设备同步：可在多个标签页中打开同一个对话，也可在另一台设备上接着使用
  - 可用于生产环境：从单服务器部署到使用 Redis 的横向扩展部署，均可正常运行

- 🗣️ **语音与音频**：  
  - 通过语音转文字和文字转语音，实现免手动对话  
  - 自动发送并播放音频  
  - 支持 OpenAI、Azure OpenAI 和 Elevenlabs

- 📥 **导入与导出对话**：  
  - 支持从 LibreChat、ChatGPT、Chatbot UI 导入对话  
  - 支持将对话导出为截图、markdown、文本、JSON

- 🔍 **搜索与发现**：  
  - 搜索所有消息/对话

- 👥 **多用户与安全访问**：
  - 支持 OAuth2、LDAP 和邮箱登录的多用户安全身份验证
  - 内置内容审核和 Token 花费统计工具

- 🎛️ **[管理面板](https://www.librechat.ai/docs/features/admin_panel)**：
  - 基于浏览器的 UI，用于管理用户、群组、角色和配置覆盖项
  - 可实时编辑设置以及各角色/群组的权限，无需重新部署
  - 已集成到 Docker Compose 部署方案中，一条命令即可完成安装

- ⚙️ **配置与部署**：  
  - 可配置代理、反向代理、Docker 以及多种部署方式  
  - 使用 [S3 搭配 CloudFront](https://www.librechat.ai/docs/configuration/cdn/cloudfront)，获得稳定的媒体链接、边缘分发、签名 Cookie 和安全下载  
  - 既可完全在本地运行，也可部署到云端

- 📖 **开源与社区**：  
  - 完全开源，公开构建  
  - 由社区驱动的开发、支持与反馈

[有关我们功能的详细介绍，请在此查阅我们的文档](https://docs.librechat.ai/) 📚

## 🪶 使用 LibreChat 开展一站式 AI 对话

LibreChat 是一个可自行托管的 AI 聊天平台，在单一且注重隐私的界面中整合了所有主流 AI 提供商。

除聊天功能之外，LibreChat 还提供 AI Agent、Model Context Protocol (MCP) 支持、Artifacts、Code Interpreter、自定义操作、对话搜索，以及可用于企业环境的多用户身份验证。

开源、持续积极开发，专为重视 AI 基础设施自主可控的用户而打造。

---

## 🌐 资源

**GitHub 仓库：**

- **RAG API:** [github.com/LibreChat-AI/rag-api](https://github.com/LibreChat-AI/rag-api)
- **网站：** [github.com/LibreChat-AI/librechat.ai](https://github.com/LibreChat-AI/librechat.ai)

**其他：**

- **网站：** [librechat.ai](https://librechat.ai)
- **文档：** [librechat.ai/docs](https://librechat.ai/docs)
- **博客：** [librechat.ai/blog](https://librechat.ai/blog)

---

## 📝 更新日志

请访问发布页面和发布说明，随时了解最新动态：

- [发布版本](https://github.com/LibreChat-AI/LibreChat/releases)
- [更新日志](https://www.librechat.ai/changelog)

**⚠️ 更新前，请先查阅 [更新日志](https://www.librechat.ai/changelog)，了解其中的重大变更。**

---

## ⭐ Star 历史

<p align="center">
  <a href="https://www.star-history.com/?type=date&repos=danny-avila%2FLibreChat">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=danny-avila/LibreChat&type=date&theme=dark&legend=top-left&sealed_token=CXsk3L39t1nlibOv3pQloYwrz8R_yXxCAe1X3DG8sEnmu3PZvzSRZGf7JvisknF83yXqMwR6IcuKLolIQBulChAOseTYP1TDglfT6clOHXzspF-DJhmmsnGasrGpLfCeOEU56Bx761CJp9xDxza5rbyXW3F1GqWNtDf9pMroBq86vS70ilRWu16VyucF" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=danny-avila/LibreChat&type=date&legend=top-left&sealed_token=CXsk3L39t1nlibOv3pQloYwrz8R_yXxCAe1X3DG8sEnmu3PZvzSRZGf7JvisknF83yXqMwR6IcuKLolIQBulChAOseTYP1TDglfT6clOHXzspF-DJhmmsnGasrGpLfCeOEU56Bx761CJp9xDxza5rbyXW3F1GqWNtDf9pMroBq86vS70ilRWu16VyucF" />
      <img alt="Star 历史图表" src="https://api.star-history.com/chart?repos=danny-avila/LibreChat&type=date&legend=top-left&sealed_token=CXsk3L39t1nlibOv3pQloYwrz8R_yXxCAe1X3DG8sEnmu3PZvzSRZGf7JvisknF83yXqMwR6IcuKLolIQBulChAOseTYP1TDglfT6clOHXzspF-DJhmmsnGasrGpLfCeOEU56Bx761CJp9xDxza5rbyXW3F1GqWNtDf9pMroBq86vS70ilRWu16VyucF" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/4685" target="_blank" style="padding: 10px;">
    <img src="https://trendshift.io/api/badge/repositories/4685" alt="LibreChat-AI%2FLibreChat | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/>
  </a>
  <a href="https://runacap.com/ross-index/q1-24/" target="_blank" rel="noopener" style="margin-left: 20px;">
    <img style="width: 260px; height: 56px" src="https://runacap.com/wp-content/uploads/2024/04/ROSS_badge_white_Q1_2024.svg" alt="ROSS Index - 2024 年第一季度增长最快的开源初创公司 | Runa Capital" width="260" height="56"/>
  </a>
</p>

---

## ✨ 贡献

欢迎您贡献代码、提出建议、报告 bug 和提交修复！

对于新功能、组件或扩展，请先提交 issue 进行讨论，然后再发送 PR。

如果您愿意帮助将 LibreChat 翻译成您的语言，我们非常期待您的贡献！改进翻译不仅能让世界各地的用户更方便地使用 LibreChat，还能提升整体用户体验。请查阅我们的[翻译指南](https://www.librechat.ai/docs/translation)。

---

## 💖 本项目能有今天的样子，离不开每一位贡献者

<a href="https://github.com/LibreChat-AI/LibreChat/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=LibreChat-AI/LibreChat" />
</a>

---

## 🎉 特别鸣谢

感谢 [Locize](https://locize.com) 提供的翻译管理工具，为 LibreChat 的多语言支持提供了助力。

<p align="center">
  <a href="https://locize.com" target="_blank" rel="noopener noreferrer">
    <img src="https://github.com/user-attachments/assets/d6b70894-6064-475e-bb65-92a9e23e0077" alt="Locize 徽标" height="50">
  </a>
</p>
