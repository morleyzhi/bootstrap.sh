import { askJev, exitIfNoKey, readStdin } from './jev.mjs';

const QUESTION = {
  type: 'choice',
  instructions: 'Morley typed `ask` as a new task on his board. Should a fresh agent that sees only this text take it, or his chief-of-staff agent (cos), who keeps his memory and runs his other agents?',
  criteria: {
    own: 'The ask stands alone: it names something to build, fix, review or investigate, and a fresh agent could start from this text.',
    cos: 'The ask leans on cos\'s memory or role: it refers to earlier context ("those tickets", "you never", "like last time"), sets a standing rule for how agents work ("always", "never", "without asking first"), or asks about cos or its agents.',
  },
};

exitIfNoKey();
const ask = (await readStdin()).trim();
if (!ask) process.exit(1);
const answers = await askJev({ state: { ask }, questions: { route: QUESTION } });
console.log(answers.route?.choice === 'own' ? 'own' : 'cos');
