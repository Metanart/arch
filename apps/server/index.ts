import 'dotenv/config'

import { app, BrowserWindow, shell } from 'electron'
import { join } from 'path'
import { electronApp, is, optimizer } from '@electron-toolkit/utils'

import { createLogger } from '@arch/utils'

import { createDefaultSettings } from '@/Settings/entities'
import { setupSettingsIpcListeners } from '@/Settings/ipc'
import { SettingsRepo } from '@/Settings/repo'
import { createAppDataSource } from '@/Shared/database'
import { setupSharedIpcHandlers } from '@/Shared/ipc'
import { getDefaultAppPaths } from '@/Shared/utils'
import { setupSourcesIpcListeners } from '@/Sources/ipc'
import { createTasksOrchestrator, ITasksOrchestrator } from '@/Tasks/orchestrator'

import icon from '../../resources/icon.png?asset'

const logger = createLogger({ domain: 'Global', layer: 'StartApp', origin: 'Server main file' })

function createWindow(): BrowserWindow {
  logger.log('Creating main window')

  const mainWindow = new BrowserWindow({
    width: 1000,
    height: 600,
    x: 4,
    y: 4,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    logger.log('MainWindow ready to show')
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../client/index.html'))
  }

  return mainWindow
}

async function bootstrap(): Promise<void> {
  logger.log('Waiting for app to be ready...')
  await app.whenReady()

  logger.log('App ready')

  electronApp.setAppUserModelId('com.electron')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  logger.log('Initializing database...')
  const appDataSource = createAppDataSource(getDefaultAppPaths().dbFile)
  await appDataSource.initialize()
  logger.log('Database connected at', appDataSource.options.database)

  const existingSettings = await SettingsRepo.get()
  const defaultAppPaths = getDefaultAppPaths()

  if (!existingSettings) {
    await SettingsRepo.create(
      createDefaultSettings(defaultAppPaths.outputDir, defaultAppPaths.tempDir)
    )
  }

  logger.log('Setting up shared IPC handlers')
  setupSharedIpcHandlers()

  logger.log('Setting up settings IPC listeners')
  setupSettingsIpcListeners()

  logger.log('Setting up sources IPC listeners')
  setupSourcesIpcListeners()

  logger.log('Starting tasks orchestrator')
  tasksOrchestrator = createTasksOrchestrator()
  await tasksOrchestrator.start()

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

logger.log('Starting server')

let tasksOrchestrator: ITasksOrchestrator | null = null
let orchestratorStopped = false

bootstrap().catch((error) => {
  logger.error('Fatal bootstrap error', error)
  app.quit()
})

const ORCHESTRATOR_STOP_TIMEOUT_MS = 5_000

app.on('before-quit', (event) => {
  if (orchestratorStopped || !tasksOrchestrator) return
  event.preventDefault()
  orchestratorStopped = true
  // Если stop завис — всё равно выходим: незавершённые задачи
  // подберёт recovery при следующем старте
  const stopTimeout = new Promise<void>((resolve) => {
    setTimeout(resolve, ORCHESTRATOR_STOP_TIMEOUT_MS)
  })
  Promise.race([tasksOrchestrator.stop(), stopTimeout])
    .catch((error) => logger.error('Failed to stop tasks orchestrator', error))
    .finally(() => app.quit())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
