import { askJev, exitIfNoKey, sh } from './jev.mjs';

const ADB = 'adb';
const MAX_ELEMENTS = 60;

const adbArgs = (args) => (process.env.ANDROID_SERIAL ? ['-s', process.env.ANDROID_SERIAL, ...args] : args);
const adb = (args, timeoutMs = 10_000) => sh(ADB, adbArgs(args), { timeoutMs });

const readAttribute = (node, name) => node.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? '';

const listElements = () => {
  adb(['shell', 'uiautomator', 'dump', '/sdcard/jev-ui.xml'], 15_000);
  const xml = adb(['shell', 'cat', '/sdcard/jev-ui.xml']) ?? '';
  const nodes = xml.match(/<node [^>]*>/g) ?? [];
  return nodes
    .map((node) => {
      const [x1, y1, x2, y2] = (readAttribute(node, 'bounds').match(/\d+/g) ?? []).map(Number);
      return {
        label: readAttribute(node, 'text') || readAttribute(node, 'content-desc') || readAttribute(node, 'resource-id'),
        className: readAttribute(node, 'class').split('.').pop(),
        isClickable: readAttribute(node, 'clickable') === 'true',
        isEditable: readAttribute(node, 'class').includes('EditText'),
        x: Math.round((x1 + x2) / 2),
        y: Math.round((y1 + y2) / 2),
      };
    })
    .filter((element) => element.label && (element.isClickable || element.isEditable))
    .slice(0, MAX_ELEMENTS)
    .map((element, index) => ({ id: `e${index}`, ...element }));
};

const findByText = (elements, text) => {
  const want = text.toLowerCase();
  return (
    elements.find((element) => element.label.toLowerCase() === want) ??
    elements.find((element) => element.label.toLowerCase().includes(want))
  );
};

const tapByText = (text) => {
  if (!text) {
    console.error('Usage: android-tap.mjs --text "<label>" [--dry-run]');
    process.exit(1);
  }
  adb(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
  const match = findByText(listElements(), text);
  if (!match) {
    console.error(`No tappable element shows "${text}".`);
    process.exit(1);
  }
  console.log(`${match.className} "${match.label}" at ${match.x},${match.y}`);
  if (!process.argv.includes('--dry-run')) adb(['shell', 'input', 'tap', String(match.x), String(match.y)]);
};

const main = async () => {
  const textIndex = process.argv.indexOf('--text');
  if (textIndex > -1) return tapByText(process.argv[textIndex + 1] ?? '');
  exitIfNoKey();
  const goal = process.argv.slice(2).filter((arg) => arg !== '--dry-run').join(' ');
  if (!goal) {
    console.error('Usage: android-tap.mjs [--dry-run] "<what to tap toward>" | --text "<label>"');
    process.exit(1);
  }
  adb(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
  const elements = listElements();
  if (!elements.length) {
    console.log('No tappable elements on screen.');
    return;
  }
  const criteria = Object.fromEntries(
    elements.map((element) => [element.id, `${element.className} "${element.label}"`]),
  );
  const answers = await askJev({
    state: { goal, screen: elements.map(({ id, label, className }) => ({ id, label, className })) },
    questions: {
      target: {
        type: 'choice',
        instructions: 'Which on-screen element should be tapped next to make progress toward `goal`?',
        criteria,
      },
      is_error_shown: {
        type: 'noul',
        instructions: 'Does `screen` show an error, crash dialog, or "app keeps stopping" message?',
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
  console.log(`${chosen.className} "${chosen.label}" at ${chosen.x},${chosen.y} (confidence ${Number((answers.target.confidence ?? 0).toFixed(2))}, error shown ${errorScore})`);
  if (process.argv.includes('--dry-run')) return;
  adb(['shell', 'input', 'tap', String(chosen.x), String(chosen.y)]);
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
