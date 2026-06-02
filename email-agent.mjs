#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'fs';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';

import { EMAIL_THREAD_HEADERS } from './lib/constants.mjs';
import { loadMission } from './lib/config.mjs';
import { ensureProjectFiles } from './lib/files.mjs';
import { extractJsonPayload } from './lib/llm-evaluation.mjs';
import {
  applyEmailAssessments,
  buildEmailCases,
  buildEmailReplyPrompt,
  parseInboundFile,
} from './lib/email-reply.mjs';
import { appendTsvRows, readTsv } from './lib/tsv.mjs';
import { COMPANY_HEADERS } from './lib/constants.mjs';
import { todayIso } from './lib/text.mjs';

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1];
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function readOptional(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function collectInboundFiles({ file, inboundDir }) {
  if (file) return [file];
  if (!existsSync(inboundDir)) return [];
  return readdirSync(inboundDir)
    .filter(name => /\.(eml|json)$/i.test(name))
    .map(name => join(inboundDir, name))
    .filter(path => statSync(path).isFile());
}

function runCodex(prompt, { codexBin, responseOut }) {
  const result = spawnSync(codexBin, [
    'exec',
    '--skip-git-repo-check',
    '--output-last-message',
    responseOut,
  ], {
    input: prompt,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1024 * 1024 * 20,
  });

  if (result.error) throw new Error(`Codex CLI failed to start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`Codex CLI exited ${result.status}: ${(result.stderr || result.stdout || '').trim()}`);
  if (!existsSync(responseOut)) throw new Error(`Codex CLI did not write response file: ${responseOut}`);
  return readFileSync(responseOut, 'utf8');
}

function writeReports(reports) {
  ensureDir('reports/emails');
  let written = 0;
  for (const report of reports) {
    if (!report.report_markdown) continue;
    writeFileSync(report.report_path, `${report.report_markdown.trim()}\n`, 'utf8');
    written += 1;
  }
  return written;
}

ensureProjectFiles();

const { mission } = loadMission();
const emailConfig = mission?.email || {};
const inboundDir = argValue('--inbound') || emailConfig.inbound_dir || 'inbound';
const file = argValue('--file');
const dryRun = hasFlag('--dry-run');
const skipApply = hasFlag('--skip-apply');
const codexBin = argValue('--codex-bin') || process.env.CODEX_BIN || 'codex';
const responseFile = argValue('--response-file');
const stamp = todayIso();
const promptOut = argValue('--prompt-out') || `reports/emails/${stamp}-email-prompt.md`;
const responseOut = argValue('--response-out') || join(tmpdir(), `goods-radar-email-response-${Date.now()}.txt`);

const inboundPaths = collectInboundFiles({ file, inboundDir });
if (!inboundPaths.length) {
  console.error(`No inbound .eml/.json files found in ${file || inboundDir}`);
  process.exit(1);
}

const inbounds = [];
for (const path of inboundPaths) {
  try {
    inbounds.push(parseInboundFile(path, readFileSync(path, 'utf8')));
  } catch (err) {
    console.error(`Skipped ${path}: ${err.message}`);
  }
}

const { rows: companies } = readTsv('data/companies.tsv', COMPANY_HEADERS);
const { rows: contacts } = readTsv('data/contacts.tsv', []);

const cases = buildEmailCases({ inbounds, companies, contacts });
const prompt = buildEmailReplyPrompt(cases, {
  sharedMode: readOptional('modes/_shared.md'),
  interviewMode: readOptional('modes/supplier-interview.md'),
  emailMode: readOptional('modes/email-reply.md'),
  mission,
});
ensureDir('reports/emails');
writeFileSync(promptOut, prompt, 'utf8');

console.log('Goods Radar Email Reply Agent (draft-only)');
console.log('==========================================');
console.log(`Inbound emails: ${cases.length}`);
console.log(`Matched companies: ${cases.filter(c => c.matched).length}`);
console.log(`Prompt: ${promptOut}`);

if (dryRun) {
  console.log('Dry run: prompt generated, Codex not invoked, no drafts written.');
  process.exit(0);
}

let responseText = '';
if (responseFile) {
  responseText = readFileSync(responseFile, 'utf8');
  console.log(`Response: ${responseFile}`);
} else {
  console.log(`Codex binary: ${codexBin}`);
  try {
    responseText = runCodex(prompt, { codexBin, responseOut });
  } catch (err) {
    console.error(err.message);
    console.error('Prompt was saved. Retry after configuring CODEX_BIN, or run again with --response-file.');
    process.exit(2);
  }
  console.log(`Response: ${responseOut}`);
}

const assessments = extractJsonPayload(responseText);
const { threads, reports } = applyEmailAssessments({ cases, assessments, createdAt: stamp });

let reportsWritten = 0;
if (!skipApply) {
  appendTsvRows('data/email-threads.tsv', EMAIL_THREAD_HEADERS, threads);
  reportsWritten = writeReports(reports);
}

console.log(`Assessments parsed: ${assessments.length}`);
console.log(`Drafts written: ${skipApply ? 0 : threads.length}`);
console.log(`Reports written: ${skipApply ? 0 : reportsWritten}`);
console.log('Drafts are NOT sent. Review reports/emails/ and send manually after approval.');
if (skipApply) console.log('Skip apply: email-threads.tsv and reports were not changed.');
