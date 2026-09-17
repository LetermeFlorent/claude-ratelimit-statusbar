// Faux module vscode pour les tests hors hote d'extension.
const commands = {};
const items = [];
let config = {};
let focused = true;

const configHandlers = [];
const windowStateHandlers = [];

class MarkdownString {
  constructor(value) { this.value = value || ''; this.isTrusted = false; }
  appendMarkdown(v) { this.value += v; return this; }
}

function createStatusBarItem(alignment, priority) {
  const item = {
    alignment, priority, text: '', color: undefined, tooltip: undefined,
    command: undefined, shown: false,
    show() { this.shown = true; }, hide() { this.shown = false; },
    dispose() { }
  };
  items.push(item);
  return item;
}

module.exports = {
  StatusBarAlignment: { Right: 2, Left: 1 },
  MarkdownString,
  workspace: {
    getConfiguration() {
      return { get(key) { return config[key]; } };
    },
    onDidChangeConfiguration(fn) { configHandlers.push(fn); return { dispose() { } }; }
  },
  window: {
    createStatusBarItem,
    get state() { return { focused }; },
    onDidChangeWindowState(fn) { windowStateHandlers.push(fn); return { dispose() { } }; }
  },
  commands: {
    registerCommand(name, fn) { commands[name] = fn; return { dispose() { } }; }
  },
  __commands: commands,
  __items: items,
  __setConfig(c) { config = c || {}; },
  __setFocused(v) { focused = v; },
  __reset() {
    for (const k in commands) delete commands[k];
    items.length = 0;
    config = {};
    focused = true;
    configHandlers.length = 0;
    windowStateHandlers.length = 0;
  }
};
