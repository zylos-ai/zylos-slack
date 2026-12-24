import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sender = fileURLToPath(new URL('../scripts/send.js', import.meta.url));
const skill = fileURLToPath(new URL('../SKILL.md', import.meta.url));
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-outbound-'));
after(() => fs.rmSync(fixture, { recursive: true, force: true }));

const realFile = path.join(fixture, 'resolved.txt');
fs.writeFileSync(realFile, 'fixture bytes');
const attachment = { kind: 'file', path: realFile, name: 'original.txt' };

// Keep filesUploadV2 itself intact so the test exercises SDK batching. Stub
// the network operations in the child before the sender loads the SDK.
const preload = `
  import { WebClient } from ${JSON.stringify(import.meta.resolve('@slack/web-api'))};
  function record(method, args) {
    process.stdout.write(JSON.stringify({ method, args }) + '\\n');
  }
  WebClient.prototype.apiCall = async function (method, args) {
    record(method, args);
    if (method === 'chat.postMessage') return { ok: true, ts: '1234567890.000001' };
    if (method === 'conversations.open') return { ok: true, channel: { id: 'D0123' } };
    if (method === 'files.completeUploadExternal') return { ok: true, files: args.files };
    throw new Error('Unexpected Slack method ' + method);
  };
  WebClient.prototype.fetchAllUploadURLExternal = async function (uploads) {
    record('uploads', uploads.map(({ filename, data }) => ({ filename, bytes: data.toString() })));
    return uploads.map((_, index) => ({ file_id: 'F' + index, upload_url: 'stub' }));
  };
  WebClient.prototype.postFileUploadsToExternalURL = async function () {};
`;
const preloadUrl = 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64');

function run({ stdin = {}, argv = [] } = {}) {
  const packet = {
    version: 1, c4_id: '9223372036854775807', channel: 'slack',
    endpoint_id: 'C0123|type:group', session_group: 'slack:group-C0123',
    content: '', attachments: [attachment], ...stdin,
  };
  const child = spawnSync(process.execPath, ['--import', preloadUrl, sender, ...argv], {
    input: JSON.stringify(packet), encoding: 'utf8', timeout: 8000,
    env: {
      HOME: fixture, ZYLOS_DIR: fixture, ZYLOS_DATA_DIR: fixture,
      SLACK_BOT_TOKEN: 'fixture-token',
    },
  });
  assert.ifError(child.error);
  const calls = child.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { ...child, calls };
}

function rejectBeforeSlack(stdin, reason) {
  const { status, stderr, calls } = run({ stdin });
  assert.equal(status, 1, stderr);
  assert.match(stderr, reason);
  assert.deepEqual(calls, []);
}

function uploaded(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call.method), ['uploads', 'files.completeUploadExternal']);
  return result.calls[1].args;
}

test('accepts ten attachments and completes them in one batch', () => {
  const attachments = Array.from({ length: 10 }, (_, index) => ({ ...attachment, name: `file-${index}.txt` }));
  const complete = uploaded(run({ stdin: { attachments } }));
  assert.deepEqual(complete.files.map(file => file.title), attachments.map(file => file.name));
  assert.equal(Object.hasOwn(complete, 'initial_comment'), false);
});

test('rejects eleven attachments before any Slack call', () => {
  rejectBeforeSlack({ attachments: Array(11).fill(attachment) }, /Invalid Slack C4 delivery attachments/);
});

test('rejects an empty attachment array before any Slack call', () => {
  rejectBeforeSlack({ attachments: [] }, /Invalid Slack C4 delivery attachments/);
});

test('rejects an extra packet field', () => {
  rejectBeforeSlack({ extra: true }, /Invalid Slack C4 delivery packet/);
});

test('rejects an extra attachment field', () => {
  rejectBeforeSlack({ attachments: [{ ...attachment, extra: true }] }, /Invalid Slack C4 delivery attachments/);
});

test('rejects an unnormalized attachment path', () => {
  rejectBeforeSlack({ attachments: [{ ...attachment, path: fixture + '/./resolved.txt' }] }, /Invalid Slack C4 delivery attachments/);
});

test('rejects an invalid sandbox staging id', () => {
  const staged = { ...attachment, path: '/zylos/data/.c4-outbound/invalid/original.txt' };
  rejectBeforeSlack({ attachments: [staged] }, /Invalid Slack C4 delivery attachments/);
});

test('rejects a staged path whose basename differs from the display name', () => {
  const staged = { ...attachment, path: '/zylos/data/.c4-outbound/' + 'a'.repeat(32) + '/other.txt' };
  rejectBeforeSlack({ attachments: [staged] }, /Invalid Slack C4 delivery attachments/);
});

test('preflights the whole batch when a later file is missing', () => {
  const missing = { ...attachment, path: path.join(fixture, 'missing.txt') };
  rejectBeforeSlack({ attachments: [attachment, missing], content: 'x'.repeat(4001) }, /ENOENT/);
});

test('rejects a directory before any Slack call', () => {
  rejectBeforeSlack({ attachments: [{ ...attachment, path: fixture }] }, /must be a regular file/);
});

test('rejects a FIFO without blocking or calling Slack', { skip: process.platform === 'win32' }, () => {
  const fifo = path.join(fixture, 'fifo');
  const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(created.status, 0, created.stderr);
  rejectBeforeSlack({ attachments: [{ ...attachment, path: fifo }] }, /must be a regular file/);
});

test('stdin preserves the supplied name, body and thread when uploading to a user DM', () => {
  const result = run({ stdin: {
    endpoint_id: 'U0123|type:dm|thread:1234567890.000123', content: 'Body',
  } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call.method),
    ['conversations.open', 'uploads', 'files.completeUploadExternal']);
  assert.deepEqual(result.calls[1].args, [{ filename: 'original.txt', bytes: 'fixture bytes' }]);
  assert.equal(result.calls[2].args.channel_id, 'D0123');
  assert.equal(result.calls[2].args.thread_ts, '1234567890.000123');
  assert.equal(result.calls[2].args.initial_comment, 'Body');
});

test('keeps the exact comment at the 4,000-code-unit threshold', () => {
  const content = 'x'.repeat(4000);
  assert.equal(uploaded(run({ stdin: { content } })).initial_comment, content);
});

test('sends all long body chunks before one attachment batch without a comment', () => {
  const content = 'x'.repeat(4001);
  const result = run({ stdin: { content, endpoint_id: 'C0123|type:group|thread:1234567890.000123' } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call.method),
    ['chat.postMessage', 'chat.postMessage', 'uploads', 'files.completeUploadExternal']);
  const [first, second, , complete] = result.calls;
  assert.equal(first.args.text + second.args.text, content);
  assert.equal(first.args.thread_ts, '1234567890.000123');
  assert.equal(second.args.thread_ts, first.args.thread_ts);
  assert.equal(complete.args.thread_ts, first.args.thread_ts);
  assert.equal(Object.hasOwn(complete.args, 'initial_comment'), false);
});

test('a skip marker with files is sent as attachment text', () => {
  assert.equal(uploaded(run({ stdin: { content: '[SKIP]' } })).initial_comment, '[SKIP]');
});

test('a skip marker without files makes no Slack call', () => {
  const result = run({ stdin: { content: '[SKIP]', attachments: undefined } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, []);
});

test('legacy stdin text and argv send the same message', () => {
  const legacy = run({ stdin: { content: 'Hello Slack', attachments: undefined } });
  const argv = run({ argv: ['C0123|type:group', 'Hello', 'Slack'] });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(argv.status, 0, argv.stderr);
  assert.deepEqual(argv.calls, legacy.calls);
  assert.deepEqual(legacy.calls, [{ method: 'chat.postMessage', args: { channel: 'C0123', text: 'Hello Slack' } }]);
});

test('legacy media works through both stdin and argv', () => {
  const content = '[MEDIA:file]' + realFile;
  const legacy = run({ stdin: { content, attachments: undefined } });
  const argv = run({ argv: ['C0123|type:group', content] });
  assert.equal(uploaded(legacy).files[0].title, 'resolved.txt');
  assert.deepEqual(uploaded(argv), uploaded(legacy));
});

test('SKILL.md declares stdin delivery and native attachments as separate top-level keys', () => {
  const frontmatter = fs.readFileSync(skill, 'utf8').split(/^---\s*$/m)[1];
  assert.match(frontmatter, /^c4:\r?\n  delivery: stdin\r?$/m);
  assert.match(frontmatter, /^c4_capabilities:\r?\n  attachments: true\r?$/m);
});
