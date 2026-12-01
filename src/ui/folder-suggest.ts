import { AbstractInputSuggest } from 'obsidian';
import type { App, TFolder } from 'obsidian';

/** Vault folder autocomplete supporting `/` for the vault root. */
export class FolderSuggest extends AbstractInputSuggest<TFolder> {
  constructor(app: App, input: HTMLInputElement, private onPick?: (path: string) => void) {
    super(app, input);
  }

  protected getSuggestions(query: string): TFolder[] {
    const normalized = query.trim().toLowerCase();
    const folders = this.app.vault.getAllFolders(true)
      .sort((a, b) => (a.isRoot() ? '' : a.path).localeCompare(b.isRoot() ? '' : b.path));
    if (!normalized || normalized === '/') return folders;
    return folders.filter(folder => (folder.isRoot() ? '/' : folder.path).toLowerCase().includes(normalized));
  }

  renderSuggestion(folder: TFolder, el: HTMLElement): void {
    el.setText(folder.isRoot() ? '/' : folder.path);
  }

  selectSuggestion(folder: TFolder): void {
    const value = folder.isRoot() ? '/' : folder.path;
    this.setValue(value);
    this.onPick?.(value);
    this.close();
  }
}
