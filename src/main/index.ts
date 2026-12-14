import { app, BrowserWindow, nativeTheme, protocol } from 'electron'
import path from 'node:path'
import { registerIpc, broadcastRenderer } from './ipc'
import { IPC } from '../shared/api'
import { comfy } from './process'
import { canvasAgent } from './agent-process'
import { dsh } from './dsh-process'
import { installGuestGuards } from './guest-guard'
import { registerCanvasServer } from './canvas-server'
import { resolveAppearance, saveSettings, loadSettings } from './settings'
import { reconcileTheme } from './comfy-theme'
import { reconcileDshTheme, syncThemeToDsh } from './dsh-theme'
import { setMainLocale, t } from './i18n'
import type { Theme } from '../shared/appearance'

// canvas:// 特权协议：standard 保证 origin 稳定（localStorage/IndexedDB 可用），
// secure 使 fetch http://127.0.0.1（环回地址可信源）不受混合内容拦截；
// 必须在 app ready 之前注册
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'canvas',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }
])

// guest 弹窗 / 导航防火墙：模型链接广播给工作台，外链转系统浏览器
installGuestGuards({
  log: msg => comfy.pushLog('sys', msg),
  onModel: (_kind, url) => broadcastRenderer(IPC.navModelDownload, { url })
})

const gotLock = app.requestSingleInstanceLock()
let currentTheme: Theme = 'dark'

if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })

  void app.whenReady().then(() => {
    // 主题与语言：首次启动按系统补齐并落盘，之后以用户选择为准
    const { theme: savedTheme, locale } = resolveAppearance()
    const theme = reconcileDshTheme(reconcileTheme(savedTheme))
    if (theme !== savedTheme) saveSettings({ theme })
    currentTheme = theme
    nativeTheme.themeSource = theme
    setMainLocale(locale)
    // dsh 联动：把启动器主题写进 dsh 设置（dsh.start() 异步进行，落盘赶在其读取 patch 之前）
    if (loadSettings().syncDshTheme) syncThemeToDsh(theme)

    // 日志页只展示本次启动内容，历史在日志文件中存档
    comfy.pushLog('sys', t('app.logStartup', { version: app.getVersion() }))
    registerCanvasServer()
    registerIpc()
    createWindow(currentTheme)

    // 画布伴生服务：与窗口创建并发，不阻塞界面（未启用时跳过）
    if (loadSettings().canvasAgentEnabled) void canvasAgent.start()
    // DeepSeek Harness：同理由应用托管，首次启动要初始化 profile，不阻塞界面
    if (loadSettings().dshEnabled) void dsh.start()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(currentTheme)
    })
  })

  app.on('window-all-closed', () => {
    app.quit()
  })
}

function createWindow(theme: Theme): void {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1080,
    minHeight: 700,
    title: t('app.title'),
    backgroundColor: theme === 'light' ? '#eef1f8' : '#080b13',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      webviewTag: true
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}
