import fs from 'node:fs';

const MAX_ATTACHMENT_COMMENT_LENGTH = 4000;
const MAX_ATTACHMENTS = 10;
const STAGING_DIRECTORY = '/zylos/data/.c4-outbound';
const STAGED_PATH = /^\/zylos\/data\/\.c4-outbound\/[0-9a-f]{32}\/([^/]+)$/;

const PACKET_FIELDS = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content'];

function isDeliveryId(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0;
  return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id)
    && (id.length < 19 || id <= '9223372036854775807');
}

function isAttachment(attachment) {
  if (!attachment || typeof attachment !== 'object' || Object.keys(attachment).length !== 3) return false;
  const { kind, path, name } = attachment;
  if (!['file', 'image'].includes(kind) || typeof path !== 'string' || !path.startsWith('/')
    || /[\0\r\n]/.test(path) || path.slice(1).split('/').some(part => !part || part === '.' || part === '..')
    || typeof name !== 'string' || !name || /[/\0\r\n]/.test(name) || name === '.' || name === '..') {
    return false;
  }
  if (path === STAGING_DIRECTORY || path.startsWith(STAGING_DIRECTORY + '/')) {
    return STAGED_PATH.exec(path)?.[1] === name;
  }
  return true;
}

export function readOutbound(args) {
  if (args.length >= 2) {
    return { endpoint: args[0], message: args.slice(1).join(' ') };
  }
  if (args.length || process.stdin.isTTY) {
    throw new Error('Usage: send.js <endpoint> <message>, or send a C4 delivery packet on stdin');
  }

  let packet;
  try {
    packet = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    throw new Error('Cannot read a valid Slack C4 delivery packet from stdin');
  }
  // Core writes this packet directly to the sender it launched. Its database
  // and host modules are unavailable to components in a sandbox.
  if (packet?.version !== 1 || packet.channel !== 'slack' || !isDeliveryId(packet.c4_id)
    || typeof packet.endpoint_id !== 'string' || typeof packet.session_group !== 'string'
    || typeof packet.content !== 'string'
    || Object.keys(packet).some(key => key !== 'attachments' && !PACKET_FIELDS.includes(key))) {
    throw new Error('Invalid Slack C4 delivery packet');
  }
  const { attachments, content, endpoint_id } = packet;
  if (Object.hasOwn(packet, 'attachments') && (!Array.isArray(attachments) || !attachments.length
    || attachments.length > MAX_ATTACHMENTS || !attachments.every(isAttachment))) {
    throw new Error('Invalid Slack C4 delivery attachments');
  }
  if (attachments && content.length > MAX_ATTACHMENT_COMMENT_LENGTH) {
    throw new Error('Slack attachment text exceeds 4000 UTF-16 code units. Shorten the body before sending.');
  }
  return { endpoint: endpoint_id, message: content, attachments };
}

export async function withOutboundFiles(attachments, send) {
  const opened = [];
  try {
    for (const attachment of attachments) {
      const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
      const handle = await fs.promises.open(attachment.path, flags);
      opened.push(handle);
      if (!(await handle.stat()).isFile()) throw new Error('Slack attachment must be a regular file');
    }
    const files = opened.map((handle, index) => ({
      file: handle.createReadStream({ autoClose: false }),
      filename: attachments[index].name,
    }));
    try {
      return await send(files);
    } finally {
      for (const { file } of files) file.destroy();
    }
  } finally {
    await Promise.allSettled(opened.map(handle => handle.close()));
  }
}
