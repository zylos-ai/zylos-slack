#!/usr/bin/env node

/**
 * C4 outbound interface for Slack.
 * With no arguments, read the C4 delivery packet from stdin.
 *
 * Usage:
 *   node send.js <endpoint> <message>
 *   node send.js <endpoint> "[MEDIA:image]/path/to/image.png"
 *   node send.js <endpoint> "[MEDIA:file]/path/to/doc.pdf"
 *
 * Endpoint format:
 *   channelId|type:dm|msg:timestamp|thread:threadTs
 *   A bare id (C…, G…, D…) or a user id (U…/W…, sent to the user's DM) also
 *   works for proactive sends. A user id with `|` parts must be `type:dm`.
 */

import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';

import { initClient, getClient } from '../src/lib/client.js';
import { getConfig, DATA_DIR, ZYLOS_DIR } from '../src/lib/config.js';
import {
  sendLongMessage, sendImage, sendFile, sendAttachments,
} from '../src/lib/message.js';
import { readOutbound, withOutboundFiles } from '../src/lib/outbound.js';
import { parseEndpoint } from '../src/lib/endpoint.js';
import {
  assertUserIdEndpointIsDm, isSlackUserId, resolveUserDmChannel,
} from '../src/lib/session-group.js';

const TYPING_DIR = path.join(DATA_DIR, 'typing');
// Slack documents msg_too_long but gives no numeric limit for initial_comment.
const MAX_ATTACHMENT_COMMENT_LENGTH = 4000;

async function send(delivery) {
  const { endpoint: endpointRaw, message, attachments } = delivery;
  const endpoint = parseEndpoint(endpointRaw);
  assertUserIdEndpointIsDm(endpointRaw);
  if (!attachments && message.trim() === '[SKIP]') {
    markTypingDone(endpoint);
    return;
  }
  if (!process.env.SLACK_BOT_TOKEN) dotenv.config({ path: path.join(ZYLOS_DIR, '.env') });
  const botToken = process.env.SLACK_BOT_TOKEN;
  if (!botToken) throw new Error('SLACK_BOT_TOKEN not set. In a sandbox, allow its name in the Slack profile.');
  initClient(botToken);

  async function deliver(files) {
    // A user id is sent to the user's 1:1 DM (conversations.open, cached); file
    // uploads need the D… channel, and it is the same conversation (and
    // session group) as the user's inbound DMs.
    const channel = isSlackUserId(endpoint.channel)
      ? await resolveUserDmChannel(endpoint.channel, { openDm: openDmChannel })
      : endpoint.channel;
    const threadTs = endpoint.thread || endpoint.msg;
    const opts = {};
    if (threadTs) opts.thread_ts = threadTs;
    const sendBody = () => sendLongMessage(channel, message, {
      ...opts,
      useMarkdown: getConfig().message?.useMarkdown ?? true,
    });

    if (files) {
      const sendBodySeparately = message.length > MAX_ATTACHMENT_COMMENT_LENGTH;
      if (sendBodySeparately) await sendBody();
      await sendAttachments(channel, sendBodySeparately ? '' : message, files, opts);
      return;
    }

    const mediaMatch = message.match(/^\[MEDIA:(\w+)\](.+)$/);
    if (mediaMatch) {
      const [, mediaType, mediaPath] = mediaMatch;
      const cleanPath = mediaPath.trim();

      if (!fs.existsSync(cleanPath)) {
        throw new Error(`File not found: ${cleanPath}`);
      }

      if (mediaType === 'image') {
        await sendImage(channel, cleanPath, opts);
      } else {
        await sendFile(channel, cleanPath, opts);
      }
    } else {
      await sendBody();
    }
  }
  if (attachments) await withOutboundFiles(attachments, deliver);
  else await deliver();
  markTypingDone(endpoint);
}

async function openDmChannel(userId) {
  const res = await getClient().conversations.open({ users: userId, return_im: false });
  return res.channel?.id;
}

function markTypingDone(ep) {
  // Only a reply to an inbound message has a typing indicator to clear.
  if (!ep.msg) return;
  const key = `${ep.channel}-${ep.msg}`;
  const doneFile = path.join(TYPING_DIR, `${key}.done`);
  try {
    fs.mkdirSync(TYPING_DIR, { recursive: true });
    fs.writeFileSync(doneFile, Date.now().toString());
  } catch {}
}

try {
  await send(readOutbound(process.argv.slice(2)));
  process.exit(0);
} catch (err) {
  console.error(`[send] Error: ${err.message}`);
  process.exit(1);
}
