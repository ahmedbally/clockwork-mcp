import { startServer } from './server.js';
import { runWatch } from './cli/watch.js';

const [command, ...args] = process.argv.slice(2);

if (command === 'watch') {
  runWatch(args).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  );
} else {
  startServer().catch(console.error);
}
