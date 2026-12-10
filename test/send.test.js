import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initClient } from '../src/lib/client.js';
import { sendAttachments } from '../src/lib/message.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEND = path.join(ROOT, 'scripts', 'send.js');

// [SKIP] exits before any Slack call, so these runs need no token or network.
function runSkip(endpoint) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-send-'));
  const r = spawnSync(process.execPath, [SEND, endpoint, '[SKIP]'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, ZYLOS_DIR: path.join(home, 'zylos'), ZYLOS_DATA_DIR: '', SLACK_BOT_TOKEN: '' },
  });
  const typingDir = path.join(home, 'zylos/components/slack/typing');
  const files = fs.existsSync(typingDir) ? fs.readdirSync(typingDir) : [];
  return { r, files };
}

test('[SKIP] on a reply endpoint clears the typing indicator of that message', () => {
  const { r, files } = runSkip('C0123|type:group|msg:1763280001.000200|thread:1763280000.000100');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(files, ['C0123-1763280001.000200.done']);
});

test('[SKIP] writes the typing marker under the configured ZYLOS_DATA_DIR', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-send-data-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const zylosDir = path.join(root, 'zylos');
  const dataDir = path.join(root, 'mounted-data');
  const marker = 'C0123-1763280001.000200.done';
  const result = spawnSync(process.execPath, [SEND, 'C0123|type:group|msg:1763280001.000200', '[SKIP]'], {
    encoding: 'utf8',
    env: { HOME: home, ZYLOS_DIR: zylosDir, ZYLOS_DATA_DIR: dataDir, SLACK_BOT_TOKEN: '' },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'typing')), [marker]);
  assert.equal(fs.existsSync(path.join(zylosDir, 'components/slack/typing', marker)), false);
});

for (const endpoint of ['C0123', 'U0123', 'C0123|type:group']) {
  test(`no msg in ${JSON.stringify(endpoint)}: no "-undefined.done" file is written`, () => {
    const { r, files } = runSkip(endpoint);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(files, []);
  });
}

test('send.js uses the shared endpoint parser and sends a user id to its DM channel', () => {
  const src = fs.readFileSync(SEND, 'utf8');
  assert.match(src, /import \{ parseEndpoint \} from '\.\.\/src\/lib\/endpoint\.js';/);
  assert.ok(!src.includes('function parseEndpoint('));
  assert.match(src, /isSlackUserId\(endpoint\.channel\)\n\s+\? await resolveUserDmChannel\(endpoint\.channel, \{ openDm: openDmChannel \}\)/);
  assert.match(src, /conversations\.open\(\{ users: userId, return_im: false \}\)/);
});

test('a user id typed as anything but a DM is refused before any Slack call (as session-group.js does)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-send-'));
  for (const message of ['hello', '[SKIP]']) {
    const r = spawnSync(process.execPath, [SEND, 'U0123ABCD|type:group', message], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, ZYLOS_DIR: path.join(home, 'zylos'), ZYLOS_DATA_DIR: '', SLACK_BOT_TOKEN: '' },
    });
    assert.equal(r.status, 1, message);
    assert.match(r.stderr, /a user id can only be a DM \(type:dm\)/);
  }
});

test('attachment sends omit an empty comment and require confirmation of every file', async t => {
  const client = initClient('fixture-token');
  const files = [{ filename: 'a.txt' }, { filename: 'b.txt' }];
  const upload = t.mock.method(client, 'filesUploadV2', async () => ({
    ok: true,
    files: [{ ok: true, files: [{ id: 'F1' }, { id: 'F2' }] }],
  }));

  await sendAttachments('D0123', '', files);
  assert.deepEqual(upload.mock.calls[0].arguments, [{ channel_id: 'D0123', file_uploads: files }]);

  upload.mock.mockImplementation(async () => ({ ok: true, files: [{ ok: true, files: [{ id: 'F1' }] }] }));
  await assert.rejects(sendAttachments('D0123', 'caption', files, { thread_ts: '1234567890.000123' }),
    /Slack did not confirm the complete attachment batch/);
  assert.deepEqual(upload.mock.calls[1].arguments, [{
    channel_id: 'D0123',
    thread_ts: '1234567890.000123',
    initial_comment: 'caption',
    file_uploads: files,
  }]);
});
