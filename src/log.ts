import * as vscode from 'vscode';

/** "FlowLens" in the Output panel: what FlowLens did and what went wrong. */
export const log = vscode.window.createOutputChannel('FlowLens', { log: true });
