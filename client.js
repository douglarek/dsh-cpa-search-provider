window.__ModuleLoader__.load({
  id: '@douglarek/dsh-cpa-search-provider',
  factory() {
    const TASK_URL = '/api/cpa-fetch/browser/task'
    const RESULT_URL = '/api/cpa-fetch/browser/result'
    const WORKSPACE = 'cpa-fetch'
    const DEFAULT_BUDGET_MS = 20000
    const EXTRACT = `(() => {
      const node = document.querySelector('#js_content') || document.querySelector('article') || document.querySelector('main') || document.body
      const title = (document.querySelector('#activity-name')?.innerText || document.title || '').trim()
      const text = (node?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 200000)
      return { title, text, url: location.href }
    })()`

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    const coded = (code, message) => {
      const error = new Error(message)
      error.code = code
      return error
    }

    const once = (target, event, timeoutMs) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          target.removeEventListener(event, handler)
          reject(coded('WEB_BROWSER_TIMEOUT', `Timed out waiting for ${event}`))
        }, timeoutMs)
        const handler = (payload) => {
          clearTimeout(timer)
          resolve(payload)
        }
        target.addEventListener(event, handler, { once: true })
      })

    function waitForLoad(view, timeoutMs) {
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer)
          view.removeEventListener('did-finish-load', onFinish)
          view.removeEventListener('did-fail-load', onFail)
        }
        const onFinish = () => {
          const current = typeof view.getURL === 'function' ? view.getURL() : ''
          if (!current || current.startsWith('about:blank')) return
          cleanup()
          resolve(current)
        }
        const onFail = (event) => {
          if (event?.errorCode === -3) return
          cleanup()
          reject(coded('WEB_BROWSER_FAILED', `Navigation failed: ${event?.errorDescription ?? event?.errorCode ?? 'unknown'}`))
        }
        const timer = setTimeout(() => {
          cleanup()
          reject(coded('WEB_BROWSER_TIMEOUT', 'The page did not finish loading'))
        }, timeoutMs)
        view.addEventListener('did-finish-load', onFinish)
        view.addEventListener('did-fail-load', onFail)
      })
    }

    async function extractText(view) {
      const deadline = Date.now() + 1500
      let extract = null
      while (Date.now() < deadline) {
        extract = await view.executeJavaScript(EXTRACT, true)
        if (extract?.text) return extract
        await sleep(150)
      }
      return extract
    }

    async function render(url, budgetMs) {
      const browser = globalThis.dshDesktop?.browser
      if (!browser?.acquire) throw coded('WEB_BROWSER_UNAVAILABLE', 'The desktop browser bridge is unavailable')
      const started = Date.now()
      const remaining = () => Math.max(1500, budgetMs - (Date.now() - started))
      const reservation = await browser.acquire(WORKSPACE)
      const view = document.createElement('webview')
      view.setAttribute('partition', reservation.partition)
      view.setAttribute('src', `about:blank#${reservation.lease}`)
      view.style.cssText = 'position:fixed;left:-9999px;top:0;width:1280px;height:900px;opacity:0;pointer-events:none'
      try {
        document.body.appendChild(view)
        await once(view, 'dom-ready', 5000)
        const loaded = waitForLoad(view, remaining())
        Promise.resolve(view.loadURL(url)).catch(() => {})
        const finalUrl = await loaded
        if (/wappoc_appmsgcaptcha/.test(finalUrl)) {
          throw coded('WEB_BLOCKED_INTERSTITIAL', 'The page returned a verification interstitial')
        }
        const extract = await extractText(view)
        if (extract?.text && extract.text.includes('环境异常') && /完成验证|验证后即可继续访问/.test(extract.text)) {
          throw coded('WEB_BLOCKED_INTERSTITIAL', 'The page rendered a verification interstitial')
        }
        if (!extract?.text) throw coded('WEB_EMPTY_BODY', 'The page produced no text')
        return { ...extract, url: finalUrl }
      } finally {
        view.remove()
        await Promise.resolve(browser.release(reservation.lease)).catch(() => {})
      }
    }

    return {
      apply(ctx) {
        if (!globalThis.dshDesktop?.browser?.acquire) return
        let stopped = false
        ctx.effect(() => () => { stopped = true }, 'dsh-cpa-search-provider: browser bridge')
        void (async () => {
          while (!stopped) {
            try {
              const response = await fetch(`${TASK_URL}?wait=20000`, { cache: 'no-store' })
              if (response.status === 204) {
                await sleep(250)
                continue
              }
              if (!response.ok) {
                await sleep(2000)
                continue
              }
              const task = await response.json()
              const budget = Number(task?.timeoutMs) > 0 ? Number(task.timeoutMs) : DEFAULT_BUDGET_MS
              let result
              try {
                result = { id: task.id, ok: true, ...(await render(task.url, budget)) }
              } catch (error) {
                result = {
                  id: task.id,
                  ok: false,
                  code: error?.code ?? 'WEB_BROWSER_FAILED',
                  error: String(error?.message ?? error),
                }
              }
              await fetch(RESULT_URL, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(result),
              })
            } catch {
              await sleep(2000)
            }
          }
        })()
      },
    }
  },
})
