/**
 * DeepSeek Harness (dsh) 主题联动 — 与 comfy-theme.ts 对 ComfyUI 的联动同构。
 *
 * dsh 是第三方锁版本应用（@deepseek-ai/dsh），其主题偏好由 @deepseek-ai/dsh-client-ui-theme
 * 插件持久化在 `$DSH_HOME/profiles/web/cordis.patch.yml` 用户区：
 *   - id: ui-theme
 *     config:
 *       preference: light | dark | system
 * dsh 自己的设置 UI 经内部 settings 服务写该文件（带文件锁 + Loader 热加载）；
 * 运行中的 dsh 不监听该文件的外部改动，因此启动器写入落盘（保证下次启动正确）后，
 * 还需向内嵌 dsh 页面直接注入 DOM（与 dsh boot 脚本同样的属性开关）实现即时生效、无需重载。
 *
 * 反向：fs.watch 该文件，用户在 dsh 设置里改主题 → 通知主进程更新启动器主题。
 * preference=system 解析结果随系统，不回传启动器。
 */
import fs from 'node:fs'
import path from 'node:path'
import { app, webContents } from 'electron'
import { dshHome } from './dsh-paths'
import { DEFAULT_DSH_PORT } from '../shared/api'
import { loadSettings } from './settings'
import type { Theme } from '../shared/appearance'

const PATCH_FILE_NAME = 'cordis.patch.yml'

function patchFile(): string {
  return path.join(dshHome(), 'profiles', 'web', PATCH_FILE_NAME)
}

/** 顶层 `- id: ui-theme` 条目（列 0 的 `- ` 才算下一个条目，缩进列表项不误判） */
const ENTRY_RE = /^-\s+id:\s*['"]?ui-theme['"]?\s*(?:#.*)?$/
const NEXT_ENTRY_RE = /^-\s/
const PREF_RE = /^(\s*)preference:\s*(.*?)(?:\s+#.*)?$/
const CONFIG_RE = /^\s*config:\s*(?:#.*)?$/

function unquote(v: string): string {
  return v.trim().replace(/^['"]|['"]$/g, '')
}

/** 定位 ui-theme 条目的行区间 [start, end)，end 为下一个顶层条目或文件尾 */
function findEntry(lines: string[]): [number, number] | null {
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (ENTRY_RE.test(lines[i])) {
      start = i
      break
    }
  }
  if (start < 0) return null
  for (let i = start + 1; i < lines.length; i++) {
    if (NEXT_ENTRY_RE.test(lines[i])) return [start, i]
  }
  return [start, lines.length]
}

function readPreference(lines: string[]): string | null {
  const block = findEntry(lines)
  if (!block) return null
  for (let i = block[0] + 1; i < block[1]; i++) {
    const m = lines[i].match(PREF_RE)
    if (m) return unquote(m[2])
  }
  return null
}

function readPatchPreference(): string | null {
  let text: string
  try {
    text = fs.readFileSync(patchFile(), 'utf8')
  } catch {
    return null
  }
  return readPreference(text.split('\n'))
}

/**
 * 启动对账（与 comfy-theme 的 reconcileTheme 同位）：联动开启且 dsh 已持久化
 * light/dark 偏好时以其为准；system/无文件/联动关闭则维持启动器现值。
 */
export function reconcileDshTheme(theme: Theme): Theme {
  if (!loadSettings().syncDshTheme) return theme
  const pref = readPatchPreference()
  return pref === 'dark' || pref === 'light' ? pref : theme
}

/**
 * 把启动器主题写入 dsh 的 ui-theme.preference（dark/light）。
 * 仅做目标行替换/追加，不重排整个 YAML（保留 dsh 写入的注释与其余配置）；
 * 已是目标值时跳过，避免自身写回触发监听回路。
 */
export function syncThemeToDsh(theme: Theme): void {
  // dsh 从未初始化（无 dsh-home）时无需联动，也不预建目录
  if (!fs.existsSync(dshHome())) return
  const file = patchFile()
  const preference = theme === 'dark' ? 'dark' : 'light'
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    /* 文件尚未创建 */
  }
  const lines = text === '' ? [] : text.split('\n')
  const block = findEntry(lines)
  if (block) {
    const [start, end] = block
    let prefIdx = -1
    for (let i = start + 1; i < end; i++) {
      if (PREF_RE.test(lines[i])) {
        prefIdx = i
        break
      }
    }
    if (prefIdx >= 0) {
      const m = lines[prefIdx].match(PREF_RE)
      if (m && unquote(m[2]) === preference) return
      lines[prefIdx] = `${m?.[1] ?? '    '}preference: ${preference}`
    } else {
      // 条目存在但无 preference 字段（理论上 dsh schema 默认会写入）：补进 config 块
      let cfgIdx = -1
      for (let i = start + 1; i < end; i++) {
        if (CONFIG_RE.test(lines[i])) {
          cfgIdx = i
          break
        }
      }
      if (cfgIdx >= 0) lines.splice(cfgIdx + 1, 0, `    preference: ${preference}`)
      else lines.splice(start + 1, 0, `  config:`, `    preference: ${preference}`)
    }
  } else {
    // 无 ui-theme 条目：追加完整条目（dsh 设置 UI 首次写入时的同款结构）
    if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('')
    lines.push(
      '- id: ui-theme',
      '  name: "@deepseek-ai/dsh-client-ui-theme"',
      '  config:',
      `    preference: ${preference}`
    )
  }
  // 与 dsh 自身的原子写（临时文件 + rename）不同，这里是尽力而为的直接写：
  // 冲突窗口极小（仅当用户恰好在 dsh 设置 UI 里同时改动），last-writer-wins 可接受
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.join('\n'), 'utf8')
}

let watcherInstalled = false

/**
 * 监听 dsh profile 目录中 cordis.patch.yml 的变化（dsh 用临时文件 + rename 原子写，
 * 因此监听目录而非文件本身），去抖 200ms 后读取 preference；light/dark 才回调。
 * profiles/web 目录可能要到 dsh 首次启动才创建：未就绪时每 5s 重试（最多 10 分钟）。
 */
export function watchDshTheme(cb: (theme: Theme) => void): void {
  if (watcherInstalled) return
  const dir = path.dirname(patchFile())
  const install = (): boolean => {
    if (!fs.existsSync(dir)) return false
    let timer: NodeJS.Timeout | null = null
    try {
      fs.watch(dir, (_e, filename) => {
        if (filename && filename !== PATCH_FILE_NAME) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          const pref = readPatchPreference()
          if (pref === 'dark' || pref === 'light') cb(pref)
        }, 200)
      })
      return true
    } catch {
      return false
    }
  }
  if (install()) {
    watcherInstalled = true
    return
  }
  let tries = 0
  const retry = setInterval(() => {
    if (install() || ++tries >= 120) {
      clearInterval(retry)
      watcherInstalled = true
    }
  }, 5000)
  retry.unref?.()
}

/** 运行中的 dsh 内嵌页 guest（webview）webContents id 集合 */
const dshGuests = new Set<number>()

function isDshUrl(url: string): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1') return false
    const s = loadSettings()
    return u.port === String(s.dshPort || DEFAULT_DSH_PORT) || u.port === String(DEFAULT_DSH_PORT)
  } catch {
    return false
  }
}

/** 跟踪所有内嵌 dsh 页面的 webview guest（Harness 标签页 + 画布停靠栏） */
export function initDshGuestTracking(): void {
  app.on('web-contents-created', (_e, contents) => {
    if (contents.getType() !== 'webview') return
    const check = (): void => {
      try {
        if (isDshUrl(contents.getURL())) dshGuests.add(contents.id)
      } catch {
        /* guest 已销毁 */
      }
    }
    contents.on('did-navigate', check)
    contents.on('did-navigate-in-page', check)
    contents.on('destroyed', () => dshGuests.delete(contents.id))
    check()
  })
}

function injectInto(wc: Electron.WebContents, theme: Theme): void {
  // 与 dsh boot 脚本 / ThemePresenter 相同的 DOM 效果：html 数据集 + color-scheme + body 属性，
  // 调色板全部由 body[data-ds-dark-theme] 选择器驱动（design-platform.css），无需逐 token 内联
  const js = `(() => {
  let tries = 0
  const apply = () => {
    if (!document.body) {
      if (tries++ < 50) setTimeout(apply, 100)
      return
    }
    document.documentElement.dataset.dsThemeSource = ${JSON.stringify(theme)}
    document.documentElement.style.colorScheme = ${JSON.stringify(theme)}
    document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'})
  }
  apply()
})()`
  void wc.executeJavaScript(js).catch(() => {})
}

/** 把目标主题即时注入所有运行中的 dsh 内嵌页（无需重载；落盘值保证下次启动一致） */
export function injectDshTheme(theme: Theme): void {
  for (const id of dshGuests) {
    const wc = webContents.fromId(id)
    if (!wc || wc.isDestroyed()) {
      dshGuests.delete(id)
      continue
    }
    let url = ''
    try {
      url = wc.getURL()
    } catch {
      continue
    }
    if (!isDshUrl(url)) continue
    injectInto(wc, theme)
  }
}