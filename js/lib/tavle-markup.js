// Text on the board is stored as plain text with a few markdown-style marks,
// so it stays readable for everything that only wants the text (the MCP
// server, exports):
//
//   # Overskrift     a heading line
//   **fet**          bold
//   ++understreket++ underline
//   ~~gjennomstreket~~ strikethrough
//
// The page edits rich text; these helpers convert between the stored string
// and a simple line model: [{ heading, runs: [{ text, bold, underline, strike }] }].

export const FORMATS = ['bold', 'underline', 'strike'];
const MARKS = { bold: '**', underline: '++', strike: '~~' };
const MARK_TO_FORMAT = { '**': 'bold', '++': 'underline', '~~': 'strike' };
const HEADING_PREFIX = '# ';

// A mark only counts when it hugs non-space text and is closed on the same
// line; anything else stays literal text.
const INLINE_RE = /(\*\*|\+\+|~~)(?=\S)([\s\S]*?\S)\1/;

function run(text, fmt) {
  return { text, bold: !!fmt.bold, underline: !!fmt.underline, strike: !!fmt.strike };
}

function parseInline(text, fmt, out) {
  let rest = text;
  while (rest) {
    const match = INLINE_RE.exec(rest);
    if (!match) {
      out.push(run(rest, fmt));
      break;
    }
    if (match.index > 0) out.push(run(rest.slice(0, match.index), fmt));
    parseInline(match[2], { ...fmt, [MARK_TO_FORMAT[match[1]]]: true }, out);
    rest = rest.slice(match.index + match[0].length);
  }
  return out;
}

export function parseMarkup(text) {
  return String(text ?? '').split('\n').map((line) => {
    const heading = line.startsWith(HEADING_PREFIX);
    const body = heading ? line.slice(HEADING_PREFIX.length) : line;
    return { heading, runs: mergeRuns(parseInline(body, {}, [])) };
  });
}

function sameFormat(a, b) {
  return FORMATS.every((f) => !!a[f] === !!b[f]);
}

function mergeRuns(runs) {
  const merged = [];
  for (const r of runs) {
    if (!r.text) continue;
    const last = merged[merged.length - 1];
    if (last && sameFormat(last, r)) last.text += r.text;
    else merged.push({ ...r });
  }
  return merged;
}

// Whitespace at the edge of a formatted run would leave a mark next to a
// space, which the parser rejects. Split runs into whitespace and non-space
// pieces and give each whitespace piece only the formats shared by its
// neighbours, so marks always hug words.
function hugWords(runs) {
  const pieces = [];
  for (const r of runs) {
    for (const part of r.text.split(/(\s+)/)) {
      if (part) pieces.push({ ...r, text: part, space: !/\S/.test(part) });
    }
  }
  for (let i = 0; i < pieces.length; i += 1) {
    if (!pieces[i].space) continue;
    const prev = pieces.slice(0, i).reverse().find((p) => !p.space);
    const next = pieces.slice(i + 1).find((p) => !p.space);
    for (const f of FORMATS) pieces[i][f] = !!(prev?.[f] && next?.[f]);
  }
  return mergeRuns(pieces.map(({ space, ...p }) => p));
}

function serializeLine(line) {
  let out = line.heading ? HEADING_PREFIX : '';
  const stack = [];
  for (const r of hugWords(line.runs || [])) {
    // Keep the open marks that still apply (from the bottom of the stack up),
    // close the rest, then open what is missing.
    let keep = 0;
    while (keep < stack.length && r[stack[keep]]) keep += 1;
    while (stack.length > keep) out += MARKS[stack.pop()];
    for (const f of FORMATS) {
      if (r[f] && !stack.includes(f)) {
        stack.push(f);
        out += MARKS[f];
      }
    }
    out += r.text;
  }
  while (stack.length) out += MARKS[stack.pop()];
  return out;
}

export function serializeMarkup(lines) {
  const text = lines.map(serializeLine).join('\n');
  // Browsers leave trailing empty lines behind; they carry no meaning.
  return text.replace(/\n+$/, '');
}

// Plain text of a stored string, without marks (for search, previews).
export function stripMarkup(text) {
  return parseMarkup(text)
    .map((line) => line.runs.map((r) => r.text).join(''))
    .join('\n');
}
