import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { MISSING_KEY_MESSAGE, readApiKey } from './jev.mjs';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = 'google/gemini-4-neon';
const HOME = homedir();
const REDACT = join(HOME, '.claude/skills/local-redact/run.sh');
const LOG_PATH = join(HOME, '.claude/jev/neon.log');
const AGENT_RULES = join(HOME, '.claude/CLAUDE.md');

const STYLE_SKILLS = {
  pr: ['pr-description'],
  ticket: ['linear-ticket'],
  artifact: ['artifact-writing'],
  ui: [],
  review: [],
  other: [],
};
const RULE_SECTIONS = ['## Writing: code copy', '## Writing: comms to other people'];
// A review comment also follows Morley's review-comment format: a priority label, the problem, then "Suggested fix: ".
const KIND_SECTIONS = { review: ['## Pull request review comments'] };
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{10,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./,
  /^[+\- ]?\s*(export\s+)?[A-Z][A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*\s*=\s*\S+/m,
];

const PERSONAL_UNITS = 'years?|yrs?|months?|mos?|weeks?|wks?|days?|old|st|street|ave|avenue|rd|road|blvd|dr|drive|ln|lane|way|ct|court';
const PRODUCT_NAMES = [
  'Playground', 'Carline', 'Camber', 'Jev', 'Neon', 'Bored', 'Rex', 'TypeSafe', 'Procare', 'Brightwheel', 'Kangarootime',
  'Stripe', 'Twilio', 'ElevenLabs', 'OpenRouter', 'Gemini', 'Claude', 'Codex', 'Cursor', 'Bugbot', 'Linear', 'Slack',
  'Sentry', 'Pendo', 'PostHog', 'New Relic', 'Notion', 'Figma', 'Firestore', 'Firebase', 'Supabase', 'Memorystore',
  'Cloudflare', 'Heroku', 'Vercel', 'Expo', 'Maestro', 'Playwright', 'GitHub', 'Gong', 'HubSpot', 'Salesforce', 'Intercom',
];
const KEEP_PATTERN = new RegExp(
  [
    'https?://[^\\s)>\\]]+',
    '`[^`\\n@]+`',
    `\\b(?:${PRODUCT_NAMES.join('|')})\\b`,
    '\\b[A-Z]{2,6}-\\d+\\b',
    '#\\d+\\b',
    '\\b[Pp]\\d{2}(?:\\s+\\d[\\d,.]*\\s?[A-Za-z]*)?',
    `(?<![\\d()+-]\\s?)\\b\\d[\\d,.]*\\s?(?:%|(?!(?:${PERSONAL_UNITS})\\b)[A-Za-z]+\\b)`,
  ].join('|'),
  'gi',
);
const toLetters = (index) => (index < 26 ? '' : toLetters(Math.floor(index / 26) - 1)) + String.fromCharCode(97 + (index % 26));

const keepTokens = new Map();

const protectRefs = (text) =>
  text.replace(KEEP_PATTERN, (match) => {
    const token = `keepref_${toLetters(keepTokens.size)}`;
    keepTokens.set(token, match);
    return token;
  });

const restoreRefs = (text) => text.replace(/keepref_[a-z]+/g, (token) => keepTokens.get(token) ?? token);

const USAGE = `Usage:
  neon.mjs draft  --kind pr|ticket|ui|artifact|review|other --brief FILE [--context FILE]... [--diff FILE]... -o OUT
  neon.mjs revise --kind pr|ticket|ui|artifact|review|other --draft FILE --notes FILE [--context FILE]... [--diff FILE]... -o OUT
  Add --dry-run to write the redacted prompt to OUT instead of sending it.

draft writes new text from a brief of facts. revise rewrites a draft from review notes.
Every input file is checked for secrets. Briefs, drafts, notes and context are also redacted locally, except for --kind review, which sends everything unredacted; diffs are always sent unredacted.
A diff over 30,000 characters is read in parts first, 4 at a time: Neon turns each part into notes and writes from the notes.`;

const fail = (message, code = 1) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

const readFlags = () => {
  const [mode, ...rest] = process.argv.slice(2);
  const flags = { mode, context: [], diff: [] };
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index].replace(/^-+/, '');
    const value = rest[index + 1];
    if (name === 'dry-run') {
      flags['dry-run'] = true;
      index -= 1;
      continue;
    }
    if (!value) fail(USAGE);
    if (name === 'context' || name === 'diff') flags[name].push(value);
    else flags[name === 'o' ? 'out' : name] = value;
  }
  return flags;
};

const readSection = (text, heading) => {
  const start = text.indexOf(`${heading}\n`);
  if (start === -1) return '';
  const next = text.slice(start + heading.length).search(/\n#{1,2} /);
  return next === -1 ? text.slice(start) : text.slice(start, start + heading.length + next);
};

const buildStyleGuide = (kind) => {
  const rules = readFileSync(AGENT_RULES, 'utf8');
  const sections = [...RULE_SECTIONS, ...(KIND_SECTIONS[kind] ?? [])].map((heading) => readSection(rules, heading));
  const skills = STYLE_SKILLS[kind].map((name) => readFileSync(join(HOME, '.claude/skills', name, 'SKILL.md'), 'utf8'));
  return [...sections, ...skills].filter(Boolean).join('\n\n---\n\n');
};

const readWithoutSecrets = (path) => {
  if (!existsSync(path)) fail(`neon: no such file: ${path}`);
  const text = readFileSync(path, 'utf8');
  const secret = SECRET_PATTERNS.find((pattern) => pattern.test(text));
  if (secret) fail(`neon: ${path} looks like it holds a secret (${secret}). Remove it and run again.`);
  return text;
};

const redactFile = (path, workDir, label) => {
  const text = readWithoutSecrets(path);
  const protectedPath = join(workDir, `${label}-in.txt`);
  writeFileSync(protectedPath, protectRefs(text));
  const out = join(workDir, `${label}.txt`);
  try {
    execFileSync(REDACT, [protectedPath, '-o', out], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 120000 });
  } catch (error) {
    fail(`neon: local redaction failed for ${path}, nothing was sent.\n${error.stderr ?? error.message}`);
  }
  return restoreRefs(readFileSync(out, 'utf8'));
};

const SYSTEM_PROMPT = `You are Neon, the writer for a software engineer's team. You write all prose: pull request titles and descriptions, Linear tickets, UI copy, and documents.
Follow the style guide exactly. Write only from the facts given; never invent numbers, links, names or results. Where a fact is missing, write [NEEDS: what is missing].
Placeholders such as [GIVEN_NAME] or [EMAIL] come from redaction: keep them as they are.
Reply with the finished text only, ready to paste, with no preamble or commentary.`;

const DIFF_PART_CHARS = 30000;
const PARALLEL_PARTS = 4;
const IDLE_TIMEOUT_MS = 60000;
const TOTAL_TIMEOUT_MS = 1200000;
const ATTEMPTS = 2;

const DIFF_NOTES_SYSTEM_PROMPT = `You are Neon, reading one part of a code diff for a writer who will not see the diff.
Reply with notes only: one line per change, naming the file and what the code now does differently. Keep exact names, numbers and messages from the diff. No prose, no preamble.`;

const buildUserPrompt = ({ flags, inputs, diffNotes }) => {
  const parts = [`Kind of text: ${flags.kind}`, `Style guide:\n${buildStyleGuide(flags.kind)}`];
  if (flags.mode === 'draft') parts.push(`Brief (facts to write from):\n${inputs.brief}`);
  if (flags.mode === 'revise') {
    parts.push(`Current draft:\n${inputs.draft}`);
    parts.push(`Review notes to apply (fix every one, change nothing else without reason):\n${inputs.notes}`);
  }
  inputs.context.forEach((text, index) => parts.push(`Context ${index + 1}:\n${text}`));
  if (diffNotes) parts.push(`Notes on the code diff, read from it in ${diffNotes.length} parts:\n${diffNotes.join('\n')}`);
  else inputs.diff.forEach((text, index) => parts.push(`Code diff ${index + 1}:\n${text}`));
  return parts.join('\n\n=====\n\n');
};

const splitAt = (text, pattern) => text.split(pattern).filter(Boolean);

const splitLines = (text, limit) => {
  const pieces = [];
  let piece = '';
  text.split(/(?<=\n)/).forEach((line) => {
    if (piece && piece.length + line.length > limit) {
      pieces.push(piece);
      piece = '';
    }
    piece += line;
  });
  return piece ? [...pieces, piece] : pieces;
};

const splitFileDiff = (fileDiff, limit) => {
  if (fileDiff.length <= limit) return [fileDiff];
  const [header, ...hunks] = splitAt(fileDiff, /(?=^@@ )/m);
  if (!hunks.length) return splitLines(fileDiff, limit);
  return hunks.flatMap((hunk) => splitLines(hunk, limit - header.length).map((piece) => header + piece));
};

const packPieces = (pieces, limit) =>
  pieces.reduce((parts, piece) => {
    const last = parts[parts.length - 1];
    if (last !== undefined && last.length + piece.length <= limit) parts[parts.length - 1] = last + piece;
    else parts.push(piece);
    return parts;
  }, []);

const splitDiffs = (diffs, limit) => {
  const pieces = diffs.flatMap((diff) => splitAt(diff, /(?=^diff --git )/m).flatMap((fileDiff) => splitFileDiff(fileDiff, limit)));
  return packPieces(pieces, limit);
};

const mapInParallel = async (items, limit, run) => {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const readEvents = async ({ response, onEvent }) => {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    lines.filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').forEach((line) => onEvent(JSON.parse(line.slice(6))));
  }
};

const requestNeon = async ({ systemPrompt, userPrompt }) => {
  const apiKey = readApiKey();
  if (!apiKey) fail(MISSING_KEY_MESSAGE, 2);
  const controller = new AbortController();
  let idleTimer;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error(`no reply from the model for ${IDLE_TIMEOUT_MS / 1000} s`)), IDLE_TIMEOUT_MS);
  };
  const totalTimer = setTimeout(() => controller.abort(new Error(`no finished reply after ${TOTAL_TIMEOUT_MS / 60000} min`)), TOTAL_TIMEOUT_MS);
  resetIdleTimer();
  try {
    const response = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'neon-writer' },
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`OpenRouter HTTP ${response.status}: ${(await response.text()).slice(0, 400)}`);
    let text = '';
    await readEvents({
      response,
      onEvent: (event) => {
        if (event.error) throw new Error(`OpenRouter error: ${event.error.message ?? JSON.stringify(event.error)}`);
        resetIdleTimer();
        text += event.choices?.[0]?.delta?.content ?? '';
      },
    });
    if (!text.trim()) throw new Error('empty reply from the model');
    return text.trim();
  } catch (error) {
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
  }
};

const callNeon = async ({ systemPrompt, userPrompt, label = 'request' }) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await requestNeon({ systemPrompt, userPrompt });
    } catch (error) {
      if (attempt >= ATTEMPTS) fail(`neon: ${label} failed after ${ATTEMPTS} tries: ${error.message}`);
      process.stderr.write(`neon: ${label} failed (${error.message}), trying again\n`);
    }
  }
};

const buildDiffNotesPrompt = ({ inputs, part, index, count }) =>
  [
    inputs.brief && `What the change is for:\n${inputs.brief}`,
    inputs.notes && `What the writer is fixing:\n${inputs.notes}`,
    `Code diff, part ${index + 1} of ${count}:\n${part}`,
  ]
    .filter(Boolean)
    .join('\n\n=====\n\n');

const main = async () => {
  const flags = readFlags();
  const isDraft = flags.mode === 'draft' && flags.brief;
  const isRevise = flags.mode === 'revise' && flags.draft && flags.notes;
  if (!(isDraft || isRevise) || !flags.out || !STYLE_SKILLS[flags.kind]) fail(USAGE);
  if (existsSync(flags.out)) fail(`neon: ${flags.out} already exists; pick a new output path`);
  const workDir = mkdtempSync(join(tmpdir(), 'neon-'));
  const isUnredacted = flags.kind === 'review';
  const readInput = (path, label) => (isUnredacted ? readWithoutSecrets(path) : redactFile(path, workDir, label));
  try {
    const inputs = {
      brief: isDraft ? readInput(flags.brief, 'brief') : null,
      draft: isRevise ? readInput(flags.draft, 'draft') : null,
      notes: isRevise ? readInput(flags.notes, 'notes') : null,
      context: flags.context.map((path, index) => readInput(path, `context-${index}`)),
      diff: flags.diff.map(readWithoutSecrets),
    };
    const diffChars = inputs.diff.reduce((total, text) => total + text.length, 0);
    const diffParts = diffChars > DIFF_PART_CHARS ? splitDiffs(inputs.diff, DIFF_PART_CHARS) : [];
    const diffNotesPrompts = diffParts.map((part, index) => buildDiffNotesPrompt({ inputs, part, index, count: diffParts.length }));
    if (flags['dry-run']) {
      const notesPlaceholder = diffParts.length ? diffParts.map((_, index) => `[notes from part ${index + 1}]`) : null;
      const prompts = [...diffNotesPrompts.map((prompt, index) => `##### Diff part ${index + 1} of ${diffParts.length}\n\n${prompt}`), buildUserPrompt({ flags, inputs, diffNotes: notesPlaceholder })];
      writeFileSync(flags.out, prompts.join('\n\n#####\n\n'));
      process.stdout.write(`${flags.out} (dry run: the ${prompts.length} prompts Neon would get, nothing sent)\n`);
      return;
    }
    if (diffParts.length) process.stderr.write(`neon: reading the ${diffChars}-character diff in ${diffParts.length} parts\n`);
    const diffNotes = diffParts.length
      ? await mapInParallel(diffNotesPrompts, PARALLEL_PARTS, (userPrompt, index) =>
          callNeon({ systemPrompt: DIFF_NOTES_SYSTEM_PROMPT, userPrompt, label: `diff part ${index + 1} of ${diffParts.length}` }),
        )
      : null;
    const text = await callNeon({ systemPrompt: SYSTEM_PROMPT, userPrompt: buildUserPrompt({ flags, inputs, diffNotes }) });
    writeFileSync(flags.out, `${text}\n`);
    const sha = createHash('sha256').update(text).digest('hex');
    appendFileSync(LOG_PATH, `${JSON.stringify({ at: new Date().toISOString(), mode: flags.mode, kind: flags.kind, out: flags.out, sha, text })}\n`);
    process.stdout.write(`${flags.out}\n`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
};

main();
