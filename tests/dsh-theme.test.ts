import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { mkTmpDir, rmTmpDir, electronMockFactory, freshImport, waitFor } from './helpers'

const h = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({
  ...electronMockFactory(() => h.userData),
  webContents: { fromId: () => null }
}))

type DshThemeModule = typeof import('../src/main/dsh-theme')

let dshTheme: DshThemeModule
let userData: string
let patchDir: string
let patchFile: string

/** dsh 设置 UI 落盘的同款结构：带注释 + 其他条目 + ui-theme 条目 */
const PATCH_WITH_UI_THEME = [
  '# dsh profile patch（由 dsh 设置服务维护）',
  '- id: dsh-market',
  '  name: "@deepseek-ai/dsh-market"',
  '  config:',
  '    enabled: true',
  '- id: ui-theme',
  '  name: "@deepseek-ai/dsh-client-ui-theme"',
  '  config:',
  '    preference: system',
  '    fontSize: medium',
  ''
].join('\n')

const PATCH_WITHOUT_UI_THEME = [
  '- id: dsh-market',
  '  name: "@deepseek-ai/dsh-market"',
  '  config:',
  '    enabled: true',
  ''
].join('\n')

function writePatch(text: string): void {
  fs.mkdirSync(patchDir, { recursive: true })
  fs.writeFileSync(patchFile, text)
}

beforeEach(async () => {
  userData = mkTmpDir()
  h.userData = userData
  patchDir = path.join(userData, 'dsh-home', 'profiles', 'web')
  patchFile = path.join(patchDir, 'cordis.patch.yml')
  dshTheme = await freshImport<DshThemeModule>('../src/main/dsh-theme')
})

afterEach(() => {
  rmTmpDir(userData)
})

describe('syncThemeToDsh', () => {
  it('dsh-home 不存在时不落盘、不预建目录', () => {
    dshTheme.syncThemeToDsh('dark')
    expect(fs.existsSync(path.join(userData, 'dsh-home'))).toBe(false)
  })

  it('已有 ui-theme 条目：只改 preference，保留注释与其余配置', () => {
    writePatch(PATCH_WITH_UI_THEME)
    dshTheme.syncThemeToDsh('dark')
    const text = fs.readFileSync(patchFile, 'utf8')
    expect(text).toContain('preference: dark')
    expect(text).toContain('# dsh profile patch（由 dsh 设置服务维护）')
    expect(text).toContain('- id: dsh-market')
    expect(text).toContain('fontSize: medium')
    expect(text).not.toContain('preference: system')
  })

  it('已是目标值时跳过写入（防自身写回触发监听回路）', () => {
    writePatch(PATCH_WITH_UI_THEME.replace('preference: system', 'preference: dark'))
    const before = fs.readFileSync(patchFile, 'utf8')
    const mtimeBefore = fs.statSync(patchFile).mtimeMs
    dshTheme.syncThemeToDsh('dark')
    expect(fs.readFileSync(patchFile, 'utf8')).toBe(before)
    expect(fs.statSync(patchFile).mtimeMs).toBe(mtimeBefore)
  })

  it('无 ui-theme 条目：追加完整条目', () => {
    writePatch(PATCH_WITHOUT_UI_THEME)
    dshTheme.syncThemeToDsh('light')
    const text = fs.readFileSync(patchFile, 'utf8')
    expect(text).toContain('- id: ui-theme')
    expect(text).toContain('  name: "@deepseek-ai/dsh-client-ui-theme"')
    expect(text).toContain('    preference: light')
    expect(text).toContain('enabled: true')
  })

  it('文件不存在时创建（dsh-home 已存在）', () => {
    fs.mkdirSync(patchDir, { recursive: true })
    dshTheme.syncThemeToDsh('dark')
    const text = fs.readFileSync(patchFile, 'utf8')
    expect(text).toContain('- id: ui-theme')
    expect(text).toContain('preference: dark')
  })

  it('条目存在但无 preference 字段：补进 config 块', () => {
    writePatch(
      [
        '- id: ui-theme',
        '  name: "@deepseek-ai/dsh-client-ui-theme"',
        '  config:',
        '    fontSize: medium',
        ''
      ].join('\n')
    )
    dshTheme.syncThemeToDsh('dark')
    const text = fs.readFileSync(patchFile, 'utf8')
    expect(text).toContain('    preference: dark')
    expect(text.indexOf('preference: dark')).toBeLessThan(text.indexOf('fontSize'))
  })
})

describe('watchDshTheme', () => {
  it('dsh 写入 dark/light 偏好时回调', async () => {
    writePatch(PATCH_WITH_UI_THEME)
    const cb = vi.fn()
    dshTheme.watchDshTheme(cb)
    writePatch(PATCH_WITH_UI_THEME.replace('preference: system', 'preference: dark'))
    await waitFor(() => cb.mock.calls.length > 0, 3000)
    expect(cb).toHaveBeenCalledWith('dark')
  })

  it('preference=system 不回调', async () => {
    writePatch(PATCH_WITH_UI_THEME)
    const cb = vi.fn()
    dshTheme.watchDshTheme(cb)
    // 触发一次无关改动（touch 同目录其他文件不应影响；重写同内容也不回调）
    writePatch(PATCH_WITH_UI_THEME)
    await new Promise(r => setTimeout(r, 500))
    expect(cb).not.toHaveBeenCalled()
  })
})

describe('reconcileDshTheme', () => {
  it('联动开启且 dsh 已持久化 light/dark 时以其为准', () => {
    writePatch(PATCH_WITH_UI_THEME.replace('preference: system', 'preference: dark'))
    expect(dshTheme.reconcileDshTheme('light')).toBe('dark')
  })

  it('preference=system 或无文件时维持启动器现值', () => {
    writePatch(PATCH_WITH_UI_THEME)
    expect(dshTheme.reconcileDshTheme('light')).toBe('light')
  })

  it('联动关闭时不读取 dsh 偏好', () => {
    fs.writeFileSync(
      path.join(userData, 'settings.json'),
      JSON.stringify({ syncDshTheme: false })
    )
    writePatch(PATCH_WITH_UI_THEME.replace('preference: system', 'preference: dark'))
    expect(dshTheme.reconcileDshTheme('light')).toBe('light')
  })
})