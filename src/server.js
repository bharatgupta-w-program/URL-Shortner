const app = require('./app');
const clickCounter = require('./clickCounter');

const port = process.env.PORT || 3000;

// Start the 30-second background job that flushes Redis click counters to Postgres.
clickCounter.startFlushWorker();

const server = app.listen(port, () => console.log(`listening on ${port}`));

// On Ctrl+C / stop, flush any remaining click counters to Postgres before exiting.
async function shutdown() {
  await clickCounter.stopFlushWorker();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
