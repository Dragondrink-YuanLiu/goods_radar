import {
  COMPANY_STATUSES,
  EVIDENCE_LEVELS,
  OMASUM_LEVELS,
  RISK_RULES,
} from './constants.mjs';
import {
  companyKey,
  compactSpaces,
  levelNumber,
  normalizeText,
  slugify,
  splitList,
  todayIso,
} from './text.mjs';

// Email text is a claim, never proof. Nothing parsed from an email body may
// raise evidence above this ceiling; real media/documents do that elsewhere.
const MAX_EMAIL_EVIDENCE_LEVEL = 'E1';

const LANGUAGES = ['English', 'Spanish', 'Portuguese', 'Chinese'];

function evidenceRank(level) {
  return levelNumber(level, 'E');
}

function capEvidenceLevel(level, maxLevel = MAX_EMAIL_EVIDENCE_LEVEL) {
  const requested = String(level || '').toUpperCase();
  if (!EVIDENCE_LEVELS.includes(requested)) return maxLevel;
  return evidenceRank(requested) > evidenceRank(maxLevel) ? maxLevel : requested;
}

// --- Inbound parsing ---------------------------------------------------------

function unfoldHeaders(headerBlock) {
  return headerBlock.replace(/\r?\n[ \t]+/g, ' ');
}

function parseHeaderMap(headerBlock) {
  const map = {};
  for (const line of unfoldHeaders(headerBlock).split(/\r?\n/)) {
    const match = line.match(/^([!-9;-~]+):\s?(.*)$/);
    if (!match) continue;
    map[match[1].toLowerCase()] = match[2];
  }
  return map;
}

function decodeQuotedPrintable(text) {
  return String(text || '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function decodeBody(body, encoding) {
  const enc = normalizeText(encoding);
  if (enc === 'base64') {
    try {
      return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    } catch {
      return body;
    }
  }
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body);
  return body;
}

function splitHeadersAndBody(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  const separator = text.indexOf('\n\n');
  if (separator === -1) return { headerBlock: text, body: '' };
  return { headerBlock: text.slice(0, separator), body: text.slice(separator + 2) };
}

// Minimal MIME: single-part bodies, plus the first text/plain section of a
// multipart message. Good enough for supplier replies exported as .eml.
function extractTextPart(headers, body) {
  const contentType = normalizeText(headers['content-type']);
  if (!contentType.startsWith('multipart/')) {
    return decodeBody(body, headers['content-transfer-encoding']).trim();
  }
  const boundaryMatch = (headers['content-type'] || '').match(/boundary="?([^";]+)"?/i);
  if (!boundaryMatch) return decodeBody(body, headers['content-transfer-encoding']).trim();
  const parts = body.split(`--${boundaryMatch[1]}`);
  for (const part of parts) {
    const { headerBlock, body: partBody } = splitHeadersAndBody(part.replace(/^\n/, ''));
    const partHeaders = parseHeaderMap(headerBlock);
    if (normalizeText(partHeaders['content-type']).startsWith('text/plain')) {
      return decodeBody(partBody, partHeaders['content-transfer-encoding']).trim();
    }
  }
  // Fall back to the first part if no text/plain is labelled.
  const first = parts[1] || '';
  const { headerBlock, body: partBody } = splitHeadersAndBody(first.replace(/^\n/, ''));
  return decodeBody(partBody, parseHeaderMap(headerBlock)['content-transfer-encoding']).trim();
}

function parseFromHeader(value) {
  const raw = compactSpaces(value);
  const bracket = raw.match(/^(.*?)<([^>]+)>/);
  if (bracket) {
    return {
      from_name: compactSpaces(bracket[1]).replace(/^"|"$/g, ''),
      from_email: bracket[2].trim().toLowerCase(),
    };
  }
  const bare = raw.match(/[^\s<>]+@[^\s<>]+/);
  return { from_name: '', from_email: bare ? bare[0].toLowerCase() : '' };
}

export function parseEml(raw) {
  const { headerBlock, body } = splitHeadersAndBody(raw);
  const headers = parseHeaderMap(headerBlock);
  const { from_name, from_email } = parseFromHeader(headers.from);
  return {
    from_name,
    from_email,
    subject: compactSpaces(headers.subject),
    date: compactSpaces(headers.date),
    body: extractTextPart(headers, body),
  };
}

// Normalize either a .json inbound payload or a parsed .eml into one shape.
export function normalizeInbound(input, { id } = {}) {
  const source = input || {};
  return {
    inbound_id: id || source.inbound_id || source.id || '',
    from_email: normalizeText(source.from_email || source.from || '').trim(),
    from_name: compactSpaces(source.from_name || source.name || ''),
    company_name: compactSpaces(source.company_name || ''),
    country: compactSpaces(source.country || ''),
    subject: compactSpaces(source.subject || ''),
    received_at: compactSpaces(source.date || source.received_at || ''),
    body: String(source.body || '').trim(),
    attachments: Array.isArray(source.attachments) ? source.attachments : splitList(source.attachments),
  };
}

export function parseInboundFile(name, raw) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.json')) {
    return normalizeInbound(JSON.parse(raw), { id: name });
  }
  return normalizeInbound(parseEml(raw), { id: name });
}

// --- Company matching --------------------------------------------------------

export function matchCompany(inbound, { companies = [], contacts = [] } = {}) {
  const email = normalizeText(inbound.from_email);
  if (email) {
    const contact = contacts.find(row => normalizeText(row.email) === email);
    if (contact?.company_key) {
      const company = companies.find(row =>
        companyKey(row.normalized_company_name || row.raw_company_name, row.country) === contact.company_key);
      return {
        source_id: company?.source_id || '',
        company_key: contact.company_key,
        normalized_company_name: company?.normalized_company_name || contact.normalized_company_name || '',
        company: company || null,
      };
    }
  }
  const name = normalizeText(inbound.company_name || inbound.from_name);
  if (name) {
    const company = companies.find(row => {
      const candidate = normalizeText(row.normalized_company_name || row.raw_company_name);
      return candidate && (candidate === name || candidate.includes(name) || name.includes(candidate));
    });
    if (company) {
      return {
        source_id: company.source_id || '',
        company_key: companyKey(company.normalized_company_name || company.raw_company_name, company.country),
        normalized_company_name: company.normalized_company_name || company.raw_company_name || '',
        company,
      };
    }
  }
  return { source_id: '', company_key: '', normalized_company_name: inbound.company_name || inbound.from_name || '', company: null };
}

// --- Prompt building ---------------------------------------------------------

export function buildEmailCases({ inbounds = [], companies = [], contacts = [] } = {}) {
  return inbounds.map(inbound => {
    const match = matchCompany(inbound, { companies, contacts });
    const company = match.company;
    return {
      inbound_id: inbound.inbound_id,
      source_id: match.source_id,
      company_key: match.company_key,
      matched: Boolean(match.source_id),
      email: {
        from_name: inbound.from_name,
        from_email: inbound.from_email,
        subject: inbound.subject,
        received_at: inbound.received_at,
        body: inbound.body,
        attachments: inbound.attachments,
      },
      company_context: company
        ? {
            normalized_company_name: company.normalized_company_name,
            country: company.country,
            company_type: company.company_type,
            omasum_level: company.omasum_level,
            evidence_level: company.evidence_level,
            development_distance: company.development_distance,
            status: company.status,
            next_action: company.next_action,
          }
        : { normalized_company_name: match.normalized_company_name },
      guardrails: {
        max_evidence_level: MAX_EMAIL_EVIDENCE_LEVEL,
        email_text_is_claim_only: true,
        never_send_automatically: true,
        valid_statuses: COMPANY_STATUSES,
      },
    };
  });
}

export function buildEmailReplyPrompt(cases, { sharedMode = '', interviewMode = '', emailMode = '', mission = {} } = {}) {
  const emailConfig = mission?.email || {};
  return [
    'You are goods-radar, an Agent-mode supplier-reply triage and draft assistant.',
    'Read each inbound supplier email, extract structured signals, and draft the next-round reply.',
    '',
    'SYSTEM RULES (modes/_shared.md):',
    sharedMode || '[modes/_shared.md not provided]',
    '',
    'FIRST-ROUND QUESTION CHECKLIST (modes/supplier-interview.md):',
    interviewMode || '[modes/supplier-interview.md not provided]',
    '',
    'EMAIL REPLY MODE (modes/email-reply.md):',
    emailMode || '[modes/email-reply.md not provided]',
    '',
    'REPLY POLICY (from config/mission.yml email section):',
    JSON.stringify({
      reply_language: emailConfig.reply_language || 'auto',
      signature: emailConfig.signature || '',
      rules: emailConfig.rules || {},
    }, null, 2),
    '',
    'Hard rules:',
    '- Output JSON only: an array of objects, one per inbound email, keyed by inbound_id.',
    '- Each object must include inbound_id, detected_language, supplier_type, claimed_omasum_level, extracted_quote, mentioned_media, risk_flags, suggested_status, suggested_evidence_level, draft_reply, next_questions, rationale.',
    '- Email text is a CLAIM, not proof. Never set suggested_evidence_level above E1.',
    '- Do not invent prices, volumes, registrations, shipments, videos, or facts the email does not state.',
    '- draft_reply must be written in detected_language and must NOT be sent; it is a draft for human review.',
    '- Do not quote a lowest price in the first rounds; prioritize asking for current product video, raw-material source, and whether omasum is separated from rumen/honeycomb.',
    '- suggested_status must be one of the valid_statuses provided in each case.',
    '- next_questions should fill gaps against the first-round checklist.',
    '',
    'Cases:',
    JSON.stringify(cases, null, 2),
  ].join('\n');
}

// --- Guardrails on the LLM output -------------------------------------------

export function detectRiskFlags(text, llmFlags = []) {
  const normalized = normalizeText(text);
  const flags = new Map();
  let penalty = 0;
  for (const rule of RISK_RULES) {
    const hit = rule.terms.some(term => normalized.includes(normalizeText(term)));
    if (hit) {
      flags.set(rule.id, rule.label);
      penalty += rule.penalty;
    }
  }
  for (const flag of llmFlags || []) {
    const id = String(flag || '').trim();
    if (!id) continue;
    const rule = RISK_RULES.find(item => item.id === id || item.label === id);
    if (rule) {
      if (!flags.has(rule.id)) penalty += rule.penalty;
      flags.set(rule.id, rule.label);
    } else if (!flags.has(id)) {
      flags.set(id, id);
    }
  }
  return { risk_flags: [...flags.keys()], risk_labels: [...flags.values()], penalty };
}

export function constrainEmailAssessment(assessment, emailCase) {
  const guardrails = emailCase.guardrails || {};
  const email = emailCase.email || {};
  const detectedLanguage = LANGUAGES.includes(assessment.detected_language)
    ? assessment.detected_language
    : 'English';

  const evidenceLevel = capEvidenceLevel(
    assessment.suggested_evidence_level,
    guardrails.max_evidence_level || MAX_EMAIL_EVIDENCE_LEVEL,
  );

  const validStatuses = guardrails.valid_statuses || COMPANY_STATUSES;
  const requestedStatus = String(assessment.suggested_status || '');
  const status = validStatuses.includes(requestedStatus) ? requestedStatus : '';

  const claimedOmasum = OMASUM_LEVELS.includes(String(assessment.claimed_omasum_level || '').toUpperCase())
    ? String(assessment.claimed_omasum_level).toUpperCase()
    : 'O0';

  // Scan both the supplier text and the LLM's own claimed flags.
  const riskText = `${email.body || ''} ${assessment.rationale || ''} ${(assessment.risk_flags || []).join(' ')}`;
  const risk = detectRiskFlags(riskText, assessment.risk_flags);

  const quote = assessment.extracted_quote && typeof assessment.extracted_quote === 'object'
    ? assessment.extracted_quote
    : {};

  return {
    inbound_id: assessment.inbound_id || emailCase.inbound_id,
    detected_language: detectedLanguage,
    supplier_type: String(assessment.supplier_type || '不确定'),
    claimed_omasum_level: claimedOmasum,
    extracted_quote: quote,
    mentioned_media: Array.isArray(assessment.mentioned_media) ? assessment.mentioned_media : [],
    risk_flags: risk.risk_flags,
    risk_labels: risk.risk_labels,
    penalty: risk.penalty,
    suggested_status: status,
    suggested_evidence_level: evidenceLevel,
    draft_reply: String(assessment.draft_reply || ''),
    draft_status: 'draft', // never auto-sent
    next_questions: Array.isArray(assessment.next_questions) ? assessment.next_questions : [],
    rationale: String(assessment.rationale || ''),
  };
}

// --- Report + thread rows ----------------------------------------------------

export function reportPathForThread(emailCase, at = todayIso()) {
  const id = slugify(emailCase.company_context?.normalized_company_name || emailCase.inbound_id || 'unknown');
  return `reports/emails/${at}-${id || 'unknown'}.md`;
}

export function buildEmailReport(constrained, emailCase) {
  const email = emailCase.email || {};
  const quote = constrained.extracted_quote || {};
  const quoteLines = Object.entries(quote)
    .filter(([, value]) => value !== '' && value !== null && value !== undefined)
    .map(([key, value]) => `- ${key}: ${value}`);
  return [
    `## A) 来信摘要`,
    `- 发件人: ${email.from_name || ''} <${email.from_email || ''}>`,
    `- 语言: ${constrained.detected_language}`,
    `- 角色判断: ${constrained.supplier_type}`,
    `- 主题: ${email.subject || ''}`,
    '',
    `## B) Omasum 信号`,
    `- 话术暗示等级 (仅 claim): ${constrained.claimed_omasum_level}`,
    `- 证据等级 (邮件文本封顶 ${constrained.suggested_evidence_level})`,
    constrained.mentioned_media.length ? `- 提到的媒体: ${constrained.mentioned_media.join('; ')}` : '- 提到的媒体: 无',
    '',
    `## C) 抽取要素`,
    quoteLines.length ? quoteLines.join('\n') : '- 本封未提供可抽取报价要素',
    '',
    `## D) 风险`,
    constrained.risk_labels.length
      ? `${constrained.risk_labels.map(label => `- ${label}`).join('\n')}\n- 合计扣分: -${constrained.penalty}`
      : '- 未命中风险词',
    '',
    `## E) 下一步 + 回信草稿`,
    constrained.next_questions.length ? `补问:\n${constrained.next_questions.map(q => `- ${q}`).join('\n')}` : '补问: 无',
    '',
    `建议状态: ${constrained.suggested_status || '（未推进）'}`,
    '',
    `> 以下为草稿，未发送，需人工确认后再发：`,
    '',
    '```',
    constrained.draft_reply || '(无草稿)',
    '```',
  ].join('\n');
}

export function applyEmailAssessments({ cases, assessments, createdAt = todayIso() }) {
  const caseById = new Map((cases || []).map(item => [item.inbound_id, item]));
  const threads = [];
  const reports = [];
  for (const assessment of assessments || []) {
    const emailCase = caseById.get(assessment.inbound_id);
    if (!emailCase) continue;
    const constrained = constrainEmailAssessment(assessment, emailCase);
    const reportPath = reportPathForThread(emailCase, createdAt);
    const email = emailCase.email || {};
    threads.push({
      thread_id: `email-${slugify(emailCase.inbound_id)}-${createdAt}`,
      company_key: emailCase.company_key || '',
      normalized_company_name: emailCase.company_context?.normalized_company_name || '',
      source_id: emailCase.source_id || '',
      direction: 'inbound',
      detected_language: constrained.detected_language,
      received_at: email.received_at || '',
      subject: email.subject || '',
      body_excerpt: compactSpaces(email.body || '').slice(0, 280),
      supplier_type: constrained.supplier_type,
      claimed_omasum_level: constrained.claimed_omasum_level,
      extracted_quote_json: JSON.stringify(constrained.extracted_quote || {}),
      mentioned_media: constrained.mentioned_media.join(';'),
      risk_flags: constrained.risk_flags.join(';'),
      penalty: String(constrained.penalty),
      suggested_status: constrained.suggested_status,
      suggested_evidence_level: constrained.suggested_evidence_level,
      draft_reply: constrained.draft_reply,
      draft_status: constrained.draft_status,
      report_path: reportPath,
      created_at: createdAt,
    });
    reports.push({ report_path: reportPath, report_markdown: buildEmailReport(constrained, emailCase) });
  }
  return { threads, reports };
}
