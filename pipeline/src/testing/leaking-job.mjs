/* global process, console, URL */
import { runJob } from '../../dist/run/job-runner.js';

const url = new URL(process.env.DATABASE_URL);
const leak = [
  process.env.DATABASE_URL,
  decodeURIComponent(url.password),
  url.password,
  url.username,
  url.hostname,
  process.env.HEALTHCHECK_URL,
  process.env.NTFY_TOPIC,
].join(' | ');

const jobs = {
  leak: {
    capSeconds: 60,
    run: async () => {
      console.warn(`connect failed: ${leak}`);
      throw new Error(`query failed: ${leak}`);
    },
  },
};

const code = await runJob('leak', process.env, jobs);
process.stdout.write('', () => process.exit(code));
