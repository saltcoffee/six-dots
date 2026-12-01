import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { foldEffect, foldState } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import { editorInfoField, Platform, TFile } from 'obsidian';
import type { App } from 'obsidian';
import { Actions } from '../src/obsidian/actions';
import { parseSnapshot } from '../src/editor/markdown';
import type { Target } from '../src/editor/context';
import { defaults } from '../src/obsidian/settings';

interface CapturedItem {
  title: string;
  icon: string | null;
  disabled: boolean;
  checked: boolean | null;
  isLabel: boolean;
  click?: () => void;
}
interface CapturedMenu {
  items: CapturedItem[];
  shownAt: { x: number; y: number } | null;
  hidden: boolean;
  hide(): void;
  clickItem(titlePrefix: string, order?: 'click-first' | 'hide-first'): void;
}

const menuState = vi.hoisted(() => ({ menus: [] as CapturedMenu[], notices: [] as string[] }));

vi.mock('obsidian', async () => {
  const { StateField } = await import('@codemirror/state');
  class TFile { path = 'Test.md'; }
  class TFolder {}
  class MarkdownView { file = new TFile(); data = ''; getMode() { return 'source'; } }
  class Menu {
    items: CapturedItem[] = [];
    shownAt: { x: number; y: number } | null = null;
    hidden = false;
    private callback = () => undefined;
    constructor() { menuState.menus.push(this as unknown as CapturedMenu); }
    setUseNativeMenu() { return this; }
    onHide(callback: () => undefined) { this.callback = callback; }
    addSeparator() { return this; }
    addItem(cb: (item: unknown) => void) {
      const data: CapturedItem = { title: '', icon: null, disabled: false, checked: null, isLabel: false };
      const item = {
        setTitle(title: string) { data.title = title; return this; },
        setIcon(icon: string | null) { data.icon = icon; return this; },
        setDisabled(disabled: boolean) { data.disabled = disabled; return this; },
        setChecked(checked: boolean | null) { data.checked = checked; return this; },
        setIsLabel(isLabel: boolean) { data.isLabel = isLabel; return this; },
        onClick(fn: () => void) { data.click = fn; return this; },
      };
      cb(item);
      this.items.push(data);
      return this;
    }
    showAtPosition(point: { x: number; y: number }) { this.shownAt = point; return this; }
    hide() { if (!this.hidden) { this.hidden = true; this.callback(); } return this; }
    clickItem(titlePrefix: string, order: 'click-first' | 'hide-first' = 'click-first') {
      const found = this.items.find(i => i.title.startsWith(titlePrefix));
      if (!found || found.disabled || !found.click) throw new Error(`Cannot click ${titlePrefix}`);
      if (order === 'hide-first') { this.hide(); found.click(); }
      else { found.click(); this.hide(); }
    }
  }
  return {
    Menu, TFile, TFolder, MarkdownView,
    Platform: { isMobile: false },
    Notice: class { constructor(message: string) { menuState.notices.push(message); } },
    PluginSettingTab: class {}, Setting: class {}, AbstractInputSuggest: class {},
    stripHeading: (s: string) => s, stripHeadingForLink: (s: string) => s, resolveSubpath: () => null,
    editorInfoField: StateField.define({ create: () => new MarkdownView(), update: value => value }),
  };
});
vi.mock('../src/ui/dialogs', () => ({ ManagedModal: class {} }));

beforeEach(() => {
  Platform.isMobile = false;
  menuState.menus = [];
  menuState.notices = [];
});

function setup(docText = 'alpha\n\nbeta', foldFirst = false) {
  const win = new EventTarget(), doc = Object.assign(new EventTarget(), { defaultView: win });
  const file = new TFile();
  let state = EditorState.create({ doc: docText, extensions: [editorInfoField, foldState] });
  Object.assign(state.field(editorInfoField)!, { file });
  const snapshot = parseSnapshot(state.doc.toString());
  const block = snapshot.blocks.find(b => b.kind !== 'list' && b.from === 0) ?? snapshot.roots[0]!;
  if (foldFirst) state = state.update({ effects: foldEffect.of({ from: block.to, to: docText.length }) }).state;
  const view = {
    state,
    dom: { isConnected: true, nodeType: 1, closest: () => null, ownerDocument: doc },
    focus: vi.fn(),
    dispatch(tr: { state: EditorState }) { this.state = tr.state; },
  };
  const app = {
    vault: { getAbstractFileByPath: () => file },
    workspace: { getLeavesOfType: () => [] },
  } as unknown as App;
  const actions = new Actions(app, key => key, () => defaults);
  let hide = () => undefined;
  // The host's existing document scope hides the menu before any later document listeners.
  doc.addEventListener('keydown', event => { if ((event as KeyboardEvent).key === 'Escape') hide(); }, true);
  const onHide = vi.fn();
  const announce = vi.fn();
  const session = actions.showMenu(view as unknown as EditorView, {
    view: view as unknown as EditorView, file, path: file.path, doc: view.state.doc, block, snapshot,
  } as Target, { x: 12, y: 34 }, onHide, announce);
  hide = () => { session.hide(); };
  const key = (name: string) => {
    win.dispatchEvent(Object.assign(new Event('keydown'), { key: name }));
    doc.dispatchEvent(Object.assign(new Event('keydown'), { key: name }));
  };
  return { view, actions, menu: session, onHide, announce, key };
}

describe('host menu dismissal and focus', () => {
  it('restores Escape focus after the host has restored its saved focus', async () => {
    const { view, onHide, key } = setup();
    key('Escape');
    expect(onHide).toHaveBeenCalledOnce();
    expect(view.focus).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(view.focus).toHaveBeenCalledOnce();
    key('Escape');
    expect(view.focus).toHaveBeenCalledOnce();
  });

  it('cancels queued Escape focus restoration when unloading', async () => {
    const { view, actions, key } = setup();
    key('Escape'); actions.destroy();
    await Promise.resolve();
    expect(view.focus).not.toHaveBeenCalled();
  });

  it('does not reclaim focus when a menu is dismissed by an outside action', () => {
    const { view, menu, onHide } = setup();
    menu.hide();
    expect(onHide).toHaveBeenCalledOnce();
    expect(view.focus).not.toHaveBeenCalled();
  });

  it('does not reclaim focus during unload', () => {
    const { view, actions, onHide, key } = setup();
    actions.destroy(); key('Escape');
    expect(onHide).toHaveBeenCalledOnce();
    expect(view.focus).not.toHaveBeenCalled();
  });

  it('does not reclaim editor focus on Escape on mobile', async () => {
    Platform.isMobile = true;
    const { view, onHide, key } = setup();
    key('Escape');
    expect(onHide).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(view.focus).not.toHaveBeenCalled();
  });
});

describe('turn-into submenu and block action entries', () => {
  it.each(['click-first', 'hide-first'] as const)('switches to the turn-into submenu (%s) and fires session onHide only once', async order => {
    const { view, onHide } = setup();
    const main = menuState.menus[0]!;
    expect(main.items[0]!.isLabel).toBe(true);
    expect(main.items.some(i => i.title.startsWith('turnInto'))).toBe(true);
    expect(main.items.some(i => i.title === 'duplicateBlock' && i.icon === 'copy' && !i.disabled)).toBe(true);
    expect(main.items.some(i => i.title === 'deleteBlock' && i.icon === 'trash-2' && !i.disabled)).toBe(true);

    main.clickItem('turnInto', order);
    expect(onHide).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(onHide).not.toHaveBeenCalled();
    expect(menuState.menus).toHaveLength(2);
    const sub = menuState.menus[1]!;
    expect(sub.shownAt).toEqual({ x: 12, y: 34 });
    expect(sub.items[0]).toMatchObject({ title: 'turnInto', isLabel: true });
    expect(sub.items.find(i => i.title === 'paragraph')?.checked).toBe(true);

    sub.clickItem('heading 2');
    expect(view.state.doc.toString()).toBe('## alpha\n\nbeta');
    expect(onHide).toHaveBeenCalledOnce();
  });

  it('cancels a pending submenu switch when closed or invalidated before microtask', async () => {
    const { onHide, menu } = setup();
    menuState.menus[0]!.clickItem('turnInto');
    menu.hide();
    await Promise.resolve();
    expect(menuState.menus).toHaveLength(1);
    expect(onHide).toHaveBeenCalledOnce();

    menuState.menus = [];
    const stale = setup();
    menuState.menus[0]!.clickItem('turnInto');
    stale.view.state = stale.view.state.update({ changes: { from: 0, insert: 'x' } }).state;
    await Promise.resolve();
    expect(menuState.menus).toHaveLength(1);
    expect(stale.onHide).toHaveBeenCalledOnce();
  });

  it('restores focus on Escape from submenu and avoids reclaiming focus on outside click', async () => {
    const esc = setup();
    menuState.menus[0]!.clickItem('turnInto');
    await Promise.resolve();
    esc.key('Escape');
    expect(esc.onHide).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(esc.view.focus).toHaveBeenCalledOnce();

    menuState.menus = [];
    const outside = setup();
    menuState.menus[0]!.clickItem('turnInto');
    await Promise.resolve();
    menuState.menus[1]!.hide();
    await Promise.resolve();
    expect(outside.onHide).toHaveBeenCalledOnce();
    expect(outside.view.focus).not.toHaveBeenCalled();
  });

  it.each(['```\ncode\n```', '```\ncode\n```\n\n^code-id'])('hides turn-into for fenced code blocks (%s)', text => {
    setup(text);
    const main = menuState.menus[0]!;
    expect(main.items.some(i => i.title.startsWith('turnInto'))).toBe(false);
    expect(main.items.some(i => i.title === 'deleteBlock' && !i.disabled)).toBe(true);
  });

  it.each([
    { text: '- # Child heading', expected: 'paragraph — listItemChildren' },
    { text: '- | a | b |\n  |---|---|\n  | 1 | 2 |', expected: 'paragraph — listItemChildren' },
    { text: '-   item\n  bad', expected: 'paragraph — listItemIndent' },
    { text: '- [ ] <span title="a | b\n  | --- |\n  ">text</span>', expected: 'paragraph — unsafe' },
    { text: '> [!note]\n> [!tip]\n> body', expected: 'paragraph — calloutBodyHeader' },
  ])('keeps restricted formats disabled with reason in submenu: $expected', async ({ text, expected }) => {
    setup(text);
    menuState.menus[0]!.clickItem('turnInto');
    await Promise.resolve();
    const sub = menuState.menus[1]!;
    expect(sub.items.find(i => i.title === expected)?.disabled).toBe(true);
  });

  it('disables duplicate and delete on folded headings with foldHeading reason', () => {
    setup('# Title\nBody', true);
    const main = menuState.menus[0]!;
    expect(main.items.find(i => i.title.startsWith('duplicateBlock'))).toMatchObject({
      title: 'duplicateBlock — foldHeading',
      disabled: true,
    });
    expect(main.items.find(i => i.title.startsWith('deleteBlock'))).toMatchObject({
      title: 'deleteBlock — foldHeading',
      disabled: true,
    });
  });

  it('disables deleteBlock for sole list item with ambiguous parent list-level ID and disables paragraph turn-into for lists with list-level ID', async () => {
    const ambiguous = 'Para ^shared\n\n- only\n\n^shared';
    const win = new EventTarget(), doc = Object.assign(new EventTarget(), { defaultView: win });
    const file = new TFile();
    const state = EditorState.create({ doc: ambiguous, extensions: [editorInfoField, foldState] });
    Object.assign(state.field(editorInfoField)!, { file });
    const snap = parseSnapshot(ambiguous);
    const item = snap.blocks.find(b => b.kind === 'list-item')!;
    const view = { state, dom: { isConnected: true, nodeType: 1, closest: () => null, ownerDocument: doc }, focus: vi.fn() };
    const app = { vault: { getAbstractFileByPath: () => file }, workspace: { getLeavesOfType: () => [] } } as unknown as App;
    const actions = new Actions(app, key => key, () => defaults);
    actions.showMenu(view as unknown as EditorView, { view: view as unknown as EditorView, file, path: file.path, doc: state.doc, block: item, snapshot: snap } as Target, { x: 0, y: 0 }, vi.fn());
    expect(menuState.menus.at(-1)!.items.find(i => i.title.startsWith('deleteBlock'))).toMatchObject({
      title: 'deleteBlock — unsupported',
      disabled: true,
    });

    menuState.menus = [];
    setup('- first\n- second\n\n^list-id');
    menuState.menus[0]!.clickItem('turnInto');
    await Promise.resolve();
    expect(menuState.menus[1]!.items.find(i => i.title === 'paragraph — hasIds')?.disabled).toBe(true);

    // Block between two lists that would merge or nest disables deleteBlock in menu with unsafe reason
    for (const betweenLists of ['1. Before\n# Target\n1. After', '- first\n# Target\n  + second']) {
      menuState.menus = [];
      const bState = EditorState.create({ doc: betweenLists, extensions: [editorInfoField, foldState] });
      Object.assign(bState.field(editorInfoField)!, { file });
      const bSnap = parseSnapshot(betweenLists);
      const bView = { state: bState, dom: { isConnected: true, nodeType: 1, closest: () => null, ownerDocument: doc }, focus: vi.fn() };
      actions.showMenu(bView as unknown as EditorView, { view: bView as unknown as EditorView, file, path: file.path, doc: bState.doc, block: bSnap.roots[1]!, snapshot: bSnap } as Target, { x: 0, y: 0 }, vi.fn());
      expect(menuState.menus.at(-1)!.items.find(i => i.title.startsWith('deleteBlock'))).toMatchObject({
        title: 'deleteBlock — unsafe',
        disabled: true,
      });
    }
  });
});
