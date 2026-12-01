import { describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { foldEffect, foldState } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import { editorInfoField } from 'obsidian';
import type { App, Command, Editor, PluginManifest } from 'obsidian';
import SixDots from '../src/main';
import { Controller } from '../src/editor/controller';
import { parseSnapshot } from '../src/editor/markdown';

const host = vi.hoisted(() => ({ commands: [] as Command[] }));

vi.mock('obsidian', async () => {
  const { StateField } = await import('@codemirror/state');
  class TFile { path = 'Test.md'; }
  class TFolder {}
  class MarkdownView {
    file = new TFile();
    editor = { getValue: () => '' };
    getMode() { return 'source'; }
  }
  class Plugin {
    app: App;
    manifest: PluginManifest;
    constructor(app: App, manifest: PluginManifest) { this.app = app; this.manifest = manifest; }
    async loadData() { return null; }
    async saveData() {}
    addCommand(command: Command) { host.commands.push(command); return command; }
    addSettingTab() {}
    registerEditorExtension() {}
    registerEvent() {}
  }
  return {
    TFile, TFolder, MarkdownView, Plugin,
    Platform: { isMobile: false, isIosApp: false },
    PluginSettingTab: class {}, Setting: class {}, Menu: class {}, Modal: class {},
    Notice: class {}, AbstractInputSuggest: class {},
    setIcon: vi.fn(), getLanguage: () => 'en',
    editorInfoField: StateField.define({ create: () => new MarkdownView(), update: value => value }),
  };
});

describe('duplicate-block and delete-block command availability', () => {
  it('matches menu availability across normal, ID, folded heading, read-only, multi-selection, and table contexts', async () => {
    host.commands = [];
    const app = {
      vault: { on: vi.fn(), getAbstractFileByPath: vi.fn() },
      workspace: { on: vi.fn() },
    } as unknown as App;
    const plugin = new SixDots(app, { id: 'six-dots', name: 'SixDots', version: '1.1.1', minAppVersion: '1.8.7', description: '', author: '' });
    await plugin.onload();

    const dupCmd = host.commands.find(c => c.id === 'duplicate-block')!;
    const delCmd = host.commands.find(c => c.id === 'delete-block')!;
    expect(dupCmd.name).toBe('Duplicate block');
    expect(delCmd.name).toBe('Delete block');

    const mdView = { file: { path: 'Test.md' }, getMode: () => 'source' };
    const doc = Object.assign(new EventTarget(), {
      defaultView: null,
      body: {
        createEl: () => Object.assign(new EventTarget(), { hidden: true, setAttribute: vi.fn(), remove: vi.fn(), classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() } }),
        createDiv: () => Object.assign(new EventTarget(), { hidden: true, remove: vi.fn(), style: {} }),
      },
    });
    let inTable = false;
    const view = {
      state: EditorState.create({ doc: 'Alpha\n\nBeta ^id\n\n# Folded\nBody', extensions: [editorInfoField, foldState] }),
      dom: Object.assign(new EventTarget(), { isConnected: true, nodeType: 1, closest: () => (inTable ? {} : null), ownerDocument: doc }),
      scrollDOM: Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ left: 0, top: 0, right: 500, bottom: 500 }) }),
      visibleRanges: [{ from: 0, to: 28 }],
      coordsAtPos: () => ({ left: 0, right: 10, top: 0, bottom: 20 }),
      requestMeasure: () => undefined,
      focus: vi.fn(),
      dispatch(tr: { state: EditorState }) { this.state = tr.state; },
    };
    Object.assign(view.state.field(editorInfoField)!, { file: mdView.file, editor: mdView });
    const controller = new Controller(view as unknown as EditorView, (plugin as unknown as { actions: never }).actions, () => undefined);
    controller.cache.adopt(parseSnapshot(view.state.doc.toString()), view.state.doc);
    (plugin as unknown as { controllers: Map<EditorView, Controller> }).controllers.set(view as unknown as EditorView, controller);
    const editor = mdView as unknown as Editor;

    // Plain paragraph: both enabled
    view.state = view.state.update({ selection: { anchor: 2 } }).state;
    expect(dupCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(true);
    expect(delCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(true);

    // Block with ID: duplicate disabled, delete enabled
    view.state = view.state.update({ selection: { anchor: view.state.doc.toString().indexOf('Beta') } }).state;
    expect(dupCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);
    expect(delCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(true);

    // Folded heading: both disabled
    const hFrom = view.state.doc.toString().indexOf('# Folded');
    view.state = view.state.update({
      selection: { anchor: hFrom + 2 },
      effects: foldEffect.of({ from: hFrom + 8, to: view.state.doc.length }),
    }).state;
    expect(dupCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);
    expect(delCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);

    // Multi-selection: both disabled
    view.state = view.state.update({ selection: { anchor: 0, head: 5 } }).state;
    expect(dupCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);
    expect(delCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);

    // Table focus: both disabled
    view.state = view.state.update({ selection: { anchor: 2 } }).state;
    inTable = true;
    expect(dupCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);
    expect(delCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);
    inTable = false;

    // Read-only editor: both disabled
    view.state = EditorState.create({ doc: 'Alpha', selection: { anchor: 2 }, extensions: [editorInfoField, EditorState.readOnly.of(true)] });
    Object.assign(view.state.field(editorInfoField)!, { file: mdView.file, editor: mdView });
    expect(dupCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);
    expect(delCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);

    // Sole list item with ambiguous parent list-level ID: delete disabled
    const ambigDoc = 'Para ^shared\n\n- only\n\n^shared';
    view.state = EditorState.create({ doc: ambigDoc, selection: { anchor: ambigDoc.indexOf('only') }, extensions: [editorInfoField, foldState] });
    Object.assign(view.state.field(editorInfoField)!, { file: mdView.file, editor: mdView });
    controller.cache.adopt(parseSnapshot(ambigDoc), view.state.doc);
    expect(delCmd.editorCheckCallback!(true, editor, mdView as never)).toBe(false);

    plugin.onunload();
  });
});
