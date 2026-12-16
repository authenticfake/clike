'use strict';
// What the chat says when a cloud model answers with an error: the provider's reason in one sentence, not the
// request URL and its JSON.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

const orig = Module._load;
Module._load = function (r, ...a) {
  if (r === 'vscode') return { workspace: { getConfiguration: () => ({ get: (_k, d) => d }) }, window: { createOutputChannel: () => ({ appendLine() {}, show() {} }) } };
  return orig.call(this, r, ...a);
};
const { chatErrorText } = require('../ext-http');
Module._load = orig;

const httpError = (status, detail) => {
  const body = JSON.stringify({ detail });
  return Object.assign(new Error(`POST http://localhost:8080/v1/chat -> ${status} ${body}`), { status, body });
};

test('a provider error from the gateway reads as the provider and its reason', () => {
  const text = chatErrorText(httpError(502, 'gateway chat failed (502): anthropic:400:invalid_request_error:Your credit balance is too low to access the API.'), 'claude-haiku-4-5');
  assert.equal(text, 'The cloud model claude-haiku-4-5 answered with an error — anthropic 400: Your credit balance is too low to access the API.\nChoose another model, or set Execution to agent.');
  assert.doesNotMatch(text, /localhost|POST|\{/);
});

test('another gateway failure keeps its cause, without the request', () => {
  const text = chatErrorText(httpError(502, 'gateway chat failed: ConnectError: connection refused'), 'auto');
  assert.match(text, /^The cloud model answered with an error — ConnectError: connection refused/);
});

test('an error that is not an HTTP answer stays as it is', () => {
  assert.equal(chatErrorText(new Error('Timeout after 600000ms'), 'gpt-5.4'), 'Timeout after 600000ms');
  assert.equal(chatErrorText(Object.assign(new Error('POST x -> 500 oops'), { status: 500, body: 'oops' }), 'm'), 'POST x -> 500 oops');
});
