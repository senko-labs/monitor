'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const { load } = require('./config');
const { Logger } = require('./logger');
const { IdleMonitor } = require('./idle-monitor');
const { Recorder } = require('./recorder');
const { Accumulator, formatDuration } = require('./accumulator');
const { resolveFfmpeg, resolveFfprobe } = require('./ffmpeg-locator');
const singleInstance = require('./single-instance');

const DISK_CHECK_MS = 60 * 1000;
const RETENTION_CHECK_MS = 60 * 60 * 1000;
const FAILURE_BACKOFF_MS = 10 * 1000;

const cfg = load();
const logger = new Logger(cfg.logDir, cfg.logLevel);

const lock = singleInstance.acquire(cfg.root);
if (!lock.ok) {
  logger.warn(`another recorder is already running (pid ${lock.pid}); exiting`);
  process.exit(0);
}

const ffmpeg = resolveFfmpeg(cfg);
const ffprobe = resolveFfprobe(cfg);
if (!ffmpeg || !ffprobe) {
  logger.error('ffmpeg/ffprobe were not found. Run "npm run setup-ffmpeg", or set "ffmpegPath" in config.json.');
  lock.release();
  process.exit(1);
}

fs.mkdirSync(cfg.outputDir, { recursive: true });

logger.info('--------------------------------------------------');
logger.info(`screen-activity-recorder starting (pid ${process.pid})`);
logger.info(`ffmpeg:  ${ffmpeg}`);
logger.info(`output:  ${cfg.outputDir}`);
logger.info(
  `policy:  ${cfg.fps}fps H.264 - record only while active, split every ` +
  `${formatDuration(cfg.segmentSeconds)}, pause after ${Math.round(cfg.idleTimeoutMs / 1000)}s idle, ` +
  `finish the file after ${formatDuration(cfg.sessionTimeoutMs / 1000)} idle`
);

const accumulator = new Accumulator({ cfg, ffmpeg, ffprobe, logger });
accumulator.init();

const recorder = new Recorder({ cfg, ffmpeg, logger });
const idleMonitor = new IdleMonitor({
  pollIntervalMs: cfg.pollIntervalMs,
  root: cfg.root,
  logger,
});

let diskFull = false;
let blockedUntil = 0;
let shuttingDown = false;
let busy = false;          // a clip is being booked in; do not start another
let holdCapture = false;   // the accumulation is being finalised; stay stopped
let lastActiveAt = 0;
let sessionFinalised = true; // no open accumulation to finish

const userIsActive = () => Date.now() - lastActiveAt < cfg.idleTimeoutMs;

function maybeStart() {
  if (shuttingDown || busy || holdCapture || diskFull || recorder.running) return;
  if (!userIsActive()) return;

  if (recorder.consecutiveFailures > 0) {
    const now = Date.now();
    if (blockedUntil === 0) { blockedUntil = now + FAILURE_BACKOFF_MS; return; }
    if (now < blockedUntil) return;
    blockedUntil = 0;
  }

  sessionFinalised = false;
  recorder.start(accumulator.nextPartPath(), accumulator.remainingSeconds());
}

// A finished capture clip is booked into the current file. If that filled a
// 10-minute file, or the user is still active, capture continues immediately.
recorder.on('ended', ({ file, reachedLimit }) => {
  busy = true;
  accumulator.addPart(file)
    .catch((err) => logger.error(`could not book the clip: ${err.message}`))
    .finally(() => {
      busy = false;
      if (reachedLimit || userIsActive()) maybeStart();
    });
});

// When the user has been idle for the whole session timeout, close the file
// they were building - however short - so idle time never lands in a video and
// the session ends cleanly. Coming back before then continues the same file.
async function finaliseIfSessionOver() {
  if (holdCapture || busy || recorder.running || sessionFinalised) return;
  if (Date.now() - lastActiveAt < cfg.sessionTimeoutMs) return;
  if (accumulator.recordedSeconds <= 0) { sessionFinalised = true; return; }

  holdCapture = true;
  try {
    await accumulator.finaliseNow(`${Math.round(cfg.sessionTimeoutMs / 60000)} min without input`);
    sessionFinalised = true;
  } catch (err) {
    logger.error(`could not finalise the session: ${err.message}`);
  } finally {
    holdCapture = false;
  }
}

idleMonitor.on('idle', (idleMs) => {
  if (shuttingDown) return;

  // Work from the instant of the last input rather than the sample itself, so a
  // stale sample delivered late never looks like fresh activity.
  const inputAt = Date.now() - idleMs;
  if (inputAt > lastActiveAt) lastActiveAt = inputAt;
  const idleFor = Date.now() - lastActiveAt;

  if (idleFor < cfg.idleTimeoutMs) {
    maybeStart();               // active: keep (or resume) capturing
    return;
  }

  // Idle: pause capture so nothing static is recorded ...
  if (recorder.running && !recorder.stopping &&
      Date.now() - recorder.startedAt >= cfg.minRecordingMs) {
    logger.info(`no input for ${Math.round(idleFor / 1000)}s - pausing capture`);
    recorder.stop();
    return;
  }
  // ... and once the idle stretch reaches the session timeout, close the file.
  finaliseIfSessionOver();
});

idleMonitor.start();

async function checkDisk() {
  if (!cfg.minFreeDiskMB) return;
  try {
    const stats = await fsp.statfs(cfg.outputDir);
    const freeMB = (stats.bavail * stats.bsize) / (1024 * 1024);
    const low = freeMB < cfg.minFreeDiskMB;
    if (low && !diskFull) {
      diskFull = true;
      logger.error(`only ${Math.round(freeMB)}MB free on the output drive - recording suspended`);
      await recorder.stop();
    } else if (!low && diskFull) {
      diskFull = false;
      logger.info(`disk space recovered (${Math.round(freeMB)}MB free) - recording resumed`);
      maybeStart();
    }
  } catch (err) {
    logger.warn(`disk check failed: ${err.message}`);
  }
}

async function applyRetention() {
  if (!cfg.retentionDays || cfg.retentionDays <= 0) return;
  const cutoff = Date.now() - cfg.retentionDays * 24 * 60 * 60 * 1000;
  try {
    const entries = await fsp.readdir(cfg.outputDir);
    for (const entry of entries) {
      if (!entry.startsWith(`${cfg.filePrefix}-`) || !entry.endsWith('.mp4')) continue;
      const file = path.join(cfg.outputDir, entry);
      const stat = await fsp.stat(file);
      if (stat.mtimeMs < cutoff) {
        await fsp.unlink(file);
        logger.info(`retention: deleted ${entry}`);
      }
    }
  } catch (err) {
    logger.warn(`retention sweep failed: ${err.message}`);
  }
}

const diskTimer = setInterval(checkDisk, DISK_CHECK_MS);
const retentionTimer = setInterval(applyRetention, RETENTION_CHECK_MS);
// The idle monitor stops emitting once input stops, so an independent timer is
// what actually closes a file after the session timeout when the PC is left.
const sessionTimer = setInterval(() => {
  finaliseIfSessionOver().catch((err) => logger.error(`session finalise failed: ${err.message}`));
}, 30 * 1000);
checkDisk();
applyRetention();

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`shutting down (${reason})`);

  clearInterval(diskTimer);
  clearInterval(retentionTimer);
  clearInterval(sessionTimer);
  idleMonitor.stop();
  await recorder.stop();
  while (busy) await new Promise((r) => setTimeout(r, 100));
  lock.release();
  logger.info(
    `stopped - the current file holds ${formatDuration(accumulator.recordedSeconds)} ` +
    `of footage and continues on the next start`
  );
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => shutdown(signal));
}

process.on('uncaughtException', (err) => {
  logger.error(`uncaught exception: ${err.stack || err.message}`);
  shutdown('uncaughtException');
});
