# AutoTranslator · 多语言翻译

一个在浏览器中使用的 Gemini 翻译工具，支持简体中文、日语、韩语、英语、法语、西班牙语、德语和意大利语互译。

## 功能

- **文本** — 输入原文、查看译文、复制和朗读。
- **语音** — 录一段话，结束录音后显示译文。
- **同传** — 流式播放译音并显示字幕，字幕可在后台回修。开启双向自动同传后，两种语言可以轮流说话。两个译文框各自支持旋转 180°，方便面对面使用。
- **文档** — 打开相机取景拍照，或选择已有照片，识别文字并同时提供原文和译文。

## 本地运行

需要 Node.js 22 或更高版本，以及可使用对应 Gemini 模型的 [Gemini API 密钥](https://aistudio.google.com/apikey)。

```sh
git clone https://github.com/wuxie2015/autoTranslator.git
cd autoTranslator
npm ci
cp .env.example .env.local
```

在 `.env.local` 中填写自己的 `GEMINI_API_KEY`，然后启动服务。

```sh
npm start
```

打开 [http://127.0.0.1:8787/](http://127.0.0.1:8787/)。需要使用其他端口时，可运行 `TRANSLATOR_PORT=8788 npm start`。

麦克风和相机需要浏览器授权。双向同传会同时打开两条 Gemini 连接，两人轮流说话时效果更稳定。翻译请求中的文字、语音或用户选中的照片会发给 Gemini 处理。API 密钥由本地服务读取，应放在 Git 忽略的 `.env.local` 或进程环境变量中。

## GitHub Pages

打开 [GitHub Pages 版](https://wuxie2015.github.io/autoTranslator/)，在顶部输入你自己的 Gemini API 密钥。网页直接连接 Gemini，刷新页面后需要重新输入。密钥请只填在页面中，别提交到公开仓库。
