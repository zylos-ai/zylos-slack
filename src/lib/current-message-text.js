// Raw names and filenames can contain strings that look like entities.
export function escapeRawText(text) {
  return escapeAngles(text.replace(/&/g, '&amp;'));
}

// Slack encodes these three entities in message text. Context can also
// contain labels we've already escaped, so preserve those entities.
export function escapeSlackText(text) {
  return escapeAngles(text.replace(/&(?!(?:amp|lt|gt);)/g, '&amp;'));
}

function escapeAngles(text) {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatContextLine(name, text) {
  return `${escapeRawText(name)}: ${escapeSlackText(text)}`;
}
