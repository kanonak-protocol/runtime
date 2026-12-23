import { isNear, readInput, readOutcome, sameNumbers } from './lines.mjs';

/** Which ports gave each outcome to one input, the most given first. */
function answersTo(byPort, at, kind) {
  const found = new Map();
  for (const [port, outcomes] of Object.entries(byPort)) {
    const own = sameNumbers(outcomes[at], kind);
    const outcome = (kind === 'near' && [...found.keys()].find((other) => isNear(other, own))) || own;
    found.set(outcome, [...(found.get(outcome) ?? []), port]);
  }
  return [...found].map(([outcome, ports]) => ({ outcome: readOutcome(outcome, kind), ports })).sort((a, b) => b.ports.length - a.ports.length);
}

/**
 * Every input that two ports answer differently, or any port crashes on or hashes wrongly, with the issues that
 * explain it, and `unexplained` where some port's answer has none. An issue is about a text, so none explains a hash
 * that isn't its own text's.
 */
export function compare(lines, byPort, known) {
  return lines.flatMap((line, at) => {
    const answers = answersTo(byPort, at, line.slice(0, line.indexOf(' ')));
    if (answers.length === 1 && !answers[0].outcome.crash && !answers[0].outcome.wrongHash) return [];
    const input = readInput(line);
    const [{ outcome: most }, ...others] = answers;
    const odd = most.crash || most.wrongHash ? answers : others;
    const explained = odd.flatMap(({ outcome: answer, ports }) =>
      ports.map((port) =>
        answer.wrongHash ? [] : known.filter((k) => k.explains({ port, input, answer, most })).map((k) => k.issue),
      ),
    );
    return [{ input, answers, issues: [...new Set(explained.flat())], unexplained: explained.some((issues) => issues.length === 0) }];
  });
}

/** The issues of `known` that no difference shows any more. */
export const gone = (differences, known) =>
  known.map((k) => k.issue).filter((issue) => !differences.some((d) => d.issues.includes(issue)));

const example = (differences) => {
  const { input, answers } = differences.reduce((a, b) => (b.input.shown.length < a.input.shown.length ? b : a));
  return [`  input  ${input.shown}`, ...answers.map(({ outcome, ports }) => `  ${ports.join(', ')}: ${outcome.shown}`)].join('\n');
};

/** One example, the shortest, of each way the ports part on each kind of input that no issue explains. */
export function report(differences) {
  const ways = Map.groupBy(
    differences.filter((d) => d.unexplained),
    ({ input, answers }) => `${input.kind}: ${answers.map(({ ports }) => ports.join('+')).sort().join(' | ')}`,
  );
  return [...ways].map(([way, all]) => `${way} (${all.length})\n${example(all)}`).join('\n\n');
}
