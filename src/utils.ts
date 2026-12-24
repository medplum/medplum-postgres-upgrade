import { InvalidArgumentError, Option } from 'commander';
import readline from 'node:readline';
import { format } from 'node:util';
import { disconnectAll } from './db';

/**
 * Prefixes every line console.log, info, warn, and error print with an ISO 8601 UTC timestamp. console.table prints
 * through console.log, so table lines get one too. Blank lines stay blank.
 */
export function timestampConsole(): void {
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]): void => {
      const timestamp = new Date().toISOString();
      write(
        format(...args)
          .split('\n')
          .map((line) => (line ? `${timestamp} ${line}` : line))
          .join('\n')
      );
    };
  }
}

export const DRY_RUN_PREFIX = 'DRY RUN: ';
export function prefix(dryRun: boolean): string {
  return dryRun ? DRY_RUN_PREFIX : '';
}

export const equivalencyStartOption = new Option(
  '--equivalency-start <timestamp>',
  'UTC timestamp ~30 minutes before the green clone was created; AuditEvent rows updated since then are compared between blue and green'
)
  .argParser((value: string) => {
    if (Number.isNaN(Date.parse(value))) {
      throw new InvalidArgumentError('Not a timestamp.');
    }
    return value;
  })
  .makeOptionMandatory();

let terminal: readline.Interface;

function initTerminal(): void {
  if (!terminal) {
    terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  }
}

export function closeTerminal(): void {
  if (terminal) {
    terminal.close();
  }
}

export function shutdown(): void {
  disconnectAll().catch(console.error);
  closeTerminal();
}

function ask(text: string, defaultValue: string | number = ''): Promise<string> {
  initTerminal();
  return new Promise((resolve) => {
    terminal.question(text + (defaultValue ? ' (' + defaultValue + ')' : '') + ' ', (answer: string) => {
      resolve(answer || defaultValue.toString());
    });
  });
}
/**
 * Prints a question and waits for user to choose one of the provided options.
 * @param text - The prompt text to print.
 * @param options - The list of options that the user can select.
 * @param defaultValue - Optional default value.
 * @returns The selected value, or default value on empty selection.
 */
async function choose(text: string, options: (string | number)[], defaultValue = ''): Promise<string> {
  const str = text + ' [' + options.map((o) => (o === defaultValue ? '(' + o + ')' : o)).join('|') + ']';
  while (true) {
    const answer = (await ask(str)) || defaultValue;
    if (options.includes(answer)) {
      return answer;
    }
    print('Please choose one of the following options: ' + options.join(', '));
  }
}
/**
 * Prints to stdout.
 * @param text - The text to print.
 */
function print(text: string): void {
  terminal.write(text + '\n');
}

/**
 * Prints a question and waits for the user to choose yes or no.
 * @param text - The question to print.
 * @returns true on accept or false on reject.
 */
export async function yesOrNo(text: string): Promise<boolean> {
  return (await choose(text, ['y', 'n'])).toLowerCase() === 'y';
}
