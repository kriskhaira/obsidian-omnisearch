// The few parts of Obsidian that the plugin needs to start, for run.mjs

const page = window as unknown as {
  notices: string[]
  pluginSettings: unknown
  settingsSaves: number
}

export class Plugin {
  constructor(
    public app: unknown,
    public manifest: unknown
  ) {}
  addSettingTab(): void {}
  addCommand(): void {}
  addRibbonIcon(): HTMLElement {
    return document.createElement('div')
  }
  registerEvent(): void {}
  registerDomEvent(): void {}
  registerInterval(id: number): number {
    return id
  }
  registerObsidianProtocolHandler(): void {}
  async loadData(): Promise<unknown> {
    return page.pluginSettings
  }
  async saveData(): Promise<void> {
    page.settingsSaves++
  }
}

export class Notice {
  constructor(message: unknown) {
    page.notices.push(String(message))
  }
}

export class TFile {
  path = ''
  basename = ''
  stat = { mtime: 0 }
}

export class PluginSettingTab {}
export class Setting {}
export class Modal {}
export class MarkdownView {}

export const Platform = { isDesktop: false, isMobile: false, isIosApp: false }
export const normalizePath = (path: string): string => path
export const getLinkpath = (link: string): string => link
export const debounce = <T>(callback: T): T => callback
export const parseFrontMatterAliases = (): string[] => []
export const getAllTags = (): string[] => []
export const requestUrl = (): void => {}
export const getIcon = (): null => null
export const setIcon = (): void => {}
