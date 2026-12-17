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
  neon.mjs review [--repo DIR] [--base REF] [--head REF] [--file PATH]... [--brief FILE] [--context FILE]... -o OUT
  Add --dry-run to write the redacted prompt to OUT instead of sending it.

draft writes new text from a brief of facts. revise rewrites a draft from review notes.
review finds correctness bugs. It sends every changed file whole, before and after the change, never a diff.
  --base defaults to origin/main and is compared from its merge base. Without --head it reads the working tree.
  --file limits the review to paths that start with PATH. Lockfiles and binary files are left out.
  --brief says what the change does; --context adds code the change depends on, such as a helper or the file a move came from.
Every input file is checked for secrets. Briefs, drafts, notes and context are also redacted locally, except for review and --kind review, which send everything unredacted; diffs and code files are always sent unredacted.
A diff over 30,000 characters is read in parts first, 4 at a time: Neon turns each part into notes and writes from the notes.`;

const fail = (message, code = 1) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

const readFlags = () => {
  const [mode, ...rest] = process.argv.slice(2);
  const flags = { mode, context: [], diff: [], file: [] };
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index].replace(/^-+/, '');
    const value = rest[index + 1];
    if (name === 'dry-run') {
      flags['dry-run'] = true;
      index -= 1;
      continue;
    }
    if (!value) fail(USAGE);
    if (name === 'context' || name === 'diff' || name === 'file') flags[name].push(value);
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

const REVIEW_SYSTEM_PROMPT = `You are Neon, a code reviewer. You get the complete version of every changed file before and after a change, not a diff.
Report only bugs that the change adds or makes worse: wrong results, lost, leaked or half-written data, crashes. No style, naming or comment nits.
Reply with the findings only, with no preamble.`;

const REVIEW_RULES = `Rules for every finding:
- Compare the base and new version of each file. A bug that the base version already had goes in a final section "Already there before this change", one line each.
- Quote the exact line or lines of code the finding depends on, with the file path.
- Before reporting, search all the files you were given for code that already prevents the failure (a helper that adds an option, a check earlier in the flow, a field kept when a document is rewritten). If you find it, drop the finding.
- If the finding depends on code you were not given (a helper, schema or caller), do not report it as a bug. List it under "Unverified" with what you would need to see.
- Give the concrete failure: the inputs or state, then the wrong result.
- If there is no real bug, say "No correctness findings" and list the 3 riskiest spots you checked.`;

const LOCKFILE_PATTERN = /(^|\/)(yarn\.lock|package-lock\.json|pnpm-lock\.yaml|Podfile\.lock|Gemfile\.lock)$/;

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

const readGitFile = (repo, ref, path) => {
  try {
    return git(repo, ['show', `${ref}:${path}`]);
  } catch {
    return null;
  }
};

const readChangedFiles = (flags) => {
  const repo = flags.repo ?? process.cwd();
  const mergeBase = git(repo, ['merge-base', flags.base ?? 'origin/main', flags.head ?? 'HEAD']).trim();
  const statusLines = git(repo, ['diff', '--name-status', '-M', mergeBase, ...(flags.head ? [flags.head] : [])]).trim().split('\n').filter(Boolean);
  const root = git(repo, ['rev-parse', '--show-toplevel']).trim();
  const files = statusLines.map((line) => {
    const [status, ...paths] = line.split('\t');
    const path = paths[paths.length - 1];
    const basePath = paths[0];
    const isDeleted = status === 'D';
    const isAdded = status === 'A';
    const base = isAdded ? null : readGitFile(repo, mergeBase, basePath);
    let head = null;
    if (!isDeleted) head = flags.head ? readGitFile(repo, flags.head, path) : readFileSync(join(root, path), 'utf8');
    return { status, path, basePath, base, head };
  });
  const kept = files.filter(({ path, basePath, base, head }) => {
    if (flags.file.length && !flags.file.some((prefix) => path.startsWith(prefix) || basePath.startsWith(prefix))) return false;
    if (LOCKFILE_PATTERN.test(path)) return false;
    return ![base, head].some((text) => text?.includes('\0'));
  });
  if (!kept.length) fail('neon: no changed text files to review');
  kept.forEach(({ path, base, head }) => {
    const secret = SECRET_PATTERNS.find((pattern) => [base, head].some((text) => text && pattern.test(text)));
    if (secret) fail(`neon: ${path} looks like it holds a secret (${secret}). Leave it out with --file and run again.`);
  });
  return kept;
};

const describeFile = ({ status, path, basePath, base, head }) => {
  const renamed = basePath !== path ? ` (moved from ${basePath})` : '';
  const baseText = base === null ? 'Base version: none, this file is new.' : `Base version of ${basePath}:\n\`\`\`\n${base}\n\`\`\``;
  const headText = head === null ? 'New version: none, this change deletes the file.' : `New version of ${path}:\n\`\`\`\n${head}\n\`\`\``;
  return `File ${path}${renamed}, git status ${status}\n\n${baseText}\n\n${headText}`;
};

const buildReviewPrompt = ({ inputs }) => {
  const rules = readFileSync(AGENT_RULES, 'utf8');
  const parts = [REVIEW_RULES, readSection(rules, '## Pull request review comments')];
  if (inputs.brief) parts.push(`What the change does:\n${inputs.brief}`);
  inputs.context.forEach((text, index) => parts.push(`Context ${index + 1} (code the change depends on, not changed):\n${text}`));
  inputs.files.forEach((file) => parts.push(describeFile(file)));
  return parts.filter(Boolean).join('\n\n=====\n\n');
};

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
  const isReview = flags.mode === 'review';
  if (!(isDraft || isRevise || isReview) || !flags.out) fail(USAGE);
  if (!isReview && !STYLE_SKILLS[flags.kind]) fail(USAGE);
  if (existsSync(flags.out)) fail(`neon: ${flags.out} already exists; pick a new output path`);
  const workDir = mkdtempSync(join(tmpdir(), 'neon-'));
  const isUnredacted = isReview || flags.kind === 'review';
  const readInput = (path, label) => (isUnredacted ? readWithoutSecrets(path) : redactFile(path, workDir, label));
  try {
    const inputs = {
      brief: flags.brief ? readInput(flags.brief, 'brief') : null,
      draft: isRevise ? readInput(flags.draft, 'draft') : null,
      notes: isRevise ? readInput(flags.notes, 'notes') : null,
      context: flags.context.map((path, index) => readInput(path, `context-${index}`)),
      diff: flags.diff.map(readWithoutSecrets),
      files: isReview ? readChangedFiles(flags) : [],
    };
    const diffChars = inputs.diff.reduce((total, text) => total + text.length, 0);
    const diffParts = diffChars > DIFF_PART_CHARS ? splitDiffs(inputs.diff, DIFF_PART_CHARS) : [];
    const diffNotesPrompts = diffParts.map((part, index) => buildDiffNotesPrompt({ inputs, part, index, count: diffParts.length }));
    if (flags['dry-run']) {
      const notesPlaceholder = diffParts.length ? diffParts.map((_, index) => `[notes from part ${index + 1}]`) : null;
      const finalPrompt = isReview ? buildReviewPrompt({ inputs }) : buildUserPrompt({ flags, inputs, diffNotes: notesPlaceholder });
      const prompts = [...diffNotesPrompts.map((prompt, index) => `##### Diff part ${index + 1} of ${diffParts.length}\n\n${prompt}`), finalPrompt];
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
    const userPrompt = isReview ? buildReviewPrompt({ inputs }) : buildUserPrompt({ flags, inputs, diffNotes });
    if (isReview) process.stderr.write(`neon: reviewing ${inputs.files.length} files, ${userPrompt.length} characters\n`);
    const text = await callNeon({ systemPrompt: isReview ? REVIEW_SYSTEM_PROMPT : SYSTEM_PROMPT, userPrompt });
    writeFileSync(flags.out, `${text}\n`);
    const sha = createHash('sha256').update(text).digest('hex');
    appendFileSync(LOG_PATH, `${JSON.stringify({ at: new Date().toISOString(), mode: flags.mode, kind: flags.kind, out: flags.out, sha, text })}\n`);
    process.stdout.write(`${flags.out}\n`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
};

main();
