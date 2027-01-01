export class TFile {
  path = "";
  name = "";
  basename = "";
  extension = "";
}

export class FileSystemAdapter {
  constructor(private basePath = "/mock-vault") {}
  getBasePath(): string {
    return this.basePath;
  }
}

export class Notice {
  static messages: string[] = [];
  constructor(public message: string) {
    Notice.messages.push(message);
  }
}

export class Plugin {
  app: unknown;
  manifest: { dir?: string };
  registeredCommands: Array<{
    id: string;
    name: string;
    hotkeys?: Array<{ modifiers: string[]; key: string }>;
    editorCallback?: (...args: unknown[]) => unknown;
    checkCallback?: (checking: boolean) => boolean;
  }> = [];
  registeredExtensions: unknown[] = [];
  settingTabs: unknown[] = [];
  private storedData: unknown = null;

  constructor(app: unknown, manifest: { dir?: string } = { dir: ".obsidian/plugins/math-flow" }) {
    this.app = app;
    this.manifest = manifest;
  }
  async loadData(): Promise<unknown> {
    return this.storedData;
  }
  async saveData(data: unknown): Promise<void> {
    this.storedData = data;
  }
  addCommand(cmd: {
    id: string;
    name: string;
    hotkeys?: Array<{ modifiers: string[]; key: string }>;
    editorCallback?: (...args: unknown[]) => unknown;
    checkCallback?: (checking: boolean) => boolean;
  }): void {
    this.registeredCommands.push(cmd);
  }
  registerEditorExtension(ext: unknown): void {
    this.registeredExtensions.push(ext);
  }
  addSettingTab(tab: unknown): void {
    this.settingTabs.push(tab);
  }
}

export class PluginSettingTab {
  containerEl = document.createElement("div");
  constructor(public app: unknown, public plugin: unknown) {}
}

export class Setting {
  constructor(_el: HTMLElement) {}
  setName() {
    return this;
  }
  setHeading() {
    return this;
  }
  setDesc() {
    return this;
  }
  addDropdown() {
    return this;
  }
  addButton() {
    return this;
  }
  addToggle() {
    return this;
  }
  addTextArea() {
    return this;
  }
  addText() {
    return this;
  }
}

export class MarkdownView {}

export function renderMath(latex: string): HTMLElement {
  const span = document.createElement("span");
  span.textContent = latex;
  return span;
}

export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

export async function finishRenderMath(): Promise<void> {}
