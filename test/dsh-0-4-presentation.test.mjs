import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { createRoot } from 'react-dom/client';

const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const reasoningSlot = 'conversation.chat.reasoning.body';

// Load the built client and hand the chat renderer the DSH 0.4 node-slot hooks.
function mount(t, policy) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    url: 'https://qa.test/',
  });
  const saved = { window: globalThis.window, document: globalThis.document, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById('root'));
  const cleanups = [];
  const visibility = [];
  const presentationCalls = [];
  t.after(async () => {
    await React.act(() => root.unmount());
    for (const cleanup of cleanups.reverse()) if (typeof cleanup === 'function') cleanup();
    dom.window.close();
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = saved.act;
  });
  let plugin;
  let View;
  let injected;
  dom.window.__ModuleLoader__ = {
    load({ factory }) { plugin = factory(name => name === 'react' ? React : {}); },
  };
  runInNewContext(bundle, {
    window: dom.window, document: dom.window.document, console, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  plugin.apply({
    get: name => name === 'slots' ? {
      inject(_name, register) { cleanups.push(register()); },
      spec(name) { return name === reasoningSlot ? { kind: 'single', scope: 'session' } : undefined; },
      register(meta, component) {
        if (meta.key === 'assistant-step') { View = component; injected = meta.inject?.('qa-session'); }
        return () => {};
      },
    } : undefined,
    effect(fn) { cleanups.push(fn()); },
    interval() { return () => {}; },
  });
  assert.equal(typeof View, 'function', 'client registers its assistant renderer');

  function useGroupAction(hidden, reveal) {
    const ref = React.useRef(null);
    React.useLayoutEffect(() => {
      visibility.push({ hidden });
      const element = ref.current;
      if (element === null) return;
      if (hidden) element.setAttribute('hidden', 'until-found');
      else element.removeAttribute('hidden');
    }, [hidden, reveal]);
    return ref;
  }

  function usePresentation(selector) {
    presentationCalls.push(selector);
    return selector(typeof policy === 'function' ? policy() : policy);
  }

  function useDisclosure() {
    return disclosure;
  }

  let disclosure = {
    expanded: false,
    setExpanded() {},
    toggle() { this.setExpanded(!this.expanded); },
  };

  function render(props) {
    return root.render(React.createElement(View, {
      ...injected,
      sessionId: 'qa-session',
      t: key => key,
      usePresentation,
      useGroupAction,
      useDisclosure,
      ...props,
    }));
  }

  return {
    document: dom.window.document,
    render,
    visibility,
    presentationCalls,
    setDisclosure(next) { disclosure = next; },
  };
}

const processFold = (open = false) => ({
  foldable: true, open, spec: { answerStep: 1, inlineReasoning: true }, setOpen() {},
});
const blocks = [
  { kind: 'reasoning', text: 'A reasoning thought.\n\n' },
  { kind: 'text', text: 'An earlier reply.\n\n' },
];

test('0.4 folded replies keep every answer outside the process and hide its reasoning', async t => {
  const policy = { foldedReplies: 'all', settledReasoningPreview: true };
  const view = mount(t, policy);
  const node = {
    data: { status: 'settled', step: 1, blocks, finalNode: { messageId: 'saved' } },
    location: { kind: 'turn', turn: { status: 'closed' } },
  };
  const closeFold = processFold(false);
  const renderPart = (groupPart, process = closeFold) => React.act(() => view.render({
    node, groupPart, turnProcess: process, useTurnData: () => undefined,
  }));
  // An unsplit node keeps its reply but hides reasoning that belongs to the folded process.
  await renderPart(undefined);
  const unsplitRow = view.document.querySelector('.dss-nr-root');
  assert.ok(view.document.querySelector('.dss-body').textContent.includes('An earlier reply.'));
  assert.notEqual(unsplitRow.getAttribute('data-turn-process-inline'), null);
  assert.equal(unsplitRow.hasAttribute('hidden'), true);
  assert.deepEqual(view.visibility.at(-1), { hidden: true });
  // A response seat never renders reasoning blocks.
  await renderPart('response');
  assert.equal(view.document.querySelector('.dss-nr-root'), null);
  // The reasoning seat owns the folded process content; keepReplies does not hide it there.
  await renderPart('reasoning');
  const reasoningRow = view.document.querySelector('.dss-nr-root');
  assert.equal(reasoningRow.getAttribute('data-turn-process-inline'), null);
  assert.equal(reasoningRow.hasAttribute('hidden'), false);
  assert.notEqual(view.document.querySelector('.dss-dr-row'), null);
  // Opening the process reveals reasoning in the unsplit node too.
  await renderPart(undefined, processFold(true));
  assert.equal(view.document.querySelector('.dss-nr-root').hasAttribute('hidden'), false);
  // Folded replies can be changed live; final-answer-only keeps the older answer-step rule.
  policy.foldedReplies = 'final';
  await renderPart('reasoning');
  assert.equal(view.document.querySelector('.dss-nr-root').hasAttribute('hidden'), true);
  assert.ok(view.presentationCalls.length >= 3);
});

test('0.4 settled reasoning preview follows the live presentation policy', async t => {
  const policy = { foldedReplies: 'final', settledReasoningPreview: false };
  const view = mount(t, () => policy);
  const text = 'Settled first line\nA second line.';
  const renderReasoning = (status, value) => React.act(() => view.render({
    node: {
      data: { status, step: 1, blocks: [{ kind: 'reasoning', text: value }] },
      location: { kind: 'turn', turn: { status: 'closed' } },
    },
  }));
  await renderReasoning('settled', text);
  assert.equal(view.document.querySelector('.dss-nr-summary'), null, 'Compact settlement does not preview a collapsed reasoning line');
  assert.equal(view.document.querySelector('.dss-nr-separator'), null);
  policy.settledReasoningPreview = true;
  await renderReasoning('settled', text);
  assert.equal(view.document.querySelector('.dss-nr-summary').textContent, 'Settled first line');
  // A live tail still previews even in compact mode.
  policy.settledReasoningPreview = false;
  await renderReasoning('running', text);
  assert.equal(view.document.querySelector('.dss-nr-summary').textContent, 'A second line.');
});

test('0.4 host disclosure controls reasoning expansion and honors turn resets', async t => {
  const view = mount(t, { foldedReplies: 'final', settledReasoningPreview: true });
  const node = {
    data: { status: 'settled', step: 1, blocks: [{ kind: 'reasoning', text: 'Expand me.\nSecond.' }] },
    location: { kind: 'turn', turn: { status: 'closed' } },
  };
  const render = () => React.act(() => view.render({ node }));
  await render();
  assert.equal(view.document.querySelector('.dss-nr-body'), null, 'Collapsed by the host disclosure');
  const host = {
    expanded: true,
    setExpanded(value) { this.expanded = value; },
    toggle() { this.setExpanded(!this.expanded); },
  };
  view.setDisclosure(host);
  await render();
  assert.notEqual(view.document.querySelector('.dss-nr-body'), null, 'Expanded by the host disclosure');
  host.expanded = false;
  await render();
  assert.equal(view.document.querySelector('.dss-nr-body'), null, 'A host reset collapses reasoning again');
});
