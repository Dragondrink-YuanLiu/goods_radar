import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyEmailAssessments,
  buildEmailCases,
  buildEmailReplyPrompt,
  constrainEmailAssessment,
  detectRiskFlags,
  matchCompany,
  parseEml,
  parseInboundFile,
} from '../lib/email-reply.mjs';

const SAMPLE_EML = [
  'From: "Joao Silva" <joao@frigosul.com.br>',
  'Subject: Re: Bovine omasum inquiry',
  'Date: Mon, 01 Jun 2026 10:00:00 -0300',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Ola, temos folhoso bovino congelado. Podemos enviar 5 toneladas por semana.',
  'Precisamos de pagamento adiantado antes de qualquer video.',
].join('\n');

test('parseEml extracts sender, subject, and decoded body', () => {
  const parsed = parseEml(SAMPLE_EML);
  assert.equal(parsed.from_email, 'joao@frigosul.com.br');
  assert.equal(parsed.from_name, 'Joao Silva');
  assert.match(parsed.subject, /Bovine omasum inquiry/);
  assert.match(parsed.body, /folhoso bovino/);
});

test('parseInboundFile reads json payloads directly', () => {
  const inbound = parseInboundFile('reply-001.json', JSON.stringify({
    from: 'maria@matadero.uy',
    subject: 'Librillo',
    body: 'Tenemos librillo bovino.',
    company_name: 'Matadero Uruguay',
    country: 'Uruguay',
  }));
  assert.equal(inbound.from_email, 'maria@matadero.uy');
  assert.equal(inbound.company_name, 'Matadero Uruguay');
});

test('matchCompany links by contact email, then by company name', () => {
  const companies = [
    { source_id: 'c1', raw_company_name: 'Frigosul SA', normalized_company_name: 'Frigosul', country: 'Brazil' },
  ];
  const contacts = [
    { email: 'joao@frigosul.com.br', company_key: 'brazil:frigosul', normalized_company_name: 'Frigosul' },
  ];
  const byEmail = matchCompany({ from_email: 'joao@frigosul.com.br' }, { companies, contacts });
  assert.equal(byEmail.company_key, 'brazil:frigosul');
  assert.equal(byEmail.source_id, 'c1');

  const byName = matchCompany({ from_email: 'unknown@x.com', company_name: 'Frigosul' }, { companies, contacts: [] });
  assert.equal(byName.source_id, 'c1');

  const noMatch = matchCompany({ from_email: 'none@x.com', company_name: 'Totally New Co' }, { companies, contacts: [] });
  assert.equal(noMatch.source_id, '');
});

test('buildEmailReplyPrompt forbids evidence upgrades and auto-send', () => {
  const cases = buildEmailCases({
    inbounds: [parseInboundFile('a.eml', SAMPLE_EML)],
    companies: [],
    contacts: [],
  });
  const prompt = buildEmailReplyPrompt(cases, {
    sharedMode: '# shared rules',
    interviewMode: '# checklist',
    emailMode: '# email mode',
    mission: { email: { reply_language: 'auto' } },
  });
  assert.match(prompt, /JSON only/);
  assert.match(prompt, /above E1/);
  assert.match(prompt, /NOT be sent/);
  assert.match(prompt, /lowest price/);
});

test('detectRiskFlags catches prepayment pressure from email text', () => {
  const result = detectRiskFlags('please send 催预付款 before anything');
  assert.ok(result.risk_flags.includes('prepayment_pressure'));
  assert.equal(result.penalty, 20);
});

test('constrainEmailAssessment caps evidence at E1 and never auto-sends', () => {
  const emailCase = buildEmailCases({
    inbounds: [parseInboundFile('a.eml', SAMPLE_EML)],
    companies: [],
    contacts: [],
  })[0];
  const constrained = constrainEmailAssessment({
    inbound_id: emailCase.inbound_id,
    detected_language: 'Portuguese',
    supplier_type: '加工商',
    claimed_omasum_level: 'O3',
    extracted_quote: { weekly_volume: '5 MT', price: '' },
    suggested_evidence_level: 'E4',
    suggested_status: '要视频',
    risk_flags: [],
    draft_reply: 'Ola, obrigado...',
  }, emailCase);

  assert.equal(constrained.suggested_evidence_level, 'E1');
  assert.equal(constrained.draft_status, 'draft');
  assert.equal(constrained.suggested_status, '要视频');
  // prepayment pressure is detected from the email body itself
  assert.ok(constrained.risk_flags.includes('prepayment_pressure'));
  assert.ok(constrained.penalty >= 20);
});

test('constrainEmailAssessment rejects invalid status', () => {
  const emailCase = buildEmailCases({ inbounds: [parseInboundFile('a.eml', SAMPLE_EML)], companies: [], contacts: [] })[0];
  const constrained = constrainEmailAssessment({
    inbound_id: emailCase.inbound_id,
    detected_language: 'English',
    suggested_status: '重点推进',
  }, emailCase);
  assert.equal(constrained.suggested_status, '');
});

test('applyEmailAssessments builds thread rows and reports', () => {
  const cases = buildEmailCases({
    inbounds: [parseInboundFile('reply-001.eml', SAMPLE_EML)],
    companies: [{ source_id: 'c1', raw_company_name: 'Frigosul', normalized_company_name: 'Frigosul', country: 'Brazil' }],
    contacts: [{ email: 'joao@frigosul.com.br', company_key: 'brazil:frigosul', normalized_company_name: 'Frigosul' }],
  });
  const { threads, reports } = applyEmailAssessments({
    cases,
    assessments: [{
      inbound_id: cases[0].inbound_id,
      detected_language: 'Portuguese',
      supplier_type: '加工商',
      claimed_omasum_level: 'O3',
      extracted_quote: { weekly_volume: '5 MT' },
      suggested_evidence_level: 'E3',
      suggested_status: '要视频',
      draft_reply: 'Ola...',
      next_questions: ['Voce pode enviar video atual?'],
    }],
    createdAt: '2026-06-02',
  });

  assert.equal(threads.length, 1);
  assert.equal(threads[0].source_id, 'c1');
  assert.equal(threads[0].suggested_evidence_level, 'E1');
  assert.equal(threads[0].draft_status, 'draft');
  assert.match(threads[0].report_path, /reports\/emails\/2026-06-02-frigosul\.md/);
  assert.match(reports[0].report_markdown, /回信草稿/);
  assert.match(reports[0].report_markdown, /prepayment|预付款|风险/);
});
