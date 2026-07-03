import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { createOutputChannel } from './output-channel.js';
import { createStatusBar } from './status-bar.js';
import { ServerManager } from './server-manager.js';
import { TunnelManager } from './tunnel-manager.js';
import { LicenseManager } from './license-manager.js';
import { StatusTreeView } from './tree-view.js';
import { SetupPanel } from './setup-panel.js';

let serverManager: ServerManager | undefined;
let tunnelManager: TunnelManager | undefined;

async function ensurePassword(): Promise<void> {
  const config = vscode.workspace.getConfiguration('cursorRemote');
  const current = config.get<string>('webappPassword', '');
  if (current) return;

  const generated = randomBytes(16).toString('base64url');
  await config.update('webappPassword', generated, vscode.ConfigurationTarget.Global);

  vscode.window.showInformationMessage(
    `CursorRemote: A web client password has been generated: ${generated}`,
    'Copy to Clipboard',
    'Open Settings'
  ).then(action => {
    if (action === 'Copy to Clipboard') {
      vscode.env.clipboard.writeText(generated);
    } else if (action === 'Open Settings') {
      vscode.commands.executeCommand('workbench.action.openSettings', 'cursorRemote.webappPassword');
    }
  });
}

function resolveWebClientUrl(): string {
  const tunnelUrl = tunnelManager?.publicUrl;
  if (tunnelUrl) return tunnelUrl;
  return serverManager!.getLocalWebClientUrl();
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const outputChannel = createOutputChannel();
  const statusBarItem = createStatusBar(context);

  const licenseManager = new LicenseManager(context, () => {
    if (serverManager && serverManager.serverState === 'stopped') {
      serverManager.start();
    }
  });

  serverManager = new ServerManager(
    context,
    outputChannel,
    statusBarItem,
    () => licenseManager.getKey()
  );

  tunnelManager = new TunnelManager(context, outputChannel, serverManager);

  serverManager.on('health', () => {
    void tunnelManager!.onServerHealthy();
  });
  serverManager.on('serverStopped', () => {
    tunnelManager!.onServerStopped();
  });
  serverManager.on('started', () => {
    void tunnelManager!.checkCloudflaredInstalled();
  });

  serverManager.startDirWatcher();

  const extensionVersion = context.extension.packageJSON?.version ?? 'unknown';
  const treeView = new StatusTreeView(serverManager, licenseManager, tunnelManager, extensionVersion);

  tunnelManager.on('stateChanged', () => {
    treeView.refresh();
    SetupPanel.refreshIfOpen();
  });

  context.subscriptions.push(
    outputChannel,
    vscode.window.registerTreeDataProvider('cursorRemote.status', treeView),
    vscode.commands.registerCommand('cursorRemote.start', () => serverManager!.start()),
    vscode.commands.registerCommand('cursorRemote.stop', () => serverManager!.stop(true)),
    vscode.commands.registerCommand('cursorRemote.restart', async () => {
      await tunnelManager!.stop();
      await serverManager!.restart();
    }),
    vscode.commands.registerCommand('cursorRemote.openWebClient', async () => {
      const url = resolveWebClientUrl();
      await serverManager!.openUrl(url);
    }),
    vscode.commands.registerCommand('cursorRemote.copyTunnelUrl', () => tunnelManager!.copyPublicUrl()),
    vscode.commands.registerCommand('cursorRemote.openTunnelUrl', () => tunnelManager!.openPublicUrl()),
    vscode.commands.registerCommand('cursorRemote.showLogs', () => outputChannel.show()),
    vscode.commands.registerCommand('cursorRemote.enterLicenseKey', async () => {
      await licenseManager.promptForKey();
      treeView.refresh();
    }),
    vscode.commands.registerCommand('cursorRemote.buyLicense', () => licenseManager.openBuyLink()),
    vscode.commands.registerCommand('cursorRemote.clearLicenseKey', async () => {
      await licenseManager.clearKey();
      treeView.refresh();
    }),
    vscode.commands.registerCommand('cursorRemote.openSetup', () => SetupPanel.createOrShow(context, tunnelManager!)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('cursorRemote.cloudflare')) {
        void tunnelManager!.reload();
        treeView.refresh();
      }
      if (e.affectsConfiguration('cursorRemote.serverPort')) {
        void tunnelManager!.reload();
      }
    }),
  );

  ensurePassword().catch(err => {
    outputChannel.warn(`Password auto-generation failed: ${err}`);
  });

  const config = vscode.workspace.getConfiguration('cursorRemote');
  if (config.get<boolean>('autoStart', true)) {
    licenseManager.checkLicense().then(valid => {
      if (valid) {
        serverManager!.start();
      }
    });
  }
}

export async function deactivate(): Promise<void> {
  if (tunnelManager) {
    tunnelManager.dispose();
  }
  if (serverManager) {
    await serverManager.stop();
    serverManager.dispose();
  }
}
