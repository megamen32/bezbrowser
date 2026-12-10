# JavaScript SDK и постоянная консоль

`src/browser-sdk.mjs` — небольшой клиент поверх публичных MCP tools BezBrowser. `src/browser-console.mjs` запускает локальный Node.js REPL. Объекты, переменные и функции сохраняются между введёнными командами; поддерживается top-level `await`.

## Запуск

```bash
npm ci --ignore-scripts
npm run console -- --config /absolute/private/config.json
```

При необходимости задайте `--url https://your-server.example/mcp` и `--browser exact-browser-id`. По умолчанию endpoint и bearer token читаются из существующей приватной конфигурации сервера. Token не передаётся параметром командной строки и не печатается. Требуются HTTPS или loopback HTTP. Если подключено несколько browser profiles, выберите точный ID из `await browser.status()`.

Консоль предназначена для доверенных локальных скриптов оператора и имеет обычные права Node.js. Это не изолированная песочница. Введённый код не отправляется как JavaScript на MCP-сервер; SDK преобразует методы в отдельные MCP commands.

## Работа со вкладкой

```js
await browser.status()
await browser.tabs.list()
const tab = await browser.tabs.new('https://example.com')
const snapshot = await tab.snapshot({limit: 100})
```

Существующую вкладку можно захватить через `await browser.tabs.get(123)`. SDK сохраняет browser/session/lease ID. Повторный `get` того же объекта использует сохранённый lease для renewal. Чужой lease не забирается без явно заданного `force:true`. После истечения или передачи аренды устаревшие действия отклоняются.

```js
const button = tab.playwright.getByRole('button', {name: 'Продолжить', exact: true})
await button.waitFor({state: 'enabled', timeout: 10000})
await button.click()
await tab.playwright.waitForURL('https://example.com/result*')
await tab.markDeliverable()
await browser.finalize()
```

`browser.finalize()` закрывает созданные этой сессией временные вкладки, освобождает пользовательские и вкладки результата, сохраняет handoff metadata. `.exit` лишь отключает консоль; финализация не запускается скрытно.

## Локаторы и чтение

```js
const form = tab.playwright.getByRole('form', {name: 'Регистрация'})
await form.getByLabel('Email', {exact: true}).fill('name@example.test')
await form.getByRole('checkbox', {name: 'Согласен'}).check()
await form.locator('select').selectOption({label: 'Germany'})
const frame = tab.playwright.frameLocator('iframe.payment')
await frame.getByLabel('Name').fill('Example')
```

Доступны `locator`, `getByRole`, `getByText`, `getByLabel`, `getByPlaceholder`, `getByTestId`; у locators — `filter`, `nth/first/last`, `and/or`, descendant scopes, `click/dblclick`, `fill/type`, `press/pressSequentially`, `check/uncheck/setChecked`, `selectOption`, `hover`, `scroll`, `dragTo`, `read/count/all`, `innerText/textContent/allTextContents/getAttribute/isEnabled/isVisible/waitFor`.

Это документированный subset, а не импорт Playwright и не обещание совместимости с произвольным Playwright-скриптом. `read()` возвращает bounded semantic data и явные признаки усечения; `innerText` нормализует whitespace так же, как DOM слой и допускает до 65 536 символов. `allTextContents` допускает до 1 000 узлов по 4 000 символов с общим бюджетом ответа. Если текст усечён, эти строковые helpers возвращают `TEXT_TRUNCATED`, а не выдают неполный текст за полный. Для больших документов используйте `content.read()` или более узкую область. Ошибка неоднозначного локатора не приводит к выбору первого элемента.

`tab.dom_cua` предоставляет ref-oriented `get_visible_dom`, `click`, `double_click`, `type`, `keypress`, `scroll`. Аргумент `node_id` — точный ref из снимка. `tab.cua` предоставляет существующие координатные click/type/key/move/wheel, без дополнительных semantic проверок.

## File chooser и downloads

```js
const chooserPromise = tab.playwright.waitForEvent('filechooser', {timeout: 30000})
await tab.playwright.getByRole('button', {name: 'Загрузить'}).click()
const chooser = await chooserPromise
await chooser.setFiles(['/absolute/path/on/browser-host/report.pdf'])
```

Наблюдение ставится перед действием; действие ждёт только короткую команду arm. Status polls не удерживают tab queue в ожидании ещё не выполненного клика. При ошибке arm действие не начинается; можно явно вызвать новый `waitForEvent`, чтобы повторно поставить наблюдение.

Вместо browser-host path можно передать массив `{name,mimeType,data}`, где `data` — base64. Путь с компьютера агента автоматически не переносится к Chrome. Ограничения описаны в [FEATURES.md](FEATURES.md).

```js
const downloadPromise = tab.playwright.waitForEvent('download', {timeout: 60000})
await tab.playwright.getByRole('link', {name: 'Скачать'}).click()
const download = await downloadPromise
const browserHostPath = await download.path()
```

`.path()` ждёт complete, возвращает browser-host filename либо `null`, если Chrome его не предоставил. Interrupted и timeout вызывают ошибку. Прямой `locator.downloadMedia()` ищет `href/src` и вызывает `browser_files_download`; результат — snapshot download API, его можно отслеживать через `browser_files_status`. Произвольные `blob:` и защищённые streaming media не обещаны.

## JavaScript dialogs

Синхронный `prompt` способен удерживать ответ на исходный click/evaluate. Используйте concurrent helper:

```js
await tab.playwright.withDialog(
  dialog => dialog.accept('ответ'),
  () => tab.playwright.getByRole('button', {name: 'Открыть вопрос'}).click(),
  {timeout: 10000}
)
```

Либо отдельно `await tab.getJsDialog()` и `dialog.accept(text)` / `dialog.dismiss()` параллельно запущенному действию. Dialog control проверяет тот же lease, но проходит отдельно от обычной очереди вкладки. Helper ждёт один диалог; он не отвечает автоматически на все дальнейшие модальные окна.

## Остальные методы

- `tab.goto/back/forward/reload`, `tab.screenshot`, `tab.evaluate(expression)` и `tab.cdp(method,params,sessionId)`.
- `tab.clipboard.read/readText/write/writeText/paste`, `tab.dev.logs/events`.
- `tab.content.read/export` и `tab.webmcp.discover/invoke`. Discover дополняет tool metadata текущим generation; invoke принимает выбранный объект tool.
- `tab.auth.request/status/apply/cancel`; secret вводит пользователь в extension popup.
- `tab.markDeliverable/markHandoff/requestUserTakeover/resume/release/close`.
- `browser.management.windows/bookmarks/groups/sessions/audit`; `browser.user.openTabs/history`.

`tab.evaluate` возвращает CDP response, значение находится в `result.value`. Screenshot возвращает `{image:{data,mimeType}}`. Его можно сохранить в локальном доверенном скрипте:

```js
const fs = await import('node:fs/promises')
const shot = await tab.screenshot({clip:{x:0,y:0,width:800,height:600},scale:'css'})
await fs.writeFile('/absolute/output/screenshot.png', Buffer.from(shot.image.data,'base64'))
```

## Подключение из программы

```js
import {connectBrowser} from './src/browser-sdk.mjs'
const connection = await connectBrowser({
  url: process.env.BEZBROWSER_MCP_URL,
  token: process.env.BEZBROWSER_TOKEN,
  clientId: 'my-agent',
  browserId: 'exact-profile-id'
})
try {
  const tab = await connection.browser.tabs.new('https://example.com')
  console.log(await tab.snapshot())
  await tab.markDeliverable()
  await connection.browser.finalize()
} finally {
  await connection.close()
}
```

Для другого MCP transport используйте `createBrowser({callTool,browserId,sessionId,owner})`, где `callTool(name,args)` возвращает MCP result или непосредственный результат BezBrowser. SDK не повторяет изменяющее действие при `OUTCOME_UNKNOWN`. Исследуйте сохранённый command receipt и текущее состояние страницы перед следующим действием.
