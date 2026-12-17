import { homedir } from 'node:os';
import { askJev, exitIfNoKey, sh } from './jev.mjs';

const IDB = process.env.IDB_BIN || `${homedir()}/.local/idb-venv/bin/idb`;
const MAX_ELEMENTS = 60;
const TAPPABLE_ROLES = new Set(['AXButton', 'AXLink', 'AXCell', 'AXTextField', 'AXSecureTextField', 'AXTextArea', 'AXSwitch', 'AXTab']);

const getUdid = () => {
  if (process.env.IOS_UDID) return process.env.IOS_UDID;
  const booted = sh('xcrun', ['simctl', 'list', 'devices', 'booted']) ?? '';
  return booted.match(/\(([0-9A-F-]{36})\) \(Booted\)/)?.[1];
};

const idb = (args, udid, timeoutMs = 15_000) => sh(IDB, [...args, '--udid', udid], { timeoutMs });

const listElements = (udid) => {
  const raw = idb(['ui', 'describe-all'], udid);
  if (!raw) return [];
  return JSON.parse(raw)
    .filter((node) => node.enabled && node.frame)
    .filter(
      (node) =>
        TAPPABLE_ROLES.has(node.role) ||
        node.traits?.includes('Button') ||
        (node.role === 'AXGenericElement' && node.AXLabel),
    )
    .map((node) => ({
      label: node.AXLabel || node.AXValue || node.AXUniqueId || '',
      role: node.role.replace(/^AX/, ''),
      x: Math.round(node.frame.x + node.frame.width / 2),
      y: Math.round(node.frame.y + node.frame.height / 2),
    }))
    .filter((element) => element.label)
    .slice(0, MAX_ELEMENTS)
    .map((element, index) => ({ id: `e${index}`, ...element }));
};

const main = async () => {
  exitIfNoKey();
  const goal = process.argv.slice(2).filter((arg) => arg !== '--dry-run').join(' ');
  if (!goal) {
    console.error('Usage: ios-tap.mjs [--dry-run] "<what to tap toward>"');
    process.exit(1);
  }
  const udid = getUdid();
  if (!udid) {
    console.error('No booted iOS simulator.');
    process.exit(1);
  }
  const elements = listElements(udid);
  if (!elements.length) {
    console.log('No tappable elements on screen.');
    return;
  }
  const criteria = Object.fromEntries(elements.map((element) => [element.id, `${element.role} "${element.label}"`]));
  const answers = await askJev({
    state: { goal, screen: elements.map(({ id, label, role }) => ({ id, label, role })) },
    questions: {
      target: {
        type: 'choice',
        instructions: 'Which on-screen element should be tapped next to make progress toward `goal`?',
        criteria,
      },
      is_error_shown: {
        type: 'noul',
        instructions: 'Does `screen` show an error, crash dialog, or red error screen?',
        criteria: { true: 'An error or crash message is visible.', false: 'No error is visible.' },
      },
    },
    timeoutMs: 20_000,
  });
  const chosen = elements.find((element) => element.id === answers.target?.choice);
  const errorScore = Number((answers.is_error_shown?.noul ?? 0).toFixed(2));
  if (!chosen) {
    console.log(`Jev picked no element. Error shown: ${errorScore}`);
    return;
  }
  console.log(`${chosen.role} "${chosen.label}" at ${chosen.x},${chosen.y} (confidence ${Number((answers.target.confidence ?? 0).toFixed(2))}, error shown ${errorScore})`);
  if (process.argv.includes('--dry-run')) return;
  idb(['ui', 'tap', String(chosen.x), String(chosen.y)], udid);
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
