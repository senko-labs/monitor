'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  outputDir: 'recordings',
  fps: 30,
  segmentSeconds: 600,
  idleTimeoutMs: 5000,
  sessionTimeoutMs: 900000,
  minRecordingMs: 5000,
  stopGraceMs: 30000,
  pollIntervalMs: 500,
  drawMouse: true,
  captureTarget: 'desktop',
  encoder: 'libx264',
  preset: 'veryfast',
  crf: 28,
  filePrefix: 'screen',
  minFreeDiskMB: 2048,
  retentionDays: 0,
  ffmpegPath: '',
  logLevel: 'info',
  viewerPort: 8443,
  viewerBindAll: false,
  viewerHttps: true,
  viewerCertFile: '',
  viewerKeyFile: '',
  viewerAllowDelete: true,
};

function load() {
  const file = path.join(ROOT, 'config.json');
  let user = {};
  if (fs.existsSync(file)) {
    try {
      user = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`config.json is not valid JSON: ${err.message}`);
    }
  }

  const cfg = { ...DEFAULTS, ...user };

  cfg.root = ROOT;
  cfg.outputDir = path.resolve(ROOT, cfg.outputDir);
  cfg.logDir = path.join(ROOT, 'logs');

  // The idle threshold must be larger than the poll interval, otherwise the
  // recorder flaps on and off between two consecutive polls.
  if (cfg.idleTimeoutMs <= cfg.pollIntervalMs) {
    cfg.idleTimeoutMs = cfg.pollIntervalMs * 4;
  }
  // Finishing a file must never trigger before capture has paused.
  if (cfg.sessionTimeoutMs <= cfg.idleTimeoutMs) {
    cfg.sessionTimeoutMs = cfg.idleTimeoutMs * 10;
  }

  return cfg;
}

module.exports = { load, ROOT, DEFAULTS };
