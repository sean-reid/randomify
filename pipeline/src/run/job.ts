import { runJob } from './job-runner.js';

/** Run one pipeline job to completion: `node dist/run/job.js <refresh|resolve|weights|thumbs|load>`. */
const code = await runJob(process.argv[2], process.env);
// Exit explicitly: a stopped job can leave sockets open.
process.stdout.write('', () => process.exit(code));
