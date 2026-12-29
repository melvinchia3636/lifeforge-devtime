/* eslint-disable style/brace-style */

/* eslint-disable antfu/if-newline */
/* eslint-disable style/operator-linebreak */
import type { Got } from 'got'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { got } from 'got'

import osName from 'os-name'
import { v4 } from 'uuid'
import * as vscode from 'vscode'
import * as events from './events'
import { getDurationText } from './getDurationText'
import { getGitCurrentBranch, getGitOriginUrl } from './utils'

const OPEN_CODE_PLUGIN_SOURCE = `// Managed by Lifeforge Dev Time VS Code extension.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const bridgeFile = join(homedir(), '.lifeforge-codetime', 'opencode-bridge.json')

function sendActivity(eventType, directory) {
  try {
    const info = JSON.parse(readFileSync(bridgeFile, 'utf8'))
    if (!info || !info.port || !info.token) return
    const url = 'http://127.0.0.1:' + info.port + '/activity'
    void fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-codetime-token': info.token,
      },
      body: JSON.stringify({
        eventType,
        directory: directory || '',
        timestamp: Date.now(),
      }),
    }).catch(() => {})
  }
  catch {
    // Extension not running or bridge unavailable.
  }
}

export default {
  id: 'lifeforge-codetime',
  async setup(ctx) {
    const directory = (ctx.location && ctx.location.directory) || ''
    const disposables = []
    const track = async (hook) => {
      if (hook && typeof hook.dispose === 'function') disposables.push(hook)
    }
    if (ctx.session && ctx.session.hook) {
      await track(await ctx.session.hook('prompt', () => {
        sendActivity('opencodePrompt', directory)
      }))
      await track(await ctx.session.hook('context', () => {
        sendActivity('opencodeActivity', directory)
      }))
    }
    if (ctx.tool && ctx.tool.hook) {
      await track(await ctx.tool.hook('execute.after', () => {
        sendActivity('opencodeToolExecuted', directory)
      }))
    }
    return async () => {
      for (const disposable of disposables) {
        try {
          await disposable.dispose()
        }
        catch {}
      }
    }
  },
}
`

export class CodeTime {
  osName = osName()
  out: vscode.OutputChannel =
    vscode.window.createOutputChannel('Lifeforge Dev Time')

  private lastEventLogTime = 0
  private debounceTimer?: NodeJS.Timeout
  private openCodeServer?: http.Server
  private openCodeBridgeFile = path.join(
    os.homedir(),
    '.lifeforge-codetime',
    'opencode-bridge.json',
  )

  private debounce(func: any, wait: number) {
    return (...args: any) => {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = setTimeout(() => func.apply(this, args), wait)
    }
  }

  setURL() {
    vscode.window
      .showInputBox({
        password: false,
        placeHolder: 'Lifeforge Dev Time: Input Your Lifeforge API host URL',
      })
      .then((url) => {
        if (url && this.isURL(url)) {
          this.state.update('lifeforgeAPIHost', url)
          this.lifeforgeAPIHost = url
          this.getCurrentDuration(true)
        } else {
          vscode.window.showErrorMessage('Please enter a valid URL')
          this.statusBar.text =
            '$(clock) Lifeforge Dev Time: Cannot connect to Lifeforge'
          this.statusBar.tooltip = 'Enter Lifeforge API host URL'
          this.statusBar.command = 'codetime.getURL'
          this.lifeforgeAPIHost = ''
        }
      })
  }

  private statusBar: vscode.StatusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
  )

  public disposable!: vscode.Disposable
  state: vscode.Memento
  secrets: vscode.SecretStorage
  client: Got
  userId: number
  lifeforgeAPIHost: string = ''
  ingestToken: string = ''
  inter!: NodeJS.Timeout
  session: string
  constructor(state: vscode.Memento, secrets: vscode.SecretStorage) {
    this.state = state
    this.secrets = secrets
    this.userId = this.getUserId()
    this.initSetURL()
    this.client = got.extend({
      prefixUrl: this.lifeforgeAPIHost,
      responseType: 'json',
      headers: {
        'User-Agent': 'Lifeforge Dev Time Client',
      },
    })
    this.session = v4()
    this.init()
    this.loadToken()
  }

  private loadToken() {
    this.secrets.get('lifeforgeIngestToken').then((token) => {
      this.ingestToken = token || ''
      this.getCurrentDuration()
    })
  }

  setToken() {
    vscode.window
      .showInputBox({
        password: true,
        placeHolder: 'Lifeforge Dev Time: Input your code-time ingest token',
      })
      .then(async (token) => {
        const trimmed = token?.trim()
        if (!trimmed) return
        await this.secrets.store('lifeforgeIngestToken', trimmed)
        this.ingestToken = trimmed
        this.getCurrentDuration(true)
      })
  }

  getUserId(): number {
    return 2
  }

  isURL(url: string) {
    return /^https?:\/\/[^\s/$.?#].\S*$/.test(url)
  }

  initSetURL() {
    const stateURL = this.state.get<string>('lifeforgeAPIHost')
    this.lifeforgeAPIHost = stateURL || ''
    if (this.lifeforgeAPIHost === '') this.setURL()
  }

  private init(): void {
    this.statusBar.text = '$(clock) Lifeforge Dev Time: Initializing...'
    this.statusBar.show()
    this.setupEventListeners()
    this.startOpenCodeBridge()
    this.getCurrentDuration()
    this.inter = setInterval(() => {
      this.getCurrentDuration()
      // TODO: Upload Local Data
      // this.uploadLocalData();
    }, 60 * 1000)
  }

  private setupEventListeners(): void {
    // subscribe to selection change and editor activation events
    const disposables: vscode.Disposable[] = []
    vscode.workspace.onDidChangeTextDocument(this.onEdit, this, disposables)
    vscode.window.onDidChangeActiveTextEditor(this.onEditor, this, disposables)
    vscode.window.onDidChangeTextEditorSelection(
      this.onChangeTextEditorSelection,
      this,
      disposables,
    )
    vscode.window.onDidChangeTextEditorVisibleRanges(
      this.onChangeTextEditorVisibleRanges,
      this,
      disposables,
    )
    vscode.window.onDidChangeWindowState(this.onFocus, this, disposables)
    vscode.workspace.onDidSaveTextDocument(this.onSave, this, disposables)
    vscode.workspace.onDidCreateFiles(this.onCreate, this, disposables)
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codetime')) this.getCurrentDuration()
    })
    vscode.window.onDidChangeTerminalState(
      (terminal) => {
        if (terminal.state.isInteractedWith) {
          this.onChange(events.TERMINAL_INTERACTED, terminal)
        }
      },
      this,
      disposables,
    )
    vscode.window.onDidChangeActiveTerminal(
      (terminal) => {
        if (terminal) this.onChange(events.TERMINAL_ACTIVATED, terminal)
      },
      this,
      disposables,
    )
    this.setupTerminalShellIntegrationListeners(disposables)
    this.disposable = vscode.Disposable.from(...disposables)
  }

  private setupTerminalShellIntegrationListeners(
    disposables: vscode.Disposable[],
  ): void {
    interface ShellIntegrationLike {
      onDidEndCommandExecution: (listener: () => void) => vscode.Disposable
    }
    interface ShellIntegrationChangeEventLike {
      terminal: vscode.Terminal
      shellIntegration: ShellIntegrationLike
    }
    const terminalApi = vscode.window as unknown as {
      onDidStartTerminalShellIntegration?: (
        listener: (e: ShellIntegrationChangeEventLike) => void,
      ) => vscode.Disposable
      onDidChangeTerminalShellIntegration?: (
        listener: (e: ShellIntegrationChangeEventLike) => void,
      ) => vscode.Disposable
    }
    const attached = new WeakSet<ShellIntegrationLike>()
    const attach = (e: ShellIntegrationChangeEventLike) => {
      if (!e.shellIntegration || attached.has(e.shellIntegration)) return
      attached.add(e.shellIntegration)
      disposables.push(
        e.shellIntegration.onDidEndCommandExecution(() => {
          this.onChange(events.TERMINAL_COMMAND_EXECUTED, e.terminal)
        }),
      )
    }
    const startListener = terminalApi.onDidStartTerminalShellIntegration
    if (startListener) {
      disposables.push(startListener.call(vscode.window, (e) => attach(e)))
    }
    const changeListener = terminalApi.onDidChangeTerminalShellIntegration
    if (changeListener) {
      disposables.push(changeListener.call(vscode.window, (e) => attach(e)))
    }
  }

  private onEdit(e: vscode.TextDocumentChangeEvent) {
    let eventName = events.FILE_EDITED
    // 如果 document 是 output channel 的话，不记录
    if (e.document.uri.scheme === 'output') return

    if (
      e.contentChanges.length === 1 &&
      /\r\n|\n|\r/.test(e.contentChanges[0].text)
    ) {
      eventName = events.FILE_ADDED_LINE
      this.onChange(eventName)
    } else if (Math.random() > 0.9) {
      this.onChange(eventName)
    }
  }

  private onEditor(_e: vscode.TextEditor | undefined) {
    this.onChange(events.ACTIVATE_FILE_CHANGED)
  }

  private onChangeTextEditorSelection(
    e: vscode.TextEditorSelectionChangeEvent,
  ) {
    if (e.textEditor.document.uri.scheme === 'output') return

    if (Math.random() > 0.9) this.onChange(events.CHANGE_EDITOR_SELECTION)
  }

  private onChangeTextEditorVisibleRanges = this.debounce(
    (_e: vscode.TextEditorVisibleRangesChangeEvent) => {
      if (_e.textEditor.document.uri.scheme === 'output') return

      this.onChange(events.CHANGE_EDITOR_VISIBLE_RANGES)
    },
    300,
  ) // 300毫秒的节流时间

  private onFocus(_e: vscode.WindowState) {
    this.onChange(events.EDITOR_CHANGED)
  }

  private onCreate() {
    this.onChange(events.FILE_CREATED)
  }

  private onSave(_e: vscode.TextDocument) {
    this.onChange(events.FILE_SAVED)
  }

  platfromVersion = os.release()
  platfromArch = os.arch()

  private getOperationType(eventName = 'unknown'): 'read' | 'write' {
    switch (eventName) {
      case events.FILE_CREATED:
      case events.FILE_EDITED:
      case events.FILE_ADDED_LINE:
      case events.FILE_REMOVED:
      case events.FILE_SAVED:
      case events.TERMINAL_COMMAND_EXECUTED:
        return 'write'
      default:
        return 'read'
    }
  }

  private onChange(
    eventName = 'unknown',
    terminal?: vscode.Terminal,
    openCodeDirectory?: string,
  ) {
    const now = Date.now()
    if (now - this.lastEventLogTime < 30000) return
    this.lastEventLogTime = now
    const editor = vscode.window.activeTextEditor
    const workspaceName = vscode.workspace.name
    const workspaceRoot = vscode.workspace.workspaceFolders
    if (!openCodeDirectory && (!workspaceRoot || (!editor && !terminal))) return

    let project = workspaceName
    let lang = 'shell'
    let absoluteFilePath = ''
    let relativeFilePath = terminal?.name ?? ''
    if (openCodeDirectory) {
      project = path.basename(openCodeDirectory) || workspaceName
      lang = 'opencode'
      absoluteFilePath = openCodeDirectory
      relativeFilePath = 'opencode'
    } else if (terminal) {
      const shellIntegration = (
        terminal as vscode.Terminal & {
          shellIntegration?: { cwd?: vscode.Uri }
        }
      ).shellIntegration
      absoluteFilePath =
        shellIntegration?.cwd?.fsPath ?? workspaceRoot?.[0]?.uri.fsPath ?? ''
      if (workspaceName)
        relativeFilePath = `${terminal.name} - ${workspaceName}`
    } else if (editor) {
      const doc = editor.document
      lang = doc.languageId
      absoluteFilePath = doc.fileName
      relativeFilePath = vscode.workspace.asRelativePath(absoluteFilePath)
      if (relativeFilePath === absoluteFilePath)
        relativeFilePath = '[other workspace]'
    }

    if (relativeFilePath) {
      const time: number = Date.now()
      const gitCwd =
        openCodeDirectory || workspaceRoot?.[0]?.uri.fsPath || undefined
      const origin = getGitOriginUrl(gitCwd)
      const branch = getGitCurrentBranch(gitCwd)
      const data = {
        project,
        language: lang,
        relativeFile: relativeFilePath,
        absoluteFile: absoluteFilePath,
        editor: 'VSCode',
        platform: this.osName,
        eventTime: time,
        eventType: eventName,
        platformArch: this.platfromArch,
        plugin: 'VSCode',
        gitOrigin: origin,
        gitBranch: branch,
        operationType: this.getOperationType(eventName),
      }
      this.out.appendLine(JSON.stringify(data))
      // Post data
      if (this.lifeforgeAPIHost && this.ingestToken) {
        this.client
          .post('modules/code_time/eventLog', {
            searchParams: { token: this.ingestToken },
            json: data,
          })
          .catch((e: { response: { statusCode: number } }) => {
            this.out.appendLine(`Error: ${e}`)
            // TODO: Append Data To Local
          })
      }
    }
  }

  private startOpenCodeBridge() {
    try {
      fs.mkdirSync(path.dirname(this.openCodeBridgeFile), { recursive: true })
      const token = v4()
      const server = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/activity') {
          res.statusCode = 404
          res.end()
          return
        }
        if (req.headers['x-codetime-token'] !== token) {
          res.statusCode = 403
          res.end()
          return
        }
        let body = ''
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString()
          if (body.length > 10000) req.destroy()
        })
        req.on('end', () => {
          try {
            const payload = JSON.parse(body || '{}') as {
              eventType?: string
              directory?: string
            }
            const eventType =
              typeof payload.eventType === 'string'
                ? payload.eventType
                : events.OPENCODE_ACTIVITY
            const directory =
              (typeof payload.directory === 'string' && payload.directory) ||
              vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ||
              os.homedir()
            this.onChange(eventType, undefined, directory)
          } catch {}
          res.setHeader('content-type', 'application/json')
          res.end('{"ok":true}')
        })
      })
      server.on('error', (e) => {
        this.out.appendLine(`OpenCode bridge error: ${e}`)
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (address && typeof address === 'object') {
          fs.writeFileSync(
            this.openCodeBridgeFile,
            JSON.stringify({ port: address.port, token }),
          )
        }
      })
      this.openCodeServer = server
      this.installOpenCodePlugin()
    } catch (e) {
      this.out.appendLine(`Failed to start OpenCode bridge: ${e}`)
    }
  }

  private installOpenCodePlugin() {
    try {
      const configHome =
        process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
      const openCodeConfigDir = path.join(configHome, 'opencode')
      if (!fs.existsSync(openCodeConfigDir)) return
      const pluginsDir = path.join(openCodeConfigDir, 'plugins')
      fs.mkdirSync(pluginsDir, { recursive: true })
      const pluginFile = path.join(pluginsDir, 'lifeforge-codetime.ts')
      if (
        fs.existsSync(pluginFile) &&
        fs.readFileSync(pluginFile, 'utf8') === OPEN_CODE_PLUGIN_SOURCE
      ) {
        return
      }
      fs.writeFileSync(pluginFile, OPEN_CODE_PLUGIN_SOURCE)
    } catch (e) {
      this.out.appendLine(`Failed to install OpenCode plugin: ${e}`)
    }
  }

  private getCurrentDuration(showSuccess = false) {
    const key = vscode.workspace.getConfiguration('codetime').statusBarInfo
    if (this.lifeforgeAPIHost === '') {
      this.statusBar.text =
        '$(clock) Lifeforge Dev Time: Without Lifeforge API host URL'
      this.statusBar.tooltip = 'Enter Lifeforge API host URL'
      this.statusBar.command = 'codetime.getURL'
      return
    }
    if (this.ingestToken === '') {
      this.statusBar.text = '$(clock) Lifeforge Dev Time: Without ingest token'
      this.statusBar.tooltip = 'Enter Lifeforge code-time ingest token'
      this.statusBar.command = 'codetime.getToken'
      return
    }
    this.statusBar.command = 'codetime.toDashboard'
    this.statusBar.tooltip =
      'Lifeforge Dev Time: Head to the dashboard for statistics'
    let minutes = 60 * 24
    switch (key) {
      case 'today': {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
        const now = new Date(
          new Date().toLocaleString('en-US', { timeZone: tz }),
        )
        const hours = now.getHours()
        minutes = now.getMinutes()
        minutes += hours * 60
        break
      }
      case 'total': {
        minutes = 60 * 24 * 365 * 100
        break
      }
      case '24h': {
        minutes = 60 * 24
        break
      }
      default: {
        minutes = 60 * 24 * 365 * 100
        break
      }
    }
    this.client
      .get<{
        data: { minutes: number }
      }>('modules/code_time/user/minutes', {
        searchParams: { minutes, token: this.ingestToken },
      })
      .then((res) => {
        const { minutes } = res.body.data
        this.statusBar.text = `$(watch) ${getDurationText(minutes * 60 * 1000)}`
        if (showSuccess) {
          vscode.window.showInformationMessage(
            'Lifeforge Dev Time: Saved successfully, please check the status bar',
          )
        }
      })
      .catch((e) => {
        this.out.appendLine(`Error: ${e}`)
        this.statusBar.text =
          '$(clock) Lifeforge Dev Time: Cannot connect to Lifeforge'
      })
  }

  public codeTimeInStatBar() {
    vscode.window
      .showQuickPick(
        ['Total code time', '24h code time', 'Today code time'],
        {},
      )
      .then((v) => {
        let key = 'total'
        switch (v) {
          case '24h code time':
            key = '24h'
            break
          case 'Today code time':
            key = 'today'

            break
          default:
            break
        }
        vscode.workspace
          .getConfiguration('codetime')
          .update('statusBarInfo', key, true)
          .then(() => this.getCurrentDuration())
      })
  }

  public getURL() {
    return this.lifeforgeAPIHost
  }

  public dispose() {
    this.statusBar.dispose()
    this.disposable.dispose()
    clearInterval(this.inter)
    this.openCodeServer?.close()
    try {
      fs.rmSync(this.openCodeBridgeFile, { force: true })
    } catch {}
  }
}
