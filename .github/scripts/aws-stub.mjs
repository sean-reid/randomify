import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Responses queue per "service command", such as "ecs run-task"; { __repeat: true } answers forever.
export async function stubAws(responses) {
  const dir = await mkdtemp(join(tmpdir(), 'aws-stub-'));
  await writeFile(join(dir, 'responses.json'), JSON.stringify(responses));
  await writeFile(
    join(dir, 'aws'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
fs.appendFileSync(dir + '/calls.log', JSON.stringify(args) + '\\n');
const input = args.find((arg) => arg.startsWith('file://'));
if (input) fs.appendFileSync(dir + '/registered.jsonl', fs.readFileSync(input.slice(7), 'utf8') + '\\n');
let key = args[0] + ' ' + args[1];
const queue = JSON.parse(fs.readFileSync(dir + '/responses.json', 'utf8'));
if (key === 'ecs describe-tasks' && queue['after stop-task'] && fs.readFileSync(dir + '/calls.log', 'utf8').includes('"stop-task"')) key = 'after stop-task';
const list = queue[key] || [];
const next = list.length > 1 || !list[0]?.__repeat ? list.shift() : list[0];
fs.writeFileSync(dir + '/responses.json', JSON.stringify(queue));
if (next?.__error) {
  console.error(next.__error);
  process.exit(255);
}
console.log(JSON.stringify(next ?? {}));
`,
  );
  await chmod(join(dir, 'aws'), 0o755);
  return dir;
}
