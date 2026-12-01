import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { editorInfoField, TFile, TFolder } from 'obsidian';
import type { App, Plugin } from 'obsidian';
import { FolderSuggest } from '../src/ui/folder-suggest';
import { ExtractModal } from '../src/ui/dialogs';
import { SixDotsSettingsTab, defaults } from '../src/obsidian/settings';
import type { Settings } from '../src/obsidian/settings';
import { Actions } from '../src/obsidian/actions';
import { parseSnapshot } from '../src/editor/markdown';
import { targetFor } from '../src/editor/context';
import { translator } from '../src/i18n';

interface SuggestInstance {
  input: HTMLInputElement;
  value: string;
  closed: boolean;
  selectSuggestion(folder: TFolder, evt: MouseEvent | KeyboardEvent): void;
  close(): void;
}
interface TextControl {
  value: string;
  inputEl: { value: string; disabled: boolean; setAttribute: ReturnType<typeof vi.fn> };
  onChangeCb?: (v: string) => void;
}
interface FakeEl {
  tag: string;
  text: string;
  children: FakeEl[];
  classList: { add: ReturnType<typeof vi.fn> };
  createEl(tag: string, info?: { text?: string; cls?: string; attr?: Record<string, string> }): FakeEl;
  setText(text: string): void;
  empty(): void;
}

const state = vi.hoisted(() => ({
  suggests: [] as SuggestInstance[],
  texts: [] as TextControl[],
  paths: [] as FakeEl[],
  buttons: [] as { label: string; click?: () => void }[],
  modals: [] as ExtractModal[],
}));

function makeEl(tag = 'div', info?: { text?: string; cls?: string }): FakeEl {
  const el: FakeEl = {
    tag,
    text: info?.text ?? '',
    children: [],
    classList: { add: vi.fn() },
    createEl(childTag, childInfo) {
      const child = makeEl(childTag, childInfo);
      this.children.push(child);
      if (childInfo?.cls === 'six-dots-path') state.paths.push(child);
      return child;
    },
    setText(text) { this.text = text; },
    empty() { this.children = []; },
  };
  return el;
}

vi.mock('obsidian', async () => {
  const { StateField } = await import('@codemirror/state');
  class TFile {
    stat = { mtime: 0, size: 0 };
    constructor(public path = 'Source.md') {}
    get name() { return this.path.split('/').at(-1)!; }
  }
  class TFolder {
    children: (TFile | TFolder)[] = [];
    constructor(public path: string) {}
    isRoot() { return this.path === '/'; }
  }
  class MarkdownView { file: TFile | null = null; data = ''; getMode() { return 'source'; } }
  class AbstractInputSuggest {
    value = '';
    closed = false;
    constructor(public app: App, public input: HTMLInputElement) {
      state.suggests.push(this as unknown as SuggestInstance);
    }
    setValue(value: string) { this.value = value; (this.input as unknown as { value: string }).value = value; }
    getValue() { return this.value; }
    close() { this.closed = true; }
  }
  class Modal {
    modalEl = makeEl('div');
    contentEl = makeEl('div');
    title = '';
    constructor(public app: App) {}
    setTitle(title: string) { this.title = title; }
    open() { (this as unknown as { onOpen(): void }).onOpen(); }
    close() { (this as unknown as { onClose(): void }).onClose(); }
  }
  class Setting {
    setName() { return this; }
    setDesc() { return this; }
    addToggle(cb: (c: { setValue(v: boolean): unknown; onChange(fn: () => void): unknown }) => void) {
      const api = { setValue: () => api, onChange: () => api }; cb(api); return this;
    }
    addDropdown(cb: (c: { addOptions(): unknown; setValue(): unknown; setDisabled(): unknown; onChange(): unknown }) => void) {
      const api = { addOptions: () => api, setValue: () => api, setDisabled: () => api, onChange: () => api }; cb(api); return this;
    }
    addText(cb: (control: unknown) => void) {
      const control: TextControl = {
        value: '',
        inputEl: { value: '', disabled: false, setAttribute: vi.fn() },
      };
      const api = {
        inputEl: control.inputEl,
        setValue(v: string) { control.value = v; control.inputEl.value = v; return api; },
        onChange(fn: (v: string) => void) { control.onChangeCb = fn; return api; },
      };
      cb(api);
      state.texts.push(control);
      return this;
    }
    addButton(cb: (btn: unknown) => void) {
      const entry: { label: string; click?: () => void } = { label: '' };
      const api = {
        setButtonText: (label: string) => { entry.label = label; return api; },
        setDisabled: () => api,
        setCta: () => api,
        onClick: (fn: () => void) => { entry.click = fn; return api; },
      };
      cb(api);
      state.buttons.push(entry);
      return this;
    }
  }
  class PluginSettingTab {
    containerEl = makeEl('div');
    constructor(public app: App, public plugin: Plugin) {}
    hide() {}
  }
  return {
    TFile, TFolder, MarkdownView, AbstractInputSuggest, Modal, Setting, PluginSettingTab,
    Platform: { isMobile: false }, Notice: class {},
    editorInfoField: StateField.define({ create: () => new MarkdownView(), update: value => value }),
  };
});

beforeEach(() => {
  state.suggests = [];
  state.texts = [];
  state.paths = [];
  state.buttons = [];
  state.modals = [];
});

function makeFolder(path: string): TFolder {
  return Object.assign(new TFolder(), { path, isRoot: () => path === '/' });
}

function makeApp(folders: string[]) {
  const folderObjs = folders.map(makeFolder);
  const root = folderObjs.find(f => f.isRoot()) ?? makeFolder('/');
  return {
    app: {
      vault: {
        getAllFolders: vi.fn(() => [...folderObjs]),
        getRoot: () => root,
        getAbstractFileByPath: vi.fn((path: string) => folderObjs.find(f => f.path === path) ?? null),
      },
      workspace: { getLeavesOfType: () => [] },
      fileManager: { generateMarkdownLink: () => '[[Note]]' },
      metadataCache: { getFirstLinkpathDest: () => null },
    } as unknown as App,
    folderObjs,
  };
}

describe('FolderSuggest and folder autocomplete integration', () => {
  it('lists root and nested folders, filters case-insensitively, renders / for root, and calls onPick', () => {
    const { app, folderObjs } = makeApp(['Projects/Alpha', '/', 'Archive', 'Notes/Sub']);
    const input = { value: '' } as HTMLInputElement;
    const onPick = vi.fn();
    const suggest = new FolderSuggest(app, input, onPick);
    const exposed = suggest as unknown as {
      getSuggestions(q: string): TFolder[];
      renderSuggestion(f: TFolder, el: HTMLElement): void;
      selectSuggestion(f: TFolder, evt: MouseEvent): void;
    };

    expect(exposed.getSuggestions('').map(f => f.path)).toEqual(['/', 'Archive', 'Notes/Sub', 'Projects/Alpha']);
    expect(exposed.getSuggestions('/').map(f => f.path)).toEqual(['/', 'Archive', 'Notes/Sub', 'Projects/Alpha']);
    expect(exposed.getSuggestions('sub').map(f => f.path)).toEqual(['Notes/Sub']);

    const rendered = makeEl('div');
    exposed.renderSuggestion(folderObjs.find(f => f.isRoot())!, rendered as unknown as HTMLElement);
    expect(rendered.text).toBe('/');
    exposed.renderSuggestion(folderObjs.find(f => f.path === 'Archive')!, rendered as unknown as HTMLElement);
    expect(rendered.text).toBe('Archive');

    exposed.selectSuggestion(folderObjs.find(f => f.isRoot())!, {} as MouseEvent);
    expect(input.value).toBe('/');
    expect(onPick).toHaveBeenCalledWith('/');
    expect(state.suggests[0]!.closed).toBe(true);
  });

  it('updates ExtractModal preview and submission folder when picking / or a subfolder, and closes on modal close', async () => {
    const { app, folderObjs } = makeApp(['/', 'Archive', 'Notes/Sub']);
    const submit = vi.fn(async () => null);
    const modal = new ExtractModal(app, translator('en'), { name: 'Note', folder: 'Notes/Sub', summary: 'Body' }, submit);
    modal.open();

    const suggest = state.suggests[0]!;
    expect(state.paths.at(-1)!.text).toBe('Destination: Notes/Sub/Note.md');

    suggest.selectSuggestion(folderObjs.find(f => f.isRoot())!, {} as MouseEvent);
    expect(state.paths.at(-1)!.text).toBe('Destination: Note.md');

    suggest.selectSuggestion(folderObjs.find(f => f.path === 'Archive')!, {} as MouseEvent);
    expect(state.paths.at(-1)!.text).toBe('Destination: Archive/Note.md');

    suggest.closed = false;
    let release!: () => void;
    submit.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(null); }));
    const extractBtn = state.buttons.at(-1)!;
    const pending = extractBtn.click?.();
    expect(suggest.closed).toBe(true);
    release();
    await pending;

    modal.close();
    expect(suggest.closed).toBe(true);
  });

  it('persists / in settings tab, closes old suggests on redraw/hide, and respects empty vs / extraction defaults', () => {
    const { app, folderObjs } = makeApp(['/', 'Archive']);
    const settings: Settings = { ...defaults };
    const save = vi.fn(async () => undefined);
    const refresh = vi.fn();
    const tab = new SixDotsSettingsTab(app, { plugin: {} as Plugin, settings, save, refresh, t: translator('en') });

    tab.display();
    const firstSuggest = state.suggests[0]!;
    firstSuggest.selectSuggestion(folderObjs.find(f => f.isRoot())!, {} as MouseEvent);
    expect(settings.folder).toBe('/');
    expect(save).toHaveBeenCalledTimes(1);

    // Reopening settings displays '/' and closes the previous suggest instance
    tab.display();
    expect(firstSuggest.closed).toBe(true);
    expect(state.texts.at(-1)!.value).toBe('/');

    const secondSuggest = state.suggests[1]!;
    tab.hide();
    expect(secondSuggest.closed).toBe(true);

    // Extraction from a subfolder note uses root when setting is '/' and source folder when setting is ''
    const file = Object.assign(new TFile(), { path: 'Deep/Sub/Source.md' });
    (app.vault.getAbstractFileByPath as ReturnType<typeof vi.fn>).mockImplementation((p: string) => p === file.path ? file : folderObjs.find(f => f.path === p) ?? null);
    const view = {
      state: EditorState.create({ doc: 'Paragraph', extensions: [editorInfoField] }),
      dom: { isConnected: true, nodeType: 1, closest: () => null, ownerDocument: { activeElement: null } },
      composing: false,
    };
    Object.assign(view.state.field(editorInfoField)!, { file });
    const snapshot = parseSnapshot('Paragraph');
    const target = targetFor(view as unknown as EditorView, snapshot.roots[0]!, snapshot)!;
    const actions = new Actions(app, translator('en'), () => settings);

    state.texts = [];
    actions.extract(view as unknown as EditorView, target);
    expect(state.texts[1]!.value).toBe('/');
    expect(state.paths.at(-1)!.text).toBe('Destination: Paragraph.md');

    settings.folder = '';
    state.texts = [];
    actions.extract(view as unknown as EditorView, target);
    expect(state.texts[1]!.value).toBe('Deep/Sub');
    expect(state.paths.at(-1)!.text).toBe('Destination: Deep/Sub/Paragraph.md');
  });
});
